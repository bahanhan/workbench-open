#!/usr/bin/env node
'use strict'
/**
 * calibrate.js — 主数据校准（M4b）
 *
 * 设计原则：
 *   · 规则全在 config/calibrate.json 里，本文件只负责执行；加一条规则＝改 JSON
 *   · 默认 dry_run：只算不写；apply 才落库，且整批在一个事务里
 *   · 幂等：重复跑不会重复删除 / 重复写来源；已删除的查不到就是 0 条
 *   · 原始值永远保留：归一化写 field_sources.norm_value，不动 value
 *   · 单写者：只由 server.js 调用（POST /api/maintenance/calibrate）
 */
const fs = require('fs')
const path = require('path')
const dbx = require('./db')
const events = require('./events')

const COLLEGE_FULL = {
  电气: '电气信息工程学院', 光电: '光电工程学院', 机械: '机械工程学院',
  化材: '化工与材料学院', 汽车: '汽车工程学院', 航空: '航空与飞行学院',
  计算机: '计算机信息工程学院', 师范: '师范学院', 土建: '土木建设工程学院',
  研究生处: '研究生处', 经管: '经济与管理学院'
}

function jparse(s, d) { try { return JSON.parse(s || '') } catch { return d } }
function cfg(app) {
  return JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'workbench', 'config', 'calibrate.json'), 'utf8'))
}
function collegeFull(unit) {
  const u = String(unit || '').trim()
  if (!u) return ''
  if (u.endsWith('学院') || u === '研究生处') return u
  return COLLEGE_FULL[u] || u
}

/** 专业「核心名」：去「XX学院—」前缀、去括号补充、去空白，用于判定是否同一专业 */
function majorCore(v) {
  let s = String(v || '').trim()
  s = s.replace(/^[^—\-－]{2,14}?学院\s*[—\-－]\s*/, '')
  s = s.replace(/[（(][^）)]*[）)]/g, '')
  s = s.replace(/[\s\u3000]+/g, '')
  return s
}

/** 从「23级电气」「博一 农业工程」里把年级拆出来 */
function splitGrade(major) {
  const s = String(major || '').trim()
  let m = s.match(/^(\d{2})\s*级\s*(.*)$/)
  if (m) return { grade: String(2000 + Number(m[1])), major: m[2].trim() || s }
  m = s.match(/^(博[一二三四五]|研[一二三])\s*(.*)$/)
  if (m) return { grade: m[1], major: m[2].trim() || s }
  return null
}

// ---------------------------------------------------------------------------
// 各步骤：plan 只读算数量，run 才写
// ---------------------------------------------------------------------------

/** 1. 移除本科生误入记录 */
function stepDropUndergrad(db, c) {
  const rows = dbx.all(db,
    `SELECT id, biz_key, display_name, college, data FROM entities
      WHERE type='student' AND json_extract(data,'$.category')='undergraduate'`)
  return {
    id: c.drop.id, title: '移除本科生误入记录',
    count: rows.length,
    note: c.drop.note,
    samples: rows.slice(0, 6).map(r => r.display_name),
    _rows: rows
  }
}
function runDropUndergrad(db, c, plan, actor) {
  const csv = ['学号,姓名,学院,专业,班级,手机']
  const at = dbx.now()
  for (const r of plan._rows) {
    const d = jparse(r.data, {})
    csv.push([r.biz_key, r.display_name, r.college, d.major || '', d.class_name || '', d.phone || '']
      .map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(','))
    db.prepare('DELETE FROM field_sources WHERE entity_id=?').run(r.id)
    db.prepare('DELETE FROM entity_contacts WHERE entity_id=?').run(r.id)
    db.prepare('UPDATE entity_candidates SET suggested_entity_id=? WHERE suggested_entity_id=?').run('', r.id)
    db.prepare('DELETE FROM entities WHERE id=?').run(r.id)
  }
  // 只在真正删到行时才写归档；幂等复跑（count=0）绝不覆盖已有清单
  if (plan.count) {
    const out = path.join(__dirname, '..', '..', c.drop.archive_to)
    try { fs.writeFileSync(out, '\uFEFF' + csv.join('\r\n'), 'utf8') } catch { /* 归档失败不影响主流程 */ }
  }
  if (plan.count) {
    events.logEvent(db, {
      actor, action: 'calibrate-drop', target_table: 'entities',
      field: 'category', new_value: `本科生 ${plan.count} 条`,
      source_ref: 'calibrate:drop-undergrad'
    })
  }
  return plan.count
}

/** 2. 待匹配里的重复实体并入有学号的那条 */
function stepMergePending(db, c) {
  const pend = dbx.all(db,
    `SELECT id, biz_key, display_name, college, data FROM entities
      WHERE type='student' AND match_state='pending'`)
  const pairs = []
  const left = []
  for (const p of pend) {
    const target = dbx.one(db,
      `SELECT id, data FROM entities WHERE type='student' AND display_name=?
        AND biz_key<>'' AND match_state<>'pending'
        AND (college=? OR ?='') LIMIT 2`, p.display_name, p.college, p.college)
    const many = dbx.all(db,
      `SELECT id FROM entities WHERE type='student' AND display_name=?
        AND biz_key<>'' AND match_state<>'pending' AND (college=? OR ?='')`, p.display_name, p.college, p.college)
    if (many.length === 1 && target) pairs.push({ from: p, to: target })
    else left.push(p.display_name)
  }
  return {
    id: 'merge-pending', title: '待匹配重复并入有学号记录',
    count: pairs.length, note: '同名 + 同学院 + 目标唯一才合并，其余留人工',
    samples: pairs.map(x => `${x.from.display_name} → ${x.from.display_name}`),
    leftovers: left, _pairs: pairs
  }
}
function runMergePending(db, c, plan, actor) {
  const at = dbx.now()
  for (const { from, to } of plan._pairs) {
    const pd = jparse(from.data, {})
    const td = jparse(to.data, {})
    let changed = 0
    for (const [k, v] of Object.entries(pd)) {
      if (k.startsWith('pending_')) continue
      if (td[k] === undefined || td[k] === '' || td[k] === null) { td[k] = v; changed++ }
    }
    if (changed) db.prepare('UPDATE entities SET data=?, updated_at=? WHERE id=?').run(JSON.stringify(td), at, to.id)
    // 来源留痕改挂到目标实体，保留「这值来自哪张表」
    db.prepare('UPDATE field_sources SET entity_id=? WHERE entity_id=?').run(to.id, from.id)
    db.prepare('DELETE FROM entity_contacts WHERE entity_id=?').run(from.id)
    db.prepare('DELETE FROM entities WHERE id=?').run(from.id)
    events.logEvent(db, {
      actor, action: 'calibrate-merge', target_table: 'entities', target_id: to.id,
      field: 'match_state', old_value: 'pending-dup', new_value: 'merged',
      source_ref: 'calibrate:merge-pending'
    })
  }
  return plan.count
}

/** 3. 联合培养改成独立类型 */
function stepRetypeJoint(db, c) {
  const rows = dbx.all(db,
    `SELECT id, biz_key, display_name, data FROM entities
      WHERE type='student' AND json_extract(data,'$.category')='joint'`)
  return {
    id: c.joint.id, title: '联合培养改独立类型（不计入学生数）',
    count: rows.length, note: c.joint.note,
    samples: rows.slice(0, 6).map(r => r.display_name), _rows: rows
  }
}
function runRetypeJoint(db, c, plan, actor) {
  const at = dbx.now()
  let n = 0
  for (const r of plan._rows) {
    const d = jparse(r.data, {})
    const g = c.joint.parse_grade_from_major ? splitGrade(d.major) : null
    if (g) { d.grade = g.grade; d.major = g.major }
    db.prepare(`UPDATE entities SET type='joint', person_kind=?, match_state='confirmed',
      data=?, updated_at=? WHERE id=?`)
      .run(c.joint.person_kind || 'joint_visiting', JSON.stringify(d), at, r.id)
    n++
  }
  if (n) {
    events.logEvent(db, {
      actor, action: 'calibrate-retype', target_table: 'entities',
      field: 'type', old_value: 'student', new_value: `joint ${n} 条`,
      source_ref: 'calibrate:retype-joint'
    })
  }
  return n
}

/** 4. 学籍状态人工口径 */
function stepStatus(db, c) {
  const items = []
  for (const o of (c.status_overrides || [])) {
    const e = dbx.one(db, `SELECT id, status, data FROM entities WHERE biz_key=? AND type IN ('student','joint')`, o.biz_key)
    if (!e) { items.push({ ...o, found: false }); continue }
    items.push({ ...o, found: true, id: e.id, old_status: e.status })
  }
  const todo = items.filter(x => x.found && x.old_status !== x.status)
  return {
    id: 'status-override', title: '学籍状态按权威口径落定',
    count: todo.length, note: '示例学生A休学；示例学生B/示例学生C/示例学生D/示例学生E未报到',
    samples: items.map(x => x.found ? `${x.name} → ${x.status_note || x.status}` : `${x.name}（未找到，跳过）`),
    missing: items.filter(x => !x.found).map(x => `${x.name}/${x.biz_key}`),
    _items: todo
  }
}
function runStatus(db, c, plan, actor) {
  const at = dbx.now()
  for (const it of plan._items) {
    db.prepare('UPDATE entities SET status=?, updated_at=? WHERE id=?')
      .run(it.status, at, it.id)
    db.prepare(`INSERT INTO field_sources
      (id,entity_id,field_code,value,norm_value,source_batch,source_file,source_cell,imported_at,locked_by_user,confidence)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(dbx.newId('fs'), it.id, 'status', it.status, it.status, 'calibrate',
        it.evidence || '人工确认（校准规则）', 'calibrate:status', at, 1, 1)
    events.logEvent(db, {
      actor, action: 'calibrate-status', target_table: 'entities', target_id: it.id,
      field: 'status', old_value: it.old_status, new_value: it.status, source_ref: 'calibrate:status'
    })
  }
  return plan._items.length
}

/**
 * M4c：教师状态口径。教师不适用「在读」，统一成 在职 / 离职 / 退休。
 * 旧值 in_school 一律视为「在职」；空值保持空（页面显示 —，不臆造）。
 */
function stepTeacherStatus(db, c) {
  const map = { in_school: 'active', leave: 'left', not_reported: 'unknown' }
  const rows = dbx.all(db, `SELECT id, status FROM entities
    WHERE type='teacher' AND status IN ('in_school','leave','not_reported')`)
  return {
    id: 'teacher-status', title: '教师状态改「在职 / 离职 / 退休」口径',
    count: rows.length, note: 'in_school → active；字典 teacher_status',
    samples: rows.slice(0, 5).map(r => `${r.status} → ${map[r.status] || 'active'}`),
    _rows: rows, _map: map
  }
}
function runTeacherStatus(db, c, plan, actor) {
  const at = dbx.now()
  const to = 'active'
  for (const r of plan._rows) {
    const v = plan._map[r.status] || to
    db.prepare('UPDATE entities SET status=?, updated_at=? WHERE id=?').run(v, at, r.id)
    db.prepare(`INSERT INTO field_sources
      (id,entity_id,field_code,value,norm_value,source_batch,source_file,source_cell,imported_at,locked_by_user,confidence)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(dbx.newId('fs'), r.id, 'status', v, v, 'calibrate',
        '教师状态口径（M4c）', 'calibrate:teacher-status', at, 0, 1)
  }
  if (plan._rows.length) {
    events.logEvent(db, { actor, action: 'calibrate-teacher-status', target_table: 'entities',
      field: 'status', new_value: plan._rows.length + ' 条改为在职', source_ref: 'calibrate:teacher-status' })
  }
  return plan._rows.length
}

/** 5. 专业同义合并（包含关系 → 保留最完整官方写法） */
function buildMajorAlias(db, c) {
  const manual = (c.major_aliases && c.major_aliases.manual) || {}
  // 全量出现次数，用于在同义组里选「最常见」写法
  const freq = {}
  for (const r of dbx.all(db, `SELECT value, count(*) n FROM field_sources WHERE field_code='major' GROUP BY value`)) {
    freq[r.value] = r.n
  }
  const groups = dbx.all(db,
    `SELECT entity_id, value FROM field_sources WHERE field_code='major' AND value<>''`)
  const byCore = {}
  for (const g of groups) {
    const core = majorCore(g.value)
    if (!core) continue
    if (!byCore[core]) byCore[core] = new Set()
    byCore[core].add(g.value)
  }
  const alias = {}
  const detail = []
  for (const [core, set] of Object.entries(byCore)) {
    const vals = [...set]
    if (vals.length < 2) continue
    // 规范写法：带括号补充的优先，其次出现次数多，再其次更长
    const pick = vals.slice().sort((a, b) => {
      const pa = /[（(]/.test(a) ? 1 : 0, pb = /[（(]/.test(b) ? 1 : 0
      if (pa !== pb) return pb - pa
      const fa = freq[a] || 0, fb = freq[b] || 0
      if (fa !== fb) return fb - fa
      return b.length - a.length
    })[0]
    for (const v of vals) if (v !== pick) alias[v] = pick
    detail.push({ core, pick, values: vals })
  }
  for (const [from, to] of Object.entries(manual)) if (from !== to) alias[from] = to
  return { alias, detail, manual }
}
function stepMajor(db, c) {
  const { alias, detail } = buildMajorAlias(db, c)
  const names = Object.keys(alias)
  let affected = 0, sources = 0
  for (const n of names) {
    sources += dbx.one(db, `SELECT count(*) c FROM field_sources WHERE field_code='major' AND value=? AND (norm_value='' OR norm_value<>?)`, n, alias[n]).c
    affected += dbx.one(db, `SELECT count(*) c FROM entities WHERE type IN ('student','joint') AND json_extract(data,'$.major')=?`, n).c
  }
  return {
    id: c.major_aliases.id, title: '专业同义合并（包含关系视为同一专业）',
    count: names.length, note: `影响 ${affected} 个实体 / ${sources} 条来源；原始值不动，只写 norm_value`,
    samples: Object.entries(alias).slice(0, 6).map(([a, b]) => `${a} → ${b}`),
    groups: detail.length, _alias: alias
  }
}
function runMajor(db, c, plan, actor) {
  const at = dbx.now()
  const alias = plan._alias
  let n = 0
  // 冲突判定只看「核心名」：去学院前缀、去括号补充后相同即同一专业
  for (const r of dbx.all(db, `SELECT DISTINCT value FROM field_sources WHERE field_code='major' AND value<>''`)) {
    n += db.prepare(`UPDATE field_sources SET norm_value=? WHERE field_code='major' AND value=?`)
      .run(majorCore(r.value), r.value).changes
  }
  // 实体现值也换成规范写法，保证表格与统计一致
  for (const r of dbx.all(db, `SELECT id, data FROM entities WHERE type IN ('student','joint')`)) {
    const d = jparse(r.data, {})
    if (d.major && alias[d.major]) {
      d.major = alias[d.major]
      db.prepare('UPDATE entities SET data=?, updated_at=? WHERE id=?').run(JSON.stringify(d), at, r.id)
    }
  }
  if (n) {
    events.logEvent(db, {
      actor, action: 'calibrate-major', target_table: 'field_sources',
      field: 'major', new_value: `${n} 条来源归一`, source_ref: 'calibrate:major-alias'
    })
  }
  return n
}

/** 入学日期归一：统一 YYYYMM01（年月有意义，日一律 01；2066 这类年份笔误视为 2026） */
function normDateYm(v) {
  const s = String(v || '').trim()
  if (!s) return ''
  const dg = s.replace(/\D/g, '')
  let y, m
  if (dg.length >= 8) { y = +dg.slice(0, 4); m = +dg.slice(4, 6) }
  else if (dg.length >= 6) { y = +dg.slice(0, 4); m = +dg.slice(4, 6) }
  else if (dg.length >= 5) { y = +dg.slice(0, 4); m = +dg.slice(4, 5) }
  else return s
  if (y > 2030) y -= 40
  if (!(y >= 2000 && y <= 2030)) return s
  if (!(m >= 1 && m <= 12)) m = 1
  return `${y}${String(m).padStart(2, '0')}01`
}

/** 6. 入学日期统一 */
function stepEnrollDate(db, c) {
  const e = c.enroll_date
  const from = e.from_values || []
  const ph = from.map(() => '?').join(',')
  const fsN = dbx.one(db, `SELECT count(*) c FROM field_sources WHERE field_code='enroll_date' AND value IN (${ph})`, ...from).c
  const enN = dbx.one(db, `SELECT count(*) c FROM entities WHERE type IN ('student','joint') AND json_extract(data,'$.enroll_date') IN (${ph})`, ...from).c
  const vals = dbx.all(db, `SELECT DISTINCT value FROM field_sources WHERE field_code='enroll_date' AND value<>''`).map(r => r.value)
  const odd = vals.filter(v => normDateYm(v) !== v)
  return {
    id: e.id, title: '入学日期统一为 0901',
    count: enN + odd.length, note: `${e.note}；另外「2026.9」「20660904」这类写法一并归一；共 ${fsN} 条来源写 norm_value`,
    samples: odd.slice(0, 8).map(v => `${v} → ${normDateYm(v)}`), _from: from, _to: e.to
  }
}
function runEnrollDate(db, c, plan, actor) {
  const at = dbx.now()
  const ph = plan._from.map(() => '?').join(',')
  db.prepare(`UPDATE field_sources SET norm_value=? WHERE field_code='enroll_date' AND value IN (${ph})`)
    .run(plan._to, ...plan._from)
  let n = 0
  for (const r of dbx.all(db, `SELECT DISTINCT value FROM field_sources WHERE field_code='enroll_date' AND value<>''`)) {
    const norm = normDateYm(r.value)
    if (!norm) continue
    n += db.prepare(`UPDATE field_sources SET norm_value=? WHERE field_code='enroll_date' AND value=?`).run(norm, r.value).changes
  }
  for (const r of dbx.all(db, `SELECT id, data FROM entities WHERE type IN ('student','joint')`)) {
    const d = jparse(r.data, {})
    if (!d.enroll_date) continue
    const norm = normDateYm(d.enroll_date)
    if (norm && norm !== d.enroll_date) {
      d.enroll_date = norm
      db.prepare('UPDATE entities SET data=?, updated_at=? WHERE id=?').run(JSON.stringify(d), at, r.id)
    }
  }
  events.logEvent(db, {
    actor, action: 'calibrate-enroll-date', target_table: 'entities',
    field: 'enroll_date', new_value: plan._to, source_ref: 'calibrate:enroll-date'
  })
  return n
}

/** 7. 医保弃保 14 人 */
function stepInsurance(db, c) {
  const items = []
  for (const it of (c.insurance_waived.items || [])) {
    const e = dbx.one(db, `SELECT id, data FROM entities WHERE biz_key=? AND type IN ('student','joint')`, it.biz_key)
    if (!e) { items.push({ ...it, found: false }); continue }
    const d = jparse(e.data, {})
    items.push({ ...it, found: true, id: e.id, old: d.insurance || '', old_note: d.insurance_note || '' })
  }
  const todo = items.filter(x => x.found && (x.old !== 'no' || !String(x.old_note).startsWith('弃保')))
  return {
    id: c.insurance_waived.id, title: '医保弃保 14 人落库',
    count: todo.length, note: c.insurance_waived.note,
    samples: items.filter(x => x.found).map(x => x.name), missing: items.filter(x => !x.found).map(x => x.name),
    _items: todo, _total: items.filter(x => x.found).length
  }
}
function runInsurance(db, c, plan, actor) {
  const at = dbx.now()
  for (const it of plan._items) {
    const e = dbx.get(db, 'entities', it.id)
    const d = jparse(e.data, {})
    d.insurance = 'no'
    d.insurance_note = `弃保：${it.reason || '自愿放弃'}`
    db.prepare('UPDATE entities SET data=?, updated_at=? WHERE id=?').run(JSON.stringify(d), at, it.id)
    db.prepare(`INSERT INTO field_sources
      (id,entity_id,field_code,value,norm_value,source_batch,source_file,source_cell,imported_at,locked_by_user,confidence)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(dbx.newId('fs'), it.id, 'insurance', 'no', 'no', 'calibrate',
        '在校研究生医保弃保人员汇总表.xls', `弃保汇总表!${it.biz_key}`, at, 1, 1)
    events.logEvent(db, {
      actor, action: 'calibrate-insurance', target_table: 'entities', target_id: it.id,
      field: 'insurance', old_value: it.old, new_value: 'no', source_ref: 'calibrate:insurance-waived'
    })
  }
  return plan._items.length
}

/** 8. 联系人并入教师 / 学生 */
function stepContacts(db, c) {
  const contacts = dbx.all(db, `SELECT id, display_name, college, data FROM entities WHERE type='contact'`)
  const plan = []
  for (const ct of contacts) {
    const d = jparse(ct.data, {})
    const name = String(ct.display_name || '').trim()
    const isStudent = !!d.class_name
    const table = isStudent ? 'student' : 'teacher'
    const hit = dbx.all(db, `SELECT id, college, data FROM entities WHERE type=? AND display_name=?`, table, name)
    const teacherHit = hit.length ? hit : dbx.all(db, `SELECT id, college, data FROM entities WHERE type='teacher' AND display_name=?`, name)
    const studentHit = teacherHit.length ? teacherHit : dbx.all(db, `SELECT id, college, data FROM entities WHERE type='student' AND display_name=?`, name)
    const target = (isStudent ? studentHit : (teacherHit.length ? teacherHit : studentHit))[0]
    plan.push({
      contact_id: ct.id, name, is_student: isStudent,
      position: d.position || (isStudent ? '班级学生联络人' : ''),
      unit: d.unit || '', college: collegeFull(d.unit) || ct.college || '',
      phone: d.phone || '', qq: d.qq || '', email: d.email || '',
      target_id: target ? target.id : '', target_type: target ? (isStudent ? 'student' : 'teacher') : '',
      need_create: !target && !isStudent
    })
  }
  return {
    id: c.absorb_contacts.id, title: '联系人并入教师 / 学生',
    count: plan.length,
    note: c.absorb_contacts.note,
    samples: plan.slice(0, 8).map(p => `${p.name}${p.target_id ? '→并入' : p.need_create ? '→新建教师' : '→待定'}`),
    stats: {
      merged: plan.filter(p => p.target_id).length,
      create_teacher: plan.filter(p => p.need_create).length,
      unmatched_student: plan.filter(p => !p.target_id && p.is_student).length
    },
    _plan: plan
  }
}
function runContacts(db, c, plan, actor) {
  const at = dbx.now()
  let created = 0, attached = 0
  for (const p of plan._plan) {
    let targetId = p.target_id
    if (!targetId && p.need_create) {
      targetId = dbx.newId('ent')
      dbx.insert(db, 'entities', {
        id: targetId, type: 'teacher', biz_key: '', display_name: p.name,
        status: '', data: JSON.stringify({ position: p.position, department: p.college }),
        college: p.college, matched_at: at, match_state: 'confirmed',
        sensitivity: 'internal', source_batch: 'calibrate', created_at: at, updated_at: at, created_by: actor
      })
      created++
    }
    if (targetId) {
      const e = dbx.get(db, 'entities', targetId)
      const d = jparse(e.data, {})
      let changed = false
      if (p.college && !e.college) { e.college = p.college; changed = true }
      if (p.position && !d.position) { d.position = p.position; changed = true }
      if (changed) {
        db.prepare('UPDATE entities SET college=?, data=?, updated_at=? WHERE id=?')
          .run(e.college || '', JSON.stringify(d), at, targetId)
      }
      const put = (kind, value) => {
        if (!value) return
        const dup = dbx.one(db,
          `SELECT id FROM entity_contacts WHERE entity_id=? AND kind=? AND value=?`, targetId, kind, value)
        if (dup) return
        dbx.insert(db, 'entity_contacts', {
          id: dbx.newId('ec'), entity_id: targetId, kind, value,
          label: p.position || (p.is_student ? '班级联络人' : ''), source: 'calibrate:contact-absorb',
          verified_at: '', note: p.unit ? `原联系人表单位：${p.unit}` : ''
        })
        attached++
      }
      put('phone', p.phone); put('qq', p.qq); put('email', p.email)
    }
    db.prepare('DELETE FROM field_sources WHERE entity_id=?').run(p.contact_id)
    db.prepare('DELETE FROM entity_contacts WHERE entity_id=?').run(p.contact_id)
    db.prepare('DELETE FROM entities WHERE id=?').run(p.contact_id)
  }
  events.logEvent(db, {
    actor, action: 'calibrate-contacts', target_table: 'entities',
    field: 'type', old_value: 'contact', new_value: `并入 ${plan._plan.length} 条（新建教师 ${created}）`,
    source_ref: 'calibrate:absorb-contacts'
  })
  return { removed: plan._plan.length, created, attached }
}

// ---------------------------------------------------------------------------
// 对外
// ---------------------------------------------------------------------------
const STEPS = [
  ['drop-undergrad', stepDropUndergrad, runDropUndergrad],
  ['merge-pending', stepMergePending, runMergePending],
  ['retype-joint', stepRetypeJoint, runRetypeJoint],
  ['status-override', stepStatus, runStatus],
  ['major-alias', stepMajor, runMajor],
  ['enroll-date', stepEnrollDate, runEnrollDate],
  ['insurance-waived', stepInsurance, runInsurance],
  ['absorb-contacts', stepContacts, runContacts],
  ['teacher-status', stepTeacherStatus, runTeacherStatus],
  ['retire-fields', stepRetired, runRetired]
]

function plan(app, db) {
  const c = cfg(app)
  const steps = STEPS.map(([, p]) => {
    const r = p(db, c)
    delete r._rows; delete r._pairs; delete r._items
    if (r._alias) { r.alias_count = Object.keys(r._alias).length; delete r._alias }
    if (r._plan) delete r._plan
    delete r._from; delete r._to
    return r
  })
  const before = dbx.one(db, 'SELECT count(*) c FROM entities').c
  return { ok: true, dry_run: true, steps, entities_before: before, config_version: c.version }
}

function apply(app, db, { dry_run = true, actor = 'user', steps: only = null } = {}) {
  const c = cfg(app)
  if (dry_run) return plan(app, db)
  const out = []
  const result = dbx.tx(db, () => {
    for (const [id, p, run] of STEPS) {
      if (only && !only.includes(id)) continue
      const pl = p(db, c)
      let done
      try { done = run(db, c, pl, actor) } catch (e) {
        out.push({ id, title: pl.title, error: e.message })
        throw e
      }
      out.push({ id, title: pl.title, planned: pl.count, applied: done })
    }
    return out
  })
  const after = dbx.one(db, 'SELECT count(*) c FROM entities').c
  const byType = {}
  for (const r of dbx.all(db, 'SELECT type, count(*) c FROM entities GROUP BY type')) byType[r.type] = r.c
  return { ok: true, dry_run: false, steps: result, entities_after: after, by_type: byType }
}

/** 自检：不写库，只校验规则可执行、关键数字是否已达目标 */
/**
 * M4c：三个字段彻底下线（医保备注 / 状态备注 / 考生编号）。
 * 用户明确要求：不展示、不统计、以后也不再用。
 * 做法：先把现值存档成 CSV（可追溯），再从 entities.data 与 field_sources 里清掉。
 * 幂等：没有残留就什么都不做，绝不覆盖存档。
 */
const RETIRED_FIELDS = ['insurance_note', 'status_note', 'exam_no']

function stepRetired(db, c) {
  const rows = dbx.all(db, `SELECT fs.id, fs.entity_id, fs.field_code, fs.value, fs.source_file,
      e.biz_key, e.display_name FROM field_sources fs LEFT JOIN entities e ON e.id=fs.entity_id
    WHERE fs.field_code IN (${RETIRED_FIELDS.map(() => '?').join(',')})`, ...RETIRED_FIELDS)
  const inData = []
  for (const e of dbx.all(db, 'SELECT id, biz_key, display_name, data FROM entities')) {
    const d = jparse(e.data, {})
    for (const f of RETIRED_FIELDS) if (d[f] !== undefined) inData.push({ id: e.id, biz_key: e.biz_key, name: e.display_name, field: f, value: String(d[f]) })
  }
  return {
    id: 'retire-fields', title: '下线三个字段（医保备注 / 状态备注 / 考生编号）',
    count: rows.length + inData.length, note: '存档后从 data 与 field_sources 清除',
    samples: [...rows.slice(0, 3).map(r => `${r.display_name || ''} ${r.field_code}=${r.value}`),
      ...inData.slice(0, 3).map(r => `${r.name} ${r.field}=${r.value}`)],
    _rows: rows, _inData: inData
  }
}
function runRetired(db, c, plan, actor) {
  if (!plan._rows.length && !plan._inData.length) return 0
  const archive = path.join(__dirname, '..', 'docs', '校准-下线字段存档.csv')
  const csv = ['类型,唯一键,姓名,字段,值,来源文件']
  for (const r of plan._rows) csv.push([r.field_code, r.biz_key || '', r.display_name || '', r.field_code, r.value, r.source_file].map(x => `"${String(x === undefined || x === null ? '' : x).replace(/"/g, '""')}"`).join(','))
  for (const r of plan._inData) csv.push(['data', r.biz_key || '', r.name || '', r.field, r.value, 'entities.data'].map(x => `"${String(x || '').replace(/"/g, '""')}"`).join(','))
  try { fs.writeFileSync(archive, '\uFEFF' + csv.join('\r\n'), 'utf8') } catch { /* 存档失败不影响主流程 */ }
  const at = dbx.now()
  db.prepare(`DELETE FROM field_sources WHERE field_code IN (${RETIRED_FIELDS.map(() => '?').join(',')})`).run(...RETIRED_FIELDS)
  for (const e of dbx.all(db, 'SELECT id, data FROM entities')) {
    const d = jparse(e.data, {})
    let hit = false
    for (const f of RETIRED_FIELDS) if (d[f] !== undefined) { delete d[f]; hit = true }
    if (hit) db.prepare('UPDATE entities SET data=?, updated_at=? WHERE id=?').run(JSON.stringify(d), at, e.id)
  }
  events.logEvent(db, { actor, action: 'calibrate-retire-fields', target_table: 'field_defs',
    field: 'enabled', new_value: RETIRED_FIELDS.join(','), source_ref: 'calibrate:retire-fields' })
  return plan._rows.length + plan._inData.length
}

function check(app, db) {
  const issues = []
  let c
  try { c = cfg(app) } catch (e) { return { ok: false, issues: ['calibrate.json 解析失败: ' + e.message] } }
  if (!Array.isArray(c.status_overrides)) issues.push('status_overrides 缺失')
  if (!c.insurance_waived || !Array.isArray(c.insurance_waived.items)) issues.push('insurance_waived.items 缺失')
  else if (c.insurance_waived.items.length !== 14) issues.push(`弃保名单应为 14 人，当前 ${c.insurance_waived.items.length}`)
  const st = dbx.one(db, `SELECT count(*) c FROM entities WHERE type='student'`).c
  const jn = dbx.one(db, `SELECT count(*) c FROM entities WHERE type='joint'`).c
  const ug = dbx.one(db, `SELECT count(*) c FROM entities WHERE type='student' AND json_extract(data,'$.category')='undergraduate'`).c
  const ct = dbx.one(db, `SELECT count(*) c FROM entities WHERE type='contact'`).c
  const waived = dbx.one(db, `SELECT count(*) c FROM entities WHERE type IN ('student','joint') AND json_extract(data,'$.insurance')='no'`).c
  const pending = dbx.one(db, `SELECT count(*) c FROM entities WHERE match_state='pending'`).c
  const teachersOld = dbx.one(db, `SELECT count(*) c FROM entities WHERE type='teacher' AND status='in_school'`).c
  return {
    ok: issues.length === 0,
    issues,
    students: st, joint: jn, undergraduate_left: ug, contacts_left: ct,
    insurance_waived: waived, pending, teacher_status_stale: teachersOld,
    targets: { students: 292, joint: 69, undergraduate_left: 0, contacts_left: 0, insurance_waived: 14, pending: 0, teacher_status_stale: 0 }
  }
}

module.exports = { plan, apply, check, majorCore, splitGrade, buildMajorAlias }


