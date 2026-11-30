'use strict'
/**
 * review.js — 核对页的「已处理 / 已忽略」清单（M4d）
 *
 * 用户原话：
 *   「疑似两个人的，不能只给拆成两个人，有的时候不是两个人，就需要忽略。
 *     这需要维护一个清单，记录这些忽略过的，避免反复出现。」
 *   「字段冲突部分，裁决并且选择只留痕后，完全没有任何变化，还是在字段冲突里。」
 *
 * 所以这里存的是「签名」而不是「第几条」：
 *   · 签名 = 该组当前值集合的哈希（值排序去重后算），与展示顺序、分页无关
 *   · 值集合一变签名就变 → 条目自动失效、重新出现在清单里
 *     （以后再导入一个新值，不会因为「当初忽略过」而漏看）
 *   · 恢复 = 删掉这一行，下一次核对立刻重新出现
 *
 * 本模块只接 db，不依赖 HTTP，便于在沙箱库副本上验收。
 */
const dbx = require('./db')
const query = require('./query')
const events = require('./events')

const KINDS = { dup: '疑似两人', field: '字段冲突' }

function list(db, kind = '') {
  try {
    return kind
      ? dbx.all(db, 'SELECT * FROM review_ignores WHERE kind=? AND COALESCE(hidden,0)=0 ORDER BY created_at DESC', kind)
      : dbx.all(db, 'SELECT * FROM review_ignores WHERE COALESCE(hidden,0)=0 ORDER BY created_at DESC')
  } catch { return [] } // 老库没有这张表时不影响页面
}

/** 把「屏幕上那一条」重新算一次签名，保证存进去的签名与展示的那组完全一致 */
function liveSignature(db, { kind, entityId, fieldCode }) {
  if (kind === 'field') {
    const row = query.fieldConflictRows(db).find(r => r.entity_id === entityId && r.field_code === fieldCode)
    if (!row) throw new Error('这条冲突已经不存在了（值已一致或只剩一个来源），刷新一下就行')
    return { signature: row.signature, label: `${fieldCode}` }
  }
  if (kind === 'dup') {
    const group = query.dupNameGroups(db, { includeIgnored: true }).find(x => x.entity_id === entityId)
    if (!group) throw new Error('这条同名记录已经不存在了（可能已拆分），刷新一下就行')
    return { signature: group.signature, label: group.name }
  }
  throw new Error(`不支持的忽略类型: ${kind}（只支持 dup / field）`)
}

/**
 * 记一条「已处理 / 已忽略」。
 * @param {object} o {kind, entityId, fieldCode, label, note, actor}
 */
function add(db, o = {}) {
  const kind = String(o.kind || '')
  if (!KINDS[kind]) throw new Error(`不支持的忽略类型: ${kind}（只支持 dup / field）`)
  const entityId = String(o.entityId || '')
  const fieldCode = String(o.fieldCode || '')
  if (!entityId) throw new Error('缺少 entity_id')
  if (kind === 'field' && !fieldCode) throw new Error('字段冲突必须给 field_code')

  const { signature, label } = liveSignature(db, { kind, entityId, fieldCode })
  const existed = dbx.one(db, 'SELECT id FROM review_ignores WHERE kind=? AND signature=?', kind, signature)
  if (existed) return { ok: true, id: existed.id, signature, existed: true, kind }

  const row = {
    id: dbx.newId('rvi'), kind, entity_id: entityId, field_code: fieldCode,
    signature, label: String(o.label || label || ''), note: String(o.note || ''),
    created_by: String(o.actor || ''), created_at: dbx.now()
  }
  dbx.tx(db, () => {
    dbx.insert(db, 'review_ignores', row)
    events.logEvent(db, {
      actor: o.actor, action: kind === 'dup' ? 'review.dup-ignore' : 'review.field-ignore',
      target_table: 'review_ignores', target_id: row.id,
      field: kind === 'field' ? fieldCode : '', new_value: row.label
    })
  })
  return { ok: true, id: row.id, signature, existed: false, kind, label: row.label }
}

/** 恢复：删掉这条，下一次核对重新出现。purge=true 则只隐藏，不再回到清单。 */
function remove(db, id, actor, opts = {}) {
  const row = dbx.get(db, 'review_ignores', id)
  if (!row) throw new Error('这条已处理记录不存在（可能已经恢复过了）')
  if (opts.purge) {
    dbx.tx(db, () => {
      dbx.update(db, 'review_ignores', id, { hidden: 1 })
      events.logEvent(db, {
        actor, action: 'review.purge', target_table: 'review_ignores', target_id: id,
        field: row.kind, old_value: row.label
      })
    })
    return { ok: true, id, kind: row.kind, label: row.label, purged: true }
  }
  dbx.tx(db, () => {
    db.prepare('DELETE FROM review_ignores WHERE id=?').run(id)
    events.logEvent(db, {
      actor, action: 'review.restore', target_table: 'review_ignores', target_id: id,
      field: row.kind, old_value: row.label
    })
  })
  return { ok: true, id, kind: row.kind, label: row.label, restored: true }
}

/** 给前端用：直接可渲染的清单（带类型中文名） */
function listPretty(db, kind = '') {
  return list(db, kind).map(r => ({ ...r, kind_label: KINDS[r.kind] || r.kind }))
}

const BASE_CODES = ['status', 'college', 'display_name', 'biz_key']

/**
 * 字段冲突「裁决」：写回选定值 + 记一条已处理。
 *
 * 为什么不能只靠 PATCH：PATCH 会再插一条 manual 来源，值集合仍然 >1，
 * 冲突就永远挂在清单里 —— 这正是用户说的「裁决并且选择只留痕后，完全没有任何变化」。
 * 所以必须额外落一条「这组已处理」；签名按**写回之后**的值集合算，否则会立刻又冒出来。
 */
function decideField(db, o = {}) {
  const entityId = String(o.entityId || '')
  const fieldCode = String(o.fieldCode || '')
  const value = String(o.value === undefined || o.value === null ? '' : o.value)
  const keepOther = String(o.keepOther || 'leave')
  const actor = o.actor
  if (!entityId) throw new Error('缺少 entity_id')
  if (!fieldCode) throw new Error('必须指定 field_code')
  const e = dbx.get(db, 'entities', entityId)
  if (!e) throw new Error('实体不存在')
  const before = query.fieldConflictRows(db).find(r => r.entity_id === entityId && r.field_code === fieldCode)
  if (!before) throw new Error('这条已经不是冲突了（值已一致），刷新一下就行')

  dbx.tx(db, () => {
    if (BASE_CODES.includes(fieldCode)) {
      dbx.update(db, 'entities', entityId, { [fieldCode]: value, updated_at: dbx.now() })
    } else {
      const data = (() => { try { return JSON.parse(e.data || '{}') } catch { return {} } })()
      data[fieldCode] = value
      dbx.update(db, 'entities', entityId, { data: JSON.stringify(data), updated_at: dbx.now() })
    }
    dbx.insert(db, 'field_sources', {
      id: dbx.newId('fs'), entity_id: entityId, field_code: fieldCode, value,
      norm_value: '', source_batch: 'manual', source_file: 'user-decide', source_cell: '',
      imported_at: dbx.now(), locked_by_user: 1, confidence: 1
    })
    // 「锁定」＝把同值的旧来源也标成人工锁定，以后导入不覆盖
    if (keepOther === 'locked') {
      db.prepare(`UPDATE field_sources SET locked_by_user=1
        WHERE entity_id=? AND field_code=? AND COALESCE(NULLIF(norm_value,''), value)=?`)
        .run(entityId, fieldCode, value)
    }
    events.logEvent(db, {
      actor, action: 'conflict.decide', target_table: 'entities', target_id: entityId,
      field: fieldCode, old_value: before.nvals.join(' ⇄ '), new_value: `${value}（${keepOther}）`
    })
  })

  const rec = add(db, { kind: 'field', entityId, fieldCode,
    label: `${e.display_name || entityId} · ${fieldCode}`,
    note: `保留 ${value}（${keepOther === 'locked' ? '已锁定' : '只留痕'}）`, actor })
  return { ok: true, kept: value, keep_other: keepOther, ignore_id: rec.id, existed: !!rec.existed }
}

module.exports = { KINDS, list, listPretty, add, remove, liveSignature, decideField }
