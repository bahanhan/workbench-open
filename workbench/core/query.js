#!/usr/bin/env node
'use strict'
/**
 * query.js — M3 一键查询 / 动态统计（元数据驱动）
 *
 * 硬规则：
 *   · 字段选择器、可选筛选项、可分组维度全部来自 field_defs（新增一行即自动出现，不改代码）
 *   · 所有用户输入走参数化 SQL；字段名走白名单，绝不拼接用户输入进 SQL
 *   · 动态字段存 entities.data JSON，用 SQLite json_extract 读取
 */
const dbx = require('./db')
const crypto = require('node:crypto')

const BASE_COLS = {
  biz_key: '学号 / 唯一键', display_name: '姓名 / 名称', status: '状态',
  college: '学院', match_state: '匹配状态', type: '类型'
}
const BASE_KEYS = new Set(Object.keys(BASE_COLS))

function jparse(s, d) { try { return JSON.parse(s || '') } catch { return d } }

/** 该实体类型可用的字段（来自 field_defs，enabled=1）；带 has_data 标记，空字段在界面上会被标注 */
function fieldOptions(db, entityType) {
  const rows = entityType
    ? dbx.all(db, 'SELECT * FROM field_defs WHERE entity_type=? AND enabled=1 ORDER BY sort_order, code', entityType)
    : dbx.all(db, 'SELECT * FROM field_defs WHERE enabled=1 ORDER BY entity_type, sort_order, code')
  const fills = {}
  for (const t of new Set(rows.map(r => r.entity_type))) fills[t] = fieldFillCounts(db, t)
  return rows.map(r => ({
    code: r.code, label: r.label, value_type: r.value_type, enum_dict: r.enum_dict,
    filterable: Number(r.filterable), groupable: Number(r.groupable), entity_type: r.entity_type,
    sort_order: r.sort_order, show_by_default: Number(r.show_by_default || 0),
    has_data: ((fills[r.entity_type] || {})[r.code] || 0) > 0 ? 1 : 0
  }))
}

/** 一次扫描算出每个字段「有值的实体数」，用来识别全空字段 */
function fieldFillCounts(db, entityType) {
  const map = {}
  try {
    const rows = dbx.all(db, `SELECT CAST(json_each.key AS TEXT) AS k, count(*) AS c
      FROM entities, json_each(CASE WHEN json_valid(entities.data) THEN entities.data ELSE '{}' END)
      WHERE entities.type=?
        AND json_each.value IS NOT NULL
        AND CAST(json_each.value AS TEXT) <> ''
        AND CAST(json_each.value AS TEXT) <> 'null'
      GROUP BY k`, entityType)
    for (const r of rows) map[r.k] = Number(r.c)
    // 基础列不在 data JSON 里，单独统计（否则 college/status 会被误判成「无数据」）
    const base = dbx.one(db, `SELECT
        SUM(CASE WHEN college<>'' THEN 1 ELSE 0 END) AS college,
        SUM(CASE WHEN status<>'' THEN 1 ELSE 0 END) AS status,
        SUM(CASE WHEN biz_key<>'' THEN 1 ELSE 0 END) AS biz_key,
        SUM(CASE WHEN display_name<>'' THEN 1 ELSE 0 END) AS display_name
      FROM entities WHERE type=?`, entityType)
    if (base) for (const k of Object.keys(base)) if (base[k] !== null && base[k] !== undefined) map[k] = Number(base[k])
    // 「数据来源表」不在 data 里，值来自 field_sources.source_file
    const sf = dbx.one(db, `SELECT count(*) AS c FROM field_sources fs
      JOIN entities e ON e.id = fs.entity_id
      WHERE e.type=? AND COALESCE(fs.source_file,'') <> ''`, entityType)
    map.source_file = sf ? Number(sf.c) : 0
  } catch { /* 空库或并发写锁：当作全空，不阻断列表 */ }
  return map
}

/**
 * 收集筛选树里用到的字段代码
 * @param {object|Array} node {field,op,value} 或 {all:[...]} / {any:[...]}
 */
function collectFields(node, acc = []) {
  if (!node) return acc
  if (Array.isArray(node)) { node.forEach(n => collectFields(n, acc)); return acc }
  if (node.all || node.any) { (node.all || node.any || []).forEach(n => collectFields(n, acc)); return acc }
  if (node.field) acc.push(String(node.field))
  return acc
}

/**
 * 数据缺口：字段有定义但全库无值 → 筛选/分组必然 0 条。
 * 用来解释「我加了视图怎么没反应」，别让用户以为是自己点错了。
 */
function dataGaps(db, entityType, codes = []) {
  const out = []
  const seen = new Set()
  const fill = fieldFillCounts(db, entityType)
  for (const raw of codes) {
    const code = String(raw || '').replace(/[^a-zA-Z0-9_]/g, '')
    if (!code || seen.has(code)) continue
    seen.add(code)
    if (BASE_KEYS.has(code)) continue
    let def
    try { def = dbx.one(db, 'SELECT label FROM field_defs WHERE entity_type=? AND code=?', entityType, code) } catch { def = null }
    if (!def) continue
    if (!(fill[code] || 0)) out.push({ field: code, label: def.label, reason: '源表未提供该字段的任何数据' })
  }
  return out
}

/** 把字段代码编译成 SQL 表达式（白名单） */
function fieldExpr(db, entityType, code) {
  if (BASE_KEYS.has(code)) return code
  const ok = dbx.one(db,
    'SELECT code FROM field_defs WHERE entity_type=? AND code=? AND enabled=1', entityType, code)
  if (!ok) throw new Error(`字段未注册或已停用: ${entityType}.${code}（请先在 field_defs 加一行）`)
  return `json_extract(data, '$.${code.replace(/[^a-zA-Z0-9_]/g, '')}')`
}

const OPS = {
  eq: '=', ne: '<>', contains: 'LIKE', in: 'IN', is_empty: 'IS_NULL',
  not_empty: 'NOT_NULL', gt: '>', lt: '<'
}

/** 编译筛选树 → { where, params }；filters 支持 {field, op, value} 或 {all:[...]} / {any:[...]} */
function compileFilters(db, entityType, node, params = []) {
  if (!node) return { where: '', params }
  if (Array.isArray(node)) node = { all: node }
  if (node.all || node.any) {
    const parts = [], sub = []
    for (const child of (node.all || node.any || [])) {
      const c = compileFilters(db, entityType, child, params)
      if (c.where) { parts.push(c.where); sub.push(...c.params) }
    }
    return { where: parts.length ? '(' + parts.join(node.any ? ' OR ' : ' AND ') + ')' : '', params: sub }
  }
  const expr = fieldExpr(db, entityType, String(node.field || ''))
  const op = OPS[String(node.op || 'eq')]
  if (!op) throw new Error(`不支持的操作符: ${node.op}`)
  if (op === 'IS_NULL') return { where: `(${expr} IS NULL OR ${expr}='')`, params: [] }
  if (op === 'NOT_NULL') return { where: `(${expr} IS NOT NULL AND ${expr}<>'')`, params: [] }
  if (op === 'IN') {
    const vals = Array.isArray(node.value) ? node.value : String(node.value || '').split(',')
    const ph = vals.map(() => '?').join(',')
    return { where: `${expr} IN (${ph})`, params: vals.map(String) }
  }
  const v = String(node.value === undefined || node.value === null ? '' : node.value)
  if (op === 'LIKE') return { where: `${expr} LIKE ?`, params: [`%${v}%`] }
  return { where: `${expr} ${op} ?`, params: [v] }
}

/** 分页参数归一：支持 page/page_size、all=1（展开全部）、老式 limit/offset */
function pager(q = {}, dfltLimit = 50) {
  const all = q.all === 1 || q.all === '1' || q.all === true
  if (all) return { limit: 100000, offset: 0, page: 1, page_size: 0, all: true }
  const pageSize = Math.max(Number(q.page_size) || 0, 0)
  if (pageSize > 0) {
    const limit = Math.min(pageSize, 1000)
    const page = Math.max(Number(q.page) || 1, 1)
    return { limit, offset: (page - 1) * limit, page, page_size: limit, all: false }
  }
  const limit = Math.min(Math.max(Number(q.limit) || dfltLimit, 1), 1000)
  const offset = Math.max(Number(q.offset) || 0, 0)
  return { limit, offset, page: Math.floor(offset / limit) + 1, page_size: limit, all: false }
}

/**
 * 搜索词归一：q（主搜索框）+ qs（结果中搜索，可反复叠加，数组或逗号串）
 * 词之间是 AND —— 等价于「先搜 26，再在结果里搜 车辆，再在结果里搜 张三」。
 * 空词自动丢弃，所以清空某个标签不会把结果搜成空。
 */
function searchTerms(q = {}) {
  const list = []
  const push = v => {
    if (Array.isArray(v)) { v.forEach(push); return }
    const s = String(v === undefined || v === null ? '' : v).trim()
    if (!s) return
    // 允许 qs=["26","电气"] 这种 JSON 数组写法（curl / 脚本里方便）
    if (s.startsWith('[')) {
      try { const j = JSON.parse(s); if (Array.isArray(j)) { j.forEach(push); return } } catch { /* 不是 JSON 就当普通词 */ }
    }
    if (!list.includes(s)) list.push(s)
  }
  push(q.q)
  const qs = q.qs
  if (Array.isArray(qs)) qs.forEach(push)
  else if (qs !== undefined && qs !== null && String(qs).trim()) push(qs)
  return list
}

/** 列表查询（filter 视图） */
function listEntities(db, q = {}) {
  const entityType = String(q.entity_type || 'student')
  const where = ['type=?']
  const params = [entityType]
  if (q.match_state) { where.push('match_state=?'); params.push(String(q.match_state)) }
  if (q.status) { where.push('status=?'); params.push(String(q.status)) }
  if (q.college) { where.push('college=?'); params.push(String(q.college)) }
  // 关键词搜索：q 为单个词，qs 为「结果中搜索」叠加的词（词之间 AND）
  for (const term of searchTerms(q)) {
    // 字典标签 → 码值：搜「已参保」要能命中 insurance=yes，搜「在学」要能命中 status=in_school。
    // 否则只搜到原始码值，用户按界面中文标签搜索会得到 0 条。
    const dictRows = dbx.all(db, `SELECT DISTINCT code FROM dicts
      WHERE enabled=1 AND (label LIKE ? OR code LIKE ?)`, `%${term}%`, `%${term}%`)
    const dictCodes = [...new Set(dictRows.map(r => String(r.code || '').trim()).filter(Boolean))]
    const inCodes = dictCodes.length
      ? `(${dictCodes.map(() => '?').join(',')})` : ''
    // 纯 1–3 位数字（如 26 级、25 级、房型 4）按「字段值精确相等」匹配，
    // 否则搜 26 会把入学日期 20260901、手机号里的 26 全带出来，结果没法看。
    if (/^\d{1,3}$/.test(term)) {
      where.push(`(college=? OR status=? OR match_state=?
        OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(entities.data) THEN entities.data ELSE '{}' END)
                   WHERE CAST(json_each.value AS TEXT)=?)
        ${dictCodes.length ? `OR status IN ${inCodes} OR match_state IN ${inCodes}
          OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(entities.data) THEN entities.data ELSE '{}' END)
                     WHERE CAST(json_each.value AS TEXT) IN ${inCodes})` : ''})`)
      params.push(term, term, term, term, ...dictCodes, ...dictCodes, ...dictCodes)
    } else {
      // 其余按「包含」匹配，且在 JSON 的 value 里找（不匹到键名），学院/姓名/唯一键/基础状态一并覆盖。
      // dictCodes 让「已参保 / 在学 / 已确认」这类界面标签也能搜到对应码值。
      where.push(`(biz_key LIKE ? OR display_name LIKE ? OR college LIKE ? OR status LIKE ? OR match_state LIKE ?
        OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(entities.data) THEN entities.data ELSE '{}' END)
                   WHERE CAST(json_each.value AS TEXT) LIKE ?
                   ${dictCodes.length ? `OR CAST(json_each.value AS TEXT) IN ${inCodes}` : ''})
        ${dictCodes.length ? `OR status IN ${inCodes} OR match_state IN ${inCodes}` : ''})`)
      const like = `%${term}%`
      params.push(like, like, like, like, like, like, ...dictCodes, ...dictCodes, ...dictCodes)
    }
  }
  if (q.filters) {
    const c = compileFilters(db, entityType, q.filters)
    if (c.where) { where.push(c.where); params.push(...c.params) }
  }
  const pg = pager(q, 50)
  const sql = `SELECT * FROM entities WHERE ${where.join(' AND ')} ORDER BY display_name, biz_key LIMIT ? OFFSET ?`
  const rows = dbx.all(db, sql, ...params, pg.limit, pg.offset)
  const total = dbx.one(db, `SELECT count(*) c FROM entities WHERE ${where.join(' AND ')}`, ...params).c
  return {
    total, limit: pg.limit, offset: pg.offset, page: pg.page, page_size: pg.page_size, all: pg.all,
    pages: pg.page_size ? Math.max(Math.ceil(total / pg.page_size), 1) : 1,
    entity_type: entityType,
    gaps: q.filters ? dataGaps(db, entityType, collectFields(q.filters)) : [],
    fields: fieldOptions(db, entityType),
    items: rows.map(r => ({ ...r, data: jparse(r.data, {}) }))
  }
}

/** 运行一条视图（filter → 明细；pivot → 分组统计） */
function runView(db, spec = {}, q = {}) {
  const entityType = String(spec.entity_type || q.entity_type || 'student')
  // 兼容历史/外部写法：界面曾把「分组计数」写成 count，这里统一按 pivot 处理
  const rawKind = String(spec.kind || 'filter')
  const kind = rawKind === 'count' ? 'pivot' : rawKind
  const f = compileFilters(db, entityType, spec.filters || q.filters)
  const where = ['type=?', ...(f.where ? [f.where] : [])]
  const params = [entityType, ...f.params]
  if (spec.match_state) { where.push('match_state=?'); params.push(String(spec.match_state)) }
  const gaps = dataGaps(db, entityType, collectFields(spec.filters || q.filters))
  if (kind === 'pivot') {
    const groupCode = String(spec.group_by || 'grade_band')
    const expr = fieldExpr(db, entityType, groupCode)
    const labelExpr = `COALESCE(NULLIF(${expr}, ''), '（未填）')`
    const gg = dataGaps(db, entityType, [groupCode])
    const allGaps = [...gaps, ...gg.filter(g => !gaps.some(x => x.field === g.field))]
    // 可选：再把某个字段拆成列（例如学年段 × 在学/休学/未报到）
    const splitCode = String(spec.split_by || '')
    if (splitCode) {
      const sExpr = fieldExpr(db, entityType, splitCode)
      const sql = `SELECT ${labelExpr} AS label,
          COALESCE(NULLIF(${sExpr}, ''), '__unknown__') AS k, count(*) AS c
        FROM entities WHERE ${where.join(' AND ')} GROUP BY label, k`
      const raw = dbx.all(db, sql, ...params)
      const acc = new Map()
      for (const r of raw) {
        const a = acc.get(r.label) || { label: r.label, total: 0, cells: {} }
        a.cells[r.k] = Number(r.c); a.total += Number(r.c); acc.set(r.label, a)
      }
      const rows = [...acc.values()].sort((a, b) => b.total - a.total || (a.label < b.label ? -1 : 1))
      const items = dictItems(db, entityType, splitCode)
      const cols = items.filter(i => rows.some(r => r.cells[i.code]))
      if (rows.some(r => r.cells.__unknown__)) cols.push({ code: '__unknown__', label: '未填' })
      return { kind, entity_type: entityType, group_by: groupCode,
        split_by: splitCode, split_items: cols.length ? cols : [{ code: '__unknown__', label: '未填' }],
        total: rows.reduce((n, r) => n + r.total, 0), rows, sql, params, gaps: allGaps }
    }
    const sql = `SELECT ${labelExpr} AS label, count(*) AS value FROM entities WHERE ${where.join(' AND ')} GROUP BY ${labelExpr} ORDER BY value DESC, label`
    const rows = dbx.all(db, sql, ...params)
    return { kind, entity_type: entityType, group_by: groupCode,
      total: rows.reduce((n, r) => n + Number(r.value), 0), rows, sql, params, gaps: allGaps }
  }
  const cols = Array.isArray(spec.columns) && spec.columns.length
    ? spec.columns.filter(c => BASE_KEYS.has(c) || fieldOptions(db, entityType).some(f => f.code === c))
    : ['biz_key', 'display_name', 'college', 'status']
  const pg = pager({ ...spec, ...q }, 10)
  const total = dbx.one(db, `SELECT count(*) c FROM entities WHERE ${where.join(' AND ')}`, ...params).c
  const sql = `SELECT * FROM entities WHERE ${where.join(' AND ')} ORDER BY display_name, biz_key LIMIT ? OFFSET ?`
  const rows = dbx.all(db, sql, ...params, pg.limit, pg.offset)
  return {
    kind, entity_type: entityType, columns: cols, total,
    page: pg.page, page_size: pg.page_size, all: pg.all,
    pages: pg.page_size ? Math.max(Math.ceil(total / pg.page_size), 1) : 1,
    gaps,
    rows: rows.map(r => {
      const d = jparse(r.data, {})
      const out = {}
      for (const c of cols) out[c] = BASE_KEYS.has(c) ? (r[c] || '') : (d[c] || '')
      return out
    }), sql, params
  }
}

const VIEW_SEED = [
  {
    id: 'view-no-insurance', name: '未办 / 弃保医保学生', entity_type: 'student', kind: 'filter',
    spec: {
      filters: { any: [{ field: 'insurance', op: 'eq', value: 'no' }, { field: 'insurance', op: 'eq', value: 'waived' }] },
      columns: ['biz_key', 'display_name', 'college', 'insurance', 'status'], limit: 500
    }, is_pinned: 1, sort_order: 10
  },
  {
    id: 'view-on-leave', name: '休学 / 未报到 / 退学学生', entity_type: 'student', kind: 'filter',
    spec: {
      filters: { any: [{ field: 'status', op: 'eq', value: 'leave' }, { field: 'status', op: 'eq', value: 'not_reported' }, { field: 'status', op: 'eq', value: 'withdrawn' }] },
      columns: ['biz_key', 'display_name', 'college', 'status', 'grade_band'], limit: 500
    }, is_pinned: 1, sort_order: 20
  },
  {
    id: 'view-grade-band', name: '各学年段学生数', entity_type: 'student', kind: 'pivot',
    spec: { group_by: 'grade_band', split_by: 'status' }, is_pinned: 1, sort_order: 30
  },
  {
    id: 'view-college-count', name: '各学院学生数', entity_type: 'student', kind: 'pivot',
    spec: { group_by: 'college', split_by: 'status' }, is_pinned: 1, sort_order: 40
  },
  {
    id: 'view-insurance-count', name: '医保办理情况统计', entity_type: 'student', kind: 'pivot',
    spec: { group_by: 'insurance' }, is_pinned: 0, sort_order: 50
  }
]

/**
 * 幂等种子：视图不存在时插入；已存在的「系统视图」若口径变了（本版起学年/学院要拆状态）
 * 就刷新 spec —— 只动 created_by='system' 的，用户自己建的、或用户改过的系统视图一律不碰。
 */
function seedViews(db) {
  let n = 0
  for (const v of VIEW_SEED) {
    const specJson = JSON.stringify(v.spec || {})
    const cur = dbx.get(db, 'views', v.id)
    if (!cur) {
      dbx.insert(db, 'views', {
        id: v.id, name: v.name, entity_type: v.entity_type, kind: v.kind,
        spec_json: specJson, created_by: 'system', is_pinned: v.is_pinned ? 1 : 0,
        sort_order: v.sort_order || 0
      })
      n++
      continue
    }
    if (cur.created_by === 'system' && cur.spec_json !== specJson) {
      dbx.update(db, 'views', v.id, { spec_json: specJson, entity_type: v.entity_type, kind: v.kind })
      n++
    }
  }
  return n
}

function listViews(db) {
  return dbx.all(db, 'SELECT * FROM views ORDER BY sort_order, name').map(v => ({ ...v, spec: jparse(v.spec_json, {}) }))
}

/** 归一化值：判定冲突只看它；空则回落到原始值（原始值永不丢） */
const NORM = "COALESCE(NULLIF(norm_value,''), value)"

/** 冲突组数：同一实体同一字段，归一化后仍有 >1 个不同值（不含已裁决/已忽略的组） */
const MULTI_FILTER = "field_code NOT IN (SELECT code FROM field_defs WHERE multi_value=1)"

/** 已处理（裁决/忽略）清单里的签名集合；表不存在时返回空集，不影响老库 */
function ignoredSignatures(db, kind) {
  try {
    return new Set(dbx.all(db, 'SELECT signature FROM review_ignores WHERE kind=?', kind).map(r => r.signature))
  } catch { return new Set() }
}

/**
 * 冲突组签名：只用「归一化后的值集合」（排序去重）参与计算。
 * 值集合一变签名就变 —— 所以以后再导入一个新值，忽略会自动失效、重新回到清单，
 * 不会出现「忽略过一次就永远看不见」。
 */
function conflictSignature(entityId, fieldCode, normValues) {
  const list = [...new Set((normValues || []).map(v => String(v).trim()).filter(Boolean))].sort()
  return crypto.createHash('sha256')
    .update(['field', entityId, fieldCode, list.join('\u0001')].join('\u001F'))
    .digest('hex').slice(0, 24)
}

function dupSignatureOf(group) {
  const norm = (group.fields || [])
    .map(f => [f.field, [...new Set((f.values || []).map(v => String(v).trim()).filter(Boolean))].sort()])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return crypto.createHash('sha256')
    .update(['dup', group.entity_id, JSON.stringify(norm)].join('\u001F'))
    .digest('hex').slice(0, 24)
}

/**
 * 把 field_sources 按 (实体, 字段, 归一化值) 折叠成「值集合」。
 * 不用 group_concat：值里带逗号会被切碎，签名就会算错。这里逐行走，值本身不被拆。
 */
function valueSets(db, fieldCodes = null) {
  const where = fieldCodes && fieldCodes.length
    ? `field_code IN (${fieldCodes.map(() => '?').join(',')}) AND ` : ''
  // 人工锁定值（field_sources.locked_by_user=1）是权威值：
  // 只认该实体+字段最新的一条锁定来源，旧来源不再参与冲突判定。
  // 这样在镜像里把医保 yes 改成 no 并逐项写回后，不会因为旧 yes 还留痕而立刻又报「yes / no」冲突。
  const rows = dbx.all(db, `SELECT entity_id, field_code, ${NORM} AS nv, value AS raw
    FROM field_sources fs
    WHERE ${where}${MULTI_FILTER}
      AND (
        fs.id = (SELECT l.id FROM field_sources l
          WHERE l.entity_id=fs.entity_id AND l.field_code=fs.field_code
            AND COALESCE(l.locked_by_user,0)=1
          ORDER BY l.imported_at DESC, l.rowid DESC LIMIT 1)
        OR NOT EXISTS (SELECT 1 FROM field_sources l
          WHERE l.entity_id=fs.entity_id AND l.field_code=fs.field_code
            AND COALESCE(l.locked_by_user,0)=1)
      )
    GROUP BY entity_id, field_code, nv`, ...(fieldCodes || []))
  const map = new Map()
  for (const r of rows) {
    const k = r.entity_id + '\u001F' + r.field_code
    let g = map.get(k)
    if (!g) { g = { entity_id: r.entity_id, field_code: r.field_code, nv: new Map() }; map.set(k, g) }
    const nv = String(r.nv === null || r.nv === undefined ? '' : r.nv).trim()
    if (!nv) continue
    if (!g.nv.has(nv)) g.nv.set(nv, new Set())
    const raw = String(r.raw === null || r.raw === undefined ? '' : r.raw).trim()
    if (raw) g.nv.get(nv).add(raw)
  }
  return [...map.values()]
}

/** 所有「同字段多来源值不一致」的组（含签名）；是否已忽略由调用方决定 */
function fieldConflictRows(db, limit = 0) {
  const out = []
  for (const g of valueSets(db)) {
    if (g.nv.size < 2) continue
    const nvals = [...g.nv.keys()].sort()
    const raws = []
    for (const set of g.nv.values()) for (const v of set) if (!raws.includes(v)) raws.push(v)
    out.push({
      entity_id: g.entity_id, field_code: g.field_code, n: nvals.length,
      nvals, values: raws.join(','), signature: conflictSignature(g.entity_id, g.field_code, nvals)
    })
  }
  out.sort((a, b) => b.n - a.n || (a.entity_id < b.entity_id ? -1 : 1))
  return limit > 0 ? out.slice(0, limit) : out
}

function conflictCount(db) {
  const ig = ignoredSignatures(db, 'field')
  return fieldConflictRows(db).filter(r => !ig.has(r.signature)).length
}

/**
 * 疑似「一个名字挂了两个人」的实体。
 *
 * 场景：教师没有工号，唯一键只能是姓名。若两个同名的人各来自一份表，
 * 导入时会被并成一个实体，于是 birth_date / title / degree / phone 这些
 * 「身份性字段」出现多来源打架 —— 这跟「同一字段两种写法」是两件事，
 * 只能靠人工判断，所以这里只负责找出来，不自动拆。
 */
const IDENTITY_FIELDS = ['birth_date', 'title', 'degree', 'position', 'discipline', 'id_number', 'email']

function dupNameGroups(db, opts = {}) {
  const ig = opts.includeIgnored ? new Set() : ignoredSignatures(db, 'dup')
  const byEntity = new Map()
  for (const g of valueSets(db, IDENTITY_FIELDS)) {
    if (g.nv.size < 2) continue
    const b = byEntity.get(g.entity_id) || { fields: [] }
    b.fields.push({ field: g.field_code, values: [...g.nv.keys()].sort() })
    byEntity.set(g.entity_id, b)
  }
  const out = []
  for (const [id, b] of byEntity) {
    const e = dbx.get(db, 'entities', id)
    if (!e) continue
    // 同名实体个数：>1 说明库里已经有重名；=1 就是「一个实体里塞了两个人」
    const sameName = dbx.one(db, 'SELECT count(*) c FROM entities WHERE type=? AND display_name=?',
      e.type, e.display_name).c
    const group = {
      entity_id: id, name: e.display_name, biz_key: e.biz_key, type: e.type,
      college: e.college || '', same_name_count: sameName,
      fields: b.fields,
      // 学生有学号这种硬唯一键，同一个学号下出现两套值更可能是源表笔误；
      // 教师没有工号、唯一键就是姓名，同名极可能就是两个人。提示语必须区分。
      hint: sameName > 1
        ? `库里已有 ${sameName} 个同名实体`
        : (e.type === 'teacher'
          ? '教师没有工号，唯一键就是姓名 —— 同名极可能是两个人，建议拆开加后缀'
          : '同一学号下出现两套值：先确认是笔误还是两个人（学生有学号，通常不会合并）')
    }
    group.signature = dupSignatureOf(group)
    if (ig.has(group.signature)) continue
    out.push(group)
  }
  return out.sort((a, b) => b.fields.length - a.fields.length)
}

/**
 * 既有视图 spec 里若引用了已下线字段（disabled），自动从 columns 与 filters 中去掉。
 * 幂等：只在真的有引用时才写库；用户改过的其他口径不动。
 */
function patchViewSpecs(db) {
  const disabled = new Set(dbx.all(db, 'SELECT code FROM field_defs WHERE enabled=0').map(r => r.code))
  if (!disabled.size) return 0
  let n = 0
  for (const v of dbx.all(db, 'SELECT id, spec_json FROM views')) {
    let spec
    try { spec = JSON.parse(v.spec_json || '{}') } catch { continue }
    const before = JSON.stringify(spec)
    if (Array.isArray(spec.columns)) spec.columns = spec.columns.filter(c => !disabled.has(c))
    if (spec.filters && JSON.stringify(spec.filters).match(new RegExp([...disabled].join('|')))) {
      spec.filters = stripDisabledFilter(spec.filters, disabled)
    }
    if (JSON.stringify(spec) !== before) {
      db.prepare('UPDATE views SET spec_json=? WHERE id=?').run(JSON.stringify(spec), v.id)
      n++
    }
  }
  return n
}

function stripDisabledFilter(node, disabled) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(x => stripDisabledFilter(x, disabled)).filter(Boolean)
  if (node.all || node.any) {
    const kids = (node.all || node.any).map(x => stripDisabledFilter(x, disabled)).filter(Boolean)
    if (!kids.length) return null
    return node.all ? { all: kids } : { any: kids }
  }
  return disabled.has(String(node.field || '')) ? null : node
}

function overview(db) {
  const byType = {}
  for (const r of dbx.all(db, 'SELECT type, count(*) c FROM entities GROUP BY type')) byType[r.type] = r.c
  const cnt = t => dbx.one(db, `SELECT count(*) c FROM ${t}`).c
  return {
    entities_total: Object.values(byType).reduce((a, b) => a + Number(b), 0),
    by_type: byType,
    pending_match: dbx.one(db, "SELECT count(*) c FROM entities WHERE match_state='pending'").c,
    field_sources: cnt('field_sources'), entity_contacts: cnt('entity_contacts'),
    entity_candidates: cnt('entity_candidates'), credentials: cnt('credentials'),
    import_batches: cnt('import_batches'), mapping_templates: cnt('mapping_templates'),
    views: cnt('views'), field_defs: cnt('field_defs'),
    conflicts: conflictCount(db),
    dup_groups: dupNameGroups(db).length
  }
}

/**
 * 精确计数：type + match_state + 多层 filters（AND）一次算完。
 * 总览卡片与自建卡片共用，口径只有这一处。
 */
function countEntities(db, entityType, opts = {}) {
  const where = ['1=1'], params = []
  const et = String(entityType || 'student')
  if (entityType) { where.push('type=?'); params.push(et) }
  if (opts.match_state) { where.push('match_state=?'); params.push(String(opts.match_state)) }
  if (opts.filters) {
    const f = compileFilters(db, et, opts.filters)
    if (f.where) { where.push(f.where); params.push(...f.params) }
  }
  return dbx.one(db, `SELECT count(*) c FROM entities WHERE ${where.join(' AND ')}`, ...params).c
}

/**
 * 某个字段「现在真的有哪几个值、各多少人」—— 新建总览卡时用来做值下拉，
 * 不用用户自己猜值怎么拼写（学院写「电气」还是「电气信息工程学院」）。
 */
function fieldValues(db, entityType, code, limit = 200) {
  const et = String(entityType || 'student')
  const c = String(code || '')
  const expr = fieldExpr(db, et, c)
  const rows = dbx.all(db, `SELECT COALESCE(NULLIF(${expr}, ''), '') AS v, count(*) c
    FROM entities WHERE type=? GROUP BY v ORDER BY c DESC, v LIMIT ?`, et, limit)
  const labels = new Map(dictItems(db, et, c).map(i => [i.code, i.label]))
  return rows.filter(r => String(r.v) !== '').map(r => ({
    value: String(r.v), label: labels.get(String(r.v)) || String(r.v), count: Number(r.c)
  }))
}

function listStatCards(db) {
  try { return dbx.all(db, 'SELECT * FROM stat_cards WHERE enabled=1 ORDER BY sort_order, created_at') } catch { return [] }
}

/**
 * 总览卡片 = config/stats-cards.json（内置）+ stat_cards 表（用户自建）。
 *
 * 这里的定位是「**一个精确数值**」：一行一卡、同样大小、可点进去看名单。
 * 「按XX分组、再按状态拆列」那种多维表属于「一键查询与统计」，不放到总览，
 * 否则总览会被一两张宽表带歪（M5b 之前的抱怨就是这个）。
 *
 * metric: entities_total / by_type / count / status_count / filter_count / conflicts
 *   status_count = count + status 快捷写法（在学 / 休学 / 未报到 / 退学 各一张卡）
 *   filter_count = 只按 filters 数（自建卡片走这条）
 * pivot / pivot_split 保留兼容，但内置配置已不再使用。
 */
function statsCards(db, app) {
  const fs = require('fs')
  const path = require('path')
  let conf = { cards: [] }
  try {
    conf = JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'workbench', 'config', 'stats-cards.json'), 'utf8'))
  } catch { /* 配置缺失时只显示自建卡片，不影响页面 */ }
  const ov = overview(db)
  const built = (conf.cards || []).map(c => {
    let value = 0, rows = []
    let drill = null
    if (c.metric === 'entities_total') value = ov.entities_total
    else if (c.metric === 'by_type') {
      value = (ov.by_type || {})[c.entity_type] || 0
      drill = { entity_type: c.entity_type }
    } else if (c.metric === 'conflicts') value = ov.conflicts
    else if (c.metric === 'count' || c.metric === 'filter_count') {
      value = countEntities(db, c.entity_type, { match_state: c.match_state, filters: c.filters })
      drill = { entity_type: c.entity_type || 'student', match_state: c.match_state || '', filters: c.filters || null }
    } else if (c.metric === 'status_count') {
      const filters = c.filters || { field: 'status', op: 'eq', value: String(c.status || '') }
      value = countEntities(db, c.entity_type, { match_state: c.match_state, filters })
      drill = { entity_type: c.entity_type || 'student', filters }
    } else if (c.metric === 'pivot') {
      const et = c.entity_type || 'student'
      const expr = fieldExpr(db, et, c.group_by || 'grade_band')
      const labelExpr = `COALESCE(NULLIF(${expr}, ''), '（未填）')`
      rows = dbx.all(db, `SELECT ${labelExpr} label, count(*) value FROM entities WHERE type=? GROUP BY ${labelExpr} ORDER BY value DESC`, et)
      value = rows.reduce((n, r) => n + Number(r.value), 0)
    } else if (c.metric === 'pivot_split') {
      const et = c.entity_type || 'student'
      const gExpr = fieldExpr(db, et, c.group_by || 'grade_band')
      const gLabel = `COALESCE(NULLIF(${gExpr}, ''), '（未填）')`
      const splitCode = String(c.split_by || 'status')
      const sExpr = fieldExpr(db, et, splitCode)
      const raw = dbx.all(db, `SELECT ${gLabel} label,
          COALESCE(NULLIF(${sExpr}, ''), '__unknown__') k, count(*) c
        FROM entities WHERE type=? GROUP BY label, k`, et)
      const acc = new Map()
      for (const r of raw) {
        const a = acc.get(r.label) || { label: r.label, total: 0, cells: {} }
        a.cells[r.k] = Number(r.c)
        a.total += Number(r.c)
        acc.set(r.label, a)
      }
      rows = [...acc.values()].sort((a, b) => b.total - a.total || (a.label < b.label ? -1 : 1))
      value = rows.reduce((n, r) => n + r.total, 0)
      const items = dictItems(db, et, splitCode)
      const cols = items.filter(i => rows.some(r => r.cells[i.code]))
      if (rows.some(r => r.cells.__unknown__)) cols.push({ code: '__unknown__', label: '未填' })
      return {
        key: c.key, label: c.label, hint: c.hint || '', metric: c.metric,
        value, rows, sub: '', tone: c.tone || '', group_by: c.group_by || 'grade_band',
        split: { code: splitCode, items: cols.length ? cols : [{ code: '__unknown__', label: '未填' }] }
      }
    }
    return {
      key: c.key, label: c.label, hint: c.hint || '', metric: c.metric,
      value, rows, tone: c.tone || '', drill,
      sub: rows.length ? rows.map(r => `${r.label} ${r.value}`).join(' · ') : ''
    }
  })

  const custom = listStatCards(db).map(r => {
    const filters = jparse(r.filters_json, {})
    return {
      key: r.id, id: r.id, label: r.label, hint: r.hint || '', metric: 'filter_count',
      value: countEntities(db, r.entity_type, { filters }), rows: [], sub: '',
      tone: r.tone || '', custom: true,
      drill: { entity_type: r.entity_type || 'student', filters }
    }
  })
  return built.concat(custom)
}

/**
 * 某个字段的枚举字典（按 sort_order）。status 没有 enum_dict 时按实体类型兜底，
 * 避免教师的「在职/离职」被套成学生的「在读」。
 */
function dictItems(db, entityType, code) {
  let kind = ''
  const d = dbx.one(db, 'SELECT enum_dict FROM field_defs WHERE entity_type=? AND code=?', entityType, code)
  kind = (d && d.enum_dict) || ''
  if (!kind && code === 'status') {
    kind = entityType === 'teacher' ? 'teacher_status'
      : (entityType === 'account' ? '' : 'student_status')
  }
  if (!kind) return []
  return dbx.all(db, 'SELECT code, label FROM dicts WHERE kind=? AND enabled=1 ORDER BY sort_order, code', kind)
    .map(r => ({ code: r.code, label: r.label }))
}

module.exports = {
  MULTI_FILTER, IDENTITY_FIELDS, fieldOptions, fieldExpr, compileFilters, listEntities, runView,
  seedViews, patchViewSpecs, listViews, overview, statsCards, conflictCount, dupNameGroups,
  pager, searchTerms, NORM, BASE_COLS, VIEW_SEED, dataGaps, collectFields, fieldFillCounts,
  fieldConflictRows, conflictSignature, dupSignatureOf, valueSets, ignoredSignatures, dictItems,
  countEntities, fieldValues, listStatCards
}
