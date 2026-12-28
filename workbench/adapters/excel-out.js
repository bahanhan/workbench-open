#!/usr/bin/env node
'use strict'
/**
 * excel-out.js — 出向 Excel 镜像（D7；M4c 扩到全部实体类型）
 *
 * 只写工作台自己固定的 workbench/mirror/实体总表.xlsx：
 *   · 永不写 inbox/ 原表，永不写其他部门的表
 *   · 重生成前把旧镜像存一份带时间戳副本到 mirror/history/
 *   · 每个实体类型一个 sheet（学生 / 教师 / 联合培养 / 账号），列＝该类型全部启用字段
 *   · 另附「字段来源」sheet，保留每个值的来源文件/单元格/时间，供回改核查
 *
 * 全类型镜像的意义：用户可以直接改这张 Excel，再让工作台按 diff 回写 —— 相当于
 * 把 Excel 当成工作台的另一个编辑界面，而不是单向导出。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const dbx = require('../core/db')
const query = require('../core/query')
const xlsx = require('./xlsx')

function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
function jparse(s, d) { try { return JSON.parse(s || '') } catch { return d } }

/** 镜像覆盖的实体类型：顺序即 sheet 顺序 */
const MIRROR_TYPES = [
  { type: 'student', sheet: '学生', key_label: '学号' },
  { type: 'teacher', sheet: '教师', key_label: '姓名/工号' },
  { type: 'joint', sheet: '联合培养', key_label: '唯一键' },
  { type: 'account', sheet: '账号', key_label: '系统/名称' }
]
const BASE_CODES = ['biz_key', 'display_name', 'college', 'status', 'match_state']
const BASE_LABELS = { biz_key: '唯一键', display_name: '姓名/名称', college: '学院', status: '状态', match_state: '匹配状态' }

function mirrorPath(app) {
  return path.join(app.projectRoot, 'workbench', 'mirror', '实体总表.xlsx')
}

/** 旧文件名（M3 时期的「学生状态总表.xlsx」），只用于迁移时提示，不再写入 */
function legacyMirrorPath(app) {
  return path.join(app.projectRoot, 'workbench', 'mirror', '学生状态总表.xlsx')
}

/**
 * 某个实体类型的镜像表：{ type, sheet, cols:[{code,label}], rows:[[v,...]] }
 * 列＝基础列 + 该类型全部启用字段（不再只取默认显示列，镜像要「所有信息」）
 */
function mirrorRowsByType(db, type) {
  const defs = query.fieldOptions(db, type)
  const statusLabels = {}
  try {
    for (const r of dbx.all(db, "SELECT code,label FROM dicts WHERE enabled=1 AND kind IN ('student_status','teacher_status')")) {
      if (r.code && r.label) statusLabels[r.code] = r.label
    }
  } catch { /* 老库没有 dicts 时保留原始码值 */ }
  const isAccount = type === 'account'
  const baseCols = BASE_CODES
    .filter(c => !(isAccount && (c === 'college' || c === 'match_state')))
    .map(c => ({ code: c, label: BASE_LABELS[c] }))
  const cols = [...baseCols, ...defs.filter(d => !BASE_CODES.includes(d.code))
    .map(d => ({ code: d.code, label: d.label }))]
  const rows = [cols.map(c => c.label)]
  for (const e of dbx.all(db, 'SELECT * FROM entities WHERE type=? ORDER BY biz_key, display_name', type)) {
    const d = jparse(e.data, {})
    rows.push(cols.map(c => {
      const v = BASE_CODES.includes(c.code) ? (e[c.code] || '') : (d[c.code] || '')
      // 状态列输出中文标签（在学/休学/未报到/退学），和界面一致；
      // 回改核查会把中文标签再归一成码值，不会把「退学」写进 status。
      if (c.code === 'status' && statusLabels[v]) return String(statusLabels[v])
      return String(v === undefined || v === null ? '' : v)
    }))
  }
  return { type, cols, rows }
}

/** 兼容旧调用：学生一张表 */
function mirrorRows(db) {
  const m = mirrorRowsByType(db, 'student')
  return { cols: m.cols, rows: m.rows }
}

function sourceRows(db) {
  const rows = [['类型', '唯一键', '姓名', '字段', '值', '来源文件', '来源单元格', '导入时间', '人工锁定']]
  const list = dbx.all(db, `SELECT fs.*, e.biz_key, e.display_name, e.type FROM field_sources fs
    LEFT JOIN entities e ON e.id=fs.entity_id ORDER BY fs.imported_at DESC, fs.id DESC LIMIT 3000`)
  for (const r of list) {
    rows.push([r.type || '', r.biz_key || '', r.display_name || '', r.field_code, r.value,
      r.source_file, r.source_cell, r.imported_at, r.locked_by_user ? '是' : '否'])
  }
  return rows
}

/** 生成/重生成镜像；返回 { path, sha256, rows, sheets, history } */
function generateMirror(app, db, { backup = true } = {}) {
  const file = mirrorPath(app)
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  let history = ''
  if (backup && fs.existsSync(file)) {
    const ts = dbx.now().replace(/[:.]/g, '-')
    history = path.join(dir, 'history', `${ts}-实体总表.xlsx`)
    fs.mkdirSync(path.dirname(history), { recursive: true })
    fs.copyFileSync(file, history)
  }
  const parts = MIRROR_TYPES.map(t => mirrorRowsByType(db, t.type))
  const sheets = [
    ...parts.map(p => ({ name: t4(p.type), rows: p.rows })),
    { name: '字段来源', rows: sourceRows(db) },
    { name: '说明', rows: [
      ['工作台实体总表（镜像）'],
      ['生成时间', dbx.now()],
      ...parts.map(p => [`${t4(p.type)} 条数`, String(p.rows.length - 1)]),
      ['字段定义', 'workbench/config/field_defs.seed.json（新增信息段自动成为本表列）'],
      ['红线', '本文件由工作台生成；inbox/ 原表只读、永不覆盖'],
      ['回改核查', '手工改本表后调用 /api/mirror/check 出 diff，再由人工逐项勾选 reconcile 才写回工作台'],
      ['注意', '唯一键列不要改；新增行视为「工作台还没有这个人」，需人工确认后才可能入库'],
      ['字段来源', '见「字段来源」sheet：每个值记来源文件与单元格']
    ] }
  ]
  xlsx.writeMirror(file, sheets)
  const hash = sha(file)
  const at = dbx.now()
  db.prepare(`INSERT INTO sync_state (id,kind,last_sync_at,last_hash,last_report_path,state)
    VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      last_sync_at=excluded.last_sync_at, last_hash=excluded.last_hash, state=excluded.state`)
    .run('sync-excel-mirror', 'excel_mirror', at, hash, '', 'fresh')
  return {
    path: path.relative(app.projectRoot, file).replace(/\\/g, '/'),
    sha256: hash,
    rows: parts.reduce((n, p) => n + p.rows.length - 1, 0),
    by_type: Object.fromEntries(parts.map(p => [p.type, p.rows.length - 1])),
    sheets: parts.map(p => t4(p.type)),
    columns: parts[0].cols.map(c => c.label),
    history: history ? path.relative(app.projectRoot, history).replace(/\\/g, '/') : '',
    generated_at: at
  }
}

function t4(type) {
  const t = MIRROR_TYPES.find(x => x.type === type)
  return t ? t.sheet : type
}

module.exports = {
  MIRROR_TYPES, mirrorPath, legacyMirrorPath, mirrorRows, mirrorRowsByType,
  sourceRows, generateMirror, sha
}
