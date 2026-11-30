#!/usr/bin/env node
'use strict'
/**
 * excel-in.js — M3 初始数据导入适配器（配置驱动，只读源表）
 *
 * 冻结规则（04 / D8 / D9 / D10 / D11）：
 *   · 只认 workbench/inbox/ 下用户已整理好的 .xlsx；不做 .xls 转换、不做全盘扫描
 *   · inbox 内文件只读：不删、不改、不移动；每次预览/应用都记录文件 sha256
 *   · 学号为唯一键；无学号用「姓名→学号」或「考生编号→学号」字典匹配
 *   · 唯一匹配才关联；多义 / 无匹配一律进待匹配区（match_state=pending），AI 不裁决
 *   · 字段冲突只出清单、不静默覆盖：已有值保留，新值仍写 field_sources 留痕
 *   · preview 不写主库；只有 apply 才落库，且整批可 rollback
 *   · 所有映射规则在 config/import-rules.json，新增源表＝加一行，不改代码
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const dbx = require('../core/db')
const events = require('../core/events')
const xlsx = require('./xlsx')

const SKIP_NAME = /合计|小计|签字|经办人|汇总表|填表|说明|备注：|以下空白|总计|第\s*页/
const SPECIAL = new Set(['_key', '_name', '_college', '_status', '_system', '_url',
  '_username', '_secret', '_note', '_value', '_type'])

// 归一化值：原始值继续按原样保存，这里只是「判定是否冲突」用的等价写法
let CAL = null
function calCfg(app) {
  if (CAL) return CAL
  try {
    CAL = JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'workbench', 'config', 'calibrate.json'), 'utf8'))
  } catch { CAL = {} }
  return CAL
}
function majorKey(v) {
  let s = String(v || '').trim()
  s = s.replace(/^[^—\-－]{2,14}?学院\s*[—\-－]\s*/, '')
  s = s.replace(/[（(][^）)]*[）)]/g, '')
  return s.replace(/[\s\u3000]+/g, '')
}
function normValue(code, value, app) {
  const v = value === undefined || value === null ? '' : String(value)
  if (code === 'major') return majorKey(v)
  const ed = (app && calCfg(app).enroll_date) || null
  if (code === 'enroll_date' && ed && (ed.from_values || []).includes(v)) return ed.to
  return v
}

function rules(app) {
  return JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'workbench', 'config', 'import-rules.json'), 'utf8'))
}
function inboxDir(app) {
  return path.join(app.projectRoot, 'workbench', 'inbox')
}
function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}
function rel(app, file) {
  return path.relative(app.projectRoot, file).replace(/\\/g, '/')
}
function colName(i) {
  let s = ''
  i = Number(i) + 1
  while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26) }
  return s
}
function jparse(s, d) { try { return JSON.parse(s || '') } catch { return d } }
function normKey(s) { return String(s || '').replace(/[\s\u3000-]/g, '').trim() }

/** 递归列出 inbox 下所有 .xlsx（只读；~$ 临时文件与 .xls 一律不算） */
function scanInbox(app) {
  const root = inboxDir(app)
  const out = []
  function walk(dir) {
    if (!fs.existsSync(dir)) return
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.xlsx$/i.test(e.name) && !e.name.startsWith('~$')) {
        out.push({ rel: path.relative(root, p).replace(/\\/g, '/'), abs: p, size: fs.statSync(p).size, sha256: sha(p) })
      }
    }
  }
  walk(root)
  return out.sort((a, b) => a.rel.localeCompare(b.rel, 'zh-CN'))
}

/** 解析一条规则 → { source, records, warnings }；纯计算，不写库 */
function parseRule(app, rule, cfg, fileIndex) {
  const f = fileIndex.get(rule.file)
  const src = {
    rule_id: rule.id, file: rule.file, sheet: rule.sheet, enabled: rule.enabled !== false,
    entity_type: rule.entity_type, produces: rule.produces || 'entities',
    priority: rule.priority || 0, note: rule.note || '',
    exists: !!f, sheet_found: false, header_row: rule.header_row || 1,
    headers: [], matched_columns: [], missing_columns: [], row_count: 0,
    file_sha256: f ? f.sha256 : '', header_fingerprint: '', sample: []
  }
  if (!src.exists || !src.enabled) return { source: src, records: [], warnings: [`规则 ${rule.id} 源表不存在或已停用`] }
  const sheets = xlsx.readSheets(f.abs)
  const sheet = sheets.find(s => s.name === rule.sheet)
  if (!sheet) return { source: src, records: [], warnings: [`规则 ${rule.id} 找不到工作表「${rule.sheet}」`] }
  src.sheet_found = true
  const h = xlsx.locateHeader(sheet.rows, rule.columns, rule.header_row)
  src.header_row = h.rowIndex + 1
  src.headers = (sheet.rows[h.rowIndex] || []).map(String)
  src.matched_columns = Object.keys(h.colIdx || {})
  src.missing_columns = h.missing || []
  src.header_fingerprint = xlsx.headerFingerprint(src.headers)
  const warnings = []
  if ((h.missing || []).length) warnings.push(`规则 ${rule.id} 未识别列：${h.missing.join('、')}`)

  const records = []
  const colIdx = h.colIdx || {}
  const deriveRules = cfg.derive_rules || []
  for (let ri = h.rowIndex + 1; ri < sheet.rows.length; ri++) {
    const row = sheet.rows[ri] || []
    const get = key => xlsx.cell(row, colIdx[key])
    const keyVal = get(Object.keys(rule.columns).find(k => rule.columns[k] === '_key'))
    const nameVal = get(Object.keys(rule.columns).find(k => rule.columns[k] === '_name'))
    // 账号密码表 / 候选表没有「姓名」「学号」列，用「任一映射列有值」判定有效数据行
    const anyVal = Object.values(colIdx).some(i => xlsx.cell(row, i))
    if (!keyVal && !nameVal && !anyVal) continue
    if (SKIP_NAME.test(keyVal) || SKIP_NAME.test(nameVal)) continue

    const rec = {
      rule_id: rule.id, source_file: rule.file, source_sheet: rule.sheet,
      source_row: ri + 1, entity_type: rule.entity_type, produces: src.produces,
      priority: src.priority, key: normKey(keyVal), display_name: nameVal,
      college: '', status: '', status_cell: '', fields: {}, contacts: [], credential: null, candidate: null
    }
    for (const [col, target] of Object.entries(rule.columns)) {
      const v = get(col)
      if (!v) continue
      const cellRef = `${colName(colIdx[col])}${ri + 1}`
      if (target === '_key') { rec.key = normKey(v); continue }
      if (target === '_name') { rec.display_name = v; continue }
      if (target === '_college') { rec.college = v; continue }
      if (target === '_status') { rec.status = v; rec.status_cell = cellRef; continue }
      if (target.startsWith('_contact:')) { rec.contacts.push({ kind: target.slice(9), value: v, cell: cellRef }); continue }
      if (target === '_system') { rec.credential = rec.credential || {}; rec.credential.system_name = v; continue }
      if (target === '_url') { rec.credential = rec.credential || {}; rec.credential.url = v; continue }
      if (target === '_username') { rec.credential = rec.credential || {}; rec.credential.username = v; continue }
      if (target === '_secret') { rec.credential = rec.credential || {}; rec.credential.secret = v; continue }
      if (target === '_note') { rec.credential = rec.credential || {}; rec.credential.note = v; rec.fields.note = { value: v, cell: cellRef }; continue }
      if (target === '_value') { rec.candidate = rec.candidate || {}; rec.candidate.value = v; continue }
      if (target === '_type') { rec.candidate = rec.candidate || {}; rec.candidate.type = v; continue }
      // 多来源表各自写 source_file 会在每个实体上产生必然冲突；
      // 真实来源由 field_sources 逐字段留痕，这里不作为实体单值字段。
      if (target === 'source_file') continue
      rec.fields[target] = { value: v, cell: cellRef }
    }
    // 规则内声明的多类型联系方式
    if (rule.contacts) {
      for (const [col, kind] of Object.entries(rule.contacts)) {
        const v = get(col)
        if (v && !rec.contacts.some(c => c.kind === kind && c.value === v)) {
          rec.contacts.push({ kind, value: v, cell: `${colName(colIdx[col])}${ri + 1}` })
        }
      }
    }
    // 固定字段（数据行，来源单元格留空表示规则推导）
    for (const [code, value] of Object.entries(rule.fixed || {})) {
      if (code === 'source_file') continue
      rec.fields[code] = { value: String(value), cell: '' }
    }
    // 值归一化（配置驱动；只做格式清洗，不裁定冲突）
    for (const n of (cfg.normalize_rules || [])) {
      const f = rec.fields[n.field]
      if (!f) continue
      let v = String(f.value)
      if (n.map && n.map[v] !== undefined) v = n.map[v]
      else if (n.type === 'date_digits') {
        const m = v.match(/(19|20)\d{2}\D?\d{1,2}\D?\d{1,2}/)
        if (m) v = m[0].replace(/\D/g, '')
      } else if (n.type === 'digits') v = v.replace(/\D/g, '')
      f.value = v
    }
    // 通用派生规则（配置驱动，不写死）
    for (const d of deriveRules) {
      const fv = rec.fields[d.when_field] ? rec.fields[d.when_field].value : ''
      if (fv && String(fv).includes(d.contains)) {
        for (const [code, value] of Object.entries(d.set || {})) {
          if (code === 'status') { rec.status = value; rec.status_cell = `derive:${d.when_field}` }
          else rec.fields[code] = { value: String(value), cell: `derive:${d.when_field}` }
        }
      }
    }
    // 行有效性：实体必须有键或姓名；凭证必须有系统名或账号；候选必须有值
    if (src.produces === 'credentials' && !(rec.credential && (rec.credential.system_name || rec.credential.username))) continue
    if (src.produces === 'candidates' && !(rec.candidate && rec.candidate.value)) continue
    if (src.produces === 'entities' && !rec.key && !rec.display_name) continue
    records.push(rec)
  }
  src.row_count = records.length
  src.sample = records.slice(0, 3).map(r => ({
    key: r.key, name: r.display_name, college: r.college,
    fields: Object.fromEntries(Object.entries(r.fields).slice(0, 6).map(([k, v]) => [k, v.value]))
  }))
  return { source: src, records, warnings }
}

/**
 * 计算完整导入计划（不写库）：
 * 按 priority 顺序模拟合并 → 学号字典 → 唯一/多义/无匹配 → 冲突清单。
 */
function plan(app, db) {
  const cfg = rules(app)
  const files = scanInbox(app)
  const fileIndex = new Map(files.map(f => [f.rel, f]))
  const sources = [], records = [], warnings = []
  for (const rule of (cfg.rules || []).filter(r => r.enabled !== false)) {
    const r = parseRule(app, rule, cfg, fileIndex)
    sources.push(r.source)
    records.push(...r.records)
    warnings.push(...r.warnings)
  }
  records.sort((a, b) => a.priority - b.priority || a.source_file.localeCompare(b.source_file) || a.source_row - b.source_row)

  // 现有实体 → 内存镜像 + 三个匹配索引
  const existing = dbx.all(db, 'SELECT * FROM entities')
  const store = new Map()
  const nameIndex = new Map(), examIndex = new Map(), idIndex = new Map()
  const addIdx = (map, k, v) => { if (!k) return; if (!map.has(k)) map.set(k, []); if (!map.get(k).includes(v)) map.get(k).push(v) }
  for (const e of existing) {
    const d = jparse(e.data, {})
    if (e.biz_key) store.set(`${e.type}|${e.biz_key}`, { ...e, data: d })
    if (e.type === 'student') {
      addIdx(nameIndex, normKey(e.display_name), e.biz_key || e.id)
      addIdx(examIndex, normKey(d.exam_no), e.biz_key)
      addIdx(idIndex, normKey(d.id_number), e.biz_key)
    }
  }

  const pending = [], conflicts = []
  const ruleById = new Map((cfg.rules || []).map(r => [r.id, r]))
  let keyed = 0, unique = 0, ambiguous = 0, unmatched = 0

  for (let ri = 0; ri < records.length; ri++) {
    const rec = records[ri]
    const rule = ruleById.get(rec.rule_id) || {}
    rec.resolved_key = rec.key
    rec.match_state = 'confirmed'
    rec.match_basis = rec.key ? 'key' : ''
    rec.candidates = []

    // 账号 / 候选不进实体表，也不参与学号匹配
    if (rec.produces === 'credentials' || rec.produces === 'candidates') {
      rec.skip_entity = true
      continue
    }
    // 教师 / 联系人 / 学院没有学号：按 01 的定义用姓名规范键作为唯一键
    if (!rec.key && rec.entity_type !== 'student' && rec.display_name && !rule.match_by) {
      rec.key = normKey(rec.display_name)
      rec.resolved_key = rec.key
      rec.match_basis = 'name_key'
    }

    if (!rec.key && rule.match_by === 'exam_no') {
      const ev = normKey(rec.fields.exam_no ? rec.fields.exam_no.value : '')
      const hits = (examIndex.get(ev) || []).filter(Boolean)
      if (hits.length === 1) { rec.resolved_key = hits[0]; rec.match_basis = 'exam_no'; unique++ }
      else if (hits.length > 1) { rec.candidates = hits; ambiguous++; rec.match_state = 'pending'; rec.pending_reason = '考生编号多义' }
      else { unmatched++; rec.match_state = 'pending'; rec.pending_reason = '考生编号无匹配' }
    } else if (!rec.key && rule.match_by === 'name') {
      const hits = (nameIndex.get(normKey(rec.display_name)) || []).filter(Boolean)
      if (hits.length === 1) { rec.resolved_key = hits[0]; rec.match_basis = 'name'; unique++ }
      else if (hits.length > 1) { rec.candidates = hits; ambiguous++; rec.match_state = 'pending'; rec.pending_reason = '同名多义' }
      else { unmatched++; rec.match_state = 'pending'; rec.pending_reason = '姓名无匹配' }
    } else if (rec.key) keyed++

    if (rec.match_state === 'pending') {
      rec.pending_key = ''
      pending.push({
        rule_id: rec.rule_id, name: rec.display_name, key: rec.key,
        reason: rec.pending_reason, candidates: rec.candidates,
        source_file: rec.source_file, row: rec.source_row
      })
      // 待匹配占位也参与后续索引（用自身占位 id，不占用学号）
      const ph = `pending:${ri}`
      addIdx(nameIndex, normKey(rec.display_name), ph)
      continue
    }

    const mapKey = `${rec.entity_type}|${rec.resolved_key}`
    if (!rec.resolved_key) {
      rec.pending_key = ''
      rec.match_state = 'pending'
      rec.pending_reason = '无唯一键'
      unmatched++
      pending.push({ rule_id: rec.rule_id, name: rec.display_name, key: '', reason: rec.pending_reason, candidates: [], source_file: rec.source_file, row: rec.source_row })
      continue
    }
    const cur = store.get(mapKey)
    const curData = cur ? cur.data : {}
    const newData = {}
    for (const [code, fv] of Object.entries(rec.fields)) {
      const old = curData[code] === undefined || curData[code] === null ? '' : String(curData[code])
      const nv = String(fv.value)
      if (old && nv && old !== nv) {
        conflicts.push({
          entity: `${rec.entity_type}|${rec.resolved_key}`, name: rec.display_name,
          field: code, old_value: old, new_value: nv,
          old_source: cur ? (cur.source_batch || '已有数据') : '', new_source: rec.source_file,
          cell: fv.cell, suggestion: '保留现有'
        })
      } else if (!old && nv) newData[code] = nv
    }
    const merged = { ...curData, ...newData }
    store.set(mapKey, {
      id: cur ? cur.id : '', type: rec.entity_type, biz_key: rec.resolved_key,
      display_name: rec.display_name || (cur ? cur.display_name : ''),
      college: rec.college || (cur ? cur.college : ''),
      status: rec.status || (cur ? cur.status : 'in_school'),
      data: merged, match_state: cur ? cur.match_state : 'confirmed'
    })
    if (rec.entity_type === 'student') {
      addIdx(nameIndex, normKey(rec.display_name), rec.resolved_key)
      addIdx(examIndex, normKey(merged.exam_no), rec.resolved_key)
      addIdx(idIndex, normKey(merged.id_number), rec.resolved_key)
    }
    rec.merged_fields = newData
  }

  return {
    cfg, files, sources, warnings, records, pending, conflicts,
    summary: {
      files: files.length, rules: sources.length,
      sources_ok: sources.filter(s => s.exists && s.sheet_found).length,
      records: records.length, keyed, unique, ambiguous, unmatched,
      pending: pending.length, conflicts: conflicts.length,
      skipped: (cfg.skipped || []).length
    }
  }
}

/** 预览报告：纯计算，不写主库（04 第 2 步） */
function preview(app, db, { include_records = false } = {}) {
  const p = plan(app, db)
  const out = {
    ok: true, generated_at: dbx.now(), mode: 'preview',
    inbox_dir: rel(app, inboxDir(app)),
    sources: p.sources.map(s => ({ ...s })),
    summary: p.summary,
    match: { unique: p.summary.unique, ambiguous: p.summary.ambiguous, unmatched: p.summary.unmatched },
    pending: p.pending.slice(0, 200),
    conflicts: p.conflicts.slice(0, 200),
    skipped: p.cfg.skipped || [],
    warnings: p.warnings,
    inbox_files: p.files.map(f => ({ rel: f.rel, size: f.size, sha256: f.sha256 })),
    note: 'preview 不写主库、不改 inbox 任何文件。apply 才落库；歧义一律进待匹配区由用户裁决。'
  }
  if (include_records) out.records = p.records
  return out
}

function insertRow(db, table, obj) { return dbx.insert(db, table, obj) }

/**
 * 应用批次（server 单写者调用）。默认不写：调用方必须显式 apply=true。
 * 事务内完成；快照写本地文件供 rollback；所有写留 events。
 */
function apply(app, db, { actor = 'user', dry_run = true } = {}) {
  const p = plan(app, db)
  if (dry_run) return { ok: true, dry_run: true, preview: preview(app, db).summary }
  const runId = dbx.newId('imp')
  const started = dbx.now()
  const snap = {
    run_id: runId, at: started, actor,
    inbox_files: p.files.map(f => ({ rel: f.rel, sha256: f.sha256 })),
    batch_ids: [], entities_before: {}, entities_created: [],
    field_sources_created: [], contacts_created: [], credentials_created: [],
    candidates_created: [], mapping_created: [], events_created: [], views_created: []
  }
  const result = dbx.tx(db, () => {
    // 1. 每个源表一条 import_batches 审计
    const batchByRule = new Map()
    for (const s of p.sources) {
      const b = {
        id: dbx.newId('ib'), file_name: path.basename(s.file), file_path: s.file,
        file_sha256: s.file_sha256, header_fingerprint: s.header_fingerprint,
        mapping_template_id: '', row_count: s.row_count, matched_count: 0,
        pending_count: 0, conflict_count: 0, state: 'applied', operator: runId,
        started_at: started, finished_at: dbx.now(),
        report_path: 'workbench/docs/初始导入报告.md'
      }
      batchByRule.set(s.rule_id, b)
      snap.batch_ids.push(b.id)
      insertRow(db, 'import_batches', b)
    }
    // 2. 表头指纹 → mapping_templates（复用 + hit_count）
    for (const s of p.sources) {
      if (!s.header_fingerprint || !s.sheet_found) continue
      const rule = (p.cfg.rules || []).find(r => r.id === s.rule_id)
      const mt = {
        id: `mt-${s.header_fingerprint.slice(0, 12)}-${s.entity_type}`,
        header_fingerprint: s.header_fingerprint, entity_type: s.entity_type,
        mapping_json: JSON.stringify((rule && rule.columns) || {}),
        created_by: actor, hit_count: 1
      }
      const old = dbx.one(db, 'SELECT * FROM mapping_templates WHERE header_fingerprint=? AND entity_type=?',
        mt.header_fingerprint, mt.entity_type)
      if (old) dbx.update(db, 'mapping_templates', old.id, { hit_count: Number(old.hit_count || 0) + 1 })
      else { insertRow(db, 'mapping_templates', mt); snap.mapping_created.push(mt.id) }
      const b = batchByRule.get(s.rule_id)
      if (b) b.mapping_template_id = mt.id
    }

    function entityFor(rec, batch) {
      if (rec.produces === 'credentials' || rec.produces === 'candidates') return null
      const key = rec.resolved_key
      if (!key) return null
      // 不能因为「实体已建过」就跳过：同一实体在每个来源表都要写 field_sources，
      // 否则字段级来源与冲突清单会丢失（首轮导入踩过，overview.conflicts 误为 0）
      let e = dbx.one(db, 'SELECT * FROM entities WHERE type=? AND biz_key=?', rec.entity_type, key)
      const at = dbx.now()
      if (!e) {
        e = {
          id: dbx.newId('ent'), type: rec.entity_type, biz_key: key,
          display_name: rec.display_name, status: rec.status || 'in_school',
          data: '{}', college: rec.college, matched_at: at, match_state: 'confirmed',
          sensitivity: 'internal', source_batch: batch.id, created_at: at, updated_at: at,
          created_by: actor
        }
        insertRow(db, 'entities', e)
        snap.entities_created.push(e.id)
      } else if (!(e.id in snap.entities_before)) {
        snap.entities_before[e.id] = { ...e } // 只记导入前的原始值，rollback 才能完整恢复
      }
      const data = jparse(e.data, {})
      let changed = false
      for (const [code, fv] of Object.entries(rec.fields)) {
        const v = String(fv.value)
        if (!v) continue
        fsRow(db, e.id, code, v, batch, rec, snap)
        if (!data[code]) { data[code] = v; changed = true }
      }
      // 状态同样属于「有来源的值」：每个来源都写 field_sources，冲突进清单，
      // 但绝不静默覆盖现值（D10）；状态变更需人工在冲突清单裁决后 PATCH。
      if (rec.status) fsRow(db, e.id, 'status', rec.status, batch, rec, snap, rec.status_cell)
      const patch = { updated_at: at }
      if (changed) patch.data = JSON.stringify(data)
      if (rec.display_name && !e.display_name) patch.display_name = rec.display_name
      if (rec.college && !e.college) patch.college = rec.college
      if (rec.status && !e.status) patch.status = rec.status
      dbx.update(db, 'entities', e.id, patch)
      return dbx.get(db, 'entities', e.id)
    }
    function fsRow(db, entityId, code, value, batch, rec, snap, cell) {
      const ref = cell !== undefined ? cell : ((rec.fields[code] || {}).cell || '')
      const row = {
        id: dbx.newId('fs'), entity_id: entityId, field_code: code, value,
        norm_value: normValue(code, value, app),
        source_batch: batch.id, source_file: rec.source_file,
        source_cell: `${rec.source_sheet}!${ref}`,
        imported_at: dbx.now(), locked_by_user: 0, confidence: 1
      }
      insertRow(db, 'field_sources', row)
      snap.field_sources_created.push(row.id)
    }

    // 3. 按计划顺序写实体 / 字段来源 / 联系方式 / 凭证 / 候选 / 待匹配占位
    for (const rec of p.records) {
      const batch = batchByRule.get(rec.rule_id)
      if (!batch) continue
      if (rec.match_state === 'pending') {
        batch.pending_count++
        // 待匹配占位：biz_key 留空，match_state=pending，绝不自动指定学号
        const at = dbx.now()
        const e = {
          id: dbx.newId('ent'), type: rec.entity_type, biz_key: '',
          display_name: rec.display_name, status: rec.status || '',
          data: JSON.stringify({ ...Object.fromEntries(Object.entries(rec.fields).map(([k, v]) => [k, String(v.value)])),
            pending_reason: rec.pending_reason, pending_candidates: rec.candidates,
            source_file: rec.source_file }),
          college: rec.college, matched_at: '', match_state: 'pending',
          sensitivity: 'internal', source_batch: batch.id, created_at: at, updated_at: at, created_by: actor
        }
        insertRow(db, 'entities', e)
        snap.entities_created.push(e.id)
        if (rec.status) fsRow(db, e.id, 'status', rec.status, batch, rec, snap, rec.status_cell)
        continue
      }
      if (rec.produces === 'credentials' && rec.credential) {
        const at = dbx.now()
        const c = {
          id: dbx.newId('cred'), system_name: rec.credential.system_name || '',
          url: rec.credential.url || '', username: rec.credential.username || '',
          secret: rec.credential.secret || '', note: rec.credential.note || '',
          source_ref: `${rec.source_file}#${rec.source_sheet}!${rec.source_row}`,
          sensitivity: 'secret', encrypted: 0, kdf_hint: '', updated_at: at
        }
        const old = dbx.one(db, 'SELECT * FROM credentials WHERE system_name=? AND username=?', c.system_name, c.username)
        if (!old) { insertRow(db, 'credentials', c); snap.credentials_created.push(c.id) }
        // 账号类型实体（只存元信息，绝不把 secret 放进 entities）
        const key = `acct:${normKey(c.system_name)}:${normKey(c.username)}`
        let e = dbx.one(db, 'SELECT * FROM entities WHERE type=? AND biz_key=?', 'account', key)
        if (!e) {
          e = {
            id: dbx.newId('ent'), type: 'account', biz_key: key,
            display_name: c.system_name, status: 'active',
            data: JSON.stringify({ platform: c.system_name, purpose: (rec.fields.purpose || {}).value || '',
              note: c.note, source_file: rec.source_file }),
            college: '', matched_at: at, match_state: 'confirmed', sensitivity: 'secret',
            source_batch: batch.id, created_at: at, updated_at: at, created_by: actor
          }
          insertRow(db, 'entities', e)
          snap.entities_created.push(e.id)
        }
        continue
      }
      if (rec.produces === 'candidates' && rec.candidate) {
        const v = String(rec.candidate.value || '').trim()
        if (!v) continue
        const old = dbx.one(db, 'SELECT id FROM entity_candidates WHERE normalized_value=? AND state<>?', normKey(v), 'rejected')
        const rawType = String(rec.candidate.type || '')
        const ctype = /手机|电话|联系方式/.test(rawType) ? 'phone'
          : /邮箱|邮件|email/i.test(rawType) ? 'email'
            : /姓名|联系人/.test(rawType) ? 'name'
              : /网址|链接|url/i.test(rawType) ? 'url' : 'account'
        const c = {
          id: dbx.newId('cand'), candidate_type: ctype,
          value: v, normalized_value: normKey(v), source_type: 'import',
          source_ref: `${rec.source_file}#${rec.source_sheet}!${rec.source_row}`,
          source_at: dbx.now(), suggested_entity_id: '', dedup_of: old ? old.id : '',
          state: old ? 'merged' : 'pending', decided_by: '', decided_at: ''
        }
        insertRow(db, 'entity_candidates', c)
        snap.candidates_created.push(c.id)
        continue
      }
      const e = entityFor(rec, batch)
      if (e && rec.contacts.length) {
        for (const ct of rec.contacts) {
          const old = dbx.one(db, 'SELECT id FROM entity_contacts WHERE entity_id=? AND kind=? AND value=?', e.id, ct.kind, ct.value)
          if (old) continue
          const row = { id: dbx.newId('ec'), entity_id: e.id, kind: ct.kind, value: ct.value,
            label: '', source: `${rec.source_file}#${rec.source_sheet}!${ct.cell || ''}`,
            verified_at: '', note: '' }
          insertRow(db, 'entity_contacts', row)
          snap.contacts_created.push(row.id)
        }
      }
      batch.matched_count++
    }
    // 4. 回填批次统计
    for (const [rid, b] of batchByRule) {
      dbx.update(db, 'import_batches', b.id, {
        matched_count: b.matched_count, pending_count: b.pending_count,
        conflict_count: p.conflicts.length ? p.conflicts.filter(c => c.new_source === (p.cfg.rules.find(r => r.id === rid) || {}).file).length : 0,
        mapping_template_id: b.mapping_template_id, finished_at: dbx.now()
      })
    }
    // 5. 审计事件（不含任何密码明文）
    const ev = events.logEvent(db, {
      actor, action: 'import.apply', target_table: 'import_batches', target_id: runId,
      new_value: JSON.stringify(p.summary), source_ref: 'workbench/inbox', batch_id: runId
    })
    snap.events_created.push(ev)
    for (const pe of p.pending.slice(0, 500)) {
      snap.events_created.push(events.logEvent(db, {
        actor, action: 'import.pending', target_table: 'entities', target_id: pe.name,
        new_value: pe.reason, source_ref: pe.source_file, batch_id: runId
      }))
    }
    return {
      batch_ids: snap.batch_ids,
      entities_created: snap.entities_created.length,
      field_sources_created: snap.field_sources_created.length,
      contacts_created: snap.contacts_created.length,
      credentials_created: snap.credentials_created.length,
      candidates_created: snap.candidates_created.length
    }
  })
  // 快照落本地文件（不是主库），供整批回滚
  const snapDir = path.join(app.projectRoot, 'workbench', 'data', 'import-snapshots')
  fs.mkdirSync(snapDir, { recursive: true })
  fs.writeFileSync(path.join(snapDir, `${runId}.json`), JSON.stringify(snap, null, 1), 'utf8')
  return { ok: true, dry_run: false, run_id: runId, started_at: started, summary: p.summary, ...result }
}

/** 整批回滚：按快照删除新建记录、恢复被改动的实体，写 events */
function rollback(app, db, id, actor = 'user') {
  const snapDir = path.join(app.projectRoot, 'workbench', 'data', 'import-snapshots')
  let file = path.join(snapDir, `${id}.json`)
  if (!fs.existsSync(file)) {
    const b = dbx.one(db, 'SELECT operator FROM import_batches WHERE id=?', id)
    if (b && b.operator) file = path.join(snapDir, `${b.operator}.json`)
  }
  if (!fs.existsSync(file)) return { ok: false, reason: '找不到该批次快照' }
  const snap = JSON.parse(fs.readFileSync(file, 'utf8'))
  const out = dbx.tx(db, () => {
    // 表名 → 快照字段名必须与 apply() 里的 snap 初始化严格对应
    const created = [
      ['field_sources', 'field_sources_created'],
      ['entity_contacts', 'contacts_created'],
      ['credentials', 'credentials_created'],
      ['entity_candidates', 'candidates_created']
    ]
    for (const [table, snapKey] of created) {
      for (const rid of (snap[snapKey] || [])) db.prepare(`DELETE FROM ${table} WHERE id=?`).run(rid)
    }
    for (const eid of snap.entities_created || []) db.prepare('DELETE FROM entities WHERE id=?').run(eid)
    for (const [eid, before] of Object.entries(snap.entities_before || {})) {
      const { id, ...patch } = before
      dbx.update(db, 'entities', eid, patch)
    }
    for (const bid of snap.batch_ids || []) dbx.update(db, 'import_batches', bid, { state: 'rolled_back', finished_at: dbx.now() })
    events.logEvent(db, { actor, action: 'import.rollback', target_table: 'import_batches',
      target_id: snap.run_id, new_value: `restored ${Object.keys(snap.entities_before || {}).length} entities`, batch_id: snap.run_id })
    return { restored_entities: Object.keys(snap.entities_before || {}).length,
      deleted_entities: (snap.entities_created || []).length, batches: (snap.batch_ids || []).length }
  })
  return { ok: true, run_id: snap.run_id, ...out }
}

function batches(app, db) {
  return dbx.all(db, 'SELECT * FROM import_batches ORDER BY started_at DESC, id DESC LIMIT 200')
}

/**
 * 「初始导入重来」：只清 M3 主数据业务表，不动 tasks / views / field_defs / dicts / 用户文件。
 * 用于初始导入阶段反复试跑；默认 dry_run，必须显式确认。快照文件保留作审计。
 */
function reset(app, db, { dry_run = true, actor = 'user' } = {}) {
  const tables = ['entities', 'field_sources', 'entity_contacts', 'entity_candidates',
    'credentials', 'import_batches', 'mapping_templates']
  const counts = {}
  for (const t of tables) counts[t] = dbx.one(db, `SELECT count(*) c FROM ${t}`).c
  if (dry_run) return { ok: true, dry_run: true, counts,
    note: '只预览；确认后清空 M3 业务表（任务、视图、字段注册表、inbox 原表均不动）' }
  dbx.tx(db, () => {
    for (const t of tables) db.prepare(`DELETE FROM ${t}`).run()
    events.logEvent(db, { actor, action: 'import.reset', target_table: 'entities',
      target_id: '', new_value: JSON.stringify(counts), source_ref: 'workbench/inbox' })
  })
  return { ok: true, dry_run: false, deleted: counts,
    note: '已清空 M3 业务表；可重新 POST /api/import/apply 执行初始导入' }
}

module.exports = { rules, scanInbox, preview, plan, apply, rollback, reset, batches, normKey }
