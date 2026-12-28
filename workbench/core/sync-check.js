#!/usr/bin/env node
'use strict'
/**
 * sync-check.js — Excel 镜像一致性核查（D7 / D10 / 04 第五节；M4c 扩到全类型）
 *
 * 出向：工作台 → 固定镜像 workbench/mirror/实体总表.xlsx（每个实体类型一个 sheet）
 * 回改：用户手工改了任一 sheet → check 出 diff → reconcile 只应用用户逐项勾选的更改项
 * 绝不静默合并、绝不自动覆盖 Excel 内容；未勾选项保持现状。
 *
 * M4c 关键点：diff 项带 type，所以「改教师表」也能回写教师，不再只认学生。
 */
const fs = require('node:fs')
const path = require('node:path')
const dbx = require('./db')
const events = require('./events')
const query = require('./query')
const xlsxReader = require('../../scripts/lib/xlsx-reader.js')
const excelOut = require('../adapters/excel-out')

function jparse(s, d) { try { return JSON.parse(s || '') } catch { return d } }

function state(db) {
  return dbx.one(db, "SELECT * FROM sync_state WHERE kind='excel_mirror'") || null
}

const BASE_CODES = new Set(['biz_key', 'display_name', 'college', 'status', 'match_state'])

/** 状态中英双向映射：镜像输出中文标签，回改时统一成库里的码值 */
function statusCodeMap(db) {
  const map = new Map()
  try {
    for (const r of dbx.all(db, "SELECT code,label FROM dicts WHERE enabled=1 AND kind IN ('student_status','teacher_status')")) {
      if (!r.code) continue
      map.set(String(r.code), String(r.code))
      if (r.label) map.set(String(r.label).trim(), String(r.code))
    }
  } catch { /* 老库没有 dicts 时只认码值 */ }
  return map
}

/** 某类型的「中文表头 → 字段代码」映射 */
function labelMap(db, type) {
  const defs = query.fieldOptions(db, type)
  return new Map([
    ['唯一键', 'biz_key'], ['学号', 'biz_key'], ['姓名/工号', 'biz_key'], ['系统/名称', 'biz_key'],
    ['姓名/名称', 'display_name'], ['姓名', 'display_name'], ['学院', 'college'],
    ['状态', 'status'], ['匹配状态', 'match_state'],
    ...defs.map(d => [d.label, d.code])
  ])
}

/** 对比镜像文件哈希与 sync_state；不一致再逐格出 diff（覆盖全部类型） */
function check(app, db) {
  const file = excelOut.mirrorPath(app)
  const mirrorRel = path.relative(app.projectRoot, file).replace(/\\/g, '/')
  const st = state(db)
  const legacy = excelOut.legacyMirrorPath(app)
  if (!fs.existsSync(file)) {
    return { ok: true, changed: false, exists: false, mirror_path: mirrorRel, diffs: [], added: [], removed: [], by_type: {},
      legacy_exists: fs.existsSync(legacy),
      note: '镜像尚未生成；调用 /api/mirror/generate 生成（新文件）' }
  }
  const current = excelOut.sha(file)
  const changed = !st || st.last_hash !== current
  const out = {
    ok: true, exists: true, mirror_path: mirrorRel, changed,
    current_hash: current, recorded_hash: st ? st.last_hash : '',
    last_sync_at: st ? st.last_sync_at : '',
    diffs: [], added: [], removed: [], by_type: {},
    mirror_modified_at: fs.statSync(file).mtime.toISOString()
  }
  if (!changed) {
    out.note = '镜像与工作台一致（sha256 匹配），无需核查'
    // 即使一致也给出各类型行数，界面用来显示「学生 292 行 · 教师 228 行」
    for (const t of excelOut.MIRROR_TYPES) {
      const n = dbx.one(db, 'SELECT count(*) c FROM entities WHERE type=?', t.type).c
      out.by_type[t.type] = { rows: n, diffs: 0, added: 0, removed: 0 }
    }
    return out
  }

  for (const t of excelOut.MIRROR_TYPES) {
    const stat = { diffs: 0, added: 0, removed: 0, rows: 0 }
    let rows = []
    try { rows = xlsxReader.readSheetRows(file, t.sheet) || [] } catch { rows = [] }
    if (!rows.length) { out.by_type[t.type] = stat; continue }
    const headers = (rows[0] || []).map(String)
    const l2c = labelMap(db, t.type)
    const statusMap = statusCodeMap(db)
    const mirrorMap = new Map()
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] || []
      const key = String(r[0] || '').trim()
      if (!key) continue
      mirrorMap.set(key, r)
      stat.rows++
    }
    const dbRows = dbx.all(db, 'SELECT * FROM entities WHERE type=?', t.type)
    const seen = new Set()
    for (const e of dbRows) {
      const key = e.biz_key
      const mr = mirrorMap.get(key)
      if (!mr) {
        if (key) {
          out.removed.push({ type: t.type, biz_key: key, name: e.display_name, reason: '镜像中缺少该行' })
          out.diffs.push({
            type: t.type, biz_key: key, name: e.display_name, field: '__row__', label: '整行',
            db_value: '工作台有记录', mirror_value: '镜像中已删除',
            row_action: 'delete',
            db_updated_at: e.updated_at,
            mirror_modified_at: out.mirror_modified_at,
            suggestion: '勾选后从工作台删除该实体', decision: 'db'
          })
          stat.diffs++
          stat.removed++
        }
        continue
      }
      seen.add(key)
      const d = jparse(e.data, {})
      headers.forEach((label, ci) => {
        const code = l2c.get(label)
        if (!code || code === 'biz_key' || code === 'match_state') return
        let mv = String(mr[ci] === undefined || mr[ci] === null ? '' : mr[ci]).trim()
        if (code === 'status') mv = statusMap.get(mv) || mv
        const dv = String(BASE_CODES.has(code) ? (e[code] || '') : (d[code] || '')).trim()
        if (mv !== dv) {
          out.diffs.push({
            type: t.type, biz_key: key, name: e.display_name, field: code, label,
            db_value: dv, mirror_value: mv, db_updated_at: e.updated_at,
            mirror_modified_at: out.mirror_modified_at,
            suggestion: '以工作台为准', decision: 'db'
          })
          stat.diffs++
        }
      })
    }
    for (const [key, r] of mirrorMap) {
      if (!key || seen.has(key)) continue
      out.added.push({ type: t.type, biz_key: key, name: String(r[1] || ''), reason: '镜像新增行，工作台尚无该唯一键' })
      stat.added++
    }
    out.by_type[t.type] = stat
  }

  out.summary = { diffs: out.diffs.length, added: out.added.length, removed: out.removed.length }
  out.note = '镜像被手工改动；diff 已列出，需人工逐项勾选 reconcile 才会应用'
  return out
}

/**
 * 只应用用户勾选的更改项。
 * selections: [{ type?, biz_key, field, decision: 'mirror'|'db'|'skip', value? }]
 * 默认 dry_run（预览），只有 dry_run:false 才写库并重生成镜像。
 */
function reconcile(app, db, { selections = [], dry_run = true, actor = 'user' } = {}) {
  const report = check(app, db)
  const valid = new Map((report.diffs || []).map(d => [`${d.type || 'student'}|${d.biz_key}|${d.field}`, d]))
  const statusMap = statusCodeMap(db)
  const picked = []
  for (const s of selections) {
    const type = s.type || 'student'
    const d = valid.get(`${type}|${s.biz_key}|${s.field}`)
    if (!d) continue
    if (s.decision === 'mirror') {
      let value = s.value !== undefined ? String(s.value) : d.mirror_value
      if (d.field === 'status') value = statusMap.get(value.trim()) || value
      picked.push({ ...d, value })
    }
  }
  if (dry_run) {
    return { ok: true, dry_run: true, would_apply: picked.length,
      skipped: selections.length - picked.length, diffs_total: report.diffs.length,
      items: picked, note: '只预览；确认后才写库并重生成镜像' }
  }
  const mirrorRel = path.relative(app.projectRoot, excelOut.mirrorPath(app)).replace(/\\/g, '/')
  const applied = dbx.tx(db, () => {
    let n = 0
    for (const p of picked) {
      const type = p.type || 'student'
      const e = dbx.one(db, 'SELECT * FROM entities WHERE type=? AND biz_key=?', type, p.biz_key)
      if (!e) continue

      // 整行删除：用户在镜像里删掉了一行，勾选「以镜像为准」即从工作台删实体。
      if (p.field === '__row__' || p.row_action === 'delete') {
        db.prepare('DELETE FROM field_sources WHERE entity_id=?').run(e.id)
        db.prepare('DELETE FROM entity_contacts WHERE entity_id=?').run(e.id)
        db.prepare('DELETE FROM review_ignores WHERE entity_id=?').run(e.id)
        db.prepare('DELETE FROM entities WHERE id=?').run(e.id)
        events.logEvent(db, { actor, action: 'mirror.delete', target_table: 'entities',
          target_id: e.id, field: '__row__', old_value: `${e.type}|${e.biz_key}|${e.display_name}`, new_value: '', source_ref: mirrorRel })
        n++
        continue
      }

      const d = jparse(e.data, {})
      const before = String(BASE_CODES.has(p.field) ? (e[p.field] || '') : (d[p.field] || ''))
      if (['display_name', 'college', 'status'].includes(p.field)) {
        dbx.update(db, 'entities', e.id, { [p.field]: p.value, updated_at: dbx.now() })
      } else {
        d[p.field] = p.value
        dbx.update(db, 'entities', e.id, { data: JSON.stringify(d), updated_at: dbx.now() })
      }
      dbx.insert(db, 'field_sources', {
        id: dbx.newId('fs'), entity_id: e.id, field_code: p.field, value: p.value, norm_value: p.value,
        source_batch: 'mirror-reconcile', source_file: mirrorRel,
        source_cell: `用户勾选:${p.label}`, imported_at: dbx.now(),
        locked_by_user: 1, confidence: 1
      })
      events.logEvent(db, { actor, action: 'mirror.reconcile', target_table: 'entities',
        target_id: e.id, field: p.field, old_value: before, new_value: p.value, source_ref: mirrorRel })
      n++
    }
    return n
  })
  const mirror = excelOut.generateMirror(app, db, { backup: true })
  return {
    ok: true, dry_run: false, applied,
    skipped: selections.length - picked.length,
    diffs_total: report.diffs.length, mirror,
    note: '只应用了用户逐项勾选且 decision=mirror 的更改；其余保持现状，被丢弃的手工改动可从 history 回溯'
  }
}

module.exports = { state, check, reconcile, labelMap }
