#!/usr/bin/env node
'use strict'
/**
 * entity-ops.js — M4c：主数据里两个「人工判断才该做」的动作
 *
 *   splitEntity      把一个实体拆成两个人（同名不同人）。名字加 -1 / -2 后缀 → 变成唯一键。
 *   assignCandidate  把一条联系方式候选挂到某人的某个字段上（确认必须有落点）。
 *
 * 两条硬规则：
 *   · 只由人触发，AI 不得自动调用（路由层也不做任何自动批量）
 *   · 写库集中在这里，server.js 只做参数校验与 dry_run 包装 —— 便于在沙箱库上单独验收
 */
const dbx = require('./db')
const events = require('./events')

function jparse(s, d) { try { return JSON.parse(s || '') } catch { return d } }

/** 拆分的计划（只读）：算出每组的名字与冲突字段 */
function planSplit(db, { id, groups, baseName }) {
  const e = dbx.get(db, 'entities', id)
  if (!e) throw new Error('实体不存在')
  const list = Array.isArray(groups) ? groups : []
  if (list.length < 2) throw new Error('至少给两组值（拆成两个人）')
  const base = String(baseName || e.display_name).replace(/-\d+$/, '')
  const conflict = [...new Set(list.flatMap(g => Object.keys(g.values || {})))]
  const plan = list.map((g, i) => ({
    suffix: String(g.suffix || (i ? '-' + (i + 1) : '')),
    values: g.values || {},
    name: String(g.name || (base + String(g.suffix === undefined ? (i ? '-' + (i + 1) : '') : g.suffix)))
  }))
  const names = plan.map(p => p.name)
  if (new Set(names).size !== names.length) throw new Error('拆分后的名字不能重复')
  if (names.some(n => !n.trim())) throw new Error('每组都要有名字')
  return { entity: e, base_name: base, groups: plan, conflict_fields: conflict }
}

/** 执行拆分 */
function splitEntity(db, { id, groups, baseName, actor = 'user' }) {
  const p = planSplit(db, { id, groups, baseName })
  const e = p.entity
  return dbx.tx(db, () => {
    const origData = jparse(e.data, {})
    const ids = [id]
    const now = dbx.now()
    const applyGroup = (src, g) => {
      const d = { ...src }
      for (const f of p.conflict_fields) {
        const v = g.values[f] === undefined ? '' : g.values[f]
        if (v === '') delete d[f]; else d[f] = String(v)
      }
      return d
    }
    // 第 1 组：保留原实体（id 不变），改名 + 用自己的值
    dbx.update(db, 'entities', id, {
      display_name: p.groups[0].name, biz_key: p.groups[0].name,
      data: JSON.stringify(applyGroup(origData, p.groups[0])), updated_at: now
    })
    // 第 2..n 组：各建一个实体
    for (let i = 1; i < p.groups.length; i++) {
      const nid = dbx.newId('ent')
      dbx.insert(db, 'entities', {
        id: nid, type: e.type, biz_key: p.groups[i].name, display_name: p.groups[i].name,
        college: e.college || '', status: e.status || '', sensitivity: e.sensitivity || 'internal',
        match_state: 'confirmed', data: JSON.stringify(applyGroup(origData, p.groups[i])),
        created_at: now, updated_at: now, matched_at: now, person_kind: e.person_kind || ''
      })
      ids.push(nid)
    }
    // field_sources 按「值属于哪一组」归位，匹配不上的留在原实体并报出来
    let moved = 0
    const unassigned = []
    for (const fs of dbx.all(db, 'SELECT * FROM field_sources WHERE entity_id=?', id)) {
      if (!p.conflict_fields.includes(fs.field_code)) continue
      const gi = p.groups.findIndex(g => String(g.values[fs.field_code] === undefined ? '' : g.values[fs.field_code]) === String(fs.value))
      if (gi > 0) { db.prepare('UPDATE field_sources SET entity_id=? WHERE id=?').run(ids[gi], fs.id); moved++ }
      else if (gi < 0) unassigned.push({ field: fs.field_code, value: fs.value, source_file: fs.source_file })
    }
    events.logEvent(db, { actor, action: 'entity.split', target_table: 'entities', target_id: id,
      field: 'display_name', old_value: e.display_name, new_value: p.groups.map(g => g.name).join(' / '),
      source_ref: 'manual-split' })
    return { mode: 'split', ids, names: p.groups.map(g => g.name), moved_sources: moved, unassigned }
  })
}

/** 选人：支持 entity_id，或 type + biz_key（界面里填唯一键更好用） */
function resolveTarget(db, { entityId, type, bizKey }) {
  let e = entityId ? dbx.get(db, 'entities', entityId) : null
  if (!e && bizKey) {
    e = dbx.one(db, 'SELECT * FROM entities WHERE type=? AND biz_key=?',
      String(type || 'teacher'), String(bizKey).trim())
  }
  if (!e) throw new Error('找不到这个人：请确认类型与唯一键（学生填学号，教师填姓名）')
  return e
}

/** 候选分配的校验（只读） */
function planAssign(db, { id, entityId, type, bizKey, fieldCode, value }) {
  const c = dbx.get(db, 'entity_candidates', id)
  if (!c) throw new Error('候选不存在')
  if (c.state !== 'pending') throw new Error(`候选已是 ${c.state}，不能再分配`)
  const e = resolveTarget(db, { entityId, type, bizKey })
  const field = String(fieldCode || '').trim()
  const def = dbx.one(db, 'SELECT * FROM field_defs WHERE entity_type=? AND code=? AND enabled=1', e.type, field)
  if (!def) throw new Error(`字段 ${field} 不属于 ${e.type} 或已停用`)
  const val = String(value === undefined ? c.value : value).trim()
  if (!val) throw new Error('值不能为空')
  return { candidate: c, entity: e, field, value: val }
}

/** 执行分配：写实体字段 + 一条 field_sources（来源＝候选原始出处）+ 候选转正 */
function assignCandidate(db, opts) {
  const p = planAssign(db, opts)
  const actor = opts.actor || 'user'
  return dbx.tx(db, () => {
    const data = jparse(p.entity.data, {})
    const old = String(data[p.field] === undefined ? '' : data[p.field])
    data[p.field] = p.value
    dbx.update(db, 'entities', p.entity.id, { data: JSON.stringify(data), updated_at: dbx.now() })
    dbx.insert(db, 'field_sources', {
      id: dbx.newId('fs'), entity_id: p.entity.id, field_code: p.field,
      value: p.value, norm_value: p.value,
      source_batch: 'candidate', source_file: p.candidate.source_ref || p.candidate.source_type || 'candidate',
      source_cell: '', imported_at: dbx.now(), locked_by_user: 1, confidence: 1
    })
    dbx.update(db, 'entity_candidates', p.candidate.id, {
      state: 'accepted', decided_by: actor, decided_at: dbx.now(), suggested_entity_id: p.entity.id
    })
    events.logEvent(db, { actor, action: 'candidate.assign', target_table: 'entities',
      target_id: p.entity.id, field: p.field, old_value: old, new_value: p.value,
      source_ref: p.candidate.source_ref || '' })
    return { entity_id: p.entity.id, note_name: p.entity.display_name, field: p.field, old_value: old, new_value: p.value }
  })
}

module.exports = { planSplit, splitEntity, planAssign, assignCandidate, resolveTarget }
