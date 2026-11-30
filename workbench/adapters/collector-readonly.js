#!/usr/bin/env node
'use strict'
/**
 * adapters/collector-readonly.js — 收集器进度「只读」同步适配器（M4）
 *
 * 红线 1（不可越）：
 *   · 本文件内不存在任何文件写入/改名/删除调用（`--check` 会扫描自身源码计数）
 *   · 只在内存里解析收集器的两个进度快照，落库只写 workbench.db 的
 *     task_colleges / file_refs / tasks / sync_state / events
 *   · 不做常驻监听：只有用户点「刷新进度」或调用 API 时读一次
 *
 * 文件登记：
 *   · 收集器任务关联到工作台后，apply 会把收集器已提交的原表登记到 file_refs；
 *     只登记，不复制/移动文件——文件本来就在收集器/任务资料夹里。
 *
 * 设计口径：
 *   · 收集器 `submitted` = 文件已收到并匹配，本身不等于「人工确认」
 *       → 映射到 electronic_status = submitted，由人再确认成 done
 *   · 收集器 `aggregated` = 该任务已汇总 → done
 *   · 工作台已是 done（人工确认过）时，**绝不因收集器状态回退**（D10 不静默覆盖）
 *   · 找不到 collector_task_id 时按任务名相似度给建议，确认一次后写回 tasks 记住
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const dbx = require('../core/db')
const events = require('../core/events')
const { sortByCollege } = require('../../scripts/lib/college-order')

const PROGRESS_REL = path.join('collector', 'progress.json')
const TASKS_REL = path.join('collector', 'tasks.json')
const MAP_FILE = path.join(__dirname, '..', 'config', 'status-map.json')

// ---------------------------------------------------------------------------
// 只读快照
// ---------------------------------------------------------------------------

function readRaw(abs) {
  try {
    const buf = fs.readFileSync(abs)
    return {
      ok: true, size: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      mtime: fs.statSync(abs).mtime.toISOString(),
      json: JSON.parse(buf.toString('utf8'))
    }
  } catch (e) {
    return { ok: false, size: 0, sha256: '', mtime: '', error: e.code || e.message, json: null }
  }
}

function readSnapshot(app) {
  const root = app.projectRoot
  const progress = readRaw(path.join(root, PROGRESS_REL))
  const taskList = readRaw(path.join(root, TASKS_REL))
  const files = {
    progress: { path: PROGRESS_REL, ok: progress.ok, sha256: progress.sha256, mtime: progress.mtime, size: progress.size, error: progress.error || '' },
    tasks: { path: TASKS_REL, ok: taskList.ok, sha256: taskList.sha256, mtime: taskList.mtime, size: taskList.size, error: taskList.error || '' }
  }
  if (!progress.ok) return { ok: false, reason: `读取 ${PROGRESS_REL} 失败：${progress.error}`, files }
  const rawTasks = taskList.json
  const arr = Array.isArray(rawTasks) ? rawTasks : (rawTasks && Array.isArray(rawTasks.tasks) ? rawTasks.tasks : [])
  return { ok: true, files, progress: progress.json, taskList: arr }
}

// ---------------------------------------------------------------------------
// 名称归一与相似度（只为「给建议」，绝不自动关联）
// ---------------------------------------------------------------------------

function normName(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[\s"'“”‘’·•\-—_/\\()（）[\]【】,，。.、:：;；!！?？|]/g, '')
}

function bigrams(s) {
  const out = []
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2))
  return out
}

function scoreName(a, b) {
  const x = normName(a), y = normName(b)
  if (!x || !y) return 0
  if (x === y) return 100
  if (x.includes(y) || y.includes(x)) return 85
  const A = bigrams(x), B = new Set(bigrams(y))
  if (!A.length) return 0
  const hit = A.filter(g => B.has(g)).length
  return Math.round((hit / A.length) * 70)
}

function collegeKey(name) { return normName(name) }

// ---------------------------------------------------------------------------
// 任务清单
// ---------------------------------------------------------------------------

function listTasks(app) {
  const snap = readSnapshot(app)
  if (!snap.ok) return { ok: false, reason: snap.reason, files: snap.files }
  const names = {}, prints = {}
  for (const t of snap.taskList) {
    if (!t || !t.id) continue
    names[t.id] = t.name || t.title || ''
    prints[t.id] = t.fingerprint || ''
  }
  const items = Object.entries(snap.progress.tasks || {}).map(([id, t]) => {
    const colleges = Object.entries(t.colleges || {}).map(([college, v]) => ({
      college,
      status: (v && v.status) || '',
      file_name: (v && v.fileName) || '',
      file_path: (v && v.filePath) || '',
      files: Array.isArray(v && v.files)
        ? v.files.map(f => ({
            filePath: (f && f.filePath) || '', fileName: (f && f.fileName) || '',
            sourcePath: (f && f.sourcePath) || '', at: (f && f.at) || '',
          }))
        : [],
      at: (v && v.at) || '',
      manual: !!(v && v.manual),
      similarity: v && typeof v.similarity === 'number' ? v.similarity : null
    }))
    return {
      collector_task_id: id,
      name: names[id] || '',
      label: names[id] || `（历史任务 ${id}，tasks.json 已无名称）`,
      fingerprint: prints[id] || '',
      status: (t && t.status) || '',
      aggregated_at: (t && t.aggregated && t.aggregated.at) || '',
      colleges: sortByCollege(colleges),
      submitted: colleges.filter(c => c.status === 'submitted').length,
      total: colleges.length
    }
  }).sort((a, b) => String(b.aggregated_at).localeCompare(String(a.aggregated_at)))
  return {
    ok: true, items, count: items.length, files: snap.files,
    pending: (snap.progress.pending || []).length,
    ignored: (snap.progress.ignored || []).length
  }
}

/**
 * 给「收集器任务 ↔ 工作台任务」打分，仅用于给建议；不含自动关联。
 * 名称分（0–70） + 学院集合重合分（0–30）。
 */
function suggest(items, title, colleges) {
  const want = new Set((colleges || []).map(collegeKey).filter(Boolean))
  return (items || []).map(t => {
    const nameScore = scoreName(title, t.name || '')
    let overlap = 0
    if (want.size) {
      const hit = t.colleges.filter(c => want.has(collegeKey(c.college))).length
      overlap = Math.round((hit / want.size) * 30)
    }
    const score = Math.min(100, nameScore + overlap)
    return {
      collector_task_id: t.collector_task_id,
      label: t.label,
      score,
      name_score: nameScore,
      college_overlap: overlap,
      submitted: t.submitted,
      total: t.total
    }
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 5)
}

/**
 * 收集器任务关联到工作台后，把已提交的原表登记成任务文件。
 *
 * 只登记、不复制/移动文件：收集器如果已经复用工作台任务资料夹，这些文件
 * 本身就在任务文件夹里；如果还在学院目录，就作为外部来源登记，归档时按
 * 现有副本规则处理。这样「刷新收集器进度」不仅更新缴纳状态，也能在任务
 * 文件区看到各学院交来的表。
 */
function registerCollectorFiles(db, app, task, target, actor) {
  if (!task || !target) return { registered: 0, updated: 0, skipped: 0, errors: [] }
  const projectRoot = app.projectRoot
  const taskRoot = task.folder_path
    ? path.resolve(projectRoot, task.folder_path)
    : ''
  const existing = new Map(
    dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=?', task.id)
      .map(r => [String(r.file_path || '').toLowerCase(), r])
  )
  const now = dbx.now()
  let registered = 0, updated = 0, skipped = 0
  let deduped = 0
  const errors = []
  const touched = []

  const hashOf = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
  const insideTask = (abs) => {
    if (!taskRoot) return false
    const rel = path.relative(taskRoot, abs)
    return !rel.startsWith('..') && !path.isAbsolute(rel)
  }

  for (const college of target.colleges || []) {
    if (college.status !== 'submitted') continue
    const list = Array.isArray(college.files) && college.files.length
      ? college.files
      : college.file_path || college.filePath
        ? [{ filePath: college.filePath, fileName: college.file_name || college.fileName, sourcePath: '' }]
        : []
    for (const f of list) {
      const abs = String(f.filePath || '')
      if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) { skipped++; continue }
      try {
        const relPath = path.relative(projectRoot, abs)
        const insideProject = !relPath.startsWith('..') && !path.isAbsolute(relPath)
        const filePath = insideProject ? relPath.split(path.sep).join('/') : abs
        const sha = hashOf(abs)
        const size = fs.statSync(abs).size
        const mtime = fs.statSync(abs).mtime.toISOString()
        const sourcePath = String(f.sourcePath || f.source_path || '')
        const row = {
          file_sha256: sha, size_bytes: size, mtime,
          original_name: f.fileName || f.file_name || path.basename(abs),
          source: 'qq', source_ref: `collector:${target.collector_task_id}`,
          folder_role: insideTask(abs) ? 'main' : 'college',
          college: college.college || '',
          selected_for_archive: insideTask(abs) ? 1 : 0,
          source_path: sourcePath || '',
          note: '收集器同步登记（只登记，不复制）',
          registered_by: 'collector-sync', registered_at: now,
        }
        const old = existing.get(String(filePath).toLowerCase())
        if (old) {
          dbx.update(db, 'file_refs', old.id, {
            ...row, duplicate_of: old.duplicate_of || '',
            version_tag: old.version_tag || 'draft',
          })
          updated++
          touched.push({ id: old.id, sha, filePath })
        } else {
          const newId = dbx.newId('fr')
          dbx.insert(db, 'file_refs', {
            id: newId, task_id: task.id, folder_id: '',
            file_path: filePath, version_tag: 'draft', duplicate_of: '',
            file_kind: 'file', memo_file_id: '', doc_key: '',
            ...row,
          })
          registered++
          touched.push({ id: newId, sha, filePath })
        }
      } catch (e) {
        errors.push({ file: abs, error: e.message })
      }
    }
  }
  // 同一内容已经在任务资料夹里登记时，把 QQ 下载/旧收集资料夹/学院原件的
  // 同 SHA 副本标成 duplicate，不参与归档；原件不删除，只降级为来源线索。
  if (touched.length) {
    for (const item of touched) {
      const rows = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? AND file_sha256=?', task.id, item.sha)
      for (const row of rows) {
        if (row.id === item.id || !row.selected_for_archive) continue
        const abs = path.resolve(projectRoot, row.file_path || '')
        if (insideTask(abs)) continue
        dbx.update(db, 'file_refs', row.id, {
          selected_for_archive: 0, duplicate_of: item.id,
          note: [row.note, '收集器已收录，旧副本不参与归档'].filter(Boolean).join('；'),
        })
        deduped++
      }
    }
  }
  if (registered || updated) {
    events.logEvent(db, {
      actor, action: 'sync-collector-files', target_table: 'file_refs', target_id: task.id,
      new_value: `收集器文件登记 ${registered} 个、刷新 ${updated} 个、旧副本降级 ${deduped} 个`,
      source_ref: `collector:${target.collector_task_id}`,
    })
  }
  return { registered, updated, skipped, deduped, errors }
}


function readMap() {
  try {
    const m = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'))
    return { ok: true, map: m }
  } catch (e) {
    return { ok: false, reason: `status-map.json 读取失败：${e.message}`, map: { collector: {}, default: 'unknown', preserve_confirmed: [] } }
  }
}

function mapElectronic(m, collectorStatus) {
  const table = m.collector || {}
  const key = collectorStatus == null ? '' : String(collectorStatus)
  if (Object.prototype.hasOwnProperty.call(table, key)) return table[key]
  return m.default || 'unknown'
}

// ---------------------------------------------------------------------------
// 预览 / 应用
// ---------------------------------------------------------------------------

function resolveTarget(db, app, opts) {
  const task = opts.task_id ? dbx.get(db, 'tasks', opts.task_id) : null
  if (!task) return { ok: false, reason: '任务不存在' }

  const list = listTasks(app)
  if (!list.ok) return { ok: false, reason: list.reason, files: list.files, list }

  const explicit = String(opts.collector_task_id || '').trim()
  const linked = String(task.collector_task_id || '').trim()
  const wanted = explicit || linked
  const myColleges = dbx.all(db, 'SELECT college FROM task_colleges WHERE task_id=?', task.id).map(r => r.college)
  let target = wanted ? list.items.find(t => t.collector_task_id === wanted) || null : null
  let matched_by = explicit ? 'explicit' : (linked ? 'linked' : 'none')
  let suggestions = []

  if (explicit && !target) {
    // 明确指定了不存在的收集器任务：报错，别让人以为预览成功
    return { ok: false, reason: `收集器进度里没有任务 ${explicit}`, list, files: list.files }
  }
  if (wanted && !target) {
    // 关联的收集器任务已从进度里消失
    matched_by = 'stale'
    suggestions = suggest(list.items, task.title, myColleges)
  } else if (!target) {
    suggestions = suggest(list.items, task.title, myColleges)
    if (suggestions.length && suggestions[0].score >= 60) {
      target = list.items.find(t => t.collector_task_id === suggestions[0].collector_task_id) || null
      matched_by = 'suggested'
    }
  }

  return { ok: true, task, list, target, matched_by, suggestions }
}

function preview(app, db, opts = {}) {
  const r = resolveTarget(db, app, opts)
  if (!r.ok) return { ok: false, reason: r.reason, files: r.files }
  const mapR = readMap()
  const map = mapR.map
  const preserve = new Set((map.preserve_confirmed || []).map(String))
  const target = r.target
  const rows = dbx.all(db, 'SELECT * FROM task_colleges WHERE task_id=? ORDER BY college', r.task.id)

  const byKey = new Map()
  for (const c of (target ? target.colleges : [])) byKey.set(collegeKey(c.college), c)

  const out = rows.map(row => {
    const hit = byKey.get(collegeKey(row.college)) || null
    if (hit) byKey.delete(collegeKey(row.college))
    const current = String(row.electronic_status || 'unknown')
    let mapped = hit ? mapElectronic(map, hit.status) : 'unknown'
    let action = 'same'
    if (!hit) action = current === 'done' ? 'keep' : 'missing'
    else if (current === mapped) action = 'same'
    else if (preserve.has(current) && mapped !== current) action = 'keep'
    else action = 'update'
    return {
      college_id: row.id, college: row.college, selected: row.selected, mode: row.mode,
      current, collector_status: hit ? hit.status : '', mapped: action === 'keep' ? current : mapped,
      action,
      file_name: hit ? hit.file_name : '', at: hit ? hit.at : '',
      synced_at: row.electronic_synced_at || ''
    }
  })

  const extras = [...byKey.values()].map(c => ({
    college: c.college, status: c.status, file_name: c.file_name, at: c.at,
    mapped: mapElectronic(map, c.status)
  }))

  const summary = {
    colleges: rows.length,
    update: out.filter(x => x.action === 'update').length,
    same: out.filter(x => x.action === 'same').length,
    keep: out.filter(x => x.action === 'keep').length,
    missing: out.filter(x => x.action === 'missing').length,
    extras: extras.length
  }

  return {
    ok: true, dry_run: true, applied: false,
    task: { id: r.task.id, title: r.task.title, collector_task_id: r.task.collector_task_id || '' },
    collector: {
      collector_task_id: target ? target.collector_task_id : '',
      label: target ? target.label : '', status: target ? target.status : '',
      known_name: target ? !!target.name : false
    },
    matched_by: r.matched_by,
    requires_confirm: r.matched_by === 'suggested' || r.matched_by === 'none' || r.matched_by === 'stale',
    suggestions: r.suggestions,
    rows: sortByCollege(out), extras, summary,
    files: r.list.files,
    map_source: 'workbench/config/status-map.json',
    note: '只读预览，未写库；apply 更新 task_colleges.electronic_status、tasks.collector_task_id，并把收集器原表登记到 file_refs；不复制/移动收集器任何文件'
  }
}

function apply(app, db, opts = {}) {
  const p = preview(app, db, opts)
  if (!p.ok) return p
  if (!p.collector.collector_task_id) {
    return { ok: false, reason: '还没有确定对应的收集器任务；请先选一个 collector_task_id 再同步', suggestions: p.suggestions }
  }
  const actor = opts.actor || 'user'
  const chosen = p.collector.collector_task_id
  const todo = p.rows.filter(x => x.action === 'update')
  const target = resolveTarget(db, app, opts).target

  const out = dbx.tx(db, () => {
    const at = dbx.now()
    const eventIds = []
    for (const x of todo) {
      dbx.update(db, 'task_colleges', x.college_id, {
        electronic_status: x.mapped, electronic_synced_at: at, updated_at: at
      })
      eventIds.push(events.logEvent(db, {
        actor, action: 'sync-collector', target_table: 'task_colleges',
        target_id: x.college_id, field: 'electronic_status',
        old_value: x.current, new_value: x.mapped,
        source_ref: `collector:${chosen}/${x.collector_status || 'none'}`
      }))
    }
    if (String(p.task.collector_task_id || '') !== chosen) {
      dbx.update(db, 'tasks', p.task.id, { collector_task_id: chosen, updated_at: at })
      eventIds.push(events.logEvent(db, {
        actor, action: 'link-collector', target_table: 'tasks', target_id: p.task.id,
        field: 'collector_task_id', old_value: p.task.collector_task_id || '', new_value: chosen
      }))
    }
    eventIds.push(events.logEvent(db, {
      actor, action: 'sync-collector-summary', target_table: 'tasks', target_id: p.task.id,
      new_value: `更新 ${todo.length} 个学院 / 保留 ${p.summary.keep} / 收集器无记录 ${p.summary.missing} / 额外 ${p.summary.extras}`,
      source_ref: `collector:${chosen}`
    }))

    // 关联任务不只同步「缴纳情况」，也把收集器已收到的原表登记到任务文件区。
    const fullTask = dbx.get(db, 'tasks', p.task.id)
    const fileSync = registerCollectorFiles(db, app, fullTask, target, actor)

    const stateId = `sync-collector-${p.task.id}`
    const patch = {
      kind: 'collector_progress', last_sync_at: at,
      last_hash: p.files.progress.sha256, last_report_path: '', state: 'fresh'
    }
    const exists = dbx.get(db, 'sync_state', stateId)
    if (exists) dbx.update(db, 'sync_state', stateId, patch)
    else dbx.insert(db, 'sync_state', { id: stateId, ...patch })

    return { event_ids: eventIds, file_sync: fileSync }
  })

  return {
    ok: true, dry_run: false, applied: true,
    task: p.task, collector: p.collector, matched_by: p.matched_by,
    changed: todo.map(x => ({ college: x.college, from: x.current, to: x.mapped, collector_status: x.collector_status })),
    kept: p.rows.filter(x => x.action === 'keep').map(x => ({ college: x.college, current: x.current })),
    missing: p.rows.filter(x => x.action === 'missing').map(x => x.college),
    extras: p.extras, summary: p.summary,
    event_ids: out.event_ids, files: p.files, file_sync: out.file_sync
  }
}

// ---------------------------------------------------------------------------
// 自检（--check 用）
// ---------------------------------------------------------------------------

const FORBIDDEN = /fs\.(writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rename|renameSync|mkdir|mkdirSync|rm|rmSync|copyFile|copyFileSync|createWriteStream)\s*\(/g

function check(app) {
  const issues = []
  const snap = readSnapshot(app)
  if (!snap.ok) issues.push(snap.reason)
  const mapR = readMap()
  if (!mapR.ok) issues.push(mapR.reason)
  const map = mapR.map || {}
  if (!map.collector || typeof map.collector !== 'object') issues.push('status-map.json 缺 collector 映射表')
  if (!map.default) issues.push('status-map.json 缺 default')
  if (!Array.isArray(map.preserve_confirmed)) issues.push('status-map.json 缺 preserve_confirmed')

  let writeCalls = 0
  try {
    const src = fs.readFileSync(__filename, 'utf8')
    const hits = src.match(FORBIDDEN)
    writeCalls = hits ? hits.length : 0
  } catch (e) {
    issues.push(`无法读取自身源码做只读校验：${e.message}`)
  }
  if (writeCalls) issues.push(`本适配器出现 ${writeCalls} 处写调用，违反只读红线`)

  const list = snap.ok ? listTasks(app) : { items: [] }
  return {
    ok: issues.length === 0,
    issues,
    write_calls: writeCalls,
    files: snap.files,
    collector_tasks: (list.items || []).length,
    collector_colleges: (list.items || []).reduce((n, t) => n + t.total, 0),
    map: { collector_keys: Object.keys(map.collector || {}), default: map.default || '', preserve_confirmed: map.preserve_confirmed || [] }
  }
}

module.exports = {
  PROGRESS_REL, TASKS_REL, MAP_FILE,
  readSnapshot, listTasks, suggest, scoreName, normName,
  readMap, mapElectronic, preview, apply, check
}
