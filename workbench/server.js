#!/usr/bin/env node
'use strict'
/**
 * server.js — 本地工作台唯一入口（:6920，零依赖）
 *
 * 硬规则：
 *   · 单写者：只有本进程写 workbench.db；工具/脚本一律走 /api/*
 *   · 所有写操作默认 dry_run=true，只有 dry_run:false 才落盘
 *   · 所有写同时写 events
 *   · 不改任何既有文件；不改 collector 的任何 JSON；不移动/删除任何原始文件
 *   · 端口/路径/环节/字典/文件夹规则全从 config/*.json 读，不硬编码
 *
 * M1b 新增：加法环节、模糊日期、人机同写导入、结项双出口与任务链、
 *           任务文件夹绑定、sha256 去重、最终归档人工确认、例程任务。
 * M1c 新增：新建任务三大类（配置驱动）、AI 待办「暂存→逐条确认」队列
 *           （含 inbox 文件通道）、日历周期筛选与按天聚合、tasks.task_kind。
 * M2 新增：工具台插件运行时（manifest 扫描 / 子进程 stdin-stdout JSON / 超时回收 /
 *           preview→run / tool_runs / 产出归属登记），工具与收集器代码完全隔离。
 * M2b 新增：只读本地文件浏览 API（弹窗选路径）、工具独立页静态服务；
 *           工作台主界面只保留工具卡片入口与全局运行记录，工具 UI 归工具目录自维护。
 * M3 新增：主数据域（学号唯一键 / 字段注册表 / 待匹配区 / 视图统计 / 凭证 / 联系人）、
 *          配置驱动的 inbox 只读导入（preview→apply→rollback）、Excel 镜像与逐项核查。
 * M4 新增：收集器进度只读同步（只读两个快照 + 名称/学院重合建议 + 人工确认后记住）、
 *          学院纸质多选批量标记、统一核对清单（身份 / 字段 / 镜像三类人工裁决）。
 * M6c 新增：例程日程（routine_schedules / routine_runs）、进程内调度器、
 *          当天唯一子任务、工具自动执行与开机补跑；例程专属信息卡/工具调度卡。
 *
 * 用法：
 *   node workbench/server.js            启动服务
 *   node workbench/server.js --check    自检（幂等建表 + 迁移 + 元数据种子，不写业务数据）
 */

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

const dbx = require('./core/db')
const metadata = require('./core/metadata')
const events = require('./core/events')
const sm = require('./core/state-machine')
const backup = require('./core/backup')
const dueDate = require('./core/due-date')
const folders = require('./core/folders')
const { sortColleges, sortByCollege, setOrderList } = require('../scripts/lib/college-order')
const chain = require('./core/chain')
const library = require('./core/library')
const ledger = require('./core/ledger')
const toolRunner = require('./core/tool-runner')
const fsBrowser = require('./core/fs-browser')
const toolAssets = require('./core/tool-assets')
const query = require('./core/query')
const excelIn = require('./adapters/excel-in')
const excelOut = require('./adapters/excel-out')
const collectorRO = require('./adapters/collector-readonly')
const syncCheck = require('./core/sync-check')
const calibrate = require('./core/calibrate')
const entityOps = require('./core/entity-ops')
const review = require('./core/review')
const routineSchedule = require('./core/routine-schedule')
const routinePeriod = require('./core/routine-period')

const ROOT = path.resolve(__dirname, '..')
const app = JSON.parse(fs.readFileSync(path.join(__dirname, 'config', 'app.json'), 'utf8'))
app.projectRoot = ROOT
// 测试/并行实例用：只换库和端口，不碰正式 6920 进程
if (process.env.WORKBENCH_DB) app.dbPath = process.env.WORKBENCH_DB
if (process.env.WORKBENCH_PORT) app.port = Number(process.env.WORKBENCH_PORT) || app.port
// 手机/平板访问：config/app.json 的 lan=true 时绑 0.0.0.0（仅局域网可达），默认只绑本机
if (process.env.WORKBENCH_LAN) app.lan = process.env.WORKBENCH_LAN !== '0'
if (process.env.WORKBENCH_HOST) app.host = process.env.WORKBENCH_HOST

const UI_DIR = path.join(__dirname, 'ui')

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function send(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', c => {
      size += c.length
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (e) { reject(new Error('JSON 解析失败: ' + e.message)) }
    })
    req.on('error', reject)
  })
}

function isApply(body) {
  return !!(body && (body.dry_run === false || body.apply === true))
}

/** 运行日志的物理路径：只认 data/tool-logs 下的文件，别的一概不动。 */
function runLogFile(logPath) {
  if (!logPath) return ''
  const abs = path.isAbsolute(logPath) ? logPath : path.resolve(app.projectRoot, logPath)
  const base = path.normalize(path.join(app.projectRoot, 'workbench', 'data', 'tool-logs'))
  const norm = path.normalize(abs)
  if (!norm.startsWith(base + path.sep)) return ''
  try { return fs.existsSync(norm) ? norm : '' } catch { return '' }
}
function actorOf(body) { return (body && body.actor) || 'user' }
function parsePath(req) {
  const u = new URL(req.url, `http://${app.host}:${app.port}`)
  return { p: u.pathname.replace(/\/+$/, '') || '/', q: u.searchParams }
}
function probe(url, timeout = 1500) {
  return new Promise(resolve => {
    let done = false
    const finish = r => { if (!done) { done = true; resolve(r) } }
    try {
      const r = http.get(url, { timeout }, resp => {
        resp.resume()
        finish({ online: true, status: resp.statusCode })
      })
      r.on('timeout', () => { r.destroy(); finish({ online: false, status: 0, reason: 'timeout' }) })
      r.on('error', e => finish({ online: false, status: 0, reason: e.code || e.message }))
    } catch (e) { finish({ online: false, status: 0, reason: e.message }) }
  })
}
function jparse(s, fallback) { try { return JSON.parse(s || '') } catch { return fallback } }

/**
 * W20：运行日志体积统计与清理。
 * 日志分三处：项目根 logs/（工作台、监听、收集器）、workbench/tools 各自目录、workbench/data/tool-logs。
 * 正在被进程写的 .log/.err 一律截断（保留文件句柄），历史 .jsonl / 轮转日志按天数删除。
 */
const LOG_SCOPES = [
  { scope: 'app', label: '工作台 / 监听日志（logs/）', truncate: true,
    root: () => path.join(app.projectRoot, 'logs') },
  { scope: 'tool', label: '工具自己的日志（workbench/tools）',
    root: () => path.join(app.projectRoot, 'workbench', 'tools'),
    filter: p => /\.(log|err|jsonl)$/i.test(p) || /[\\/]logs?[\\/]/i.test(p) },
  { scope: 'run', label: '工具运行记录（workbench/data/tool-logs）',
    root: () => path.join(app.projectRoot, 'workbench', 'data', 'tool-logs') }
]
function logWalk(dir, out, filter, depth = 0) {
  if (depth > 6) return
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of ents) {
    const abs = path.join(dir, e.name)
    if (e.isDirectory()) logWalk(abs, out, filter, depth + 1)
    else if (!filter || filter(abs)) out.push(abs)
  }
}
function logStat() {
  const items = LOG_SCOPES.map(s => {
    const files = []
    logWalk(s.root(), files, s.filter)
    let bytes = 0, newest = 0
    for (const f of files) {
      try { const st = fs.statSync(f); bytes += st.size; if (st.mtimeMs > newest) newest = st.mtimeMs } catch { /* ignore */ }
    }
    return { scope: s.scope, label: s.label, dir: folders.toRel(app, s.root()),
      files: files.length, bytes, newest: newest ? new Date(newest).toISOString() : '', truncate: !!s.truncate }
  })
  return { ok: true, items, total: items.reduce((n, x) => n + x.bytes, 0) }
}
function logClean(scope, keepDays, apply) {
  const cut = Number(keepDays) > 0 ? Date.now() - Number(keepDays) * 86400000 : 0
  const picked = LOG_SCOPES.filter(x => scope === 'all' || x.scope === scope)
  const out = { ok: true, dry_run: !apply, applied: !!apply, keep_days: Number(keepDays) || 0,
    freed: 0, files: 0, truncated: [], deleted: [], skipped: [] }
  for (const s of picked) {
    const files = []
    logWalk(s.root(), files, s.filter)
    for (const abs of files) {
      let st
      try { st = fs.statSync(abs) } catch { continue }
      if (cut && st.mtimeMs >= cut) continue
      const rel = folders.toRel(app, abs)
      const isLive = s.truncate && /\.(log|err)$/i.test(abs)
      out.freed += st.size
      out.files++
      if (!apply) { (isLive ? out.truncated : out.deleted).push(rel); continue }
      try {
        if (isLive) fs.truncateSync(abs, 0)
        else fs.unlinkSync(abs)
        ;(isLive ? out.truncated : out.deleted).push(rel)
      } catch (e) {
        out.freed -= st.size
        out.files--
        out.skipped.push({ file: rel, reason: e.code || e.message })
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// M6c：例程日程（一个例程一条 routine_schedules；当天一条子任务，多次启动只刷新同一条）
// ---------------------------------------------------------------------------

function sanitizeRoutineName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 80) || '例程任务'
}
function routineRules() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config', 'routine-rules.json'), 'utf8')) || {} }
  catch { return {} }
}
function routineDefaultRoot(title) {
  const root = String(routineRules().routineRoot || folders.filesConfig(app).routineRoot || 'QQ_files/研究生处/长期任务')
    .replace(/\\/g, '/').replace(/\/+$/, '')
  return `${root}/${sanitizeRoutineName(title)}`
}
function routineSemesterStart(row) {
  const params = routinePeriod.paramsOf(row)
  return String(params.semester_start || routineRules().semesterStart || '').trim()
}
function routinePeriodKind(schedule, routine) {
  return routinePeriod.periodKind(schedule, routine && routine.routine_kind)
}
function routinePeriodLabel(schedule, routine, runDate) {
  return routinePeriod.labelFor(routinePeriodKind(schedule, routine), runDate, routineSemesterStart(schedule))
}
function routineTimeDefaults(kind = 'daily') {
  const k = String(kind || 'daily').trim().toLowerCase()
  if (k === 'weekly') return { freq: 'weekly', times: ['09:00'], days: [1], month_day: 1, catchup_days: 7, data_offset_days: -1 }
  if (k === 'monthly') return { freq: 'monthly', times: ['09:00'], days: [1, 2, 3, 4, 5, 6, 0], month_day: 1, catchup_days: 7, data_offset_days: -1 }
  // 按学期/学年/自定义没有固定日历节拍，按“手动例程”处理：可手动运行，但调度器不自动触发。
  if (['semester', 'year', 'custom', 'manual'].includes(k)) {
    return { freq: 'manual', times: ['09:00'], days: [1, 2, 3, 4, 5, 6, 0], month_day: 1, catchup_days: 7, data_offset_days: -1 }
  }
  return { freq: 'daily', times: ['09:00', '15:00'], days: [1, 2, 3, 4, 5, 6, 0], month_day: 1, catchup_days: 7, data_offset_days: -1 }
}
function routinePublic(row) {
  if (!row) return null
  const t = routineSchedule
  const freq = t.normalizeFreq(row.freq)
  const params = routinePeriod.paramsOf(row)
  return {
    ...row,
    params,
    semester_start: String(params.semester_start || routineRules().semesterStart || ''),
    freq,
    freq_label: ({ daily: '按天', weekly: '按周', monthly: '按月', manual: '手动（不自动运行）' })[freq] || freq,
    month_day: t.normalizeMonthDay(row.month_day),
    times: t.normalizeTimes(row.times_json),
    days: t.normalizeDays(row.days_json),
    next_run_display: t.displayLocal(row.next_run_at),
    last_run_display: t.displayLocal(row.last_run_at)
  }
}
function routineScheduleRow(db, taskId) {
  return dbx.one(db, 'SELECT * FROM routine_schedules WHERE task_id=?', String(taskId || ''))
}
/**
 * 给例程任务补一条日程。新例程默认启用；历史例程迁移时默认暂停，避免升级后突然自动建任务。
 */
function ensureRoutineSchedule(db, task, opts = {}) {
  if (!task || !Number(task.is_routine || 0)) return null
  const old = routineScheduleRow(db, task.id)
  if (old) return old
  const d = routineTimeDefaults(opts.routine_kind || task.routine_kind || 'daily')
  const at = dbx.now()
  const manual = d.freq === 'manual'
  const enabledValue = opts.enabled === undefined ? (manual ? 0 : (opts.legacy ? 0 : 1)) : (opts.enabled ? 1 : 0)
  const row = {
    id: dbx.newId('rs'), task_id: task.id, freq: d.freq,
    month_day: d.month_day,
    days_json: JSON.stringify(d.days), times_json: JSON.stringify(d.times),
    timezone: 'Asia/Shanghai', enabled: enabledValue,
    tool_id: '', profile_code: '', output_root: routineDefaultRoot(task.title),
    data_offset_days: d.data_offset_days, catchup_days: d.catchup_days,
    params_json: '{}', next_run_at: '', last_run_at: '', last_error: '',
    created_at: at, updated_at: at
  }
  row.next_run_at = row.enabled ? routineSchedule.nextRunAt(row) : ''
  dbx.insert(db, 'routine_schedules', row)
  events.logEvent(db, { actor: opts.actor || 'system', action: 'routine-schedule-create',
    target_table: 'routine_schedules', target_id: row.id,
    new_value: `${task.title}｜${row.freq}｜${row.times_json}｜${row.enabled ? '启用' : '暂停'}` })
  return row
}
function ensureAllRoutineSchedules(db) {
  // 只给真正的例程补日程；历史数据里有 is_routine=1 但 task_kind=flow 的脏标记，不能算例程
  const tasks = dbx.all(db, "SELECT * FROM tasks WHERE is_routine=1 AND (task_kind='routine' OR task_kind='')")
  let n = 0
  for (const t of tasks) {
    if (!routineScheduleRow(db, t.id)) {
      ensureRoutineSchedule(db, t, { legacy: true, actor: 'system' })
      n++
    }
  }
  // 清孤儿：任务已删、或 task_kind 不是例程的日程/运行记录
  const orphanS = db.prepare('DELETE FROM routine_schedules WHERE task_id NOT IN (SELECT id FROM tasks)').run().changes
  const badS = db.prepare("DELETE FROM routine_schedules WHERE task_id IN (SELECT id FROM tasks WHERE task_kind<>'routine' AND task_kind<>'')").run().changes
  const orphanR = db.prepare('DELETE FROM routine_runs WHERE routine_task_id NOT IN (SELECT id FROM tasks)').run().changes
  const staleR = db.prepare('DELETE FROM routine_runs WHERE schedule_id NOT IN (SELECT id FROM routine_schedules)').run().changes
  return { added: n, cleaned: Number(orphanS || 0) + Number(badS || 0) + Number(orphanR || 0) + Number(staleR || 0) }
}
function routineSubtaskRef(scheduleId, runDate) {
  return `routine:${scheduleId}:${runDate}`
}
function routineStatsDate(schedule, runDate) {
  return routineSchedule.addDays(runDate, Number(schedule.data_offset_days || 0))
}
/**
 * 同一周已有周期文件夹时优先复用用户改过名的那个。
 * 历史手工把「第13周」文件夹改成 11.23-11.28，代码再算 11.23-11.27 不能因此多建一份。
 */
function routineExistingPeriodFolder(schedule, label) {
  const root = String((schedule && schedule.output_root) || '').replace(/\/+$/, '')
  const m = String(label || '').match(/(\d{2}\.\d{1,2}\.\d{1,2}).*（第(\d+)周）/)
  if (!root || !m) return ''
  const abs = path.resolve(ROOT, root)
  try {
    const hit = fs.readdirSync(abs, { withFileTypes: true })
      .find(x => x.isDirectory() && x.name.startsWith(m[1]) && x.name.includes(`（第${m[2]}周）`))
    return hit ? `${root}/${hit.name}` : ''
  } catch { return '' }
}
function routineChildFolder(schedule, runDate, routine) {
  const root = String(schedule.output_root || '').replace(/\/+$/, '')
  const label = routinePeriod.folderName(
    routinePeriodKind(schedule, routine),
    runDate,
    routineSemesterStart(schedule)
  )
  const existing = routineExistingPeriodFolder(schedule, label)
  if (existing) return existing
  return root ? `${root}/${label}` : label
}
function routineTitle(task, runDate, statsDate, periodLabel) {
  const base = String(task.title || '例程任务')
  const suffix = periodLabel || runDate
  return statsDate && statsDate !== runDate
    ? `${base} ${suffix}（统计 ${statsDate}）`
    : `${base} ${suffix}`
}
function routineToolParams(schedule, runDate, routine) {
  const statsDate = routineStatsDate(schedule, runDate)
  const extra = jparse(schedule.params_json, {}) || {}
  if (schedule.tool_id === 'group-stats' || !schedule.tool_id) {
    return {
      ...extra,
      profile: schedule.profile_code || extra.profile || 'dorm-return',
      stats_date: statsDate,
      output_dir: routineChildFolder(schedule, runDate, routine)
    }
  }
  return { ...extra, output_dir: extra.output_dir || routineChildFolder(schedule, runDate, routine) }
}


// ---------------------------------------------------------------------------
// 初始化与自检
// ---------------------------------------------------------------------------

function init(db) {
  const before = dbx.check(db)
  const migrations = dbx.ensureSchema(db)
  const seeded = metadata.seedAll(db, app)
  query.seedViews(db) // M3：幂等插入内置查询/统计视图，不覆盖用户改过的口径
  query.patchViewSpecs(db) // M4c：字段下线后，自动把视图里对它的引用摘掉（幂等）
  normalizeTaskStatuses(db)
  normalizePhaseStates(db)
  seedAllTaskPitfalls(db)
  try { library.migrateLegacyCards(app, db) } catch (e) { console.warn('[library] legacy card migration:', e.message) }
  const after = dbx.check(db)
  return { seeded, migrations, initialized: !before.ok || before.counts.dicts === 0, check: after }
}

/**
 * 2026-11-24：任务级踩坑提醒播种。
 * 新建任务/历史任务第一次补齐时，只把风险库里 phase_code 命中本任务已有环节、
 * 且显式勾选 auto_add=1 的条目复制一份。默认 auto_add=0，不自动带入。
 * 之后任务里的提醒可独立增删改；pitfalls_seeded=1 后不再自动补，删掉不会复活。
 */
function seedTaskPitfalls(db, task, phases, at) {
  if (!task || Number(task.pitfalls_seeded) === 1) return 0
  const phaseKeys = new Set((phases || []).flatMap(p => [String(p.code || ''), String(p.name || '')]).filter(Boolean))
  const risks = dbx.all(db, 'SELECT * FROM risk_library WHERE enabled=1 AND COALESCE(auto_add,0)=1 ORDER BY created_at')
    .filter(r => phaseKeys.has(String(r.phase_code || '').trim()))
  let n = 0
  for (const r of risks) {
    dbx.insert(db, 'task_pitfalls', {
      id: dbx.newId('tp'), task_id: task.id, phase_code: r.phase_code || '',
      title: r.title || '踩坑提醒', symptom: r.symptom || '', root_cause: r.root_cause || '',
      prevention_check_json: r.prevention_check_json || '[]', source_risk_id: r.id || '',
      created_at: at, updated_at: at
    })
    n++
  }
  db.prepare('UPDATE tasks SET pitfalls_seeded=1, updated_at=? WHERE id=?').run(at, task.id)
  return n
}

/** 启动时给 pitfalls_seeded=0 的历史任务补一次；幂等。--check 不写业务数据。 */
function seedAllTaskPitfalls(db) {
  if (process.argv.includes('--check')) return 0
  const at = dbx.now()
  let n = 0
  for (const t of dbx.all(db, 'SELECT * FROM tasks WHERE pitfalls_seeded=0')) {
    const phases = dbx.all(db, 'SELECT * FROM task_phases WHERE task_id=? ORDER BY sort_order', t.id)
    n += seedTaskPitfalls(db, t, phases, at)
  }
  return n
}

/**
 * M5e：任务状态只用 doing / done / cancelled 三个。
 * 历史值（draft 草稿 / planned 已规划 / blocked 被阻塞 / reviewing 待复核）一次性归到 doing。
 * 幂等；`--check` 里不跑（自检不许写业务数据）。
 */
function normalizeTaskStatuses(db) {
  if (process.argv.includes('--check')) return 0
  const legacy = ['draft', 'planned', 'blocked', 'reviewing']
  const at = dbx.now()
  let n = 0
  const has = dbx.one(db, "SELECT count(*) c FROM tasks WHERE status IN ('draft','planned','blocked','reviewing')")
  if (has && has.c) {
    n = db.prepare(`UPDATE tasks SET status='doing', updated_at=? WHERE status IN ('draft','planned','blocked','reviewing')`).run(at).changes
    if (n) events.logEvent(db, { actor: 'system', action: 'migrate-task-status',
      target_table: 'tasks', target_id: '', new_value: `${n} 条历史状态归到 doing（草稿/已规划/被阻塞/待复核 → 进行中）` })
  }
  // 字典同步收敛：界面下拉里不该再出现 draft/planned/blocked/reviewing
  const del = db.prepare("DELETE FROM dicts WHERE kind='task_status' AND code NOT IN ('doing','done','cancelled')").run().changes
  if (del) events.logEvent(db, { actor: 'system', action: 'migrate-task-status-dict',
    target_table: 'dicts', target_id: '', new_value: `task_status 字典收敛为 3 个，删掉 ${del} 个历史码` })
  return n
}

/** 环节只保留 pending / doing / done；历史 skipped 一次性归到 done，字典删掉 skip。 */
function normalizePhaseStates(db) {
  if (process.argv.includes('--check')) return 0
  const at = dbx.now()
  let n = 0
  const has = dbx.one(db, "SELECT count(*) c FROM task_phases WHERE state='skipped'")
  if (has && has.c) {
    n = db.prepare("UPDATE task_phases SET state='done', updated_at=? WHERE state='skipped'").run(at).changes
    if (n) events.logEvent(db, { actor: 'system', action: 'migrate-phase-skip',
      target_table: 'task_phases', target_id: '', new_value: `${n} 条历史「跳过」归到「已完成」；环节现在只有待办/进行中/已完成` })
  }
  const del = db.prepare("DELETE FROM dicts WHERE kind='phase_state' AND code NOT IN ('pending','doing','done')").run().changes
  if (del) events.logEvent(db, { actor: 'system', action: 'migrate-phase-dict',
    target_table: 'dicts', target_id: '', new_value: `phase_state 字典收敛为 3 个，删掉 ${del} 个历史码` })
  return n
}

function selfCheck() {
  const db = dbx.openDb(app)
  const issues = []
  let info
  try {
    info = init(db)
    if (!info.check.ok) issues.push(`缺表: ${info.check.missing.join(', ')}`)
    if (info.check.missingColumns.length) issues.push(`缺列: ${info.check.missingColumns.join(', ')}`)
    const fdCount = dbx.one(db, 'SELECT count(*) c FROM field_defs').c
    if (fdCount === 0) issues.push('field_defs 为空')
    const badFds = dbx.all(db, "SELECT id FROM field_defs WHERE code='' OR label='' OR entity_type=''")
    if (badFds.length) issues.push(`field_defs 有 ${badFds.length} 条无效定义`)
    const linkCount = dbx.one(db, 'SELECT count(*) c FROM links').c
    if (linkCount === 0) issues.push('links 为空')
    // 新增配置文件可解析
    for (const f of ['files.json', 'phase-catalog.json', 'due-rules.json', 'file-rules.json',
      'task-kinds.json', 'calendar.json', 'fs-browser.json', 'import-rules.json',
      'routine-rules.json',
      'field_defs.seed.json']) {
      try { JSON.parse(fs.readFileSync(path.join(__dirname, 'config', f), 'utf8')) }
      catch (e) { issues.push(`配置解析失败 ${f}: ${e.message}`) }
    }
    const cat = metadata.getPhaseCatalog(app)
    if (!cat.phases || cat.phases.length === 0) issues.push('phase-catalog 环节池为空')
    if (cat.selection_mode !== 'additive') issues.push('phase-catalog 不是加法模式')
    const kinds = metadata.getTaskKinds(app)
    if (!kinds.kinds || kinds.kinds.length === 0) issues.push('task-kinds 大类为空')
    if (!(kinds.kinds || []).some(k => k.code === kinds.default_code)) issues.push('task-kinds 默认大类不存在')
    const calCfg = metadata.getCalendarConfig(app)
    if (!calCfg.ranges || calCfg.ranges.length === 0) issues.push('calendar 周期为空')
    // M2：工具 manifest 结构与入口校验（扫描 tools/*，_template 不算工具）
    const toolList = toolRunner.listTools()
    const badTools = toolList.filter(t => (t.issues || []).length || t.parse_error)
    if (badTools.length) {
      issues.push(`工具 manifest 问题: ${badTools.map(t =>
        `${t.id}: ${t.parse_error || (t.issues || []).join(', ')}`).join('; ')}`)
    }
    for (const t of toolList) {
      if (t.default_dry_run !== true) issues.push(`工具 ${t.id} 的 default_dry_run 不是 true`)
    }
    // M2b：文件浏览器与工具独立页
    const fb = fsBrowser.check()
    issues.push(...fb.issues)
    for (const rel of ['config/contacts.xlsx', 'config/settings.json', 'collector/progress.json']) {
      if (!fs.existsSync(path.join(ROOT, rel))) issues.push(`既有文件缺失: ${rel}`)
    }
    // M3：导入规则与字段注册表结构校验
    const impCfg = excelIn.rules(app)
    if (!Array.isArray(impCfg.rules) || !impCfg.rules.length) issues.push('import-rules 规则为空')
    const badRules = (impCfg.rules || []).filter(r => !r.id || !r.file || !r.sheet || !r.entity_type || !r.columns)
    if (badRules.length) issues.push(`import-rules 有 ${badRules.length} 条规则缺字段`)
    const fdSeed = JSON.parse(fs.readFileSync(path.join(__dirname, 'config', 'field_defs.seed.json'), 'utf8'))
    if (!Array.isArray(fdSeed) || fdSeed.length < 10) issues.push('field_defs.seed.json 字段过少')
    const m3Tables = ['entities', 'field_sources', 'entity_contacts', 'entity_candidates',
      'import_batches', 'mapping_templates', 'views', 'credentials', 'sync_state']
    const missM3 = m3Tables.filter(t => !(t in info.check.counts))
    if (missM3.length) issues.push(`M3 缺表: ${missM3.join(', ')}`)
    // M4：收集器只读适配器（自身写调用必须为 0），状态映射必备键
    const cr = collectorRO.check(app)
    issues.push(...cr.issues)
    if (cr.write_calls !== 0) issues.push(`collector 适配器含 ${cr.write_calls} 处写调用`)
    if (!cr.collector_tasks) issues.push('收集器进度快照里没有任务')
    // M4b：校准规则可执行性 + 目标数字
    const calCheck = calibrate.check(app, db)
    issues.push(...(calCheck.issues || []))
    const cardCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config', 'stats-cards.json'), 'utf8'))
    if (!Array.isArray(cardCfg.cards) || !cardCfg.cards.length) issues.push('stats-cards.json 没有卡片')
    const out = {
      ok: issues.length === 0,
      version: app.version,
      host: app.host, port: app.port, dbPath: app.dbPath,
      tables: info.check.counts,
      seeded: info.seeded,
      migrations_added_columns: info.migrations,
      phase_catalog: (cat.phases || []).map(p => p.code),
      task_kinds: (kinds.kinds || []).map(k => k.code),
      calendar_ranges: (calCfg.ranges || []).map(r => r.code),
      templates: dbx.one(db, 'SELECT count(*) c FROM task_templates WHERE enabled=1').c,
      initialized: info.initialized,
      tool_manifests: toolList.length,
      tool_ids: toolList.map(t => t.id),
      tool_enabled: toolList.filter(t => t.enabled).map(t => t.id),
      file_browser: fb.roots,
      tool_ui_pages: fb.ui_pages,
      import_rules: (impCfg.rules || []).filter(r => r.enabled !== false).length,
      import_sources: (impCfg.rules || []).filter(r => r.enabled !== false).map(r => r.id),
      field_defs_count: info.check.counts.field_defs,
      views: info.check.counts.views,
      calibrate: {
        students: calCheck.students, joint: calCheck.joint,
        undergraduate_left: calCheck.undergraduate_left, contacts_left: calCheck.contacts_left,
        insurance_waived: calCheck.insurance_waived, pending: calCheck.pending,
        teacher_status_stale: calCheck.teacher_status_stale,
        targets: calCheck.targets
      },
      stats_cards: cardCfg.cards.map(c => c.key),
      collector_sync: {
        tasks: cr.collector_tasks, colleges: cr.collector_colleges,
        write_calls: cr.write_calls, map: cr.map,
        files: Object.fromEntries(Object.entries(cr.files || {}).map(([k, v]) => [k, { sha256: v.sha256, mtime: v.mtime }]))
      },
      issues,
      note: '仅建表/迁移/元数据种子；未写入任何业务数据；未触碰既有文件'
    }
    db.close()
    return out
  } catch (e) {
    try { db.close() } catch { /* ignore */ }
    return { ok: false, issues: [e.message] }
  }
}

// ---------------------------------------------------------------------------
// 业务读写
// ---------------------------------------------------------------------------

function taskDetail(db, id) {
  const task = dbx.get(db, 'tasks', id)
  if (!task) return null
  const phases = dbx.all(db, 'SELECT * FROM task_phases WHERE task_id=? ORDER BY sort_order', id)
  // 任务级踩坑提醒：本任务自己的列表，可增删改；风险库只作为「可添加的来源」。
  const phaseKeys = new Set(phases.flatMap(p => [String(p.code || ''), String(p.name || '')]).filter(Boolean))
  const riskOptions = dbx.all(db,
    'SELECT * FROM risk_library WHERE enabled=1 ORDER BY hit_count DESC, updated_at DESC, created_at DESC')
    .filter(r => {
      const code = String(r.phase_code || '').trim()
      return !code || phaseKeys.has(code)
    })
  // 整库（不过滤环节）：任务端「从风险库添加」要能跨环节按关键词搜到坑
  const riskLibrary = dbx.all(db,
    'SELECT * FROM risk_library WHERE enabled=1 ORDER BY hit_count DESC, updated_at DESC, created_at DESC')
  return {
    ...task,
    phases,
    checks: dbx.all(db, 'SELECT * FROM check_items WHERE task_id=? ORDER BY created_at', id),
    pitfalls: dbx.all(db, 'SELECT * FROM task_pitfalls WHERE task_id=? ORDER BY created_at', id),
    risk_options: riskOptions,
    risk_library: riskLibrary,
    deliveries: dbx.all(db, 'SELECT * FROM delivery_targets WHERE task_id=? ORDER BY created_at', id),
    colleges: sortByCollege(dbx.all(db, 'SELECT * FROM task_colleges WHERE task_id=? ORDER BY college', id)),
    news_posts: dbx.all(db, 'SELECT * FROM news_posts WHERE task_id=? ORDER BY created_at', id),
    attachments: dbx.all(db, 'SELECT * FROM attachments WHERE task_id=? ORDER BY uploaded_at DESC', id),
    links: dbx.all(db, 'SELECT * FROM task_links WHERE from_task_id=? ORDER BY created_at', id),
    folders: dbx.all(db, 'SELECT * FROM task_folders WHERE task_id=? ORDER BY created_at', id),
    file_refs: dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', id),
    archives: dbx.all(db, 'SELECT * FROM archive_records WHERE task_id=? ORDER BY archived_at DESC', id),
    events: events.listEvents(db, { target_id: id, limit: 50 }),
    chain: chain.chainOf(db, id),
    close_check: sm.checkClose(db, id),
    routine: (() => {
      const s = routinePublic(routineScheduleRow(db, id))
      if (!s) return null
      const r = dbx.get(db, 'tasks', id)
      const today = routineSchedule.localDate(new Date())
      return {
        ...s,
        period_kind: routinePeriodKind(s, r),
        period_today: routinePeriodLabel(s, r, today),
        week_no_today: routinePeriod.weekNo(today, routineSemesterStart(s))
      }
    })(),
    routine_runs: dbx.all(db, 'SELECT * FROM routine_runs WHERE routine_task_id=? ORDER BY run_date DESC, slot DESC LIMIT 30', id)
      .map(x => {
        const child = x.task_id ? dbx.get(db, 'tasks', x.task_id) : null
        const refs = x.task_id ? dbx.all(db,
          'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', x.task_id) : []
        return {
          ...x,
          started_display: routineSchedule.displayLocal(x.started_at),
          finished_display: routineSchedule.displayLocal(x.finished_at),
          task_title: child ? child.title : '',
          task_status: child ? child.status : '',
          output_files: refs
        }
      }),
    routine_run_refs: (() => {
      const runs = dbx.all(db, 'SELECT id,task_id,run_date,period_label,slot FROM routine_runs WHERE routine_task_id=?', id)
      const out = []
      for (const r of runs) {
        const child = dbx.get(db, 'tasks', r.task_id)
        if (!child) continue
        const refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', child.id)
        for (const f of refs) {
          if (out.some(x => x.id === f.id)) continue
          out.push({ ...f, routine_run_id: r.id, routine_run_date: r.run_date,
            routine_period_label: r.period_label || '', routine_run_task: child.id })
        }
      }
      return out
    })()
  }
}

/**
 * M1c：三大类（flow / routine / blank）→ 具体创建参数。
 * 大类定义在 config/task-kinds.json；前端与 AI 提交都只传 task_kind，细节由这里补齐。
 * 只在调用方没显式给值时补，保证 M1b 的 /api/tasks/import 与验收脚本行为不变。
 */
function applyTaskKind(b) {
  const code = String((b && b.task_kind) || '')
  if (!code) return b
  const kinds = (metadata.getTaskKinds(app).kinds || [])
  const k = kinds.find(x => x.code === code)
  if (!k) return b
  const out = { ...b }
  out.task_kind = k.task_kind || k.code
  if (out.is_routine === undefined) out.is_routine = Number(k.is_routine || 0)
  if (!out.archive_policy) out.archive_policy = k.archive_policy || (k.is_routine ? 'none' : 'final')
  if (out.template_code === undefined) out.template_code = k.template_code || 'general'
  if (!Array.isArray(out.phase_codes) && !out.preset_code) {
    out.phase_codes = Array.isArray(k.default_phase_codes) ? [...k.default_phase_codes] : []
  }
  if (out.create_folder === undefined && k.create_folder_default !== undefined) {
    out.create_folder = !!k.create_folder_default
  }
  return out
}

// ---------------------------------------------------------------------------
// M1c：AI 待办暂存队列 + 日历聚合
// 跨窗口/跨模型投递入口：POST /api/tasks/stage，或把 JSON 放进 workbench/inbox/。
// 入队 ≠ 建任务；只有 /confirm 才调用 createTask。
// ---------------------------------------------------------------------------
const QUEUE_PATCH_KEYS = [
  'title', 'due_text', 'due_at', 'owner', 'note', 'task_kind', 'phase_codes',
  'preset_code', 'routine_kind', 'is_routine', 'keywords', 'keywords_json',
  'delivery_targets', 'colleges', 'create_folder', 'source_ref', 'archive_policy'
]
function queueRow(r) { return { ...r, payload: jparse(r.payload_json, {}) } }

function stageBatch(db, items, opts = {}, apply = false) {
  const { source = 'qq', actor = 'ai', batchId = '', origin = 'api' } = opts
  const bid = batchId || `batch-${Date.now().toString(36)}`
  const staged = [], skipped = []
  const at = dbx.now()
  for (const it of items) {
    if (!it || !it.title) { skipped.push({ title: '', reason: 'missing_title' }); continue }
    const ref = String(it.source_ref || '')
    const src = String(it.source || source)
    if (ref && dbx.one(db, 'SELECT id FROM tasks WHERE source_ref=? LIMIT 1', ref)) {
      skipped.push({ title: it.title, source_ref: ref, reason: 'duplicate_source_ref' }); continue
    }
    // 只拦「仍在待确认」的条目。confirmed / discarded 是历史审计记录，
    // 不该永久占用 source_ref：任务若还在，上面的 tasks 表检查已拦；任务删了则允许重投。
    if (ref && dbx.one(db,
      "SELECT id FROM import_queue WHERE source=? AND source_ref=? AND status='pending' LIMIT 1", src, ref)) {
      skipped.push({ title: it.title, source_ref: ref, reason: 'already_staged' }); continue
    }
    const id = dbx.newId('iq')
    const payload = { ...it, source: src }
    staged.push({ id, title: it.title, source_ref: ref,
      suggested_kind: String(it.task_kind || 'flow'),
      due_text: String(it.due_text || it.due_at || ''), origin })
    if (apply) dbx.insert(db, 'import_queue', {
      id, batch_id: bid, source: src, source_ref: ref, actor,
      payload_json: JSON.stringify(payload), suggested_kind: String(it.task_kind || 'flow'),
      status: 'pending', task_id: '', created_at: at,
      reviewed_at: '', reviewed_by: '', note: origin
    })
  }
  return { staged, skipped, batch_id: bid }
}

/** 用户在逐条确认弹窗里改细节：合并到队列条目的 payload，不直接建任务 */
function mergeQueuePayload(row, body) {
  const old = jparse(row.payload_json, {})
  const next = { ...old, ...((body && body.payload) || {}) }
  for (const k of QUEUE_PATCH_KEYS) {
    if (body && Object.prototype.hasOwnProperty.call(body, k)) next[k] = body[k]
  }
  // 换了大类但没显式给环节 → 清掉旧环节，让 applyTaskKind 按新大类补默认值
  const kindChanged = body && Object.prototype.hasOwnProperty.call(body, 'task_kind')
    && body.task_kind !== old.task_kind
  const phasesGiven = body && (Object.prototype.hasOwnProperty.call(body, 'phase_codes')
    || (body.payload && Object.prototype.hasOwnProperty.call(body.payload, 'phase_codes')))
  if (kindChanged && !phasesGiven) { delete next.phase_codes; delete next.preset_code }
  return next
}

function localDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function resolveCalendarRange(cal, q) {
  const code = q.get('range') || cal.default_range || '30d'
  const r = (cal.ranges || []).find(x => x.code === code) || (cal.ranges || [])[0] || { code, mode: 'all' }
  const now = new Date()
  const today = localDate(now)
  let from = '', to = '', warning = ''
  if (r.mode === 'rolling') {
    from = today
    const end = new Date(now); end.setDate(end.getDate() + (Number(r.days) || 7) - 1)
    to = localDate(end)
  } else if (r.mode === 'calendar_month') {
    from = localDate(new Date(now.getFullYear(), now.getMonth(), 1))
    to = localDate(new Date(now.getFullYear(), now.getMonth() + 1, 0))
  } else if (r.mode === 'semester') {
    const cals = jparse(fs.readFileSync(path.join(__dirname, 'config', 'calendars.json'), 'utf8'), {})
    const sem = (cals.semesters || []).find(s => s.start <= today && s.end >= today)
    if (sem) { from = sem.start; to = sem.end }
    else {
      from = today
      const e = new Date(now); e.setDate(e.getDate() + 120)
      to = localDate(e)
      warning = '校历未覆盖当前日期，暂按未来 120 天显示'
    }
  } else if (r.mode === 'custom') {
    from = q.get('from') || today; to = q.get('to') || today
  }
  return { code: r.code, name: r.name, mode: r.mode, from, to, warning, today }
}

/** 加法环节：phase_codes / preset_code / 模板默认，三者优先级依次降低 */
function resolvePhasePlan(db, b) {
  const catalog = metadata.getPhaseCatalog(app)
  const all = catalog.phases || []
  const tplCode = b.template_code === undefined ? 'general' : b.template_code
  const tpl = tplCode && tplCode !== 'blank'
    ? dbx.one(db, 'SELECT * FROM task_templates WHERE code=? AND enabled=1', tplCode)
    : null
  let codes
  if (Array.isArray(b.phase_codes)) codes = b.phase_codes
  else if (b.preset_code) {
    const pre = (catalog.presets || []).find(x => x.code === b.preset_code)
    codes = pre ? pre.phases : []
  } else if (tplCode === 'blank') codes = []
  else if (tpl) codes = jparse(tpl.default_phase_codes, [])
  else codes = all.filter(p => p.default_on).map(p => p.code)
  const picked = all.filter(p => codes.includes(p.code))
  return {
    tpl, tplCode, catalog,
    phases: picked.map(p => ({ code: p.code, name: p.name, sort_order: p.sort_order })),
    // 2026-11-24：检查项不再跟环节自动生成。环节本身就是结项闸门，
    // 再挂「各学院表已交齐」等于同一件事检查两遍。旧 check_items 保留但不再生效。
    checks: []
  }
}

/** 学院矩阵默认参与学院（config/college-matrix.json，按此顺序出现在检查条目里） */
function readDefaultColleges(app) {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(app.projectRoot, 'workbench', 'config', 'college-matrix.json'), 'utf8')).default_colleges || []
  } catch { return [] }
}

/**
 * 文件类型筛选配置（与收集器共用 config/file-types.json）。
 * 工作台浏览弹窗只读这份配置，类目/子类扩展不用改前端。
 */
function readFileTypes(app) {
  const file = path.join(app.projectRoot, 'config', 'file-types.json')
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const groups = Array.isArray(raw.groups) ? raw.groups.filter(g => g && g.key && g.label) : []
    if (!groups.length) throw new Error('groups 为空')
    return { version: raw.version || 1, source: 'config/file-types.json', groups }
  } catch (err) {
    return { version: 1, source: 'fallback', groups: [{ key: 'all', label: '全部', all: true, extensions: [] }] }
  }
}

/**
 * 2026-12-04：候选单位统一从 contacts.xlsx 的 `units` 工作表读。
 *   · candidates：units 表「是否候选=是」的单位
 *   · defaults：其中「是否默认参选=是」的，按 units 表「排序」排
 *   · 旧任务/旧联系人里的简称通过 units 表「联系人表别名」映射到正式单位
 */
function readCollegePlan(app) {
  const all = metadata.getCollegeCandidates(app) || []
  // units 表「排序」是唯一单位级顺序源；旧名/简称映射到正式单位的同一排位。
  const orderedNames = all.slice()
    .sort((a, b) => (Number(a.order) || 9999) - (Number(b.order) || 9999)
      || String(a.college || '').localeCompare(String(b.college || ''), 'zh'))
    .map(c => c.college)
  const aliasMap = {}
  for (const c of all) {
    for (const a of (c.aliases || [])) {
      if (a && !orderedNames.includes(a)) aliasMap[a] = c.college
    }
  }
  setOrderList(orderedNames, aliasMap)
  const candidates = sortByCollege(all.filter(c => c.isCandidate !== false))
  const flagged = candidates.filter(c => c.isDefault).map(c => c.college)
  const defaults = flagged.length ? sortColleges(flagged) : readDefaultColleges(app)
  return { candidates, defaults }
}

/**
 * M6：学院矩阵只用二元状态。
 *   · 有 collect_e → 电子表显示「未交 / 已交」
 *   · 有 collect_p → 纸质表显示「未交 / 已交」
 *   · 有 notify    → 通知显示「未通知 / 已通知」
 * 没有的环节直接不显示那一行，不再用“无需”占位。
 * 数据库里仍可能残留历史 na，统一按 unknown 处理。
 */
function phaseProfile(rows) {
  const p = { hasE: false, hasP: false, hasNotify: false }
  for (const r of rows || []) {
    const code = String(r.code || '')
    const name = String(r.name || '')
    if (code === 'collect' || (/汇总/.test(name) && !/电子表|纸质表/.test(name))) {
      p.hasE = true; p.hasP = true
    }
    if (code === 'collect_e' || /电子表/.test(name)) p.hasE = true
    if (code === 'collect_p' || /纸质表/.test(name)) p.hasP = true
    if (code === 'notify' || /通知/.test(name)) p.hasNotify = true
  }
  return p
}

function collegeDefaultStates() {
  return { electronic_status: 'unknown', paper_status: 'unknown', notify_status: 'unknown' }
}

/**
 * 按联系人候选生成学院矩阵行：
 *   · 所有「是否候选=是」的单位都建行，放进矩阵（含非学院单位）
 *   · 「是否默认参选=是」的 selected=1；其余 selected=0，显示在“已加载但没参与”
 *   · 兼容老联系人表：没有候选列时仍按 college-matrix.json 的 6 院
 */
function defaultCollegeRows(app, taskId, at, selected = 1, states = {}) {
  const plan = readCollegePlan(app)
  const st = { ...collegeDefaultStates(), ...states }
  return plan.candidates.map(c => ({
    id: dbx.newId('tc'), task_id: taskId, college: c.college,
    selected: plan.defaults.includes(c.college) ? selected : 0,
    mode: '', electronic_status: st.electronic_status, paper_status: st.paper_status,
    notify_status: st.notify_status,
    electronic_synced_at: '', paper_marked_by: '', paper_marked_at: '', note: '',
    created_at: at, updated_at: at
  }))
}

/** 任务现有环节里有没有电子表 / 纸质表 / 通知 */
function taskHasPhases(db, taskId) {
  return phaseProfile(dbx.all(db, 'SELECT code, name FROM task_phases WHERE task_id=?', taskId))
}

/**
 * 加了「电子表 / 纸质表 / 通知」环节时把学院矩阵带出来（M6）：
 *   · 一条学院条目都没有 → 按默认 6 院建一批
 *   · 已有条目 → 把历史 na 统一归成 unknown（二元状态没有“无需”）
 */
function seedCollegesOnPhase(app, db, taskId, phaseRow, actor) {
  const own = phaseProfile([phaseRow])
  if (!own.hasE && !own.hasP && !own.hasNotify) return null
  const at = dbx.now()
  const { hasE, hasP, hasNotify } = taskHasPhases(db, taskId)
  const st = collegeDefaultStates()
  const count = dbx.one(db, 'SELECT count(*) c FROM task_colleges WHERE task_id=?', taskId).c
  let seeded = 0
  const touched = []
  if (!count) {
    const rows = defaultCollegeRows(app, taskId, at, 1, st)
    if (!rows.length) return null
    for (const r of rows) dbx.insert(db, 'task_colleges', r)
    seeded = rows.length
    for (const r of rows) {
      events.logEvent(db, {
        actor, action: 'create', target_table: 'task_colleges', target_id: r.id,
        new_value: r.college + `（${own.hasE ? '电子表' : own.hasP ? '纸质表' : '通知'}环节自动带出默认参与学院）`
      })
    }
  } else {
    for (const r of dbx.all(db, 'SELECT * FROM task_colleges WHERE task_id=?', taskId)) {
      const patch = {}
      // 新加的这个环节，对应状态从「未交 / 未通知」重新起算；
      // 否则历史任务里残留的 done 会被带进新环节，看起来像“刚加就默认已交”。
      if (own.hasE && r.electronic_status !== 'unknown') patch.electronic_status = 'unknown'
      if (own.hasP && r.paper_status !== 'unknown') patch.paper_status = 'unknown'
      if (own.hasNotify && r.notify_status !== 'unknown') patch.notify_status = 'unknown'
      // 历史“无需”统一归成二元状态的未交/未通知
      if (r.electronic_status === 'na' && !own.hasE) patch.electronic_status = 'unknown'
      if (r.paper_status === 'na' && !own.hasP) patch.paper_status = 'unknown'
      if (r.notify_status === 'na' && !own.hasNotify) patch.notify_status = 'unknown'
      if (Object.keys(patch).length) {
        patch.updated_at = at
        dbx.update(db, 'task_colleges', r.id, patch)
        touched.push(r.college)
      }
    }
    if (touched.length) {
      events.logEvent(db, { actor, action: 'update', target_table: 'task_colleges', target_id: '',
        new_value: `${touched.length} 个学院的对应状态按新环节重置为“未交/未通知”` })
    }
  }
  return { seeded, touched: touched.length, states: st, hasE, hasP, hasNotify }
}

function createTask(db, b, apply, actor) {
  b = applyTaskKind(b)
  const at = dbx.now()
  const id = dbx.newId('task')
  const pp = resolvePhasePlan(db, b)
  const tpl = pp.tpl
  const isRoutine = Number(b.is_routine ?? (tpl ? tpl.is_routine : 0)) || 0
  const routineKind = String(b.routine_kind || (tpl ? tpl.routine_kind : '') || '')
  const archivePolicy = String(b.archive_policy || (isRoutine ? 'none' : 'final'))
  // 例程没有截止；即使调用方误传 due，也不写进任务/日历
  const due = isRoutine
    ? { due_at: '', due_text: '', due_precision: '' }
    : dueDate.parseDue(b.due_text || b.due_at || '', { app, anchor: b.start_at || at })
  const folderMode = String(b.folder_mode || 'bind_existing')
  const keywords = Array.isArray(b.keywords) ? b.keywords : jparse(b.keywords_json, [])
  const sandboxRoot = b.sandbox_root || ''

  const taskRow = {
    id, parent_id: b.parent_id || '', template_id: tpl ? tpl.id : '',
    template_version: tpl ? tpl.version : 0,
    title: b.title || '未命名任务', source: b.source || 'manual',
    source_ref: b.source_ref || '', status: b.status || 'doing',
    owner: b.owner || '', start_at: b.start_at || '',
    due_at: due.due_at, due_text: due.due_text, due_precision: due.due_precision,
    is_routine: isRoutine, routine_kind: routineKind, archive_policy: archivePolicy,
    task_kind: String(b.task_kind || (isRoutine ? 'routine' : (pp.tplCode === 'blank' ? 'blank' : 'flow'))),
    keywords_json: JSON.stringify(keywords), folder_mode: folderMode,
    folder_path: '', folder_source: '', college_subfolders: Number(b.college_subfolders || 0),
    closed_at: '', archived_at: '', archive_path: '', close_mode: '',
    chain_id: '', chain_seq: 0,
    collector_task_id: b.collector_task_id || '', schedule_id: b.schedule_id || '',
    note: b.note || '', progress_json: '{}', created_at: at, updated_at: at,
    pitfalls_seeded: 0
  }
  const folderPlan = folders.planMainFolder(app, taskRow, { sandboxRoot })
  // 例程子任务：由调度器指定「主例程文件夹/日期」，不走通用任务目录命名
  if (b.folder_path) {
    taskRow.folder_path = String(b.folder_path)
    taskRow.folder_source = String(b.folder_source || 'routine_child')
    folderPlan.folder_path = taskRow.folder_path
    folderPlan.abs_path = path.resolve(app.projectRoot, taskRow.folder_path)
    folderPlan.source = taskRow.folder_source
    folderPlan.exists = fs.existsSync(folderPlan.abs_path)
    folderPlan.role = 'main'
  }
  // 只把「盘上已经有」的目录记进 tasks.folder_path；还没建的留空，
  // 等第一个过程文件落盘时由 ensureFolderOnFirstFile 回写（D88：懒创建）
  if (folderPlan.exists && !b.folder_path) {
    taskRow.folder_path = folderPlan.folder_path
    taskRow.folder_source = folderPlan.source
  }

  const cst = collegeDefaultStates()
  const bin = v => (v === 'done' || v === 'submitted') ? 'done' : 'unknown'
  const prof = phaseProfile(pp.phases)
  let collegePlan = (b.colleges || []).filter(c => String((c && c.college) || '').trim()).map(c => ({
    id: dbx.newId('tc'), task_id: id, college: c.college,
    selected: c.selected ?? 1, mode: c.mode || '',
    electronic_status: bin(c.electronic_status || cst.electronic_status),
    paper_status: bin(c.paper_status || cst.paper_status),
    notify_status: bin(c.notify_status || cst.notify_status),
    electronic_synced_at: '', paper_marked_by: '', paper_marked_at: '', note: c.note || '',
    created_at: at, updated_at: at
  }))

  const plan = {
    task: taskRow,
    phases: pp.phases.map(p => ({
      id: dbx.newId('ph'), task_id: id, code: p.code, name: p.name,
      sort_order: p.sort_order || 0, state: 'pending', owner: '', due_at: '', note: '',
      created_at: at, updated_at: at
    })),
    checks: pp.checks.map(c => ({
      id: dbx.newId('ck'), task_id: id, phase_id: '', _phase_code: c.phase_code,
      delivery_target_id: '', name: c.name, check_type: c.check_type || 'manual',
      rule_json: '{}', risk_id: '', required: c.required ?? 1, state: 'pending',
      checked_by: '', checked_at: '', evidence_ids: '[]', created_at: at, updated_at: at
    })),
    deliveries: (b.delivery_targets || []).map(d => {
      const raw = String(d.deadline || d.deadline_text || '')
      const dl = dueDate.parseDue(raw, { app, anchor: b.start_at || at })
      return {
        id: dbx.newId('dt'), task_id: id, phase_id: '',
        channel: d.channel || 'email', address: d.address || '',
        address_label: d.address_label || '', materials_json: d.materials_json || [],
        naming_rule: d.naming_rule || '', deadline: dl.due_at || raw,
        deadline_text: raw, deadline_precision: dl.due_precision, deadline_at: dl.due_at,
        subject_rule: d.subject_rule || '', evidence_ids: [], state: d.state || 'pending',
        sent_at: '', cleared_at: '', cleared_by: '', note: d.note || '',
        created_at: at, updated_at: at
      }
    }),
    colleges: collegePlan,
    folder: folderPlan,
    due_parse: { label: due.label, resolved: due.resolved }
  }

  // 有「汇总」或「通知」环节、又没指定学院时，默认带出 6 院（机械/汽车/电气/光电/计算机/化材）
  // M5e：通知环节也要学院（要记「通知到没通知」），所以两种环节都触发
  if (!collegePlan.length && !b.skip_default_colleges && (prof.hasE || prof.hasP || prof.hasNotify)) {
    plan.colleges = defaultCollegeRows(app, id, at, 1, cst)
  }

  // 预览不落盘、不建任何目录
  if (!apply) {
    return { ok: true, dry_run: true, applied: false, preview: plan,
      note: '默认预览；传 dry_run:false 才创建。create_folder:true 才会在磁盘建任务文件夹' }
  }

  // 文件系统 IO 放在事务外（空目录即使事务失败也无害）
  let folderResult = null
  if (b.create_folder === true && folderMode !== 'none') {
    folderResult = folders.ensureMainFolder(app, taskRow, { dry_run: false, sandboxRoot })
    if (folderResult && folderResult.folder_path) {
      taskRow.folder_path = folderResult.folder_path
      taskRow.folder_source = folderResult.source
    }
  }
  const folderExists = folderResult ? true : folderPlan.exists

  return dbx.tx(db, () => {
    dbx.insert(db, 'tasks', plan.task)
    // M6c：例程任务同时建一条日程；子任务不再生成日程
    if (isRoutine && b.create_schedule !== false) {
      ensureRoutineSchedule(db, plan.task, {
        actor,
        routine_kind: plan.task.routine_kind,
        enabled: b.schedule_enabled === undefined ? 1 : (b.schedule_enabled ? 1 : 0)
      })
    }
    const phaseIdByCode = {}
    for (const p of plan.phases) { dbx.insert(db, 'task_phases', p); phaseIdByCode[p.code] = p.id }
    seedTaskPitfalls(db, plan.task, plan.phases, at)
    for (const c of plan.checks) {
      const row = { ...c, phase_id: phaseIdByCode[c._phase_code] || '' }
      delete row._phase_code
      dbx.insert(db, 'check_items', row)
    }
    for (const d of plan.deliveries) dbx.insert(db, 'delivery_targets', d)
    for (const c of plan.colleges) dbx.insert(db, 'task_colleges', c)
    dbx.insert(db, 'task_folders', {
      id: dbx.newId('tf'), task_id: id, role: folderPlan.role, college: '',
      folder_path: folderPlan.folder_path, source: folderPlan.source,
      exists_on_disk: folderExists ? 1 : 0, created_by: actor, created_at: at,
      note: folderPlan.reused ? '复用已有同名文件夹（多为收集器创建），未重复建'
        : (folderResult ? '工作台新建' : '仅规划路径，尚未创建')
    })
    const eids = events.logMany(db, [
      { actor, action: 'create', target_table: 'tasks', target_id: id,
        new_value: `${plan.task.title}｜环节 ${plan.phases.length} 个（加法）`, source_ref: plan.task.source_ref },
      ...plan.deliveries.map(d => ({ actor, action: 'create', target_table: 'delivery_targets', target_id: d.id, new_value: d.address })),
      ...plan.colleges.map(c => ({ actor, action: 'create', target_table: 'task_colleges', target_id: c.id, new_value: c.college })),
      { actor, action: 'bind-folder', target_table: 'task_folders', target_id: id, new_value: folderPlan.folder_path }
    ])
    return {
      ok: true, dry_run: false, applied: true, task: taskDetail(db, id), event_ids: eids,
      folder: { ...folderPlan, created: folderResult ? folderResult.created : false },
      due_parse: plan.due_parse,
      counts: { phases: plan.phases.length, checks: plan.checks.length,
        deliveries: plan.deliveries.length, colleges: plan.colleges.length }
    }
  })
}

const CN_NUM = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']
function cnNumber(n) {
  const x = Number(n) || 0
  if (x <= 9) return CN_NUM[x]
  if (x < 20) return `十${x === 10 ? '' : CN_NUM[x % 10]}`
  if (x < 100) return `${CN_NUM[Math.floor(x / 10)]}十${x % 10 ? CN_NUM[x % 10] : ''}`
  return String(x)
}
function weekMonday(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`)
  const day = d.getDay() || 7
  d.setDate(d.getDate() - (day - 1))
  return localDate(d)
}
function semesterWeekNo(dateStr) {
  let start = ''
  try {
    const cals = jparse(fs.readFileSync(path.join(__dirname, 'config', 'calendars.json'), 'utf8'), {})
    const sem = (cals.semesters || []).find(s => s.start <= dateStr && s.end >= dateStr)
      || (cals.semesters || []).slice().sort((a, b) => String(b.start).localeCompare(String(a.start)))[0]
    start = sem ? weekMonday(sem.start) : ''
  } catch { /* ignore */ }
  if (!start) return 0
  const diff = Math.floor((new Date(`${weekMonday(dateStr)}T00:00:00`) - new Date(`${start}T00:00:00`)) / 86400000)
  return diff >= 0 ? Math.floor(diff / 7) + 1 : 0
}
function mdRange(from, to) {
  const f = s => `${Number(String(s).slice(5, 7))}.${Number(String(s).slice(8, 10))}`
  return `${f(from)}-${f(to)}`
}
function weekExportPlan(db, app, cal) {
  const today = localDate(new Date())
  const from = weekMonday(today)
  const fridayD = new Date(`${from}T00:00:00`); fridayD.setDate(fridayD.getDate() + 4)
  const to = localDate(fridayD)
  const weekNo = semesterWeekNo(from)
  const all = dbx.all(db, 'SELECT * FROM tasks ORDER BY created_at DESC LIMIT 500')
  const parents = new Set(all.filter(t => t.task_kind === 'routine' || Number(t.is_routine) === 1).map(t => t.id))
  const isRoutineChild = t => t.parent_id && parents.has(t.parent_id)
  const active = t => t.status !== 'cancelled' && t.status !== 'done' && !t.archived_at && !t.archive_path
  const inWeek = t => t.due_at && String(t.due_at).slice(0, 10) >= from && String(t.due_at).slice(0, 10) <= to
  const tasks = all.filter(t => active(t) && !(t.task_kind === 'routine' || Number(t.is_routine) === 1) && !isRoutineChild(t))
    .filter(t => inWeek(t) || !t.due_at)
    .sort((a, b) => {
      const ad = a.due_at || '9999-12-31'
      const bd = b.due_at || '9999-12-31'
      return String(ad).localeCompare(String(bd)) || String(a.created_at || '').localeCompare(String(b.created_at || ''))
    })
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const lines = tasks.map((t, i) => {
    const d = String(t.due_at || '').slice(0, 10)
    const tag = d && d >= from && d <= to ? `（${weekday[new Date(`${d}T00:00:00`).getDay()]}）` : ''
    return `${i + 1}.    ${t.title}${tag}`
  })
  const title = `${mdRange(from, to)}${weekNo ? `（第${cnNumber(weekNo)}周）` : ''}现有工作梳理`
  const content = `${title}\n${lines.join('\n') || '1.    本周期暂无可列入速览的进行中任务'}\n`
  return { from, to, weekNo, title, content, count: tasks.length,
    tasks: tasks.map(t => ({ id: t.id, title: t.title, due_at: t.due_at || '', status: t.status })) }
}

/** 统一解析单文件 / 多文件表单：支持 file_path、file_paths 数组、按行文本。 */function bodyFilePaths(body = {}) {
  const out = []
  const push = v => {
    const s = String(v == null ? '' : v).trim()
    if (s && !out.includes(s)) out.push(s)
  }
  if (body.file_path) push(body.file_path)
  if (Array.isArray(body.file_paths)) body.file_paths.forEach(push)
  else if (typeof body.file_paths === 'string') body.file_paths.split(/\r?\n/).forEach(push)
  return out
}

function registerFileRef(db, taskId, it, actor) {  const row = {
    id: dbx.newId('fr'), task_id: taskId, folder_id: it.folder_id || '',
    file_path: it.file_path || '', original_name: it.original_name || path.basename(it.file_path || ''),
    file_sha256: it.file_sha256 || '', size_bytes: Number(it.size_bytes || 0),
    // 副本校准的判定基线：新登记时就是登记这一刻的内容。
    base_sha256: it.base_sha256 || it.file_sha256 || '',
    source: it.source || 'manual', source_ref: it.source_ref || '',
    folder_role: it.folder_role || '', college: it.college || '',
    version_tag: it.version_tag || 'draft',
    // 收进任务的文件默认全部归档；只有显式传 0 才保留不勾选。
    selected_for_archive: it.selected_for_archive === 0 || it.selected_for_archive === '0' ? 0 : 1,
    duplicate_of: it.duplicate_of || '', registered_by: actor, registered_at: dbx.now(),
    mtime: it.mtime || '', note: it.note || '',
    file_kind: it.file_kind || 'file',
    source_path: it.source_path || '',
    memo_file_id: it.memo_file_id || '', doc_key: it.doc_key || ''
  }
  dbx.insert(db, 'file_refs', row)
  return row
}

/** 把「任务文件夹现状对齐」计划写进 file_refs；只改登记，不动磁盘文件。
 *  注意：只更新 file_sha256 / size_bytes / mtime（磁盘现状），不动 base_sha256——
 *  基线只记录「上一次登记/校准一致时的内容」，副本校准靠它判断谁被改过，这里跟着磁盘飘会把旧副本误判成新版。 */
function applyTaskFolderSync(db, taskId, plan, actor, opts = {}) {
  const addNote = (note, txt) => {
    const s = String(note || '')
    return s.includes(txt) ? s : (s ? `${s}；${txt}` : txt)
  }
  let added = 0, moved = 0, updated = 0
  const includeAdded = opts.include_added !== false
  for (const x of plan.updated || []) {
    const it = x.item
    dbx.update(db, 'file_refs', x.ref.id, {
      file_sha256: it.file_sha256, size_bytes: it.size_bytes, mtime: it.mtime,
      note: addNote(x.ref.note, '更新任务文件夹时发现内容变化，已同步登记')
    })
    updated++
  }
  for (const x of plan.moved || []) {
    const it = x.item
    dbx.update(db, 'file_refs', x.ref.id, {
      file_path: it.file_path, original_name: it.original_name,
      file_sha256: it.file_sha256, size_bytes: it.size_bytes, mtime: it.mtime,
      folder_role: it.folder_role,
      note: addNote(x.ref.note, '更新任务文件夹时发现路径移动，已跟随新路径')
    })
    moved++
  }
  for (const it of (includeAdded ? (plan.added || []) : [])) {
    registerFileRef(db, taskId, {
      ...it, source: 'manual', folder_role: it.folder_role || 'file',
      selected_for_archive: 1,
      note: '更新任务文件夹结构时按磁盘现状登记'
    }, actor)
    added++
  }
  if (added || moved || updated) {
    events.logEvent(db, { actor, action: 'sync-task-folder', target_table: 'file_refs',
      target_id: taskId, new_value: `新增 ${added}，路径跟随 ${moved}，内容更新 ${updated}` })
  }
  return { added, moved, updated, missing: (plan.missing || []).length }
}

/**
 * 归档后清理副本时的保护名单：
 *   · 其他未归档工作台任务还在引用的路径；
 *   · 收集器里尚未汇总完成的路径（包括待确认）。
 * 这些路径宁可留在原处，也不能为了“干净”把别的任务打断。
 */
function copyCleanupSkipSet(db, app, taskId) {
  const out = new Set()
  const rows = dbx.all(db, `SELECT fr.file_path, fr.source_path
    FROM file_refs fr JOIN tasks t ON t.id = fr.task_id
    WHERE fr.task_id <> ? AND (t.archived_at IS NULL OR t.archived_at = '')`, taskId)
  for (const r of rows) {
    for (const p of [r.file_path, r.source_path]) {
      if (p) out.add(folders.fromRel(app, p).toLowerCase())
    }
  }
  try {
    const progress = JSON.parse(fs.readFileSync(path.join(ROOT, 'collector', 'progress.json'), 'utf8'))
    for (const p of Object.values(progress.tasks || {})) {
      if (!p || p.status === 'aggregated') continue
      for (const st of Object.values(p.colleges || {})) {
        if (!st) continue
        if (st.filePath) out.add(folders.fromRel(app, st.filePath).toLowerCase())
        if (st.sourcePath) out.add(folders.fromRel(app, st.sourcePath).toLowerCase())
        for (const f of st.files || []) {
          if (f?.filePath) out.add(folders.fromRel(app, f.filePath).toLowerCase())
          if (f?.sourcePath) out.add(folders.fromRel(app, f.sourcePath).toLowerCase())
        }
      }
    }
  } catch { /* 收集器没跑或还没进度文件：不额外保护 */ }
  return out
}

/**
 * 从 QQ 下载映射里补出「学院副本对应的 QQ 中转原件」。
 * QQ 监听器现在默认不再把中转原件搬到「已复制可删除」，所以任务归档清理时
 * 需要靠 runtime/qq-download-targets.json 反向找到这些原件，一并移入待清理。
 * 若目标学院副本仍被别的任务/收集器保护，则不动对应 QQ 原件。
 */
function qqSourceExtras(app, refs, skip) {
  const mapPath = path.join(app.projectRoot, 'runtime', 'qq-download-targets.json')
  let items = {}
  try { items = JSON.parse(fs.readFileSync(mapPath, 'utf8')).items || {} } catch { return [] }
  const byTarget = new Map()
  const bySource = new Map()
  for (const [source, row] of Object.entries(items)) {
    const sk = path.resolve(source).toLowerCase()
    bySource.set(sk, Array.isArray(row && row.targets) ? row.targets.map(t => t && t.path).filter(Boolean) : [])
    for (const t of (row && row.targets) || []) {
      if (!t || !t.path) continue
      const k = path.resolve(t.path).toLowerCase()
      if (!byTarget.has(k)) byTarget.set(k, [])
      byTarget.get(k).push(source)
    }
  }
  const extras = []
  const seen = new Set()
  const add = (sourceOrTarget, ref) => {
    if (!sourceOrTarget || !fs.existsSync(sourceOrTarget) || folders.pathKind(sourceOrTarget) !== 'file') return
    const key = path.resolve(sourceOrTarget).toLowerCase()
    if (seen.has(key)) return
    if (skip && skip.has(key)) return
    seen.add(key)
    extras.push({
      ...ref, file_path: folders.toRel(app, sourceOrTarget), source_path: '',
      duplicate_of: ref.duplicate_of || ref.id,
    })
  }
  for (const ref of refs || []) {
    for (const p of [ref.file_path, ref.source_path]) {
      if (!p) continue
      const abs = folders.fromRel(app, p)
      const k = path.resolve(abs).toLowerCase()
      // 学院副本 → QQ 原件
      for (const source of byTarget.get(k) || []) add(source, ref)
      // QQ 原件 → 它归档过的学院副本（旧登记只记了学院路径时也能一起清理）
      for (const target of bySource.get(k) || []) add(target, ref)
    }
  }
  return extras
}


function ensureFolderOnFirstFile(app, db, taskId, sandboxRoot, actor) {
  try {
    const task = dbx.get(db, 'tasks', taskId)
    if (!task || task.folder_mode === 'none') return null
    // 例程父任务：主文件夹 = routine_schedules.output_root（长期任务文件夹），
    // 登记文件时只绑定/建这个根目录；具体文件在每次运行时再进入「日期+周次」子文件夹。
    if (Number(task.is_routine) === 1) {
      const schedule = routineScheduleRow(db, taskId)
      const root = routineOutputRoot(schedule, task)
      if (root && root !== task.folder_path) bindRoutineParentFolder(db, task, root, actor)
      const abs = folders.roots(app, { sandboxRoot }).abs(root)
      let created = false
      if (!fs.existsSync(abs)) { fs.mkdirSync(abs, { recursive: true }); created = true }
      const rowR = dbx.one(db, 'SELECT * FROM task_folders WHERE task_id=? AND role=? ORDER BY created_at LIMIT 1',
        taskId, 'routine')
      if (rowR) dbx.update(db, 'task_folders', rowR.id, {
        folder_path: root, source: 'routine', exists_on_disk: 1,
        note: created ? '例程登记文件时创建长期任务文件夹' : '例程长期任务文件夹已存在'
      })
      return { created, folder_path: root, role: 'routine', source: 'routine' }
    }
    const row = dbx.one(db, 'SELECT * FROM task_folders WHERE task_id=? AND role=? ORDER BY created_at LIMIT 1',
      taskId, task.is_routine ? 'routine' : 'main')
    const hasFolder = dbx.one(db, 'SELECT count(*) c FROM file_refs WHERE task_id=?', taskId).c
    // M6c：例程子任务的主文件夹由调度器指定（主例程目录/运行日期）。
    // 第一次真正写入时才创建；这里只按登记的路径建，不再套通用任务目录命名。
    if (task.folder_source === 'routine_child' && task.folder_path) {
      const abs = path.resolve(app.projectRoot, task.folder_path)
      let created = false
      if (!fs.existsSync(abs)) { fs.mkdirSync(abs, { recursive: true }); created = true }
      const at = dbx.now()
      if (row) dbx.update(db, 'task_folders', row.id, {
        folder_path: task.folder_path, source: 'routine_child', exists_on_disk: 1,
        note: created ? '例程子任务首次写入触发创建' : '例程子任务文件夹已存在'
      })
      else dbx.insert(db, 'task_folders', {
        id: dbx.newId('tf'), task_id: taskId, role: 'main', college: '',
        folder_path: task.folder_path, source: 'routine_child', exists_on_disk: 1,
        created_by: actor, created_at: at,
        note: created ? '例程子任务首次写入触发创建' : '例程子任务文件夹已存在'
      })
      events.logEvent(db, { actor, action: 'bind-folder', target_table: 'task_folders',
        target_id: taskId, new_value: `${task.folder_path}（例程子任务${created ? '创建' : '复用'}，已登记 ${hasFolder} 条）` })
      return { created, folder_path: task.folder_path, role: 'main', source: 'routine_child' }
    }
    // 已经建过：不再建，但把现有路径告诉调用方（让界面能显示「已复用」）
    if (row && Number(row.exists_on_disk) === 1) {
      return { created: false, folder_path: row.folder_path, role: row.role, source: row.source }
    }
    const r = folders.ensureMainFolder(app, task, { dry_run: false, sandboxRoot: sandboxRoot || '' })
    // 同名目录可能已经被收集器 / 手工建好：不算本次创建，但同样登记成「已存在」
    if (!r || !r.folder_path || (!r.created && !r.exists)) return null
    const created = !!r.created
    const at = dbx.now()
    if (row) dbx.update(db, 'task_folders', row.id, {
      folder_path: r.folder_path, exists_on_disk: 1,
      note: created ? '首个过程文件触发创建' : '首个过程文件时发现同名目录已存在，直接绑定'
    })
    else dbx.insert(db, 'task_folders', {
      id: dbx.newId('tf'), task_id: taskId, role: r.role, college: '',
      folder_path: r.folder_path, source: r.source, exists_on_disk: 1,
      created_by: actor, created_at: at,
      note: created ? '首个过程文件触发创建' : '首个过程文件时发现同名目录已存在，直接绑定'
    })
    dbx.update(db, 'tasks', taskId, { folder_path: r.folder_path, folder_source: r.source, updated_at: at })
    events.logEvent(db, { actor, action: 'bind-folder', target_table: 'task_folders',
      target_id: taskId, new_value: `${r.folder_path}（首个过程文件触发${created ? '创建' : '绑定'}，已登记 ${hasFolder} 条）` })
    return { ...r, created }
  } catch { return null }
}

// ---------------------------------------------------------------------------
// M6c：调度执行
// ---------------------------------------------------------------------------

/** 确保「例程 + 运行日期」只有一条子任务；已存在直接返回。 */
function ensureRoutineChild(db, schedule, routine, runDate) {
  const ref = routineSubtaskRef(schedule.id, runDate)
  const folder = routineChildFolder(schedule, runDate, routine)
  const old = dbx.one(db, 'SELECT * FROM tasks WHERE parent_id=? AND source_ref=?', routine.id, ref)
  if (old) {
    // 用户先建例程、后改主文件夹时，只要当天子任务还没有任何文件，就把目录规划同步到新路径
    if (old.folder_path !== folder &&
        dbx.one(db, 'SELECT count(*) c FROM file_refs WHERE task_id=?', old.id).c === 0) {
      dbx.update(db, 'tasks', old.id, { folder_path: folder, folder_source: 'routine_child', updated_at: dbx.now() })
      const tf = dbx.one(db, 'SELECT id FROM task_folders WHERE task_id=? AND role=? ORDER BY created_at LIMIT 1', old.id, 'main')
      if (tf) dbx.update(db, 'task_folders', tf.id, { folder_path: folder, source: 'routine_child',
        exists_on_disk: fs.existsSync(path.resolve(app.projectRoot, folder)) ? 1 : 0 })
      old.folder_path = folder
    }
    return { created: false, task: old }
  }
  const phases = dbx.all(db, 'SELECT code,name,sort_order FROM task_phases WHERE task_id=? ORDER BY sort_order', routine.id)
  const selected = dbx.all(db, 'SELECT college FROM task_colleges WHERE task_id=? AND selected=1 ORDER BY rowid', routine.id)
  const statsDate = routineStatsDate(schedule, runDate)
  const periodLabel = path.basename(folder) || routinePeriodLabel(schedule, routine, runDate)
  const r = createTask(db, {
    title: routineTitle(routine, runDate, statsDate, periodLabel),
    task_kind: 'flow', task_type: 'flow',
    source: 'auto', source_ref: ref, parent_id: routine.id, schedule_id: schedule.id,
    phase_codes: phases.map(p => p.code),
    colleges: selected.map(x => ({ college: x.college, selected: 1 })),
    skip_default_colleges: true,
    due_text: `${runDate} 18:00`,
    folder_path: folder, folder_source: 'routine_child',
    create_folder: false, folder_mode: 'bind_existing',
    note: `例程「${routine.title}」自动生成；运行日 ${runDate}，统计日 ${statsDate}`
  }, true, 'system')
  return { created: true, task: r.task, counts: r.counts }
}

function routineToolParamsFor(schedule, runDate, extra, routine) {
  const p = routineToolParams(schedule, runDate, routine)
  return { ...p, ...(extra || {}) }
}

/** 通过现有 runToolFlow 跑工具；用假 res 拿 JSON，不经过 HTTP。 */
function runRoutineTool(toolId, params, taskId) {
  return new Promise((resolve, reject) => {
    const m = toolRunner.getTool(toolId)
    if (!m) return resolve({ ok: false, reason: `工具不存在：${toolId}` })
    if ((m.issues || []).length || m.parse_error) return resolve({ ok: false, reason: `工具不可用：${toolId}` })
    if (!m.enabled) return resolve({ ok: false, reason: `工具已停用：${toolId}` })
    const fake = {
      headersSent: false,
      writeHead() {},
      end(body) {
        try { resolve(JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body))) }
        catch (e) { resolve({ ok: false, reason: '工具返回不是 JSON' }) }
      }
    }
    runToolFlow(db, m, params, { mode: 'run', actor: 'routine', task_id: taskId, res: fake })
      .catch(reject)
  })
}

function routineRunRecord(db, schedule, runDate, slot, catchup) {
  return dbx.one(db, 'SELECT * FROM routine_runs WHERE schedule_id=? AND run_date=? AND slot=?',
    schedule.id, runDate, slot)
}

/**
 * 跑一个「例程 + 日期 + 时刻」。
 * 先落 routine_runs 唯一键，避免两个 tick / 重启重复执行；再建子任务、跑工具。
 */
function routineOutputRoot(schedule, routine) {
  const root = String((schedule && schedule.output_root) || '').replace(/\/+$/, '')
  return root || routineDefaultRoot(routine && routine.title)
}
/** 例程主文件夹就是长期任务文件夹：父任务第一次登记文件/运行时绑定，不再另建归档目录 */
function bindRoutineParentFolder(db, routine, root, actor) {
  if (!routine) return
  const folder = String(root || '').replace(/\/+$/, '')
  if (!folder) return
  const changed = String(routine.folder_path || '') !== folder
  if (changed) {
    dbx.update(db, 'tasks', routine.id, { folder_path: folder, folder_source: 'routine', updated_at: dbx.now() })
    routine.folder_path = folder
  }
  const tf = dbx.one(db, 'SELECT * FROM task_folders WHERE task_id=? AND role=? ORDER BY created_at LIMIT 1', routine.id, 'routine')
  const abs = folders.roots(app).abs(folder)
  if (tf) {
    if (tf.folder_path !== folder) dbx.update(db, 'task_folders', tf.id, { folder_path: folder, source: 'routine',
      exists_on_disk: fs.existsSync(abs) ? 1 : 0 })
  } else {
    dbx.insert(db, 'task_folders', {
      id: dbx.newId('tf'), task_id: routine.id, role: 'routine', college: '',
      folder_path: folder, source: 'routine', exists_on_disk: fs.existsSync(abs) ? 1 : 0,
      created_by: actor || 'system', created_at: dbx.now(), note: '例程长期任务文件夹（周期子文件夹由运行自动创建）'
    })
  }
  if (changed) {
    events.logEvent(db, { actor: actor || 'system', action: 'bind-folder', target_table: 'task_folders',
      target_id: routine.id, new_value: `${folder}（例程长期任务文件夹）` })
  }
}

/**
 * 运行前登记的例程文件：运行一次就把它们收进「周一至周五+周次」周期子文件夹。
 * 任务文件夹内的文件移动；外部登记（如 QQ 下载、扫描稿）复制，归档成功后源副本移入待清理。
 */
function archiveRoutineInputs(db, schedule, routine, runDate, runId, actor) {
  const root = routineOutputRoot(schedule, routine)
  bindRoutineParentFolder(db, routine, root, actor)
  const refs = dbx.all(db,
    "SELECT * FROM file_refs WHERE task_id=? AND selected_for_archive=1 AND duplicate_of='' AND folder_role<>'receipt' AND folder_role<>'routine_run' AND source NOT IN ('tool','collector') ORDER BY registered_at",
    routine.id)
  if (!refs.length) return { count: 0, folder: routineChildFolder(schedule, runDate, routine), files: [] }
  const plan = folders.planArchive(app, routine, refs, {
    archive_dir: routineChildFolder(schedule, runDate, routine),
    chain_length: 1, include_outside: true
  })
  if (!plan.files.length) return { count: 0, folder: plan.archive_path, files: [], cleanup: { moved: [], skipped: [], errors: [] } }
  // 周期文件夹是「最终归宿」，外部源副本（研究生处、QQ 下载等）归档后要移入待清理。
  // 先留一份归档前的引用，避免 DB 里的 file_path 更新成周期目录后找不到 source_path。
  const cleanupRefs = refs.map(x => ({ ...x }))
  const r = folders.applyArchive(app, routine, plan, { dry_run: false, actor: actor || 'system' })
  const ok = (r.copied_list || []).filter(x => x.dest && !['missing_source', 'source_error', 'copy_hash_mismatch', 'error'].includes(x.result))
  const copiedBad = (r.copied_list || []).some(x => ['missing_source', 'source_error', 'copy_hash_mismatch', 'error'].includes(x.result))
  let cleanup = { moved: [], partial: [], skipped: [], errors: [] }
  dbx.tx(db, () => {
    const activeAbs = folders.taskAbs(app, routine)
    for (const f of ok) {
      const srcAbs = folders.fromRel(app, f.file_path)
      const destRel = String(f.dest || '').replace(/\\/g, '/')
      const destAbs = folders.roots(app).abs(destRel)
      let size = Number(f.size_bytes || 0)
      let mtime = ''
      try { const st = fs.statSync(destAbs); size = st.size; mtime = st.mtime.toISOString() } catch { /* ignore */ }
      const relToActive = path.relative(activeAbs, srcAbs)
      const outsideTask = relToActive.startsWith('..') || path.isAbsolute(relToActive)
      dbx.update(db, 'file_refs', f.id, {
        file_path: destRel, original_name: f.original_name || path.basename(destAbs),
        file_sha256: f.file_sha256 || '', size_bytes: size, mtime,
        source_ref: runId, folder_role: 'routine_run', selected_for_archive: 1,
        note: `例程运行 ${runDate} 自动归入周期文件夹`,
        // 任务文件夹内的文件是「移动」，原路径已不存在；只有外部登记才留源副本路径，供后续清理。
        source_path: f.source_path || (outsideTask ? folders.toRel(app, srcAbs) : '')
      })
    }
    events.logEvent(db, { actor: actor || 'system', action: 'routine-archive-inputs', target_table: 'routine_runs',
      target_id: runId, new_value: `${routine.title} ${runDate}：${ok.length} 个登记文件 → ${r.manifest_path || plan.archive_path}` })
  })
  // 归档成功后才清理外部副本；如果归档有失败项，先不动源文件，避免回退不了。
  if (ok.length && !copiedBad) {
    const cleanupSkip = copyCleanupSkipSet(db, app, routine.id)
    cleanup = folders.moveTaskCopiesToTrash(app, routine, [
      ...cleanupRefs,
      ...qqSourceExtras(app, cleanupRefs, cleanupSkip)
    ], { dry_run: false, skip: cleanupSkip })
    events.logEvent(db, { actor: actor || 'system', action: 'routine-cleanup-sources', target_table: 'routine_runs',
      target_id: runId, new_value: `${routine.title} ${runDate}：移入待清理 ${cleanup.moved.length} 个，仅复制 ${(cleanup.partial || []).length} 个，跳过 ${cleanup.skipped.length} 个，失败 ${cleanup.errors.length} 个` })
    if (cleanup.moved.length || (cleanup.partial || []).length) {
      dbx.tx(db, () => {
        for (const m of [...cleanup.moved, ...(cleanup.partial || [])]) {
          const oldRel = String(m.source_path || '').replace(/\\/g, '/')
          if (!oldRel) continue
          const rows = dbx.all(db,
            'SELECT * FROM file_refs WHERE task_id=? AND (file_path=? OR source_path=?)',
            routine.id, oldRel, oldRel)
          for (const ref of rows) {
            if (ref.duplicate_of && String(ref.file_path || '').replace(/\\/g, '/') === oldRel) {
              dbx.update(db, 'file_refs', ref.id, {
                file_path: m.trash_path, folder_role: 'trash',
                note: ((ref.note || '') + '；例程归档后副本移入待清理').replace(/^；/, '')
              })
            } else if (String(ref.source_path || '').replace(/\\/g, '/') === oldRel) {
              dbx.update(db, 'file_refs', ref.id, { source_path: m.trash_path })
            }
          }
        }
      })
    }
  }
  return { count: ok.length, folder: r.manifest_path ? path.dirname(r.manifest_path) : plan.archive_path,
    files: ok.map(x => ({ name: x.original_name, path: x.dest, result: x.result })), manifest: r.manifest_path || '',
    cleanup }
}

/**
 * 一次例程「运行并归档」成功后，把父任务复位成新一轮的起点。
 * 父例程本身不结项，只清本轮过程状态：环节、学院矩阵三项缴纳状态、旧检查项、报送口。
 * 运行历史（routine_runs）和周期子任务保持不动，作为上一轮凭证。
 */
function resetRoutineCycle(db, routine, runId, actor) {
  const at = dbx.now()
  const phases = db.prepare(`UPDATE task_phases
    SET state='pending', owner='', due_at='', updated_at=?
    WHERE task_id=? AND (state<>'pending' OR owner<>'' OR due_at<>'')`).run(at, routine.id).changes
  const colleges = db.prepare(`UPDATE task_colleges
    SET electronic_status='unknown', paper_status='unknown', notify_status='unknown',
        electronic_synced_at='', paper_marked_by='', paper_marked_at='', updated_at=?
    WHERE task_id=?`).run(at, routine.id).changes
  const checks = db.prepare(`UPDATE check_items
    SET state='pending', checked_by='', checked_at='', evidence_ids='[]', updated_at=?
    WHERE task_id=? AND (state<>'pending' OR checked_at<>'')`).run(at, routine.id).changes
  const deliveries = db.prepare(`UPDATE delivery_targets
    SET state='pending', sent_at='', cleared_at='', cleared_by='', updated_at=?
    WHERE task_id=? AND (state<>'pending' OR sent_at<>'' OR cleared_at<>'')`).run(at, routine.id).changes
  const summary = { phases, colleges, checks, deliveries }
  events.logEvent(db, {
    actor: actor || 'system', action: 'routine-cycle-reset', target_table: 'tasks', target_id: routine.id,
    new_value: `上一轮已归档（${runId}）：环节 ${phases} 个、学院 ${colleges} 个、检查 ${checks} 个、报送 ${deliveries} 个状态复位`
  })
  return summary
}

async function executeRoutineSlot(schedule, routine, runDate, slot, opts = {}) {
  const catchup = opts.catchup ? 1 : 0
  const old = routineRunRecord(db, schedule, runDate, slot)
  if (old) return { skipped: true, run: old }
  // 同一天已经成功产出过：后续启动时刻只记一条成功记录，不重复出表（避免 _2/_3）；
  // 手动「强制重跑」才绕过这个保护。
  const already = opts.force ? 0 : dbx.one(db,
    "SELECT count(*) c FROM routine_runs WHERE routine_task_id=? AND run_date=? AND state='success' AND output_count>0",
    routine.id, runDate).c
  const at = dbx.now()
  const runId = dbx.newId('rr')
  const childFolder = routineChildFolder(schedule, runDate, routine)
  const periodLabel = path.basename(childFolder) || routinePeriodLabel(schedule, routine, runDate)
  dbx.insert(db, 'routine_runs', {
    id: runId, schedule_id: schedule.id, routine_task_id: routine.id, run_date: runDate,
    slot, task_id: '', tool_run_id: '', state: 'pending', output_count: 0, catchup,
    period_label: periodLabel,
    folder_path: childFolder, input_count: 0,
    error: '', started_at: at, finished_at: ''
  })
  const child = ensureRoutineChild(db, schedule, routine, runDate)
  let result = { ok: true }
  let error = ''
  let toolSkipped = false
  let inputArchive = { count: 0, folder: '', files: [], manifest: '' }
  let cycleReset = null
  try {
    inputArchive = archiveRoutineInputs(db, schedule, routine, runDate, runId, 'system')
  } catch (e) {
    error = `登记文件归档失败：${e.message || e}`
  }
  if (schedule.tool_id && already) {
    toolSkipped = true
    result = { ok: true, output_files: [], note: '当天已成功产出，跳过重复出表' }
  } else if (schedule.tool_id && !error) {
    try {
      result = await runRoutineTool(schedule.tool_id, routineToolParamsFor(schedule, runDate, opts.params, routine), child.task.id)
      if (!result.ok) error = String(result.reason || '工具执行失败')
    } catch (e) {
      result = { ok: false }
      error = String(e.message || e)
    }
  }
  const outputCount = (Array.isArray(result.output_files) ? result.output_files.length : 0) + Number(inputArchive.count || 0)
  const state = error ? 'failed' : 'success'
  dbx.tx(db, () => {
    dbx.update(db, 'routine_runs', runId, {
      task_id: child.task.id, tool_run_id: result.run_id || '', state,
      output_count: outputCount, input_count: Number(inputArchive.count || 0),
      folder_path: inputArchive.folder || childFolder,
      error: error.slice(0, 1000), finished_at: dbx.now()
    })
    dbx.update(db, 'routine_schedules', schedule.id, {
      last_run_at: dbx.now(), last_error: error.slice(0, 1000),
      next_run_at: schedule.enabled ? routineSchedule.nextRunAt(schedule) : ''
    })
    // 只有整轮成功才算「本次工作结束」；工具失败时保留现场，方便直接重跑/排查。
    if (state === 'success') cycleReset = resetRoutineCycle(db, routine, runId, 'system')
    events.logEvent(db, {
      actor: 'system', action: catchup ? 'routine-catchup' : 'routine-run',
      target_table: 'routine_runs', target_id: runId,
      new_value: `${routine.title} ${runDate} ${slot}${catchup ? '（补跑）' : ''} → ${child.task.id}${toolSkipped ? '｜当天已成功，跳过重复出表' : (error ? '｜' + error : '')}`
    })
  })
  return {
    skipped: false, run_id: runId, task_id: child.task.id, run_date: runDate, slot,
    catchup: !!catchup, created: child.created, state, output_count: outputCount, error,
    period_label: periodLabel,
    input_count: Number(inputArchive.count || 0), folder_path: inputArchive.folder || childFolder,
    input_cleanup: inputArchive.cleanup || { moved: [], partial: [], skipped: [], errors: [] },
    cycle_reset: cycleReset,
    tool_skipped: toolSkipped, tool_run_id: result.run_id || ''
  }
}

/**
 * 调度器 tick。返回本次扫描/执行摘要。
 * - 今天：到点后 5 分钟内按原时刻跑；错过时段的只补最近一个时段。
 * - 过去日期：每天只补最近一个时段，最多 catchup_days 天；已有运行记录就跳过。
 * - 幂等：routine_runs(schedule_id,run_date,slot) 唯一。
 */
async function routineTick(now = new Date(), opts = {}) {
  const at = now instanceof Date ? now : new Date(now)
  const schedules = dbx.all(db, "SELECT * FROM routine_schedules WHERE enabled=1 AND freq<>'manual'")
  const out = { checked: 0, ran: 0, skipped: 0, failed: 0, items: [] }
  for (const s of schedules) {
    const routine = dbx.get(db, 'tasks', s.task_id)
    if (!routine || routine.status === 'cancelled' || Number(routine.is_routine) !== 1) continue
    if (routine.task_kind && routine.task_kind !== 'routine') continue
    out.checked++
    const today = routineSchedule.localDate(at)
    for (const date of routineSchedule.catchupDates(s, at)) {
      const slots = routineSchedule.slotsForDate(s, date)
      if (!slots.length) continue
      let slot = ''
      let catchup = false
      if (date < today) {
        const done = dbx.one(db, 'SELECT count(*) c FROM routine_runs WHERE schedule_id=? AND run_date=?', s.id, date).c
        if (done) continue
        slot = slots[slots.length - 1]
        catchup = true
      } else {
        const current = routineSchedule.slotForNow(s, at)
        const ran = dbx.all(db, 'SELECT slot FROM routine_runs WHERE schedule_id=? AND run_date=?', s.id, date)
          .map(x => x.slot)
        if (current && !ran.includes(current)) slot = current
        else {
          const latest = routineSchedule.latestPassedSlot(s, at)
          if (latest && !ran.includes(latest)) { slot = latest; catchup = true }
        }
      }
      if (!slot) { out.skipped++; continue }
      try {
        const r = await executeRoutineSlot(s, routine, date, slot, { catchup, params: opts.params })
        if (r.skipped) out.skipped++
        else { out.ran++; if (r.state === 'failed') out.failed++ }
        out.items.push(r)
      } catch (e) {
        out.failed++
        out.items.push({ error: e.message, run_date: date, slot })
      }
    }
    try {
      dbx.update(db, 'routine_schedules', s.id, { next_run_at: routineSchedule.nextRunAt(s, at) })
    } catch { /* ignore */ }
    out.skipped += 0
  }
  return out
}

async function routineRunNow(schedule, routine, runDate, opts = {}) {
  const date = String(runDate || routineSchedule.localDate(new Date()))
  const slot = String(opts.slot || 'manual')
  return executeRoutineSlot(schedule, routine, date, slot, { catchup: false, force: !!opts.force, params: opts.params })
}

const PATCH_TABLES = {
  tasks: 'tasks', phases: 'task_phases', checks: 'check_items',
  deliveries: 'delivery_targets', colleges: 'task_colleges',
  news: 'news_posts',
  pitfalls: 'task_pitfalls',
  risks: 'risk_library', reminders: 'reminders', links: 'links',
  'sop-cards': 'sop_cards', 'library-items': 'library_items'
}

function patchRow(db, table, id, b, apply, actor) {
  const real = PATCH_TABLES[table]
  if (!real) return { ok: false, reason: '不支持的表' }
  const before = dbx.get(db, real, id)
  if (!before) return { ok: false, reason: '记录不存在' }
  const allowed = Object.keys(before).filter(k => !['id', 'created_at'].includes(k))
  const patch = {}
  for (const k of allowed) if (Object.prototype.hasOwnProperty.call(b, k)) patch[k] = b[k]
  // 日期字段与 createTask 一致：模糊说法推算具体时间，原话保留在 *_text
  if (real === 'tasks' && Object.prototype.hasOwnProperty.call(patch, 'due_at')) {
    const isRoutine = before.task_kind ? before.task_kind === 'routine' : !!Number(before.is_routine)
    if (isRoutine) {
      patch.due_at = ''
      patch.due_text = ''
      patch.due_precision = ''
    } else {
      const d = dueDate.parseDue(patch.due_at, { app, anchor: before.start_at || dbx.now() })
      patch.due_at = d.due_at
      patch.due_text = d.due_text
      patch.due_precision = d.due_precision
    }
  }
  if (real === 'delivery_targets' && Object.prototype.hasOwnProperty.call(patch, 'deadline')) {
    const d = dueDate.parseDue(patch.deadline, { app, anchor: dbx.now() })
    patch.deadline = d.due_at || patch.deadline
    patch.deadline_text = d.due_text
    patch.deadline_precision = d.due_precision
    patch.deadline_at = d.due_at
  }
  if (!Object.keys(patch).length) return { ok: false, reason: '没有可更新字段' }
  if (!apply) return { ok: true, dry_run: true, applied: false, before, preview: patch }
  return dbx.tx(db, () => {
    if ('updated_at' in before) patch.updated_at = dbx.now()
    dbx.update(db, real, id, patch)
    const eids = events.logPatch(db, {
      actor, action: 'update', table: real, id, before, patch,
      source_ref: b.source_ref || ''
    })
    if (!eids.length) events.logEvent(db, { actor, action: 'update', target_table: real, target_id: id, field: 'updated_at' })
    return { ok: true, dry_run: false, applied: true, row: dbx.get(db, real, id), event_ids: eids }
  })
}

function addChild(db, table, taskId, b, apply, actor) {
  const at = dbx.now()
  let row
  if (table === 'phases') {
    row = { id: dbx.newId('ph'), task_id: taskId, code: b.code || '', name: b.name || '新环节',
      sort_order: b.sort_order ?? 99, state: b.state || 'pending', owner: b.owner || '',
      due_at: b.due_at || '', note: b.note || '', created_at: at, updated_at: at }
  } else if (table === 'checks') {
    row = { id: dbx.newId('ck'), task_id: taskId, phase_id: b.phase_id || '',
      delivery_target_id: b.delivery_target_id || '', name: b.name || '新检查项',
      check_type: b.check_type || 'manual', rule_json: b.rule_json || {},
      risk_id: b.risk_id || '', required: b.required ?? 1, state: b.state || 'pending',
      checked_by: '', checked_at: '', evidence_ids: [], created_at: at, updated_at: at }
  } else if (table === 'deliveries') {
    const raw = String(b.deadline || b.deadline_text || '')
    const dl = dueDate.parseDue(raw, { app, anchor: at })
    row = { id: dbx.newId('dt'), task_id: taskId, phase_id: b.phase_id || '',
      channel: b.channel || 'email', address: b.address || '', address_label: b.address_label || '',
      materials_json: b.materials_json || [], naming_rule: b.naming_rule || '',
      deadline: dl.due_at || raw, deadline_text: raw, deadline_precision: dl.due_precision,
      deadline_at: dl.due_at, subject_rule: b.subject_rule || '', evidence_ids: [],
      state: b.state || 'pending', sent_at: '', cleared_at: '', cleared_by: '',
      note: b.note || '', created_at: at, updated_at: at }
  } else if (table === 'colleges') {
    if (!String(b.college || '').trim()) return { ok: false, reason: '学院名称不能为空' }
    row = { id: dbx.newId('tc'), task_id: taskId, college: String(b.college).trim(),
      selected: b.selected ?? 1, mode: b.mode || '',
      electronic_status: b.electronic_status || 'unknown', paper_status: b.paper_status || 'unknown',
      notify_status: b.notify_status || 'unknown',
      electronic_synced_at: '', paper_marked_by: '', paper_marked_at: '', note: b.note || '',
      created_at: at, updated_at: at }
  } else if (table === 'attachments') {
    row = { id: dbx.newId('at'), task_id: taskId, phase_id: b.phase_id || '',
      delivery_target_id: b.delivery_target_id || '', kind: b.kind || 'other',
      file_path: b.file_path || '', file_sha256: b.file_sha256 || '',
      original_name: b.original_name || '', uploaded_by: actor, uploaded_at: at, note: b.note || '' }
  } else if (table === 'pitfalls') {
    row = { id: dbx.newId('tp'), task_id: taskId, phase_code: b.phase_code || '',
      title: String(b.title || '').trim() || '踩坑提醒', symptom: b.symptom || '',
      root_cause: b.root_cause || '', prevention_check_json: b.prevention_check_json || [],
      source_risk_id: b.source_risk_id || '', created_at: at, updated_at: at }
  } else if (table === 'news') {
    row = { id: dbx.newId('np'), task_id: taskId,
      form_type: b.form_type || 'event_news', status: b.status || 'draft',
      title: b.title || '', body_text: b.body_text || '',
      images_json: b.images_json || [], layout_json: b.layout_json || {},
      footer_json: b.footer_json || {}, webplus_url: b.webplus_url || '',
      publish_channel: b.publish_channel || '', publish_subchannel: b.publish_subchannel || '',
      publish_channels_json: b.publish_channels_json || [],
      published_at: b.published_at || '', registry_json: b.registry_json || {},
      registry_at: b.registry_at || '', docx_path: b.docx_path || '',
      html_path: b.html_path || '', archive_docx_path: b.archive_docx_path || '',
      archive_pdf_path: b.archive_pdf_path || '', archive_pages: Number(b.archive_pages || 0),
      archive_printed_at: b.archive_printed_at || '', print_printer: b.print_printer || '',
      print_job_id: b.print_job_id || '', created_at: at, updated_at: at }
  } else if (table === 'links') {
    row = { id: dbx.newId('tl'), from_task_id: taskId, to_task_id: b.to_task_id || '',
      link_type: b.link_type || 'derived', created_from: b.created_from || '',
      chain_id: b.chain_id || '', chain_seq: Number(b.chain_seq || 0),
      close_mode: b.close_mode || '', note: b.note || '', created_at: at }
  } else return { ok: false, reason: '不支持的子资源' }

  if (!apply) return { ok: true, dry_run: true, applied: false, preview: row }
  const real = { phases: 'task_phases', checks: 'check_items', deliveries: 'delivery_targets',
    colleges: 'task_colleges', attachments: 'attachments', links: 'task_links',
    pitfalls: 'task_pitfalls', news: 'news_posts' }[table]
  return dbx.tx(db, () => {
    dbx.insert(db, real, row)
    const eid = events.logEvent(db, {
      actor, action: 'create', target_table: real, target_id: row.id,
      new_value: row.name || row.address || row.college || row.to_task_id || ''
    })
    return { ok: true, dry_run: false, applied: true, row, event_ids: [eid] }
  })
}

// ---------------------------------------------------------------------------
// 工具规则（profile）发现：工具目录下 profiles/*.json；只读，不缓存
// ---------------------------------------------------------------------------
function listToolProfiles(m) {
  const dir = path.join(m.dir || '', 'profiles')
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return []
  const out = []
  for (const f of fs.readdirSync(dir)) {
    if (!/\.json$/i.test(f)) continue
    const full = path.join(dir, f)
    try {
      const j = JSON.parse(fs.readFileSync(full, 'utf8'))
      const code = String(j.id || f.replace(/\.json$/i, ''))
      out.push({ code, name: String(j.name || code), path: path.relative(ROOT, full).split(path.sep).join('/') })
    } catch (e) {
      out.push({ code: f.replace(/\.json$/i, ''), name: f.replace(/\.json$/i, ''), error: e.message })
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

// ---------------------------------------------------------------------------
// M2：工具台运行时（server 单写者；工具自己不写主库、不写 file_refs/events）
// ---------------------------------------------------------------------------

/**
 * 统一的「预览 / 运行」流程：
 *   1. 按 manifest 校验参数 + 补选项默认值（含路径越界拦截）
 *   2. 落一行 tool_runs 审计（预览也留痕，dry_run=1；**不产生任何文件**）
 *   3. 子进程执行工具，stdin/stdout 都是 JSON，超时强制回收
 *   4. 更新 state=success/failed；失败留 error 与日志路径
 *   5. 仅 run(dry_run:false) 且有 task_id 时，由 server 代写产出文件登记
 *      （source='tool'、source_ref=run_id、version_tag='draft'，sha256 去重）
 */
async function runToolFlow(db, m, rawParams, opts) {
  const { res } = opts
  const dry = opts.mode !== 'run'
  // audit=false：只读探查（inspect）。工具只为「拿页清单 / 缩略图」，不产出交付物，
  // 也不该把运行记录刷满，所以不留 tool_runs 行、不写 events。
  const audit = opts.audit !== false
  const actor = opts.actor || 'user'
  const taskId = String(opts.task_id || '')
  const tb = m.task_binding || {}

  const v = toolRunner.validateParams(m, rawParams)
  if (!v.ok) {
    return send(res, 400, { ok: false, reason: '工具参数校验未通过',
      tool_id: m.id, issues: v.issues })
  }
  if (!dry && tb.mode === 'fixed' && !taskId) {
    return send(res, 400, { ok: false, reason: '该工具要求先选择归属任务', tool_id: m.id })
  }

  const runId = dbx.newId('tr')
  const row = {
    id: runId, tool_id: m.id, task_id: taskId,
    source_folder: String(v.params.output_dir || ''),
    params_json: JSON.stringify(v.params),
    state: dry ? 'preview' : 'running', dry_run: dry ? 1 : 0,
    started_at: dbx.now(), finished_at: '', output_files_json: '[]',
    log_path: '', error: '', retry_of: String(opts.retry_of || '')
  }
  if (audit) {
    dbx.tx(db, () => {
      dbx.insert(db, 'tool_runs', row)
      events.logEvent(db, { actor, action: dry ? 'tool-preview' : 'tool-run',
        target_table: 'tool_runs', target_id: runId,
        new_value: `${m.id}${taskId ? ' → ' + taskId : ''}` })
    })
  }

  const exec = await toolRunner.invoke(m, {
    // inspect 是只读探查（拿清单 / 缩略图），不能被 dry 折成 preview，
    // 否则工具会走 plan 分支、要求输出目录，探查失败。
    mode: opts.mode === 'inspect' ? 'inspect' : (dry ? 'preview' : 'run'), params: v.params, runId,
    timeoutMs: Number(m.timeout_ms) || 60000
  })
  const result = exec.result || {}
  const failed = !exec.ok || result.ok === false
  const state = failed ? 'failed' : (dry ? 'preview' : 'success')
  const outputs = Array.isArray(result.output_files) ? result.output_files : []
  const errText = String(result.error || result.reason || '').slice(0, 1000)

  if (audit) {
    dbx.tx(db, () => {
      dbx.update(db, 'tool_runs', runId, {
        state, finished_at: dbx.now(), output_files_json: JSON.stringify(outputs),
        log_path: exec.log_path || '', error: errText
      })
    })
  }

  if (failed) {
    if (audit) {
      events.logEvent(db, { actor, action: 'tool-failed', target_table: 'tool_runs',
        target_id: runId, new_value: errText })
    }
    return send(res, 200, { ok: false, reason: errText || '工具执行失败',
      tool_id: m.id, run_id: audit ? runId : '', state, log_path: exec.log_path,
      warnings: result.warnings || [], issues: result.issues || [] })
  }

  // 产出归属登记：单写者，工具不许自己写 file_refs / tool_runs / events
  const registered = [], duplicates = []
  if (!dry && taskId && tb.mode !== 'none' && tb.register_outputs !== false) {
    for (const f of outputs) {
      if (f && typeof f === 'object' && f.register === false) continue
      const rel = String(typeof f === 'string' ? f : (f.path || ''))
      if (!rel) continue
      let abs
      try { abs = toolRunner.safeAbs(app.projectRoot, rel) }
      catch (e) { registered.push({ path: rel, error: e.message }); continue }
      if (!fs.existsSync(abs)) { registered.push({ path: rel, error: '产出文件不存在' }); continue }
      const sha = folders.hashFile(abs)
      const dup = dbx.one(db, 'SELECT id FROM file_refs WHERE task_id=? AND file_sha256=?', taskId, sha)
      if (dup) { duplicates.push({ path: rel, duplicate_of: dup.id }); continue }
      const st = dbx.tx(db, () => {
        const r = registerFileRef(db, taskId, {
          file_path: toolRunner.relOf(app.projectRoot, abs), original_name: path.basename(abs),
          file_sha256: sha, size_bytes: fs.statSync(abs).size,
          source: tb.source || 'tool', source_ref: runId,
          version_tag: tb.version_tag || 'draft',
          mtime: fs.statSync(abs).mtime.toISOString(), note: `${m.name} 产出`
        }, actor)
        events.logEvent(db, { actor, action: 'register-file', target_table: 'file_refs',
          target_id: r.id, new_value: r.original_name, source_ref: runId })
        return r
      })
      registered.push({ path: rel, id: st.id })
    }
    // 工具产出也是过程文件：第一次有产出时把任务文件夹建起来（D88）
    if (registered.some(x => x.id)) ensureFolderOnFirstFile(app, db, taskId, '', actor)
  }

  return send(res, 200, {
    ok: true, tool_id: m.id, run_id: audit ? runId : '', mode: dry ? 'preview' : 'run',
    dry_run: dry, state, changes: result.changes || [], warnings: result.warnings || [],
    summary: result.summary || {}, plan: result.plan || null, data: result.data || null,
    output_files: outputs, report: result.report || '', log_path: exec.log_path,
    duration_ms: exec.duration_ms, task_id: taskId, registered, duplicates,
    note: dry ? '仅预览：没有产生任何输出文件（已留一行 tool_runs 审计）'
      : `输出均为新文件；登记 ${registered.length} 个，重复跳过 ${duplicates.length} 个`
  })
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

async function handle(req, res, db) {
  const { p, q } = parsePath(req)
  const method = req.method
  const body = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) ? await readBody(req) : {}
  const apply = isApply(body)
  const actor = actorOf(body)

  // ---- 元信息 ----
  if (method === 'GET' && p === '/api/health') {
    const c = dbx.check(db)
    return send(res, 200, { ok: c.ok, version: app.version, time: dbx.now(),
      uptime_s: Math.round(process.uptime()), tables: c.counts })
  }
  if (method === 'GET' && p === '/api/meta') {
    const payload = metadata.metaPayload(db, app)
    payload.fileTypes = readFileTypes(app)
    return send(res, 200, payload)
  }
  if (method === 'GET' && p === '/api/field-defs') {
    return send(res, 200, { ok: true, items: metadata.getFieldDefs(db, q.get('entity_type') || '') })
  }
  if (method === 'GET' && p === '/api/dicts') return send(res, 200, { ok: true, dicts: metadata.getDicts(db) })
  if (method === 'GET' && p === '/api/templates') return send(res, 200, { ok: true, items: metadata.getTemplates(db) })
  if (method === 'GET' && p === '/api/phase-catalog') {
    return send(res, 200, { ok: true, ...metadata.getPhaseCatalog(app) })
  }
  if (method === 'GET' && p === '/api/colleges/candidates') {
    const plan = readCollegePlan(app)
    return send(res, 200, { ok: true, items: plan.candidates,
      source: app.contactsFile, defaults: plan.defaults,
      candidate_count: plan.candidates.length, default_count: plan.defaults.length })
  }
  if (method === 'GET' && p === '/api/links/health') {
    const links = metadata.getLinks(db)
    const results = await Promise.all(links.map(async l => ({ ...l, ...(await probe(l.health_check_url || l.url)) })))
    return send(res, 200, { ok: true, items: results })
  }

  // ---- M2b：只读本地文件浏览（工具页弹窗选路径） ----
  if (method === 'GET' && p === '/api/fs/browse') {
    try {
      return send(res, 200, fsBrowser.browse({
        path: q.get('path') || '',
        exts: q.get('exts') || '',
        show_all: q.get('show_all') || '',
        dirs_only: q.get('dirs_only') || ''
      }))
    } catch (e) { return send(res, 400, { ok: false, reason: e.message }) }
  }

  // ---- M5：工具中间产物只读出口（缩略图 / 预览 PDF） ----
  // 只吐 data/tool-assets 下白名单扩展名的文件，绝不写、绝不删；越界一律 404。
  if (method === 'GET' && p === '/api/tools/assets') {
    const hit = toolAssets.resolve(q.get('path') || '')
    if (!hit) return send(res, 404, { ok: false, reason: '资源不存在或不在允许范围内' })
    const buf = fs.readFileSync(hit.abs)
    res.writeHead(200, {
      'Content-Type': hit.mime, 'Content-Length': buf.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
    })
    return res.end(buf)
  }
  if (method === 'GET' && p === '/api/tool-assets/stats') {
    return send(res, 200, { ok: true, ...toolAssets.stats() })
  }

  // ---- M2：工具台（注册表 / 预览 / 运行 / 运行记录 / 重试 / 产出归属登记） ----
  if (method === 'GET' && p === '/api/tools') {
    const items = toolRunner.listTools().map(t => { const { dir, ...pub } = t; return pub })
    return send(res, 200, { ok: true, items, count: items.length,
      registry_path: 'workbench/tools/registry.json',
      note: '注册表由 manifest 自动扫描生成；新增工具＝复制 _template 并填 manifest，不改代码' })
  }
  if (method === 'GET' && p === '/api/tool-runs') {
    return send(res, 200, { ok: true,
      items: dbx.all(db, 'SELECT * FROM tool_runs ORDER BY started_at DESC LIMIT 200') })
  }
  const trDelM = p.match(/^\/api\/tool-runs\/([^/]+)$/)
  if (method === 'DELETE' && trDelM) {
    const row = dbx.get(db, 'tool_runs', trDelM[1])
    if (!row) return send(res, 404, { ok: false, reason: '运行记录不存在' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      preview: { delete_run: row.id, delete_log: !!runLogFile(row.log_path),
        note: '只删运行记录与它的日志，磁盘产出文件不动' } })
    const logFile = runLogFile(row.log_path)
    dbx.tx(db, () => {
      db.prepare('DELETE FROM tool_runs WHERE id=?').run(row.id)
      events.logEvent(db, { actor, action: 'delete', target_table: 'tool_runs',
        target_id: row.id, old_value: row.tool_id })
    })
    let logRemoved = false
    if (logFile) { try { fs.unlinkSync(logFile); logRemoved = true } catch { logRemoved = false } }
    return send(res, 200, { ok: true, dry_run: false, applied: true, deleted: row.id,
      log_removed: logRemoved })
  }
  const toolM = p.match(/^\/api\/tools\/([^/]+)(?:\/(preview|run|runs|retry|inspect|profiles))?$/)
  if (toolM) {
    const m = toolRunner.getTool(decodeURIComponent(toolM[1]))
    const sub = toolM[2] || ''
    if (!m) return send(res, 404, { ok: false, reason: '工具不存在' })
    if ((m.issues || []).length || m.parse_error) {
      return send(res, 400, { ok: false, reason: '工具 manifest 不可用', issues: m.issues || [m.parse_error] })
    }
    if (!m.enabled) return send(res, 400, { ok: false, reason: '工具已停用' })
    if (!sub && method === 'GET') {
      const { dir, ...pub } = m
      return send(res, 200, { ok: true, item: pub })
    }
    if (sub === 'runs' && method === 'GET') {
      return send(res, 200, { ok: true, items: dbx.all(db,
        'SELECT * FROM tool_runs WHERE tool_id=? ORDER BY started_at DESC LIMIT 100', m.id) })
    }
    if (sub === 'profiles' && method === 'GET') {
      return send(res, 200, { ok: true, tool_id: m.id, items: listToolProfiles(m) })
    }
    if ((sub === 'preview' || sub === 'run') && method === 'POST') {
      const willRun = sub === 'run' && apply
      return await runToolFlow(db, m, body.params || body, {
        mode: willRun ? 'run' : 'preview', actor,
        task_id: String(body.task_id || ''), retry_of: String(body.retry_of || ''), res
      })
    }
    // M5：只读探查（describe）。不写 tool_runs、不产交付物，供界面拿页清单与缩略图。
    if (sub === 'inspect' && method === 'POST') {
      return await runToolFlow(db, m, body.params || body, {
        mode: 'inspect', actor, task_id: '', audit: false, res
      })
    }
    if (sub === 'retry' && method === 'POST') {
      const src = dbx.get(db, 'tool_runs', String(body.run_id || ''))
      if (!src) return send(res, 404, { ok: false, reason: '原运行记录不存在' })
      const merged = { ...jparse(src.params_json, {}), ...(body.params || {}) }
      return await runToolFlow(db, m, merged, {
        mode: apply ? 'run' : 'preview', actor,
        task_id: String(body.task_id || src.task_id || ''), retry_of: src.id, res
      })
    }
    return send(res, 404, { ok: false, reason: `未找到路由 ${method} ${p}` })
  }

  // -------------------------------------------------------------------------
  // M3：主数据 / 一键查询 / 待匹配裁决 / 导入 / 镜像核查
  // 所有写操作默认 dry_run（apply=false 只预览），确认后才落库；写必留 events
  // -------------------------------------------------------------------------
  const m3 = fn => { try { return fn() } catch (e) { return send(res, 400, { ok: false, reason: e.message }) } }
  const qjson = (key, dflt) => { try { return JSON.parse(q.get(key) || '') } catch { return dflt } }
  const jrow = r => ({ ...r, data: jparse(r.data, {}) })

  if (method === 'GET' && p === '/api/stats/overview') return m3(() => send(res, 200, { ok: true, ...query.overview(db) }))
  // 总览卡片：来自 config/stats-cards.json，加一项＝加一行
  if (method === 'GET' && p === '/api/stats/cards') return m3(() => send(res, 200, { ok: true, cards: query.statsCards(db, app) }))

  if (method === 'GET' && p === '/api/entities') return m3(() => send(res, 200, {
    ok: true, ...query.listEntities(db, {
      entity_type: q.get('entity_type') || 'student', match_state: q.get('match_state') || '',
      status: q.get('status') || '', college: q.get('college') || '', q: q.get('q') || '',
      qs: q.getAll ? q.getAll('qs') : (q.get('qs') || ''),
      filters: qjson('filters', null),
      limit: Number(q.get('limit')) || 0,
      offset: Number(q.get('offset')) || 0,
      page: Number(q.get('page')) || 0,
      page_size: Number(q.get('page_size')) || 0,
      all: q.get('all') || ''
    })
  }))
  // M4c：疑似「一个名字两个人」——同姓名但身份性字段（出生日期/职称/学位…）多来源打架。
  // 只列出来，拆分必须人工点；AI 不得代判。
  if (method === 'GET' && p === '/api/entities/dup-names') {
    const items = query.dupNameGroups(db)
    return send(res, 200, { ok: true, count: items.length, items })
  }
  // M4c：把一个人拆成两个人（名字加 -1 / -2 后缀成为可用唯一键）
  if (method === 'POST' && p.match(/^\/api\/entities\/[^/]+\/split$/)) {
    const id = p.split('/')[3]
    return m3(() => {
      if (!apply) return send(res, 200, { ok: true, dry_run: true,
        ...entityOps.planSplit(db, { id, groups: body.groups, baseName: body.base_name }),
        note: '只预览。确认后：第 1 组保留原实体并改名，其余组各建一个新实体；field_sources 按值归位' })
      return send(res, 200, { ok: true, dry_run: false,
        ...entityOps.splitEntity(db, { id, groups: body.groups, baseName: body.base_name, actor }) })
    })
  }
  if (method === 'GET' && p === '/api/entities/pending-match') {
    const items = dbx.all(db, "SELECT * FROM entities WHERE match_state='pending' ORDER BY type, display_name LIMIT 500")
    return send(res, 200, { ok: true, count: items.length, items: items.map(jrow) })
  }
  if (method === 'POST' && p === '/api/entities/resolve-match') {
    const id = String(body.id || ''), key = String(body.biz_key || '').trim()
    const e = dbx.get(db, 'entities', id)
    if (!e) return send(res, 404, { ok: false, reason: '待匹配记录不存在' })
    if (!key) return send(res, 400, { ok: false, reason: '必须指定学号 / 唯一键（AI 不得代选）' })
    const target = dbx.one(db, 'SELECT * FROM entities WHERE type=? AND biz_key=?', e.type, key)
    if (!apply) return send(res, 200, { ok: true, dry_run: true, entity: jrow(e),
      target: target ? jrow(target) : null, mode: target ? 'merge_into_existing' : 'assign_key',
      note: '只预览。确认后：目标已存在→合并字段并删除占位；否则直接补齐学号并转 confirmed' })
    const out = dbx.tx(db, () => {
      const d = jparse(e.data, {})
      if (target) {
        const td = jparse(target.data, {})
        let merged = 0
        for (const [k, v] of Object.entries(d)) {
          if (k.startsWith('pending_')) continue
          if (!td[k] && v) { td[k] = v; merged++ }
        }
        dbx.update(db, 'entities', target.id, { data: JSON.stringify(td), updated_at: dbx.now() })
        db.prepare('UPDATE field_sources SET entity_id=? WHERE entity_id=?').run(target.id, e.id)
        db.prepare('DELETE FROM entities WHERE id=?').run(e.id)
        events.logEvent(db, { actor, action: 'entity.resolve-match', target_table: 'entities',
          target_id: target.id, field: 'biz_key', old_value: 'pending', new_value: key,
          source_ref: id })
        return { mode: 'merged', target_id: target.id, merged_fields: merged }
      }
      dbx.update(db, 'entities', id, {
        biz_key: key, match_state: 'confirmed', matched_at: dbx.now(), updated_at: dbx.now()
      })
      events.logEvent(db, { actor, action: 'entity.resolve-match', target_table: 'entities',
        target_id: id, field: 'biz_key', old_value: 'pending', new_value: key })
      return { mode: 'assigned', target_id: id }
    })
    return send(res, 200, { ok: true, dry_run: false, ...out })
  }
  if (method === 'GET' && p.startsWith('/api/entities/')) {
    const e = dbx.get(db, 'entities', p.slice('/api/entities/'.length))
    if (!e) return send(res, 404, { ok: false, reason: '实体不存在' })
    return send(res, 200, { ok: true, entity: jrow(e),
      field_sources: dbx.all(db, 'SELECT * FROM field_sources WHERE entity_id=? ORDER BY imported_at DESC LIMIT 300', e.id),
      contacts: dbx.all(db, 'SELECT * FROM entity_contacts WHERE entity_id=? ORDER BY kind', e.id),
      fields: query.fieldOptions(db, e.type) })
  }
  if (method === 'PATCH' && p.startsWith('/api/entities/')) {
    const id = p.slice('/api/entities/'.length), e = dbx.get(db, 'entities', id)
    if (!e) return send(res, 404, { ok: false, reason: '实体不存在' })
    const patch = {}, data = jparse(e.data, {})
    for (const [k, v] of Object.entries(body.data || {})) if (typeof k === 'string') data[k] = String(v)
    if (Object.keys(body.data || {}).length) patch.data = JSON.stringify(data)
    for (const k of ['display_name', 'college', 'status', 'sensitivity']) {
      if (body[k] !== undefined) patch[k] = String(body[k])
    }
    if (!apply) return send(res, 200, { ok: true, dry_run: true, id, patch, data,
      note: '人工修改只预览；确认后写库并记 field_sources(locked_by_user=1) 与 events' })
    const out = dbx.tx(db, () => {
      patch.updated_at = dbx.now()
      dbx.update(db, 'entities', id, patch)
      for (const [k, v] of Object.entries(body.data || {})) {
        dbx.insert(db, 'field_sources', { id: dbx.newId('fs'), entity_id: id, field_code: k,
          value: String(v), source_batch: 'manual', source_file: 'user-edit', source_cell: '',
          imported_at: dbx.now(), locked_by_user: 1, confidence: 1 })
      }
      events.logPatch(db, { actor, action: 'entity.patch', table: 'entities', id,
        before: e, patch, source_ref: 'user-edit' })
      return { updated: Object.keys(patch).length - 1 }
    })
    return send(res, 200, { ok: true, dry_run: false, ...out })
  }

  if (method === 'GET' && p === '/api/field-sources') {
    const where = [], params = []
    if (q.get('entity_id')) { where.push('entity_id=?'); params.push(q.get('entity_id')) }
    if (q.get('field_code')) { where.push('field_code=?'); params.push(q.get('field_code')) }
    const sql = `SELECT * FROM field_sources ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY imported_at DESC LIMIT 500`
    return send(res, 200, { ok: true, items: dbx.all(db, sql, ...params) })
  }
  if (method === 'GET' && p === '/api/conflicts') {
    const limit = 300
    // total 是全量冲突组数，count 是本次返回条数；分页截断不能让界面少报。
    // M4d：已裁决 / 已忽略的组不再出现（签名比对，值一变自动恢复）
    const ig = query.ignoredSignatures(db, 'field')
    const all = query.fieldConflictRows(db).filter(r => !ig.has(r.signature))
    const total = all.length
    const rows = all.slice(0, limit)
    const items = rows.map(r => {
      const e = dbx.get(db, 'entities', r.entity_id) || {}
      const srcs = dbx.all(db, 'SELECT value, source_file, source_cell, imported_at FROM field_sources WHERE entity_id=? AND field_code=? ORDER BY imported_at', r.entity_id, r.field_code)
      const data = jparse(e.data, {}) || {}
      return { entity_id: r.entity_id, biz_key: e.biz_key || '', name: e.display_name || '',
        field: r.field_code, values: r.values, signature: r.signature,
        current: (r.field_code === 'status' ? e.status : data[r.field_code]) || '',
        sources: srcs, suggestion: '保留现有（人工裁决后才改）' }
    })
    return send(res, 200, { ok: true, count: items.length, total, limit, items })
  }
  // ---- M4d 核对页：已处理 / 已忽略清单（忽略＝不再提示，不是删数据）----
  if (method === 'GET' && p === '/api/review/ignores') {
    return send(res, 200, { ok: true, count: review.list(db, q.get('kind') || '').length,
      items: review.listPretty(db, q.get('kind') || '') })
  }
  if (method === 'POST' && p === '/api/review/ignore') {
    const one = { kind: String(body.kind || ''), entityId: String(body.entity_id || ''),
      fieldCode: String(body.field_code || ''), label: body.label, note: body.note, actor }
    return m3(() => {
      if (!apply) return send(res, 200, { ok: true, dry_run: true,
        ...review.liveSignature(db, one), note: '只预览：确认后记入「已处理」清单，不再出现在核对页' })
      return send(res, 200, { ok: true, dry_run: false, ...review.add(db, one) })
    })
  }
  if (method === 'DELETE' && p.startsWith('/api/review/ignores/')) {
    const id = p.split('/')[4]
    const purge = !!(body.purge || body.mode === 'purge')
    return m3(() => {
      if (!apply) return send(res, 200, { ok: true, dry_run: true, id, purge })
      return send(res, 200, { ok: true, dry_run: false, ...review.remove(db, id, actor, { purge }) })
    })
  }
  // ---- M4d 字段冲突「裁决」：既要写回选定值，也要落一条已处理 ----
  // 旧实现只 PATCH 数据，而 PATCH 会再插一条 manual 来源，
  // 值集合仍然 >1 → 冲突永远挂在清单里（用户原话「完全没有任何变化」）。
  if (method === 'POST' && p === '/api/conflicts/field/decide') {
    const one = { entityId: String(body.entity_id || ''), fieldCode: String(body.field_code || ''),
      value: body.value, keepOther: body.keep_other || 'leave', actor }
    const e = dbx.get(db, 'entities', one.entityId)
    if (!e) return send(res, 404, { ok: false, reason: '实体不存在' })
    if (!one.fieldCode) return send(res, 400, { ok: false, reason: '必须指定 field_code' })
    const before = query.fieldConflictRows(db).find(r => r.entity_id === one.entityId && r.field_code === one.fieldCode)
    if (!before) return send(res, 400, { ok: false, reason: '这条已经不是冲突了（值已一致），刷新一下就行' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, entity_id: one.entityId, field: one.fieldCode,
      kept: String(one.value === undefined ? '' : one.value), values: before.nvals, keep_other: one.keepOther,
      note: '确认后：写入你选的值（并记来源）→ 该组移入「已处理」，不再出现在字段冲突清单' })
    return m3(() => send(res, 200, { ok: true, dry_run: false, ...review.decideField(db, one) }))
  }
  if (method === 'GET' && p === '/api/entity-contacts') {
    const where = q.get('entity_id') ? 'WHERE entity_id=?' : ''
    const params = q.get('entity_id') ? [q.get('entity_id')] : []
    return send(res, 200, { ok: true, items: dbx.all(db, `SELECT * FROM entity_contacts ${where} ORDER BY kind LIMIT 500`, ...params) })
  }
  if (method === 'GET' && p === '/api/entity-candidates') {
    const st = q.get('state') || ''
    const items = st ? dbx.all(db, 'SELECT * FROM entity_candidates WHERE state=? ORDER BY source_at DESC LIMIT 500', st)
      : dbx.all(db, 'SELECT * FROM entity_candidates ORDER BY source_at DESC LIMIT 500')
    return send(res, 200, { ok: true, count: items.length, items })
  }
  if (method === 'POST' && p.startsWith('/api/entity-candidates/') && p.endsWith('/decide')) {
    const id = p.split('/')[3], c = dbx.get(db, 'entity_candidates', id)
    if (!c) return send(res, 404, { ok: false, reason: '候选不存在' })
    const decision = String(body.state || 'accepted')
    if (!apply) return send(res, 200, { ok: true, dry_run: true, id, state: decision,
      note: '候选只入待确认区；人工确认才改状态，AI 不得自动转正' })
    dbx.tx(db, () => {
      dbx.update(db, 'entity_candidates', id, { state: decision, decided_by: actor, decided_at: dbx.now() })
      events.logEvent(db, { actor, action: 'candidate.decide', target_table: 'entity_candidates',
        target_id: id, field: 'state', old_value: c.state, new_value: decision })
    })
    return send(res, 200, { ok: true, dry_run: false, id, state: decision })
  }
  // M4c：候选「人工分配」——确认不该只是个状态，得真的落到某个人的某个字段上。
  if (method === 'POST' && p.match(/^\/api\/entity-candidates\/[^/]+\/assign$/)) {
    const id = p.split('/')[3]
    const opts = { id, entityId: body.entity_id, type: body.type, bizKey: body.biz_key,
      fieldCode: body.field_code, value: body.value, actor }
    return m3(() => {
      if (!apply) return send(res, 200, { ok: true, dry_run: true,
        ...entityOps.planAssign(db, opts),
        note: '只预览：确认后写入该实体的字段值并记一条 field_sources（来源＝候选原始出处）' })
      return send(res, 200, { ok: true, dry_run: false, ...entityOps.assignCandidate(db, opts) })
    })
  }
  if (method === 'GET' && p === '/api/credentials') {
    // 列表默认不返回 secret 明文；需要明文用 ?include_secret=1（本地库 D15 当前不脱敏）
    const rows = dbx.all(db, 'SELECT * FROM credentials ORDER BY system_name LIMIT 500')
    const items = q.get('include_secret') === '1' ? rows
      : rows.map(r => ({ ...r, secret: r.secret ? '••••（库内明文，?include_secret=1 查看）' : '' }))
    return send(res, 200, { ok: true, count: items.length, items })
  }

  // 字段注册表：新增信息段 = 插一行数据，不改代码。
  // fieldOptions / fieldExpr / UI 列选择器全部从这张表读，插入后即自动生效。
  if (method === 'GET' && p === '/api/field-defs') return send(res, 200, {
    ok: true, entity_type: q.get('entity_type') || '',
    items: query.fieldOptions(db, q.get('entity_type') || '') })

  if (method === 'POST' && p === '/api/field-defs') {
    const et = String(body.entity_type || 'student')
    const code = String(body.code || '')
    const label = String(body.label || '').trim()
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(code)) return send(res, 400,
      { ok: false, reason: '字段代码只允许字母开头的字母 / 数字 / 下划线' })
    if (!label) return send(res, 400, { ok: false, reason: '缺少字段名称 label' })
    if (dbx.one(db, 'SELECT id FROM field_defs WHERE entity_type=? AND code=?', et, code))
      return send(res, 409, { ok: false, reason: `字段已存在：${et}.${code}` })
    const at = dbx.now()
    const row = {
      id: dbx.newId('fd'), entity_type: et, code, label,
      value_type: String(body.value_type || 'text'), enum_dict: String(body.enum_dict || ''),
      required: 0, unique: 0, sensitivity: String(body.sensitivity || 'internal'),
      filterable: body.filterable === false ? 0 : 1, groupable: body.groupable === false ? 0 : 1,
      sort_order: Number(body.sort_order) || 900, source_hint: String(body.source_hint || ''),
      enabled: 1, created_at: at, updated_at: at
    }
    if (!apply) return send(res, 200, { ok: true, dry_run: true, field: row })
    dbx.tx(db, () => {
      dbx.insert(db, 'field_defs', row)
      events.logEvent(db, { actor, action: 'field-def.create', target_table: 'field_defs',
        target_id: row.id, new_value: `${et}.${code}` })
    })
    return send(res, 200, { ok: true, dry_run: false, field: row })
  }
  const fdDelM = p.match(/^\/api\/field-defs\/([^/]+)$/)
  if (method === 'DELETE' && fdDelM) {
    const code = decodeURIComponent(fdDelM[1])
    const et = q.get('entity_type') || 'student'
    const row = dbx.one(db, 'SELECT * FROM field_defs WHERE entity_type=? AND code=?', et, code)
    if (!row) return send(res, 404, { ok: false, reason: `字段不存在：${et}.${code}` })
    const yes = q.get('apply') === '1' || isApply(body)
    if (!yes) return send(res, 200, { ok: true, dry_run: true,
      preview: { entity_type: et, code }, note: '只删字段定义；entities.data 里的值不动' })
    return send(res, 200, dbx.tx(db, () => {
      db.prepare('DELETE FROM field_defs WHERE id=?').run(row.id)
      events.logEvent(db, { actor, action: 'field-def.delete', target_table: 'field_defs',
        target_id: row.id, old_value: `${et}.${code}` })
      return { ok: true, dry_run: false, deleted: `${et}.${code}` }
    }))
  }

  // ---- M5b：总览自建卡片（精确数值）+ 字段可选值（新建卡片时级联下拉） ----
  if (method === 'GET' && p === '/api/field-values') {
    return m3(() => {
      const et = q.get('entity_type') || 'student'
      const field = q.get('field') || ''
      if (!field) return send(res, 400, { ok: false, reason: '缺少 field 参数' })
      return send(res, 200, { ok: true, entity_type: et, field,
        items: query.fieldValues(db, et, field, Number(q.get('limit')) || 200) })
    })
  }
  if (method === 'GET' && p === '/api/stat-cards') {
    return m3(() => send(res, 200, { ok: true, items: query.listStatCards(db).map(r => ({
      ...r, filters: jparse(r.filters_json, {}) })) }))
  }
  if (method === 'POST' && p === '/api/stat-cards') {
    return m3(() => {
      const label = String(body.label || '').trim()
      if (!label) return send(res, 400, { ok: false, reason: '卡片必须有名称' })
      const filters = body.filters && Object.keys(body.filters).length ? body.filters : null
      if (!filters) return send(res, 400, { ok: false, reason: '至少要有一个筛选条件，否则就是「全部」' })
      const et = String(body.entity_type || 'student')
      // 先试算一次：字段未注册 / 操作符不支持当场报错，不要等到页面上显示 0 才发现
      const value = query.countEntities(db, et, { filters })
      const row = {
        id: dbx.newId('scard'), label, entity_type: et,
        filters_json: JSON.stringify(filters), hint: String(body.hint || ''),
        tone: String(body.tone || ''), sort_order: Number(body.sort_order) || 100,
        enabled: 1, created_by: actor, created_at: dbx.now()
      }
      if (!apply) return send(res, 200, { ok: true, dry_run: true, card: { ...row, filters, value } })
      dbx.tx(db, () => {
        dbx.insert(db, 'stat_cards', row)
        events.logEvent(db, { actor, action: 'statcard.create', target_table: 'stat_cards',
          target_id: row.id, new_value: `${label} = ${value}` })
      })
      return send(res, 200, { ok: true, dry_run: false, card: { ...row, filters, value } })
    })
  }
  if (method === 'DELETE' && p.startsWith('/api/stat-cards/')) {
    const id = p.split('/')[3]
    const row = dbx.get(db, 'stat_cards', id)
    if (!row) return send(res, 404, { ok: false, reason: '卡片不存在' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, id, label: row.label })
    db.prepare('DELETE FROM stat_cards WHERE id=?').run(id)
    events.logEvent(db, { actor, action: 'statcard.delete', target_table: 'stat_cards',
      target_id: id, old_value: row.label })
    return send(res, 200, { ok: true, dry_run: false, id })
  }

  if (method === 'GET' && p === '/api/views') return send(res, 200, { ok: true, items: query.listViews(db),
    field_options: query.fieldOptions(db, 'student') })
  if (method === 'POST' && p === '/api/views') {
    const v = { id: dbx.newId('view'), name: String(body.name || '新视图'),
      entity_type: String(body.entity_type || 'student'), kind: String(body.kind || 'filter'),
      spec_json: JSON.stringify(body.spec || {}), created_by: actor,
      is_pinned: body.is_pinned ? 1 : 0, sort_order: Number(body.sort_order) || 100 }
    if (!apply) return send(res, 200, { ok: true, dry_run: true, view: { ...v, spec: body.spec || {} } })
    dbx.tx(db, () => {
      dbx.insert(db, 'views', v)
      events.logEvent(db, { actor, action: 'view.create', target_table: 'views', target_id: v.id, new_value: v.name })
    })
    return send(res, 200, { ok: true, dry_run: false, view: { ...v, spec: body.spec || {} } })
  }
  if (method === 'POST' && p.startsWith('/api/views/') && p.endsWith('/run')) {
    const id = p.split('/')[3]
    const v = dbx.get(db, 'views', id)
    if (!v) return send(res, 404, { ok: false, reason: '视图不存在' })
    return m3(() => send(res, 200, { ok: true, view: { id: v.id, name: v.name, kind: v.kind },
      ...query.runView(db, { ...jparse(v.spec_json, {}), entity_type: v.entity_type, kind: v.kind },
        { limit: Number(body.limit || q.get('limit')) || 0, page: body.page, page_size: body.page_size, all: body.all }) }))
  }
  if (method === 'POST' && p === '/api/query/run') return m3(() => send(res, 200, {
    ok: true, ...query.runView(db, body.spec || body, { limit: Number(q.get('limit')) || 0 })
  }))
  if (method === 'DELETE' && p.startsWith('/api/views/')) {
    const id = p.split('/')[3], v = dbx.get(db, 'views', id)
    if (!v) return send(res, 404, { ok: false, reason: '视图不存在' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, id, name: v.name })
    db.prepare('DELETE FROM views WHERE id=?').run(id)
    events.logEvent(db, { actor, action: 'view.delete', target_table: 'views', target_id: id, old_value: v.name })
    return send(res, 200, { ok: true, dry_run: false, id })
  }

  // 导入：preview 只读、apply 才落库、rollback 按 run_id / batch_id 整批恢复
  if (method === 'GET' && p === '/api/import/preview') return m3(() => send(res, 200,
    excelIn.preview(app, db, { include_records: q.get('include_records') === '1' })))
  if (method === 'GET' && p === '/api/import/inbox') {
    const files = excelIn.scanInbox(app)
    return send(res, 200, { ok: true, readonly: true, count: files.length,
      items: files.map(f => ({ rel: f.rel, size: f.size, sha256: f.sha256 })) })
  }
  if (method === 'GET' && p === '/api/import/batches') {
    return send(res, 200, { ok: true, items: excelIn.batches(app, db),
      note: 'state: applied / rolled_back；snapshot 在 workbench/data/import-snapshots/<run_id>.json' })
  }
  if (method === 'POST' && p === '/api/import/apply') return m3(() => send(res, 200,
    excelIn.apply(app, db, { actor, dry_run: !apply })))
  if (method === 'POST' && p === '/api/import/reset') {
    return send(res, 200, excelIn.reset(app, db, { dry_run: !apply, actor }))
  }
  if (method === 'POST' && p === '/api/import/rollback') {
    const id = String(body.run_id || body.batch_id || body.id || '')
    if (!id) return send(res, 400, { ok: false, reason: '需要 run_id 或 batch_id' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, id,
      note: '只预览；确认后按快照恢复实体、删除本批新建记录、批次标记 rolled_back' })
    return send(res, 200, excelIn.rollback(app, db, id, actor))
  }

  // Excel 镜像：生成固定新文件（备份历史）→ 手工改动后 check 出 diff → 逐项 reconcile
  if (method === 'POST' && p === '/api/mirror/generate') {
    const dry = !apply && body.dry_run !== false
    if (dry) return send(res, 200, { ok: true, dry_run: true,
      rows: excelOut.mirrorRows(db).rows.length - 1,
      note: '只预览；确认后写 workbench/mirror/实体总表.xlsx（旧镜像自动存 history/）' })
    // 防止「在镜像里删了行 → 刷新镜像 → 又被工作台数据补回来」。
    // 删除必须先在核对页勾选并 reconcile，除非显式 force（用于明确要丢弃镜像删除）。
    if (!body.force) {
      const chk = syncCheck.check(app, db)
      const removed = (chk.removed || [])
      if (removed.length) {
        return send(res, 409, {
          ok: false, reason: `镜像中有 ${removed.length} 行已被删除，刷新会按工作台数据补回。请先到「核对」页逐项勾选删除，或显式 force 恢复。`,
          needs_reconcile: true, removed: removed.slice(0, 20)
        })
      }
    }
    return m3(() => send(res, 200, { ok: true, dry_run: false, ...excelOut.generateMirror(app, db, { backup: true }) }))
  }
  if (method === 'GET' && p === '/api/mirror/check') return m3(() => send(res, 200, syncCheck.check(app, db)))
  if (method === 'POST' && p === '/api/mirror/reconcile') return m3(() => send(res, 200,
    syncCheck.reconcile(app, db, { selections: body.selections || [], dry_run: !apply, actor })))

  // ---- 主数据校准（M4b）：规则全在 config/calibrate.json，默认只算不写 ----
  if (method === 'GET' && p === '/api/maintenance/calibrate') {
    return m3(() => send(res, 200, { ...calibrate.plan(app, db), check: calibrate.check(app, db) }))
  }
  if (method === 'POST' && p === '/api/maintenance/calibrate') {
    return m3(() => send(res, 200, calibrate.apply(app, db, {
      dry_run: !apply, actor, steps: Array.isArray(body.steps) ? body.steps : null
    })))
  }

  // ---- 提醒 / 事件 / 备份 ----
  if (method === 'GET' && p === '/api/reminders') {
    return send(res, 200, { ok: true, items: dbx.all(db, 'SELECT * FROM reminders ORDER BY created_at DESC LIMIT 200') })
  }
  if (method === 'GET' && p === '/api/events') {
    return send(res, 200, { ok: true, items: events.listEvents(db, {
      target_table: q.get('target_table') || '', target_id: q.get('target_id') || '',
      limit: Number(q.get('limit')) || 200
    }) })
  }
  if (method === 'GET' && p === '/api/backups') return send(res, 200, { ok: true, items: backup.listBackups(app) })
  if (method === 'POST' && p === '/api/backup') {
    return send(res, 200, backup.backup(db, app, body.reason || 'api'))
  }
  if (method === 'POST' && p === '/api/rollback') return send(res, 200, backup.rollbackPlan(app, body.name))

  // ---- W20：运行日志体积与清理（logs/、工具日志、工具运行记录） ----
  if (method === 'GET' && p === '/api/logs/stat') return send(res, 200, logStat())
  if (method === 'POST' && p === '/api/logs/clean') {
    const scope = String(body.scope || 'app')
    if (!LOG_SCOPES.some(x => x.scope === scope) && scope !== 'all') {
      return send(res, 400, { ok: false, reason: '不支持的范围' })
    }
    return send(res, 200, logClean(scope, Number(body.keep_days) || 0, apply))
  }

  // ---- SOP / 备忘卡（与风险库分开：这里放经常查询的零散信息、文件入口、账号口径） ----
  if (method === 'GET' && p === '/api/sop-cards') {
    const cards = dbx.all(db,
      'SELECT * FROM sop_cards WHERE enabled=1 ORDER BY pinned DESC, sort_order, updated_at DESC, created_at DESC')
    const files = dbx.all(db, 'SELECT * FROM sop_card_files ORDER BY created_at')
    return send(res, 200, { ok: true, items: cards.map(c => ({
      ...c,
      files: files.filter(f => f.card_id === c.id).map(f => {
        // 任务为主档：有绑定任务的附件，顺便告诉界面当前任务文件是否已经比副本新。
        let stale = false
        if (f.link_ref_id) {
          const ref = dbx.get(db, 'file_refs', f.link_ref_id)
          if (ref) {
            const abs = folders.fromRel(app, ref.file_path)
            try { stale = fs.existsSync(abs) && folders.hashPath(abs) !== f.file_sha256 } catch { /* ignore */ }
          }
        }
        return { ...f, stale }
      })
    })) })
  }
  if (method === 'POST' && p === '/api/sop-cards') {
    const at = dbx.now()
    const paths = bodyFilePaths(body)
    const row = {
      id: dbx.newId('sc'), kind: body.kind || 'memo',
      title: String(body.title || '').trim() || '未命名备忘',
      summary: String(body.summary || ''), content: String(body.content || ''),
      link_path: String(body.link_path || ''), link_type: String(body.link_type || ''),
      tags: String(body.tags || ''), pinned: body.pinned ? 1 : 0,
      sort_order: Number(body.sort_order) || 0, enabled: 1,
      created_at: at, updated_at: at
    }
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, preview: row, file_paths: paths })
    return send(res, 200, dbx.tx(db, () => {
      dbx.insert(db, 'sop_cards', row)
      const warnings = []
      const files = []
      const moves = []
      const displayNames = Array.isArray(body.display_names) ? body.display_names : []
      for (let i = 0; i < paths.length; i++) {
        try {
          const r = library.addCardFile(app, db, row, paths[i], {
            display_name: displayNames[i] || (i === 0 ? body.display_name : ''),
            category: body.category,
            note: body.note
          })
          files.push(r.file)
          moves.push(r.moved || null)
        } catch (e) { warnings.push(`${path.basename(paths[i])}：${e.message}`) }
      }
      if (row.link_path) {
        try {
          const r = library.addCardFile(app, db, row, row.link_path, { category: '', note: '' })
          files.push(r.file)
          moves.push(r.moved || null)
          dbx.update(db, 'sop_cards', row.id, { link_path: '' })
        } catch (e) { warnings.push(e.message) }
      }
      events.logEvent(db, { actor, action: 'sopcard.create', target_table: 'sop_cards',
        target_id: row.id, new_value: row.title })
      return { ok: true, dry_run: false, applied: true, row: { ...row, files }, files,
        moved: moves.find(x => x && x.moved) || null, warnings }
    }))
  }

  const sopFilesM = p.match(/^\/api\/sop-cards\/([^/]+)\/files$/)
  if (sopFilesM && method === 'POST') {
    const card = dbx.get(db, 'sop_cards', sopFilesM[1])
    if (!card) return send(res, 404, { ok: false, reason: '备忘卡不存在' })
    const paths = bodyFilePaths(body)
    if (!paths.length) return send(res, 400, { ok: false, reason: '缺少 file_path / file_paths' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      preview: { card_id: card.id, file_paths: paths,
        display_names: paths.map(p => path.basename(p)) },
      note: '预览：确认后复制到备忘库；没有任务归属时，源文件移入 _待清理' })
    try {
      return send(res, 200, dbx.tx(db, () => {
        const files = []
        const moves = []
        const displayNames = Array.isArray(body.display_names) ? body.display_names : []
        for (let i = 0; i < paths.length; i++) {
          const r = library.addCardFile(app, db, card, paths[i], {
            display_name: displayNames[i] || (i === 0 ? body.display_name : ''),
            category: body.category, note: body.note,
            link_task_id: body.link_task_id || ''
          })
          files.push(r.file)
          moves.push(r.moved || null)
          events.logEvent(db, { actor, action: 'sopcard.add-file', target_table: 'sop_card_files',
            target_id: r.file.id, new_value: `${card.title}｜${r.file.display_name}` })
        }
        return { ok: true, dry_run: false, applied: true, files,
          file: files[0], duplicate: files.length === 1 && !!files[0].duplicate,
          moved: moves.find(x => x && x.moved) || null, moves }
      }))
    } catch (e) { return send(res, 400, { ok: false, reason: e.message }) }
  }

  const sopCardFileM = p.match(/^\/api\/sop-card-files\/([^/]+)$/)
  if (sopCardFileM && (method === 'PATCH' || method === 'PUT')) {
    const f = dbx.get(db, 'sop_card_files', sopCardFileM[1])
    if (!f) return send(res, 404, { ok: false, reason: '附件不存在' })
    const allowed = ['display_name', 'category', 'doc_key', 'note']
    const patch = {}
    for (const k of allowed) if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k]
    // 只允许「解除关联」：绑定必须走 register-task，否则任务侧没有对应文件记录
    if (Object.prototype.hasOwnProperty.call(body, 'link_task_id') && !String(body.link_task_id || '').trim()) {
      patch.link_task_id = ''
      patch.link_ref_id = ''
      patch.sync_mode = ''
    }
    if (!Object.keys(patch).length) return send(res, 400, { ok: false, reason: '没有可更新字段' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, before: f, preview: patch })
    return send(res, 200, dbx.tx(db, () => {
      patch.updated_at = dbx.now()
      dbx.update(db, 'sop_card_files', f.id, patch)
      return { ok: true, dry_run: false, applied: true, file: dbx.get(db, 'sop_card_files', f.id) }
    }))
  }
  if (sopCardFileM && method === 'DELETE') {
    const f = dbx.get(db, 'sop_card_files', sopCardFileM[1])
    if (!f) return send(res, 404, { ok: false, reason: '附件不存在' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, file: f,
      note: '只移除卡片上的附件记录，备忘库里的副本文件保留' })
    db.prepare('DELETE FROM sop_card_files WHERE id=?').run(f.id)
    events.logEvent(db, { actor, action: 'sopcard.remove-file', target_table: 'sop_card_files',
      target_id: f.id, new_value: f.display_name })
    return send(res, 200, { ok: true, dry_run: false, applied: true, removed: f.id })
  }

  const sopCardM = p.match(/^\/api\/sop-cards\/([^/]+)$/)
  if (sopCardM && method === 'DELETE') {
    const card = dbx.get(db, 'sop_cards', sopCardM[1])
    if (!card) return send(res, 404, { ok: false, reason: '备忘卡不存在' })
    const files = dbx.all(db, 'SELECT * FROM sop_card_files WHERE card_id=?', card.id)
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      card, attachments: files.length, note: '删卡片与附件记录；备忘库副本文件保留，不删磁盘' })
    return send(res, 200, dbx.tx(db, () => {
      db.prepare('DELETE FROM sop_card_files WHERE card_id=?').run(card.id)
      db.prepare('DELETE FROM sop_cards WHERE id=?').run(card.id)
      events.logEvent(db, { actor, action: 'delete', target_table: 'sop_cards',
        target_id: card.id, old_value: card.title })
      return { ok: true, dry_run: false, applied: true, deleted: card.id, attachments: files.length }
    }))
  }

  // 备忘卡附件 → 任务：复制到任务活动文件夹并登记；任务为主档，之后归档会回写备忘副本。
  const sopToTaskM = p.match(/^\/api\/sop-card-files\/([^/]+)\/register-task$/)
  if (sopToTaskM && method === 'POST') {
    const memo = dbx.get(db, 'sop_card_files', sopToTaskM[1])
    if (!memo) return send(res, 404, { ok: false, reason: '备忘附件不存在' })
    const taskId = String(body.task_id || '')
    const task = taskId ? dbx.get(db, 'tasks', taskId) : null
    if (!task) return send(res, 400, { ok: false, reason: '缺少有效任务' })
    const srcAbs = folders.fromRel(app, memo.stored_path)
    if (!fs.existsSync(srcAbs)) return send(res, 400, { ok: false, reason: '备忘副本不存在', path: memo.stored_path })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      memo_file: memo, task: { id: task.id, title: task.title }, note: '确认后复制进任务并绑定版本同步' })
    const sha = folders.hashPath(srcAbs)
    const dup = dbx.one(db, 'SELECT * FROM file_refs WHERE task_id=? AND file_sha256=?', task.id, sha)
    if (dup) {
      dbx.tx(db, () => {
        dbx.update(db, 'sop_card_files', memo.id, {
          link_task_id: task.id, link_ref_id: dup.id, sync_mode: 'task_sync', updated_at: dbx.now()
        })
        events.logEvent(db, { actor, action: 'sopcard.link-task', target_table: 'sop_card_files',
          target_id: memo.id, new_value: `${task.title}｜复用同内容登记 ${dup.original_name}` })
      })
      return send(res, 200, { ok: true, dry_run: false, applied: true, duplicate: true,
        ref: dup, memo_file: dbx.get(db, 'sop_card_files', memo.id),
        note: '任务里已有同内容文件，直接建立同步绑定' })
    }
    const folder = ensureFolderOnFirstFile(app, db, task.id, body.sandbox_root || '', actor)
    const taskNow = folder && folder.folder_path ? { ...task, folder_path: folder.folder_path } : task
    const destDir = folders.taskAbs(app, taskNow, { sandboxRoot: body.sandbox_root || '' })
    fs.mkdirSync(destDir, { recursive: true })
    const name = library.uniqueName(destDir, path.basename(srcAbs), sha)
    const dest = path.join(destDir, name)
    try {
      folders.copyPath(srcAbs, dest)
      if (folders.hashPath(dest) !== sha) {
        try { folders.removePath(dest) } catch { /* ignore */ }
        throw new Error('复制到任务文件夹后校验失败')
      }
      const st = fs.statSync(dest)
      const out = dbx.tx(db, () => {
        const ref = registerFileRef(db, task.id, {
          file_path: folders.toRel(app, dest), original_name: path.basename(dest),
          file_sha256: sha, size_bytes: st.size,
          source: 'memo', source_ref: memo.stored_path,
          folder_role: 'main', version_tag: body.version_tag || 'draft',
          selected_for_archive: 1, mtime: st.mtime.toISOString(),
          note: `由备忘卡「${memo.display_name}」登记到任务；任务为主档`,
          file_kind: memo.file_kind, memo_file_id: memo.id, doc_key: memo.doc_key
        }, actor)
        dbx.update(db, 'sop_card_files', memo.id, {
          link_task_id: task.id, link_ref_id: ref.id, sync_mode: 'task_sync',
          updated_at: dbx.now()
        })
        events.logEvent(db, { actor, action: 'sopcard.register-task', target_table: 'file_refs',
          target_id: ref.id, new_value: `${task.title}｜${ref.original_name}` })
        return ref
      })
      return send(res, 200, { ok: true, dry_run: false, applied: true, duplicate: false,
        ref: out, memo_file: dbx.get(db, 'sop_card_files', memo.id),
        task_folder: folders.toRel(app, destDir),
        folder: folder ? { folder_path: folder.folder_path, created: folder.created } : null })
    } catch (e) { return send(res, 400, { ok: false, reason: e.message }) }
  }

  // 任务文件 → 备忘副本显式同步（归档时也会自动做一次）
  const syncMemoM = p.match(/^\/api\/tasks\/([^/]+)\/sync-memo$/)
  if (syncMemoM && method === 'POST') {
    const taskId = syncMemoM[1]
    if (!dbx.get(db, 'tasks', taskId)) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (!apply) {
      const refs = dbx.all(db, "SELECT * FROM file_refs WHERE task_id=? AND memo_file_id<>''", taskId)
      return send(res, 200, { ok: true, dry_run: true, applied: false, checked: refs.length,
        note: '预览：确认后把任务当前文件回写到已绑定的备忘副本' })
    }
    return send(res, 200, { ok: true, dry_run: false, applied: true,
      ...library.syncTaskMirrors(app, db, taskId) })
  }

  // ---- 资料库：通知 / 模板（无任务归属；支持搜索和版本追加） ----
  if (method === 'GET' && p === '/api/library-items') {
    const items = dbx.all(db, 'SELECT * FROM library_items WHERE enabled=1 ORDER BY updated_at DESC, created_at DESC')
    const files = dbx.all(db, 'SELECT * FROM library_files ORDER BY version DESC, created_at DESC')
    return send(res, 200, { ok: true, items: items.map(i => {
      const own = files.filter(f => f.item_id === i.id)
      const currentFiles = own.filter(f => Number(f.is_current) === 1)
      return {
        ...i, files: own,
        current_files: currentFiles,
        current_file: currentFiles[0] || null
      }
    }) })
  }
  if (method === 'POST' && p === '/api/library-items') {
    const paths = bodyFilePaths(body)
    if (!paths.length) return send(res, 400, { ok: false, reason: '缺少 file_path / file_paths' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      preview: { kind: body.kind || 'notice', title: body.title || path.basename(paths[0]),
        number: body.number || '', year: body.year || '', file_paths: paths },
      note: '预览：确认后复制到资料库；无任务归属的原件默认移入 _待清理' })
    try {
      return send(res, 200, dbx.tx(db, () => {
        const r = library.createLibraryItem(app, db, { ...body, file_paths: paths }, { sandboxRoot: body.sandbox_root || '' })
        for (const f of (r.files || [r.file])) {
          events.logEvent(db, { actor, action: 'library.add', target_table: 'library_items',
            target_id: r.item.id, new_value: `${r.item.title}｜v${f.version || 1}｜${f.display_name}` })
        }
        return { ok: true, dry_run: false, applied: true, item: r.item, file: r.file,
          files: r.files || [r.file], moved: r.moved, moves: r.moves || [] }
      }))
    } catch (e) { return send(res, 400, { ok: false, reason: e.message }) }
  }
  const libItemM = p.match(/^\/api\/library-items\/([^/]+)$/)
  if (libItemM && (method === 'PATCH' || method === 'PUT')) {
    return send(res, 200, patchRow(db, 'library-items', libItemM[1], body, apply, actor))
  }
  if (libItemM && method === 'DELETE') {
    const item = dbx.get(db, 'library_items', libItemM[1])
    if (!item) return send(res, 404, { ok: false, reason: '资料条目不存在' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, item,
      note: '只停用条目，资料库里的副本文件保留' })
    dbx.update(db, 'library_items', item.id, { enabled: 0, updated_at: dbx.now() })
    events.logEvent(db, { actor, action: 'library.remove', target_table: 'library_items',
      target_id: item.id, new_value: item.title })
    return send(res, 200, { ok: true, dry_run: false, applied: true, removed: item.id })
  }
  const libFilesM = p.match(/^\/api\/library-items\/([^/]+)\/files$/)
  if (libFilesM && method === 'POST') {
    const item = dbx.get(db, 'library_items', libFilesM[1])
    if (!item) return send(res, 404, { ok: false, reason: '资料条目不存在' })
    const paths = bodyFilePaths(body)
    if (!paths.length) return send(res, 400, { ok: false, reason: '缺少 file_path / file_paths' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      preview: { item_id: item.id, file_paths: paths, title: item.title,
        companion: !!body.companion } })
    try {
      return send(res, 200, dbx.tx(db, () => {
        const files = []
        const moves = []
        const displayNames = Array.isArray(body.display_names) ? body.display_names : []
        for (let i = 0; i < paths.length; i++) {
          const f = library.addLibraryFile(app, db, item, paths[i], {
            note: body.note, display_name: displayNames[i] || (i === 0 ? body.display_name : ''),
            category: body.category,
            companion: !!body.companion || i > 0
          })
          files.push(f)
          if (body.move_original !== false) {
            try { moves.push(library.moveToCleanup(app, db, folders.fromRel(app, paths[i]), item.title, {})) }
            catch (e) { moves.push({ moved: false, reason: e.message }) }
          } else moves.push({ moved: false, reason: '保留原件' })
          events.logEvent(db, { actor, action: 'library.add-version', target_table: 'library_files',
            target_id: f.id, new_value: `${item.title}｜v${f.version}｜${f.display_name}` })
        }
        return { ok: true, dry_run: false, applied: true, item,
          file: files[0], files, moved: moves[0] || null, moves }
      }))
    } catch (e) { return send(res, 400, { ok: false, reason: e.message }) }
  }

  if (method === 'GET' && p === '/api/risks') {
    return send(res, 200, { ok: true, items: dbx.all(db, 'SELECT * FROM risk_library ORDER BY created_at DESC') })
  }
  if (method === 'POST' && p === '/api/risks') {
    const at = dbx.now()
    const row = { id: dbx.newId('rk'), code: body.code || '', title: body.title || '未命名风险',
      symptom: body.symptom || '', root_cause: body.root_cause || '',
      phase_code: body.phase_code || '', prevention_check_json: body.prevention_check_json || [],
      keywords: body.keywords || '',
      happened_at: body.happened_at || at, happened_in_task: body.happened_in_task || '',
      hit_count: 1, enabled: 1, auto_add: body.auto_add ? 1 : 0, created_at: at, updated_at: at }
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, preview: row })
    return send(res, 200, dbx.tx(db, () => {
      dbx.insert(db, 'risk_library', row)
      events.logEvent(db, { actor, action: 'create', target_table: 'risk_library', target_id: row.id, new_value: row.title })
      return { ok: true, dry_run: false, applied: true, row }
    }))
  }
  const riskApply = p.match(/^\/api\/risks\/([^/]+)\/apply$/)
  if (method === 'POST' && riskApply) {
    const risk = dbx.get(db, 'risk_library', riskApply[1])
    if (!risk) return send(res, 404, { ok: false, reason: '风险条目不存在' })
    if (!body.task_id) return send(res, 400, { ok: false, reason: '缺少 task_id' })
    const r = addChild(db, 'checks', body.task_id, {
      name: `防错：${risk.title}`, check_type: 'manual', risk_id: risk.id, required: 1
    }, apply, actor)
    return send(res, 200, r)
  }

  // ---- 批量标记纸质状态 ----
  if (method === 'POST' && p === '/api/colleges/batch-mark') {
    if (!body.task_id) return send(res, 400, { ok: false, reason: '缺少 task_id' })
    const names = body.colleges || []
    const rows = dbx.all(db, 'SELECT * FROM task_colleges WHERE task_id=? AND selected=1', body.task_id)
      .filter(r => !names.length || names.includes(r.college))
    const changes = rows.map(r => ({ id: r.id, college: r.college,
      from: r.paper_status, to: body.paper_status || 'done' }))
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, changes })
    return send(res, 200, dbx.tx(db, () => {
      const eids = []
      for (const r of rows) {
        const at = dbx.now()
        dbx.update(db, 'task_colleges', r.id, {
          paper_status: body.paper_status || 'done', paper_marked_by: actor,
          paper_marked_at: at, updated_at: at
        })
        events.logEvent(db, { actor, action: 'batch-mark', target_table: 'task_colleges',
          target_id: r.id, field: 'paper_status', old_value: r.paper_status,
          new_value: body.paper_status || 'done', batch_id: body.batch_id || '' })
      }
      return { ok: true, dry_run: false, applied: true, changes, marked: rows.length }
    }))
  }

  // ---- 从 contacts.xlsx 生成学院候选（默认未勾选，供逐一勾选） ----
  const syncCandidates = p.match(/^\/api\/tasks\/([^/]+)\/colleges\/sync-candidates$/)
  if (method === 'POST' && syncCandidates) {
    const taskId = syncCandidates[1]
    if (!dbx.get(db, 'tasks', taskId)) return send(res, 404, { ok: false, reason: '任务不存在' })
    // 2026-12-04：所有「是否候选=是」的单位都进矩阵；默认参选自动勾上，其余只加载不参与。
    const plan = readCollegePlan(app)
    const candidates = plan.candidates
    const defaultColleges = plan.defaults
    const aliasTo = new Map()
    for (const c of candidates) {
      aliasTo.set(c.college, c.college)
      for (const a of (c.aliases || [])) aliasTo.set(a, c.college)
    }
    const existing = new Set(dbx.all(db, 'SELECT college FROM task_colleges WHERE task_id=?', taskId)
      .map(r => aliasTo.get(r.college) || r.college))
    const cst = collegeDefaultStates()
    const toAdd = candidates.filter(c => !existing.has(c.college)).map(c => ({
      college: c.college, mode: '',
      selected: defaultColleges.includes(c.college) ? 1 : 0
    }))
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, changes: toAdd,
      defaults: defaultColleges })
    return send(res, 200, dbx.tx(db, () => {
      const at = dbx.now()
      for (const c of toAdd) {
        dbx.insert(db, 'task_colleges', {
          id: dbx.newId('tc'), task_id: taskId, college: c.college, selected: c.selected,
          mode: c.mode, electronic_status: cst.electronic_status, paper_status: cst.paper_status,
          notify_status: cst.notify_status,
          electronic_synced_at: '', paper_marked_by: '', paper_marked_at: '', note: '',
          created_at: at, updated_at: at
        })
      }
      events.logEvent(db, { actor, action: 'sync-candidates', target_table: 'task_colleges',
        target_id: taskId, new_value: `新增 ${toAdd.length} 个候选单位（默认参与 ${toAdd.filter(x => x.selected).length} 个）` })
      return { ok: true, dry_run: false, applied: true, added: toAdd.length,
        selected: toAdd.filter(x => x.selected).length, items: toAdd, defaults: defaultColleges }
    }))
  }

  // ---- M4：收集器进度只读同步（只读两个快照 → 预览 → 确认写入） ----
  if (method === 'GET' && p === '/api/sync/collector/tasks') {
    const list = collectorRO.listTasks(app)
    if (!list.ok) return send(res, 400, { ok: false, reason: list.reason, files: list.files })
    const taskId = q.get('task_id') || ''
    const mine = taskId ? dbx.all(db, 'SELECT college FROM task_colleges WHERE task_id=?', taskId).map(r => r.college) : []
    const t = taskId ? dbx.get(db, 'tasks', taskId) : null
    return send(res, 200, {
      ok: true, items: list.items, count: list.count, files: list.files,
      pending: list.pending, ignored: list.ignored,
      task_id: taskId, linked_collector_task_id: t ? (t.collector_task_id || '') : '',
      suggestions: t ? collectorRO.suggest(list.items, t.title, mine) : [],
      map_source: 'workbench/config/status-map.json',
      note: '只读：仅读取 collector 的两个进度快照，未写任何文件'
    })
  }
  if (method === 'GET' && p === '/api/sync/collector/state') {
    const taskId = q.get('task_id') || ''
    const st = taskId ? dbx.get(db, 'sync_state', `sync-collector-${taskId}`) : null
    return send(res, 200, { ok: true, task_id: taskId, state: st || null })
  }
  if (method === 'POST' && p === '/api/sync/collector/preview') {
    const r = collectorRO.preview(app, db, {
      task_id: body.task_id, collector_task_id: body.collector_task_id
    })
    return send(res, r.ok ? 200 : 400, r)
  }
  if (method === 'POST' && p === '/api/sync/collector/apply') {
    if (!apply) {
      const r = collectorRO.preview(app, db, {
        task_id: body.task_id, collector_task_id: body.collector_task_id
      })
      return send(res, r.ok ? 200 : 400, { ...r, dry_run: true, applied: false,
        note: '默认预览；传 dry_run:false 才写 task_colleges.electronic_status' })
    }
    const r = collectorRO.apply(app, db, {
      task_id: body.task_id, collector_task_id: body.collector_task_id, actor
    })
    return send(res, r.ok ? 200 : 400, r)
  }

  // ---- M4：统一核对清单（身份待匹配 / 字段冲突 / 镜像差异；全部人工裁决） ----
  if (method === 'GET' && p === '/api/conflicts/unified') {
    const pendingRows = dbx.all(db, `SELECT id, type, display_name, biz_key, college, match_state, data
      FROM entities WHERE match_state='pending' ORDER BY created_at LIMIT 200`)
    const identity = pendingRows.map(e => {
      const d = jparse(e.data, {}) || {}
      return { id: e.id, type: e.type, name: e.display_name, biz_key: e.biz_key,
        college: e.college, reason: d.pending_reason || '', source_file: d.source_file || '' }
    })
    const identityTotal = dbx.one(db, "SELECT count(*) c FROM entities WHERE match_state='pending'").c

    // M4d：字段冲突改用带签名的分组，并按「已处理」清单过滤
    const igField = query.ignoredSignatures(db, 'field')
    const fieldRows = query.fieldConflictRows(db).filter(r => !igField.has(r.signature))
    const fieldTotal = fieldRows.length
    const fields = fieldRows.slice(0, 100).map(r => {
      const e = dbx.get(db, 'entities', r.entity_id) || {}
      return { entity_id: r.entity_id, name: e.display_name || '', biz_key: e.biz_key || '',
        field: r.field_code, values: r.values, current: (jparse(e.data, {}) || {})[r.field_code] || '',
        signature: r.signature }
    })

    const mirror = syncCheck.check(app, db)
    // M4c：疑似「一个名字两个人」（同姓名但出生日期/职称等打架），只能人工拆分
    // M4d：已忽略的组不再出现（签名比对，值一变自动恢复）
    const dups = query.dupNameGroups(db)
    // M4c：联系方式候选 —— 确认要有落点，所以这里带上「能挂给谁」的候选建议
    const cands = dbx.all(db, `SELECT * FROM entity_candidates WHERE state='pending' ORDER BY source_at DESC LIMIT 200`)
    const groups = [
      { key: 'identity', label: '身份待匹配', total: identityTotal, shown: identity.length,
        action: '在「主数据」页逐条指定对应实体或新建；AI 不代裁决', items: identity },
      { key: 'dup', label: '疑似两个人', total: dups.length, shown: dups.length,
        action: '同名但身份信息打架（出生日期/职称/学位…）；确认是两个人就「拆成两人」，其实不是两个人就点「忽略」——忽略只记清单，不删数据',
        items: dups },
      { key: 'field', label: '字段冲突', total: fieldTotal, shown: fields.length,
        action: '裁决＝写回你选的值并移入「已处理」；点「忽略」则保留现状、不再提示。两者都不删原始来源', items: fields },
      { key: 'candidate', label: '联系方式候选', total: cands.length, shown: cands.length,
        action: '从表格里自动读出来的零散联系方式/账号；点「分配」指定挂给谁、挂到哪个字段才转正',
        items: cands },
      { key: 'mirror', label: '镜像差异', total: mirror.changed ? (mirror.diffs || []).length : 0,
        shown: mirror.changed ? (mirror.diffs || []).length : 0,
        action: '逐项勾选以镜像为准才写回；不自动合并', changed: !!mirror.changed,
        note: mirror.note || '', items: mirror.changed ? (mirror.diffs || []).slice(0, 100) : [] }
    ]
    const ignored = review.listPretty(db)
    return send(res, 200, { ok: true, groups,
      total: identityTotal + dups.length + fieldTotal + cands.length + (mirror.changed ? (mirror.diffs || []).length : 0),
      ignored, ignored_count: ignored.length,
      generated_at: dbx.now(),
      note: '四类人工裁决统一入口；任何一项都不会被自动合并或覆盖' })
  }

  // ---- 模糊日期解析（供 UI / AI 导入预览） ----
  if (method === 'POST' && p === '/api/due-date/parse') {
    const texts = Array.isArray(body.texts) ? body.texts : [String(body.text || '')]
    const anchor = body.anchor || dbx.now()
    const results = texts.map(t => dueDate.parseDue(t, { app, anchor }))
    return send(res, 200, { ok: true, anchor, results, rules_source: 'workbench/config/due-rules.json' })
  }

  // ---- 人机同写：从聊天记录提取的待办批量提交（默认预览，source_ref 幂等去重） ----
  if (method === 'POST' && p === '/api/tasks/import') {
    const items = Array.isArray(body.items) ? body.items : []
    if (!items.length) return send(res, 400, { ok: false, reason: '缺少 items（待办数组）' })
    const source = body.source || 'qq'
    const toCreate = [], skipped = []
    for (const it of items) {
      const ref = String(it.source_ref || '')
      if (!it.title) { skipped.push({ title: '', reason: 'missing_title' }); continue }
      if (ref && dbx.one(db, 'SELECT id FROM tasks WHERE source_ref=? LIMIT 1', ref)) {
        skipped.push({ title: it.title, source_ref: ref, reason: 'duplicate_source_ref' }); continue
      }
      const preview = createTask(db, { ...it, source, source_ref: ref }, false, actor)
      const t = preview.preview.task
      toCreate.push({ title: it.title, source_ref: ref, due_at: t.due_at, due_text: t.due_text,
        due_precision: t.due_precision, phases: preview.preview.phases.length,
        delivery_targets: preview.preview.deliveries.length })
    }
    if (!apply) {
      return send(res, 200, { ok: true, dry_run: true, applied: false,
        to_create: toCreate, skipped, actor, source,
        note: '默认预览；确认后 dry_run:false 才写入。同一 source_ref 已存在的待办会自动跳过' })
    }
    const created = [], failed = [], skippedApply = []
    for (const it of items) {
      const ref = String(it.source_ref || '')
      if (!it.title) continue
      if (ref && dbx.one(db, 'SELECT id FROM tasks WHERE source_ref=? LIMIT 1', ref)) {
        skippedApply.push({ title: it.title, source_ref: ref, reason: 'duplicate_source_ref' }); continue
      }
      try {
        const r = createTask(db, { ...it, source, source_ref: ref }, true, actor)
        if (r.applied) created.push({ id: r.task.id, title: it.title })
      } catch (e) { failed.push({ title: it.title, error: e.message }) }
    }
    events.logEvent(db, { actor, action: 'import', target_table: 'tasks',
      new_value: `批量导入 ${created.length} 条，跳过 ${skippedApply.length} 条`, batch_id: body.batch_id || '' })
    return send(res, 200, { ok: true, dry_run: false, applied: true,
      created, skipped: skippedApply, failed, actor, source })
  }

  // ---- M1c：AI 待办暂存队列。stage 只入队，逐条确认后才建任务 ----
  // 必须放在 /api/tasks/:id 之前，否则会被 taskById 正则吃掉。
  if (method === 'POST' && p === '/api/tasks/stage') {
    const items = Array.isArray(body.items) ? body.items : []
    if (!items.length) return send(res, 400, { ok: false, reason: '缺少 items（待办数组）' })
    const r = stageBatch(db, items, {
      source: body.source || 'qq', actor, batchId: body.batch_id || '', origin: 'api'
    }, apply)
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      to_stage: r.staged, skipped: r.skipped, batch_id: r.batch_id, actor,
      note: '默认预览；dry_run:false 才写入待确认队列，不会创建任何任务' })
    events.logEvent(db, { actor, action: 'stage', target_table: 'import_queue',
      new_value: `暂存 ${r.staged.length} 条待确认，跳过 ${r.skipped.length} 条`, batch_id: r.batch_id })
    return send(res, 200, { ok: true, dry_run: false, applied: true,
      staged: r.staged, skipped: r.skipped, batch_id: r.batch_id, actor })
  }
  if (method === 'GET' && p === '/api/tasks/stage') {
    const status = q.get('status') || 'pending'
    const rows = status === 'all'
      ? dbx.all(db, 'SELECT * FROM import_queue ORDER BY created_at DESC LIMIT 500')
      : dbx.all(db, 'SELECT * FROM import_queue WHERE status=? ORDER BY created_at DESC LIMIT 500', status)
    return send(res, 200, { ok: true, status, items: rows.map(queueRow), count: rows.length })
  }
  // 跨窗口/跨模型的第二条通道：AI 直接把 JSON 写进 workbench/inbox/，界面点「读取 inbox」
  if (method === 'POST' && p === '/api/tasks/stage/from-inbox') {
    const dir = path.join(__dirname, 'inbox')
    const files = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.json')).sort() : []
    const parsed = [], errors = []
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
        const arr = Array.isArray(raw) ? raw : (Array.isArray(raw.items) ? raw.items : [])
        const src = (!Array.isArray(raw) && raw.source) || body.source || 'qq'
        for (const it of arr) parsed.push({ ...it, source: String(it.source || src), _file: f })
      } catch (e) { errors.push({ file: f, error: e.message }) }
    }
    const items = parsed.map(x => { const { _file, ...rest } = x; return rest })
    const r = stageBatch(db, items, {
      source: body.source || 'qq', actor, batchId: body.batch_id || '', origin: 'inbox'
    }, apply)
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      inbox_dir: dir, files, to_stage: r.staged, skipped: r.skipped, errors,
      note: '默认预览；确认后入队并把文件改名为 .json.imported 留痕（不删除）' })
    // 只改名，不删除；目标已存在时加时间戳，绝不丢内容
    for (const f of files) {
      const from = path.join(dir, f)
      let to = path.join(dir, f + '.imported')
      if (fs.existsSync(to)) to = path.join(dir, `${f}.${Date.now().toString(36)}.imported`)
      fs.renameSync(from, to)
    }
    events.logEvent(db, { actor, action: 'stage-inbox', target_table: 'import_queue',
      new_value: `从 inbox 入队 ${r.staged.length} 条（${files.length} 个文件）`, batch_id: r.batch_id })
    return send(res, 200, { ok: true, dry_run: false, applied: true,
      inbox_dir: dir, files, staged: r.staged, skipped: r.skipped, errors, batch_id: r.batch_id })
  }

  // 逐条确认：把队列里的 payload（可被用户编辑过）交给 createTask
  const iqConfirm = p.match(/^\/api\/import-queue\/([^/]+)\/confirm$/)
  if (iqConfirm && method === 'POST') {
    const row = dbx.get(db, 'import_queue', iqConfirm[1])
    if (!row) return send(res, 404, { ok: false, reason: '队列条目不存在' })
    if (row.status !== 'pending') {
      return send(res, 400, { ok: false, reason: '该条目已处理', status: row.status, task_id: row.task_id })
    }
    const payload = mergeQueuePayload(row, body)
    payload.source = payload.source || row.source || 'qq'
    payload.source_ref = payload.source_ref || row.source_ref || ''
    if (!payload.title) return send(res, 400, { ok: false, reason: '标题不能为空' })
    if (!apply) {
      const pv = createTask(db, payload, false, actor)
      const pp = pv.preview
      return send(res, 200, { ok: true, dry_run: true, applied: false,
        preview: { task: pp.task, phases: pp.phases.length, checks: pp.checks.length,
          deliveries: pp.deliveries.length, due_parse: pp.due_parse },
        note: '默认预览；确认后才创建任务' })
    }
    const r = createTask(db, payload, true, actor)
    if (!r.applied) return send(res, 400, { ok: false, reason: '创建失败' })
    return send(res, 200, dbx.tx(db, () => {
      dbx.update(db, 'import_queue', row.id, {
        status: 'confirmed', task_id: r.task.id,
        reviewed_at: dbx.now(), reviewed_by: actor
      })
      events.logEvent(db, { actor, action: 'stage-confirm', target_table: 'import_queue',
        target_id: row.id, new_value: `${payload.title} → ${r.task.id}`, source_ref: payload.source_ref })
      return { ok: true, dry_run: false, applied: true,
        task_id: r.task.id, task: r.task, counts: r.counts, due_parse: r.due_parse }
    }))
  }
  const iqOne = p.match(/^\/api\/import-queue\/([^/]+)$/)
  if (iqOne && (method === 'PATCH' || method === 'PUT')) {
    const row = dbx.get(db, 'import_queue', iqOne[1])
    if (!row) return send(res, 404, { ok: false, reason: '队列条目不存在' })
    if (row.status !== 'pending') return send(res, 400, { ok: false, reason: '该条目已处理，不能再编辑' })
    const payload = mergeQueuePayload(row, body)
    if (!payload.title) return send(res, 400, { ok: false, reason: '标题不能为空' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, preview: payload })
    return send(res, 200, dbx.tx(db, () => {
      const patch = {
        payload_json: JSON.stringify(payload),
        suggested_kind: String(payload.task_kind || row.suggested_kind)
      }
      dbx.update(db, 'import_queue', row.id, patch)
      const eids = events.logPatch(db, { actor, action: 'update', table: 'import_queue',
        id: row.id, before: row, patch })
      return { ok: true, dry_run: false, applied: true, item: queueRow(dbx.get(db, 'import_queue', row.id)), event_ids: eids }
    }))
  }
  if (iqOne && method === 'DELETE') {
    const row = dbx.get(db, 'import_queue', iqOne[1])
    if (!row) return send(res, 404, { ok: false, reason: '队列条目不存在' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      preview: { discard: row.id, title: jparse(row.payload_json, {}).title } })
    return send(res, 200, dbx.tx(db, () => {
      dbx.update(db, 'import_queue', row.id, {
        status: 'discarded', reviewed_at: dbx.now(), reviewed_by: actor
      })
      events.logEvent(db, { actor, action: 'stage-discard', target_table: 'import_queue',
        target_id: row.id, new_value: jparse(row.payload_json, {}).title })
      return { ok: true, dry_run: false, applied: true, discarded: row.id,
        note: '只改状态，不删除记录；之后同 source_ref 可重新入队' }
    }))
  }

  // ---- M1c：日历聚合（周期筛选 + 按天分组；M7 循环实例可在此扩展） ----
  if (method === 'GET' && p === '/api/calendar') {
    const cal = metadata.getCalendarConfig(app)
    const range = resolveCalendarRange(cal, q)
    const all = dbx.all(db, 'SELECT * FROM tasks ORDER BY created_at DESC LIMIT 500')
    // 例程父任务没有截止；例程按天生成的运行子任务也不占日历，避免同一个例程每天刷一条。
    const byId = new Map(all.map(t => [t.id, t]))
    const calTasks = all.filter(t => {
      if (t.task_kind ? t.task_kind === 'routine' : Number(t.is_routine)) return false
      const parent = t.parent_id ? byId.get(t.parent_id) : null
      if (parent && (parent.task_kind === 'routine' || Number(parent.is_routine) === 1)) return false
      return true
    })
    const brief = t => ({ id: t.id, title: t.title, status: t.status,
      due_at: t.due_at || '', due_text: t.due_text || '', due_precision: t.due_precision || '',
      created_at: t.created_at || '', task_kind: t.task_kind || 'flow',
      is_routine: Number(t.is_routine) || 0,
      archive_path: t.archive_path || '', archived_at: t.archived_at || '',
      blockers: sm.checkClose(db, t.id).blockers.length })
    const inRange = t => {
      if (range.mode === 'all') return true
      if (!t.due_at) return false
      const d = String(t.due_at).slice(0, 10)
      return (!range.from || d >= range.from) && (!range.to || d <= range.to)
    }
    const items = calTasks.filter(inRange)
    const outside = range.mode === 'all' ? [] : calTasks.filter(t => t.due_at && !inRange(t) && !t.archived_at && !t.archive_path)
    const days = {}
    for (const t of items) {
      if (!t.due_at) continue
      const k = String(t.due_at).slice(0, 10)
      if (!days[k]) days[k] = []
      days[k].push(brief(t))
    }
    const unscheduled = cal.show_unscheduled === false ? [] : calTasks.filter(t => !t.due_at).map(brief)
    return send(res, 200, { ok: true, range: range.code, range_name: range.name,
      mode: range.mode, from: range.from, to: range.to, today: range.today,
      warning: range.warning, days, unscheduled, unscheduled_count: unscheduled.length,
      outside_range: outside.length, outside_range_items: outside.slice(0, 100).map(brief),
      total: items.length, task_total: calTasks.length,
      ranges: cal.ranges || [], legend: cal.legend || [], week_start: cal.week_start ?? 1 })
  }

  // ---- 本周任务速览导出：按“周一至周五 + 校历周次”生成可直接粘贴的纯文本 ----
  if (method === 'POST' && p === '/api/calendar/week-export') {
    const plan = weekExportPlan(db, app, metadata.getCalendarConfig(app))
    const name = `${plan.from}_${plan.title.replace(/[\\/:*?"<>|]/g, '_')}.md`
    const dir = path.join(app.projectRoot, 'export', '周速览')
    const abs = path.join(dir, name)
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, ...plan, path: folders.toRel(app, abs) })
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(abs, plan.content, 'utf8')
    events.logEvent(db, { actor, action: 'export-week-brief', target_table: 'tasks',
      target_id: '', new_value: plan.title, source_ref: folders.toRel(app, abs) })
    return send(res, 200, { ok: true, dry_run: false, applied: true, ...plan,
      path: folders.toRel(app, abs), abs_path: abs })
  }


  // ---- 工具归属任务推断：命中已绑定文件夹 → 自动归属；否则给候选让人工选 ----
  if (method === 'POST' && p === '/api/files/resolve-task') {
    const rel = String(body.file_path || '')
    if (!rel) return send(res, 400, { ok: false, reason: '缺少 file_path' })
    const abs = folders.fromRel(app, rel)
    const bound = dbx.all(db, 'SELECT * FROM task_folders WHERE exists_on_disk=1')
    const matches = bound.filter(r => {
      const d = folders.fromRel(app, r.folder_path)
      return abs.toLowerCase().startsWith(d.toLowerCase() + path.sep) ||
        abs.toLowerCase().startsWith(d.toLowerCase() + '/')
    }).map(r => ({ task_id: r.task_id, role: r.role, college: r.college, folder_path: r.folder_path }))
    const candidates = matches.length ? []
      : dbx.all(db, `SELECT id,title,status FROM tasks
        WHERE status='doing'
          AND COALESCE(archived_at, '')=''
          AND NOT (parent_id IN (SELECT id FROM tasks WHERE task_kind='routine' OR is_routine=1))
        ORDER BY created_at DESC LIMIT 50`)
    return send(res, 200, { ok: true, file_path: rel,
      auto_task_id: matches.length === 1 ? matches[0].task_id : '',
      matches, candidates,
      note: matches.length ? '命中已绑定任务文件夹，可自动归属' : '未命中，请手动选择任务归属或先绑定文件夹' })
  }

  // ---- 打开本地文件 / 所在文件夹（本机工作台专用；允许绝对路径） ----
  if (method === 'POST' && p === '/api/files/open') {
    const rel = String(body.path || '').trim()
    if (!rel) return send(res, 400, { ok: false, reason: '缺少 path' })
    let abs = path.isAbsolute(rel) ? path.normalize(rel) : path.resolve(app.projectRoot, rel)
    if (!fs.existsSync(abs)) return send(res, 404, { ok: false, reason: '文件或目录不存在：' + rel })
    if (/[&|<>^"']/.test(abs)) return send(res, 400, { ok: false, reason: '路径包含不支持的字符，未执行打开' })
    const isDir = fs.statSync(abs).isDirectory()
    const reveal = !!body.reveal
    // 目录统一走 open-path.ps1：始终用 explorer.exe /n 开新窗口。
    // 旧实现枚举已有窗口并“激活”，但隐藏/其他虚拟桌面窗口会假成功，已废弃。
    try {
      const psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(__dirname, 'scripts', 'open-path.ps1'), '-Path', abs]
      if (reveal) psArgs.push('-Reveal')
      const r = spawnSync('powershell.exe', psArgs, {
        encoding: 'utf8', windowsHide: true, timeout: 8000
      })
      if (r.error) throw r.error
      const out = String(r.stdout || '').trim()
      if (r.status !== 0) {
        return send(res, 500, { ok: false, reason: `打开失败（${r.status}）：${(r.stderr || out || '').slice(0, 200)}` })
      }
      const mode = out.split(/\r?\n/).filter(Boolean).pop() || 'opened'
      if (mode === 'missing') return send(res, 404, { ok: false, reason: '文件或目录不存在：' + rel })
      return send(res, 200, { ok: true, opened: rel, reveal, kind: isDir ? 'dir' : 'file', mode })
    } catch (e) {
      return send(res, 500, { ok: false, reason: '打开失败：' + e.message })
    }
  }

  // ---- 任务文件夹 / 文件登记 / 归档 / 线索（三段路由，放在任务详情之前） ----
  const folderM = p.match(/^\/api\/tasks\/([^/]+)\/folders(?:\/(ensure|scan|intake|college-subfolders))?$/)
  if (folderM) {
    const taskId = folderM[1], sub = folderM[2] || ''
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    const sandboxRoot = body.sandbox_root || ''

    if (!sub && method === 'GET') {
      return send(res, 200, { ok: true, items: dbx.all(db, 'SELECT * FROM task_folders WHERE task_id=? ORDER BY created_at', taskId) })
    }
    if (sub === 'ensure' && method === 'POST') {
      const r = folders.ensureMainFolder(app, task, { dry_run: !apply, sandboxRoot })
      if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, folder: r })
      return send(res, 200, dbx.tx(db, () => {
        const ex = dbx.one(db, 'SELECT id FROM task_folders WHERE task_id=? AND role=? AND college=?', taskId, r.role, '')
        if (ex) dbx.update(db, 'task_folders', ex.id, {
          folder_path: r.folder_path, exists_on_disk: 1, source: r.source
        })
        else dbx.insert(db, 'task_folders', {
          id: dbx.newId('tf'), task_id: taskId, role: r.role, college: '',
          folder_path: r.folder_path, source: r.source, exists_on_disk: 1,
          created_by: actor, created_at: dbx.now(), note: r.reused ? '复用已有文件夹' : '工作台新建'
        })
        dbx.update(db, 'tasks', taskId, {
          folder_path: r.folder_path, folder_source: r.source, updated_at: dbx.now()
        })
        events.logEvent(db, { actor, action: 'ensure-folder', target_table: 'task_folders',
          target_id: taskId, new_value: r.folder_path })
        return { ok: true, dry_run: false, applied: true, folder: r }
      }))
    }
    if (sub === 'scan' && method === 'POST') {
      const colleges = Array.isArray(body.colleges) ? body.colleges
        : dbx.all(db, 'SELECT college FROM task_colleges WHERE task_id=? AND selected=1', taskId).map(r => r.college)
      const scanned = folders.scanCollegeFiles(app, task, {
        colleges, fileRules: metadata.getFileRules(app), sandboxRoot,
        windowDays: body.days,
        sources: Array.isArray(body.sources) ? body.sources : undefined
      })
      // 同一个 sha256 在 QQ_download / 学院目录 / 本地图片里可能各有一份。
      // 只把第一份当主文件，其余登记为「同内容副本」；收进任务时它们会一起进待清理。
      const existingRefs = dbx.all(db, 'SELECT id,file_path,file_sha256 FROM file_refs WHERE task_id=?', taskId)
      const refBySha = new Map()
      const existingPaths = new Set()
      for (const row of existingRefs) {
        existingPaths.add(String(row.file_path || ''))
        if (row.file_sha256 && !refBySha.has(row.file_sha256)) refBySha.set(row.file_sha256, row.id)
      }
      // 手动取消过的登记：同一路径 + 同一内容不再扫描回来。
      // 文件被改写（sha 变化）或换路径时仍会重新成为候选。
      const ignoredRows = dbx.all(db,
        'SELECT file_path,file_sha256 FROM file_ignores WHERE task_id=?', taskId)
      const ignoreKey = (p, sha) => `${String(p || '').replace(/\\/g, '/').toLowerCase()}\u0000${String(sha || '').toLowerCase()}`
      const ignoredKeys = new Set(ignoredRows.map(r => ignoreKey(r.file_path, r.file_sha256)))
      const seenPaths = new Set(existingPaths)
      const shaOwner = new Map()
      const candidates = []
      const duplicates = []
      const ignored = []
      for (const it of scanned.items) {
        const p = String(it.file_path || '')
        if (ignoredKeys.has(ignoreKey(p, it.file_sha256))) {
          ignored.push({ ...it, reason: 'manually_ignored' })
          continue
        }
        if (seenPaths.has(p)) { duplicates.push({ ...it, reason: 'already_registered_path' }); continue }
        seenPaths.add(p)
        let owner = refBySha.get(it.file_sha256) || ''
        if (!owner && !shaOwner.has(it.file_sha256)) shaOwner.set(it.file_sha256, p)
        if (!owner) owner = shaOwner.get(it.file_sha256)
        if (owner && owner !== p) {
          duplicates.push({ ...it, duplicate_of: refBySha.get(it.file_sha256) || owner, reason: 'same_content' })
          candidates.push({ ...it, canonical_path: owner, selected_for_archive: 0, folder_role: 'duplicate' })
        } else {
          candidates.push({ ...it, selected_for_archive: 1, folder_role: 'college' })
        }
      }
      const summary = { scanned_dirs: scanned.dirs, keywords: scanned.keywords,
        window_days: scanned.window_days,
        candidates: candidates.length, duplicates: duplicates.length,
        ignored: ignored.length,
        too_large: scanned.too_large || 0,
        video: scanned.video_count || 0,
        unique_contents: new Set(scanned.items.map(x => x.file_sha256)).size,
        filtered: scanned.skipped.length, errors: scanned.errors.length,
        sources: Array.from(new Set(scanned.items.map(x => x.source))) }
      if (!apply) {
        return send(res, 200, { ok: true, dry_run: true, applied: false, summary,
          candidates, duplicates, ignored,
          filtered_sample: scanned.skipped.slice(0, 30), errors: scanned.errors.slice(0, 10),
          roots: { college: scanned.scanned_root, task: scanned.task_root,
            download: scanned.download_root, pictures: scanned.image_roots },
          note: '只扫描不写盘；手动取消过的同路径同内容会跳过；确认后 dry_run:false 才登记（登记也不移动原文件）'
        })
      }
      const outScan = dbx.tx(db, () => {
        const rows = []
        for (const it of candidates) {
          // 同内容副本登记 duplicate_of，归档不勾选；收进任务时仍会移动它的来源文件。
          let duplicate_of = it.duplicate_of || ''
          if (!duplicate_of && it.canonical_path && it.canonical_path !== it.file_path) {
            duplicate_of = refBySha.get(it.file_sha256) || ''
          }
          if (!duplicate_of) {
            const row = registerFileRef(db, taskId, { ...it, folder_role: 'college', selected_for_archive: 1 }, actor)
            refBySha.set(it.file_sha256, row.id)
            rows.push({ ...row, _canonical: true })
          } else {
            const row = registerFileRef(db, taskId, { ...it, duplicate_of, selected_for_archive: 0 }, actor)
            rows.push(row)
          }
        }
        const canonicalCount = rows.filter(x => x._canonical).length
        const dupCount = rows.length - canonicalCount
        events.logEvent(db, { actor, action: 'scan-register', target_table: 'file_refs',
          target_id: taskId, new_value: `登记 ${canonicalCount} 个文件，同内容副本 ${dupCount} 个` })
        return { ok: true, dry_run: false, applied: true, summary: { ...summary, registered: rows.length },
          registered: rows.length, canonical: canonicalCount, duplicates: dupCount, items: rows }
      })
      const folderScan = outScan.registered ? ensureFolderOnFirstFile(app, db, taskId, body.sandbox_root, actor) : null
      return send(res, 200, { ...outScan, folder: folderScan ? { folder_path: folderScan.folder_path, created: folderScan.created } : null })
    }
    if (sub === 'intake' && method === 'GET') {
      const st = folders.intakeStatus(app, task, { sandboxRoot })
      return send(res, 200, { ok: true, ...st })
    }
    if (sub === 'intake' && method === 'POST') {
      const ids = Array.isArray(body.file_ids) ? body.file_ids : null
      const allRefs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId)
        .filter(r => !['tool', 'collector'].includes(String(r.source || '')))
        .filter(r => (ids ? ids.includes(r.id) : true))
      // 同内容副本不各复制一份进任务文件夹；只收主档，副本保留在原处，归档时统一清理。
      const refs = allRefs.filter(r => !r.duplicate_of)
      if (!refs.length) return send(res, 400, { ok: false, reason: '没有可收进任务的接收文件；工具产出和收集器汇总不参与' })
      let taskNow = task
      let folder = null
      if (apply) {
        folder = ensureFolderOnFirstFile(app, db, taskId, sandboxRoot, actor)
        if (folder && folder.folder_path) taskNow = { ...task, folder_path: folder.folder_path }
      }
      const r = folders.applyIntake(app, taskNow, refs, {
        dry_run: !apply, sandboxRoot,
        taskAbs: folders.taskAbs(app, taskNow, { sandboxRoot })
      })
      if (!apply) {
        return send(res, 200, { ok: true, dry_run: true, applied: false,
          plan: r.plan, summary: { ready: r.plan.filter(x => x.status === 'ready').length,
            already: r.plan.filter(x => x.status === 'already_copied' || x.status === 'already_in_task').length,
            errors: r.plan.filter(x => ['missing_source', 'hash_mismatch', 'error'].includes(x.status)).length },
          task_folder: r.task_folder, dest_dir: r.dest_dir, trash_dir: r.trash_dir,
          note: '预览：只复制到任务文件夹根目录并校验；原文件保留，归档时统一校准版本并清理副本' })
      }
      const result = dbx.tx(db, () => {
        let updated = 0
        for (const x of r.results) {
          if (x.result !== 'copied' && x.result !== 'already_copied') continue
          const targetAbs = x.target_abs || folders.fromRel(app, x.target_path)
          const st = fs.existsSync(targetAbs) ? fs.statSync(targetAbs) : null
          const originalPath = x.source_path || x.file_path || ''
          dbx.update(db, 'file_refs', x.id, {
            file_path: x.target_path,
            source_path: originalPath && originalPath !== x.target_path ? originalPath : (x.source_path || ''),
            folder_role: 'main',
            size_bytes: st ? st.size : x.size_bytes,
            mtime: st ? st.mtime.toISOString() : '',
            note: ((x.note || '') + '；收进任务，原件保留，归档时统一校准并清理副本').replace(/^；/, '')
          })
          updated++
        }
        events.logEvent(db, { actor, action: 'intake-task-files', target_table: 'file_refs',
          target_id: taskId, new_value: `复制 ${updated} 个文件到任务文件夹；原件保留` })
        return { ok: true, dry_run: false, applied: true, copied: r.copied, moved: 0,
          skipped: r.skipped, errors: r.errors, updated, results: r.results,
          task_folder: r.task_folder, dest_dir: r.dest_dir, trash_dir: r.trash_dir,
          manifest_path: '', folder: folder ? { folder_path: folder.folder_path, created: folder.created } : null }
      })
      return send(res, 200, result)
    }
    if (sub === 'intake' && method === 'DELETE') {
      const r = folders.clearIntake(app, task, { sandboxRoot,
        dry_run: !apply, taskAbs: folders.taskAbs(app, task, { sandboxRoot }) })
      if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
        path: r.path, files: r.files || [], note: '确认无误后 dry_run:false 才永久清空待清理目录' })
      events.logEvent(db, { actor, action: 'clear-intake-trash', target_table: 'tasks',
        target_id: taskId, new_value: `${r.path}（${r.deleted} 条）` })
      return send(res, 200, { ok: true, dry_run: false, applied: true, path: r.path, deleted: r.deleted })
    }
    if (sub === 'college-subfolders' && method === 'POST') {
      const ids = Array.isArray(body.file_ids) ? body.file_ids : null
      const refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=?', taskId)
        .filter(r => (ids ? ids.includes(r.id) : r.source === 'qq'))
      const r = folders.ensureCollegeSubfolders(app, task, refs, { dry_run: !apply, sandboxRoot })
      if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
        plan: r.plan, summary: { files: r.plan.length }, note: '默认预览；确认后才在学院文件夹下建子文件夹并复制副本' })
      return send(res, 200, dbx.tx(db, () => {
        const made = new Set()
        for (const p2 of r.plan) {
          const key = `${p2.college}|${p2.target_dir}`
          if (made.has(key)) continue
          made.add(key)
          const ex = dbx.one(db, 'SELECT id FROM task_folders WHERE task_id=? AND role=? AND college=? AND folder_path=?',
            taskId, 'college', p2.college, p2.target_dir)
          if (!ex) dbx.insert(db, 'task_folders', {
            id: dbx.newId('tf'), task_id: taskId, role: 'college', college: p2.college,
            folder_path: p2.target_dir, source: 'workbench', exists_on_disk: 1,
            created_by: actor, created_at: dbx.now(), note: '学院任务子文件夹（复制副本，原文件不动）'
          })
        }
        events.logEvent(db, { actor, action: 'college-subfolders', target_table: 'task_folders',
          target_id: taskId, new_value: `复制 ${r.copied} 个文件到 ${made.size} 个学院子文件夹` })
        return { ok: true, dry_run: false, applied: true, copied: r.copied, skipped: r.skipped,
          folders: made.size, results: r.results }
      }))
    }
  }

  // ---- 按任务文件夹磁盘现状更新登记（手动新建子文件夹/移动/改名后使用） ----
  const syncFolderM = p.match(/^\/api\/tasks\/([^/]+)\/files\/sync-folder$/)
  if (syncFolderM && method === 'POST') {
    const taskId = syncFolderM[1]
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (task.is_routine || task.archive_policy === 'none') {
      return send(res, 400, { ok: false, reason: '例程任务不做任务文件夹登记同步' })
    }
    const refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId)
    const plan = folders.planTaskFolderSync(app, task, refs, { sandboxRoot: body.sandbox_root || '' })
    if (!apply) {
      return send(res, 200, {
        ok: true, dry_run: true, applied: false, task_folder: plan.task_folder,
        summary: plan.summary,
        added: plan.added.map(x => ({ file_path: x.file_path, original_name: x.original_name, folder_role: x.folder_role })),
        moved: plan.moved.map(x => ({ ref_id: x.ref.id, from: x.ref.file_path, to: x.item.file_path })),
        updated: plan.updated.map(x => ({ ref_id: x.ref.id, file_path: x.item.file_path })),
        missing: plan.missing.map(x => ({ ref_id: x.ref.id, from: x.from })),
        errors: plan.errors,
        note: '只对比磁盘现状，不写库、不动文件；确认后才更新登记'
      })
    }
    const out = dbx.tx(db, () => applyTaskFolderSync(db, taskId, plan, actor))
    return send(res, 200, { ok: true, dry_run: false, applied: true, task_folder: plan.task_folder,
      ...out, errors: plan.errors,
      note: '已按任务文件夹当前结构更新登记；归档会保留子文件夹层级' })
  }

  // ---- 经费报账：票据登记（文件 / 文件夹 / zip / rar 都可以） ----
  const receiptM = p.match(/^\/api\/tasks\/([^/]+)\/receipts$/)
  if (receiptM) {
    const taskId = receiptM[1]
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (method === 'GET') {
      return send(res, 200, { ok: true, items: dbx.all(db,
        "SELECT * FROM file_refs WHERE task_id=? AND folder_role='receipt' ORDER BY registered_at DESC", taskId) })
    }
    if (method === 'POST') {
      const rel = String(body.file_path || '').trim()
      if (!rel) return send(res, 400, { ok: false, reason: '缺少 file_path' })
      const abs = folders.fromRel(app, rel)
      if (!fs.existsSync(abs)) return send(res, 400, { ok: false, reason: '文件或文件夹不存在', file_path: rel })
      const kind = folders.pathKind(abs)
      let taskNow = task
      let folder = null
      if (apply) {
        folder = ensureFolderOnFirstFile(app, db, taskId, body.sandbox_root || '', actor)
        if (folder && folder.folder_path) taskNow = { ...task, folder_path: folder.folder_path }
      }
      const r = folders.applyIntake(app, taskNow, [{
        file_path: rel,
        original_name: body.original_name || path.basename(abs),
        file_kind: kind
      }], { dry_run: !apply, targetSubdir: '票据', sandboxRoot: body.sandbox_root || '',
        taskAbs: folders.taskAbs(app, taskNow, { sandboxRoot: body.sandbox_root || '' }) })
      const p0 = r.plan[0] || {}
      if (!apply) {
        return send(res, 200, { ok: true, dry_run: true, applied: false, plan: r.plan,
          task_folder: r.task_folder, dest_dir: r.dest_dir, trash_dir: r.trash_dir,
          note: '预览：票据复制到任务文件夹/票据并校验；原件保留，归档时统一清理' })
      }
      let targetAbs = p0.target_abs
      let result = 'copied'
      if (p0.status === 'already_in_task') { targetAbs = p0.source_abs; result = 'already_in_task' }
      else if (p0.status === 'already_copied') { targetAbs = p0.target_abs; result = 'already_copied' }
      else if (p0.status === 'ready') { targetAbs = p0.target_abs; result = 'copied' }
      if (!targetAbs || !fs.existsSync(targetAbs)) {
        return send(res, 400, { ok: false, reason: p0.error || '票据没有落到任务文件夹', plan: r.plan })
      }
      const sha = folders.hashPath(targetAbs)
      const dup = dbx.one(db, 'SELECT id FROM file_refs WHERE task_id=? AND file_sha256=?', taskId, sha)
      if (dup) return send(res, 200, { ok: true, applied: false, duplicate: true, duplicate_of: dup.id,
        file_path: folders.toRel(app, targetAbs), note: '同内容已登记，跳过（sha256 判重）' })
      const st = fs.statSync(targetAbs)
      const ref = dbx.tx(db, () => {
        const row = registerFileRef(db, taskId, {
          file_path: folders.toRel(app, targetAbs),
          source_path: rel && rel !== folders.toRel(app, targetAbs) ? rel : '',
          original_name: body.original_name || path.basename(targetAbs),
          file_sha256: sha, size_bytes: folders.sizePath(targetAbs),
          file_kind: kind === 'dir' ? 'dir' : (/\.(zip|rar|7z)$/i.test(targetAbs) ? path.extname(targetAbs).slice(1).toLowerCase() : 'file'),
          source: 'manual', source_ref: rel,
          folder_role: 'receipt', selected_for_archive: 1,
          version_tag: 'draft', mtime: st.mtime.toISOString(),
          note: body.note || '经费报账票据材料'
        }, actor)
        events.logEvent(db, { actor, action: 'register-receipt', target_table: 'file_refs',
          target_id: row.id, new_value: `${row.original_name}（${row.file_kind}）` })
        return row
      })
      return send(res, 200, { ok: true, applied: true, result, folder: folder ? { folder_path: folder.folder_path, created: folder.created } : null,
        receipt: ref, task_folder: r.task_folder, dest_dir: r.dest_dir, trash_dir: r.trash_dir,
        moved: r.moved, copied: r.copied })
    }
  }

  const filesM = p.match(/^\/api\/tasks\/([^/]+)\/files$/)
  if (filesM) {
    const taskId = filesM[1]
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (method === 'GET') {
      return send(res, 200, { ok: true, items: dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId) })
    }
    if (method === 'POST') {
      const rel = String(body.file_path || '')
      if (!rel) return send(res, 400, { ok: false, reason: '缺少 file_path' })
      const abs = folders.fromRel(app, rel)
      if (!fs.existsSync(abs)) return send(res, 400, { ok: false, reason: '文件不存在', file_path: rel })
      const sha = folders.hashFile(abs)
      // 同内容判重：只认主档或指向现存主档的副本；指向已删主档的孤儿副本不算数
      const dup = dbx.one(db,
        "SELECT id FROM file_refs WHERE task_id=? AND file_sha256=? AND (duplicate_of='' OR duplicate_of IS NULL OR duplicate_of IN (SELECT id FROM file_refs))",
        taskId, sha)
      if (dup) return send(res, 200, { ok: true, applied: false, duplicate: true, duplicate_of: dup.id,
        note: '同内容已登记，跳过（sha256 判重）' })
      const st = fs.statSync(abs)
      const item = {
        file_path: rel, original_name: body.original_name || path.basename(abs),
        file_sha256: sha, size_bytes: st.size, source: body.source || 'manual',
        source_ref: body.source_ref || '', college: body.college || '',
        folder_role: body.folder_role || '', version_tag: body.version_tag || 'draft',
        selected_for_archive: body.selected_for_archive === 0 || body.selected_for_archive === '0' ? 0 : 1,
        mtime: st.mtime.toISOString(), note: body.note || ''
      }
      if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, preview: item })
      const out = dbx.tx(db, () => {
        const row = registerFileRef(db, taskId, item, actor)
        // 手动重新登记 = 明确还要它：清掉之前「取消登记」留下的扫描忽略记录，以后不再被自动跳过
        let unignored = 0
        try {
          const normP = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
          const wantP = normP(rel), wantSha = String(sha || '').toLowerCase()
          for (const ig of dbx.all(db, 'SELECT id, file_path, file_sha256 FROM file_ignores WHERE task_id=?', taskId)) {
            if (String(ig.file_sha256 || '').toLowerCase() !== wantSha) continue
            if (normP(ig.file_path) !== wantP) continue
            db.prepare('DELETE FROM file_ignores WHERE id=?').run(ig.id)
            unignored++
          }
        } catch { /* 清忽略失败不影响登记本身 */ }
        events.logEvent(db, { actor, action: 'register-file', target_table: 'file_refs',
          target_id: row.id, new_value: item.original_name + (unignored ? '（手动重新登记，已取消扫描忽略）' : ''), source_ref: item.source_ref })
        return { ok: true, dry_run: false, applied: true, row, unignored }
      })
      // 第一个过程文件到位时才建任务文件夹（D88），并把结果告诉调用方
      const folder = ensureFolderOnFirstFile(app, db, taskId, body.sandbox_root, actor)
      return send(res, 200, { ...out, folder: folder ? { folder_path: folder.folder_path, created: folder.created } : null })
    }
  }

  const chainM = p.match(/^\/api\/tasks\/([^/]+)\/chain(?:\/(export))?$/)
  if (chainM) {
    const taskId = chainM[1]
    if (!dbx.get(db, 'tasks', taskId)) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (method === 'GET' && !chainM[2]) return send(res, 200, { ok: true, ...chain.chainOf(db, taskId) })
    if (method === 'POST' && chainM[2] === 'export') {
      const text = chain.clueMarkdown(db, taskId)
      const name = `线索-${String(taskId).replace(/[^\w-]/g, '').slice(-16)}-${dbx.now().slice(0, 10)}.md`
      const rel = `workbench/docs/${name}`
      if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
        path: rel, preview: text.slice(0, 600), length: text.length })
      const full = path.join(ROOT, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, text, 'utf8')
      events.logEvent(db, { actor, action: 'export-clue', target_table: 'tasks',
        target_id: taskId, new_value: rel })
      return send(res, 200, { ok: true, dry_run: false, applied: true, path: rel, length: text.length })
    }
  }

  // ---- 三处副本校准：打开任务文件区时 dry-run，用户确认后再覆盖 ----
  const copyM = p.match(/^\/api\/tasks\/([^/]+)\/copies\/(check|calibrate)$/)
  if (copyM) {
    const taskId = copyM[1], action = copyM[2]
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (task.is_routine || task.archive_policy === 'none') {
      return send(res, 400, { ok: false, reason: '例程任务不做三处副本校准' })
    }
    let refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId)
    const dry = action === 'check' || !apply
    // 路径可能被人工移动：先按磁盘现状识别「旧路径不在了、同内容/同名文件出现在新路径」。
    // 检查时只报告；校准时先把登记路径跟过去，再做哈希同步，避免把移动当成删除。
    const relocate = folders.planTaskFolderSync(app, task, refs, {
      sandboxRoot: body.sandbox_root || ''
    })
    let relocated = { added: 0, moved: 0, updated: 0 }
    if (!dry && (relocate.moved.length || relocate.updated.length)) {
      dbx.tx(db, () => { relocated = applyTaskFolderSync(db, taskId, relocate, actor, { include_added: false }) })
      refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId)
    }
    const out = folders.reconcileTaskCopies(app, task, refs, {
      sandboxRoot: body.sandbox_root || '', dry_run: dry
    })
    if (!dry && out.updates.length) {
      dbx.tx(db, () => {
        for (const u of out.updates) dbx.update(db, 'file_refs', u.id, u)
        events.logEvent(db, { actor, action: 'calibrate-copies', target_table: 'file_refs',
          target_id: taskId, new_value: `校准 ${out.updates.length} 个文件的三处副本` })
      })
    }
    return send(res, 200, {
      ok: true, dry_run: dry, applied: !dry,
      checked: refs.length,
      plans: out.plans, updates: out.updates, conflicts: out.conflicts, errors: out.errors,
      moved: relocate.moved.map(x => ({ ref_id: x.ref.id, from: x.ref.file_path, to: x.item.file_path })),
      missing: out.missing || [], relocated,
      note: dry ? '只检查、没有改文件；路径移动会单独列出，点“立即校准”会先跟随新路径；手动删掉的副本不会重建'
        : '已按最新修改的一份统一任务主档与现存副本；人工删掉/移走的副本不会被重建'
    })
  }

  // ---- 最终归档：过程文件可选（无过程文件也能归档）+ 任务记录进「任务总账」 ----
  const archM = p.match(/^\/api\/tasks\/([^/]+)\/archive\/(preview|apply)$/)
  if (archM) {
    const taskId = archM[1], action = archM[2]
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (task.is_routine || task.archive_policy === 'none') {
      return send(res, 400, { ok: false, reason: '例程任务不做最终归档，长期留存在「长期任务」目录' })
    }
    let refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId)
    const ch = chain.chainOf(db, taskId)
    // 归档前先按磁盘现状识别人工移动/改名：显式「更新任务文件」会新增未登记文件，
    // 这里只跟随已登记文件的新路径，避免把未确认的新文件悄悄拉进归档。
    const folderSync = folders.planTaskFolderSync(app, task, refs, {
      sandboxRoot: body.sandbox_root || ''
    })
    const doApplyArchive = action === 'apply' && !!apply
    if (doApplyArchive && (folderSync.moved.length || folderSync.updated.length)) {
      dbx.tx(db, () => applyTaskFolderSync(db, taskId, folderSync, actor, { include_added: false }))
      refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId)
    }
    // 归档前先校准副本：只动任务登记过的副本，不碰备忘库/资料库/归档目录。
    // 预览时只算计划；确认执行时才真正覆盖任务文件夹主档。
    const copySync = folders.reconcileTaskCopies(app, task, refs, {
      sandboxRoot: body.sandbox_root || '', dry_run: !doApplyArchive
    })
    if (doApplyArchive && copySync.updates.length) {
      dbx.tx(db, () => {
        for (const u of copySync.updates) dbx.update(db, 'file_refs', u.id, u)
        events.logEvent(db, { actor, action: 'sync-copies-before-archive', target_table: 'file_refs',
          target_id: taskId, new_value: `校准 ${copySync.updates.length} 个任务主档` })
      })
      refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId)
    }
    // 如果预览算出「有副本需要校准」但确认时没全部校准成功（文件被占用/权限/复制失败），
    // 不能带着旧副本继续归档，否则归档的是旧版。停下来让用户关掉 Excel / 修权限再试。
    if (doApplyArchive && copySync.plans.some(p => p.main_changed && !copySync.updates.some(u => u.id === p.ref_id))) {
      return send(res, 409, { ok: false, applied: false,
        reason: '归档前任务主档校准未成功，已停止归档；请关闭正在打开的文件或检查权限后重试',
        copy_sync: copySync })
    }
    // 归档前清掉任务文件夹内部的同内容重复副本：只保留主档/已勾选的那一份，
    // 其余移入 _待清理/<任务>/重复副本。预览只算计划，确认时才真正移动。
    const internalDup = folders.moveTaskInternalDuplicates(app, task, refs, {
      sandboxRoot: body.sandbox_root || '', dry_run: !doApplyArchive
    })
    if (doApplyArchive && internalDup.moved.length) {
      dbx.tx(db, () => {
        for (const m of internalDup.moved) {
          if (!m.ref_id) continue
          const ref = dbx.one(db, 'SELECT * FROM file_refs WHERE id=?', m.ref_id)
          if (!ref) continue
          dbx.update(db, 'file_refs', ref.id, {
            file_path: m.trash_path, folder_role: 'trash', selected_for_archive: 0,
            note: ((ref.note || '') + '；归档前发现同内容重复副本，移入待清理').replace(/^；/, '')
          })
        }
        events.logEvent(db, { actor, action: 'clean-internal-duplicates', target_table: 'file_refs',
          target_id: taskId, new_value: `移入待清理 ${internalDup.moved.length} 个任务内重复副本` })
      })
      refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at DESC', taskId)
    }
    // 显式传 file_ids=[] 表示「本次不归档任何过程文件」，不再回落到勾选项
    const chosen = Array.isArray(body.file_ids)
      ? refs.filter(r => body.file_ids.includes(r.id))
      : refs.filter(r => Number(r.selected_for_archive) === 1)
    const plan = folders.planArchive(app, task, chosen.map(x => ({ ...x, selected_for_archive: 1 })), {
      chain_length: ch.length, sandboxRoot: body.sandbox_root || ''
    })
    plan.internal_duplicates = internalDup.moved
    // 只清理真正进入归档计划（任务文件夹内）的文件所对应的外部副本；
    // 任务文件夹外的旧登记既不归档，也不应在预览里被清走。
    const cleanupMainIds = new Set(plan.files.map(f => f.id))
    const cleanupRefs = refs.filter(r => cleanupMainIds.has(r.id) || (r.duplicate_of && cleanupMainIds.has(r.duplicate_of)))
    const lp = ledger.ledgerPath(app, { sandboxRoot: body.sandbox_root || '' })
    const warnings = []
    if (copySync.plans.length) {
      warnings.push(`归档前会校准 ${copySync.plans.length} 个文件的多副本版本`)
    }
    if (copySync.conflicts.length) {
      warnings.push(`发现 ${copySync.conflicts.length} 个分歧副本，会保留到 _待清理/冲突版本`)
    }
    if (copySync.errors.length) {
      warnings.push(`副本校准有 ${copySync.errors.length} 个失败，归档会以任务文件夹当前文件为准`)
    }
    if (folderSync.moved.length) {
      warnings.push(`检测到 ${folderSync.moved.length} 个登记文件被人工移动，归档时会跟随新路径`)
    }
    if (folderSync.added.length) {
      warnings.push(`任务文件夹里有 ${folderSync.added.length} 个未登记文件/子目录；归档前先点「更新任务文件」，否则不会进入归档`)
    }
    if (folderSync.missing.length) {
      warnings.push(`${folderSync.missing.length} 个登记文件已不在任务文件夹，归档时会跳过，不会报错`)
    }
    if (internalDup.moved.length) {
      warnings.push(`任务文件夹内有 ${internalDup.moved.length} 个同内容重复副本，归档前会移入 _待清理/重复副本`)
    }
    if (internalDup.errors.length) {
      warnings.push(`任务内重复副本清理有 ${internalDup.errors.length} 个失败，文件仍留在原处`)
    }
    if (!chosen.length) {
      warnings.push('本次不带过程文件：只把任务记录写进「任务总账」，不动任何文件、不建空目录')
    } else if (!chosen.some(r => r.version_tag === 'final')) {
      warnings.push('勾选的文件里没有 version_tag=final，建议先标出最终确认版')
    }
    if (task.status !== 'done') warnings.push(`任务尚未结项（当前状态 ${task.status}）；归档不会改状态，请确认确实做完了`)
    if (task.collector_task_id) {
      warnings.push('该任务关联了学院收集器；归档会移动任务资料夹，收集器里的旧路径可能失效，建议先在收集器完成汇总/归档')
    }
    const cleanupSkip = copyCleanupSkipSet(db, app, taskId)
    const copyCleanupPreview = plan.files.length
      ? folders.moveTaskCopiesToTrash(app, task, [
          ...cleanupRefs,
          ...qqSourceExtras(app, cleanupRefs, cleanupSkip)
        ], {
          dry_run: true, sandboxRoot: body.sandbox_root || '',
          skip: cleanupSkip
        })
      : null
    if (action === 'preview' && method === 'GET') {
      return send(res, 200, { ok: true, dry_run: true, applied: false,
        task: { id: task.id, title: task.title, status: task.status },
        chain_length: ch.length, file_count: plan.files.length,
        has_files: plan.files.length > 0,
        duplicates: plan.duplicates.length,
        ignored_outside: plan.ignored_outside || [],
        task_folder: plan.task_folder || '',
        archive_path: plan.files.length ? plan.archive_path : '',
        planned_archive_path: plan.archive_path, exists: plan.exists, files: plan.files,
        dirs: plan.dirs || [],
        ledger_path: lp.rel, ledger_anchor: `entry:${taskId}`,
        warnings, copy_sync: copySync, copy_cleanup: copyCleanupPreview,
        internal_duplicates: internalDup.moved,
        folder_sync: { summary: folderSync.summary,
          moved: folderSync.moved.map(x => ({ ref_id: x.ref.id, from: x.ref.file_path, to: x.item.file_path })),
          added: folderSync.added.map(x => x.file_path),
          missing: folderSync.missing.map(x => ({ ref_id: x.ref.id, from: x.from })) },
        note: '过程文件为可选项：没有过程文件也能归档，任务与经过会写进任务总账；归档前会先校准多副本版本' })
    }
    if (action === 'apply' && method === 'POST') {
      if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
        archive_path: plan.archive_path, file_count: plan.files.length,
        has_files: plan.files.length > 0, ledger_path: lp.rel,
        files: plan.files.map(f => ({ id: f.id, name: f.original_name, sha256: f.file_sha256, version_tag: f.version_tag })),
        warnings,
        note: '默认预览；确认后 dry_run:false 才把任务文件夹内文件移动到「已完成」并写归档清单 / 任务总账' })
      const hasFiles = plan.files.length > 0
      // 任务为主档：归档前先把任务当前文件回写到绑定的备忘副本。
      // 这样备忘卡即使原来指向任务文件夹，也不会因为归档/移动而失效。
      let memoSync = null
      try {
        memoSync = library.syncTaskMirrors(app, db, taskId)
        if (memoSync.errors && memoSync.errors.length) {
          warnings.push(`备忘副本同步失败 ${memoSync.errors.length} 个：${memoSync.errors[0].error}`)
        }
      } catch (e) {
        warnings.push('备忘副本同步异常：' + e.message)
      }
      const r = hasFiles
        ? folders.applyArchive(app, task, plan, { dry_run: false, actor, ledgerRel: lp.rel })
        : { archive_path: '', copied: 0, skipped: 0, manifest_path: '', copied_list: [] }
      // 归档成功后才清外部副本，避免归档失败却先把原文件搬走。
      const archiveOk = !hasFiles || (r.copied_list && !r.copied_list.some(x => ['error', 'copy_hash_mismatch', 'source_error', 'missing_source'].includes(x.result)))
      let copyCleanup = { moved: [], partial: [], skipped: [], errors: [] }
      let memoCleanup = { checked: 0, moved: [], skipped: [], errors: [] }
      if (archiveOk) {
        const cleanupSkipAfter = copyCleanupSkipSet(db, app, taskId)
        if (hasFiles) {
          copyCleanup = folders.moveTaskCopiesToTrash(app, task, [
            ...cleanupRefs,
            ...qqSourceExtras(app, cleanupRefs, cleanupSkipAfter)
          ], {
            dry_run: false, sandboxRoot: body.sandbox_root || '',
            skip: cleanupSkipAfter
          })
          if (copyCleanup.errors.length) {
            warnings.push(`副本清理有 ${copyCleanup.errors.length} 个失败，文件仍留在原处`)
          }
          if ((copyCleanup.partial || []).length) {
            warnings.push(`${copyCleanup.partial.length} 个源文件被占用或权限拦住：副本已放进待清理，原件暂时没删掉`)
          }
          if (copyCleanup.skipped.length) {
            warnings.push(`${copyCleanup.skipped.length} 个副本仍被其他任务或收集器引用，未搬走`)
          }
        }
        // 备忘附件：任务归档即任务线终点。绑定本任务的外部原件移入待清理，备忘库副本保留。
        memoCleanup = library.cleanupTaskMemoOriginals(app, db, taskId, {
          skip: cleanupSkipAfter, sandboxRoot: body.sandbox_root || ''
        })
        if (memoCleanup.errors.length) {
          warnings.push(`备忘原件清理有 ${memoCleanup.errors.length} 个失败，文件仍留在原处`)
        }
        if (memoCleanup.skipped.length) {
          warnings.push(`${memoCleanup.skipped.length} 个备忘原件未搬走（仍被其他任务引用或已不存在）`)
        }
      }
      const result = dbx.tx(db, () => {
        const at = dbx.now()
        dbx.insert(db, 'archive_records', {
          id: dbx.newId('ar'), task_id: taskId, archive_path: r.archive_path || '',
          file_count: r.archived_count ?? r.copied, skipped_duplicates: r.skipped,
          chain_length: ch.length, manifest_path: r.manifest_path || '',
          clue_path: lp.rel, ledger_path: lp.rel, ledger_anchor: `entry:${taskId}`,
          archived_by: actor, archived_at: at,
          note: hasFiles ? '任务文件夹内文件归档后移动；归档前校准多副本，其余来源副本移入待清理' : '无过程文件，仅记入任务总账'
        })
        dbx.update(db, 'tasks', taskId, { archived_at: at, archive_path: r.archive_path || '', updated_at: at })
        for (const f of plan.files) dbx.update(db, 'file_refs', f.id, { selected_for_archive: 1 })
        for (const f of (r.copied_list || [])) {
          if (!f.dest) continue
          const patch = {
            file_path: f.dest, folder_role: 'archive',
            note: ((f.note || '') + '；最终归档').replace(/^；/, '')
          }
          // 登记后改过的 Excel/Word：归档保存的是当前内容，登记哈希也一并刷新，
          // 否则下一次对账或重归档还会拿旧哈希判 hash_mismatch。
          if (f.file_sha256) patch.file_sha256 = f.file_sha256
          if (f.size_bytes != null) patch.size_bytes = f.size_bytes
          dbx.update(db, 'file_refs', f.id, patch)
        }
        // 外部副本已经移入 _待清理（或已复制但原件被占用）：把登记路径改到清理位置，避免界面继续指着不存在的旧路径。
        for (const m of [...(copyCleanup.moved || []), ...(copyCleanup.partial || [])]) {
          const ref = dbx.one(db, 'SELECT * FROM file_refs WHERE id=?', m.ref_id)
          if (!ref) continue
          const oldAbs = folders.fromRel(app, m.source_path)
          if (ref.duplicate_of && folders.fromRel(app, ref.file_path).toLowerCase() === oldAbs.toLowerCase()) {
            dbx.update(db, 'file_refs', ref.id, {
              file_path: m.trash_path, folder_role: 'trash',
              note: ((ref.note || '') + '；归档后副本移入待清理').replace(/^；/, '')
            })
          } else if (ref.source_path && folders.fromRel(app, ref.source_path).toLowerCase() === oldAbs.toLowerCase()) {
            dbx.update(db, 'file_refs', ref.id, { source_path: m.trash_path })
          }
        }
        events.logEvent(db, { actor, action: 'archive', target_table: 'tasks',
          target_id: taskId,
          new_value: hasFiles
            ? `${r.archive_path}（${r.archived_count ?? r.copied} 个文件）→ ${lp.rel}`
            : `无过程文件，仅记入 ${lp.rel}` })
        return { ok: true, dry_run: false, applied: true, archive_path: r.archive_path || '',
          copied: r.copied, moved: r.moved || 0, skipped: r.skipped, manifest_path: r.manifest_path || '',
          archived_count: r.archived_count ?? r.copied, hash_changed: r.hash_changed || 0,
          copy_sync: copySync, copy_cleanup: copyCleanup,
          memo_sync: memoSync, memo_cleanup: memoCleanup,
          internal_duplicates: internalDup.moved,
          has_files: hasFiles, chain_length: ch.length,
          warnings, ledger_path: lp.rel, ledger_anchor: `entry:${taskId}` }
      })
      // 总账在事务提交后整份重建（读的是最新数据库状态）
      const lg = ledger.rebuild(db, app, { dry_run: false, sandboxRoot: body.sandbox_root || '' })
      return send(res, 200, { ...result, ledger_path: lg.path, ledger_bytes: lg.bytes,
        ledger_entries: lg.entries })
    }
  }

  // ---- 已归档任务「恢复编辑」：归档目录里的文件搬回任务文件夹，任务回到进行中，总账撤掉这条 ----
  const unarchM = p.match(/^\/api\/tasks\/([^/]+)\/unarchive$/)
  if (unarchM && method === 'POST') {
    const taskId = unarchM[1]
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (task.is_routine || task.archive_policy === 'none') {
      return send(res, 400, { ok: false, reason: '例程任务没有最终归档，不需要恢复' })
    }
    const archiveRows = dbx.all(db, 'SELECT * FROM archive_records WHERE task_id=? ORDER BY archived_at DESC', taskId)
    if (!(task.archived_at || task.archive_path || archiveRows.length)) {
      return send(res, 400, { ok: false, reason: '这条任务还没有归档' })
    }
    const rec = archiveRows[0] || {}
    const arcRel = String(task.archive_path || rec.archive_path || '').trim()
    // 原任务文件夹：归档时 tasks.folder_path 保留；没有就退回 task_folders 里登记的主文件夹
    let tfRel = String(task.folder_path || '').trim()
    if (!tfRel) {
      const fr = dbx.one(db, "SELECT folder_path FROM task_folders WHERE task_id=? AND role='main' AND folder_path<>'' ORDER BY created_at LIMIT 1", taskId)
      tfRel = String((fr && fr.folder_path) || '')
    }
    const sb = body.sandbox_root || ''
    const r = folders.roots(app, { sandboxRoot: sb })
    const t0 = { ...task, archive_path: arcRel, folder_path: tfRel }
    const plan = folders.restoreArchivedFiles(app, t0, { dry_run: true, sandboxRoot: sb, archive_path: arcRel, task_folder: tfRel })
    if (!apply) {
      return send(res, 200, { ok: true, dry_run: true, applied: false, ...plan,
        note: '预览：归档目录里的文件会搬回任务文件夹，任务回到进行中，任务总账撤掉这一条' })
    }
    const moved = folders.restoreArchivedFiles(app, t0, { dry_run: false, sandboxRoot: sb, archive_path: arcRel, task_folder: tfRel })
    if (moved.errors && moved.errors.length) {
      return send(res, 500, { ok: false, applied: false,
        reason: `有 ${moved.errors.length} 个文件没能搬回任务文件夹：${moved.errors[0].error}`, restore: moved })
    }
    const movedMap = new Map((moved.files || []).map(f => [String(f.archive_rel || '').toLowerCase(), f.rel]))
    const tfRelNow = String(moved.task_folder || tfRel || '').trim()
    const tfAbsNow = tfRelNow ? r.abs(tfRelNow) : ''
    const arcAbs = arcRel ? r.abs(arcRel) : ''
    const out = dbx.tx(db, () => {
      // 登记指回任务文件夹：folder_role=archive 恢复成 main（票据子目录恢复 receipt）
      let restoredRefs = 0
      if (arcAbs) {
        const refs = dbx.all(db, 'SELECT * FROM file_refs WHERE task_id=?', taskId)
        for (const ref of refs) {
          const refAbs = folders.fromRel(app, ref.file_path)
          const relRaw = path.relative(arcAbs, refAbs)
          if (!relRaw || relRaw.startsWith('..') || path.isAbsolute(relRaw)) continue
          const key = relRaw.split(path.sep).join('/').toLowerCase()
          const newRel = movedMap.get(key)
          if (!newRel) continue
          dbx.update(db, 'file_refs', ref.id, {
            file_path: folders.toRel(app, path.join(tfAbsNow, newRel)),
            folder_role: /^票据\//.test(newRel) ? 'receipt' : 'main',
            note: String(ref.note || '').replace(/；最终归档$/, '')
          })
          restoredRefs++
        }
      }
      db.prepare('DELETE FROM archive_records WHERE task_id=?').run(taskId)
      const at = dbx.now()
      const folderExists = tfAbsNow && fs.existsSync(tfAbsNow)
      const patch = { status: 'doing', closed_at: '', close_mode: '', archived_at: '', archive_path: '', updated_at: at }
      if (folderExists && tfRelNow) patch.folder_path = tfRelNow
      dbx.update(db, 'tasks', taskId, patch)
      const frow = dbx.one(db, "SELECT * FROM task_folders WHERE task_id=? AND role='main'", taskId)
      if (frow && tfAbsNow) dbx.update(db, 'task_folders', frow.id, { exists_on_disk: folderExists ? 1 : 0 })
      events.logEvent(db, { actor, action: 'unarchive', target_table: 'tasks', target_id: taskId,
        new_value: `恢复编辑：搬回 ${(moved.files || []).length} 个文件，任务回到进行中` })
      return { ok: true, dry_run: false, applied: true, moved_files: (moved.files || []).length,
        restored_refs: restoredRefs, task_folder: tfRelNow,
        archive_dir_removed: !!moved.archive_dir_removed }
    })
    try {
      const lg = ledger.rebuild(db, app, { dry_run: false, sandboxRoot: sb })
      out.ledger_path = lg.path
    } catch { /* 总账写失败不影响恢复，可手动重建 */ }
    return send(res, 200, out)
  }

  // ---- 任务总账：查询 / 重建（一任务一条记录，含经过与过程文件地址） ----
  if (method === 'GET' && p === '/api/archive/ledger') {
    const sb = q.get('sandbox_root') || ''
    const lp = ledger.ledgerPath(app, { sandboxRoot: sb })
    const list = ledger.collect(db, app, { sandboxRoot: sb })
    const exists = fs.existsSync(lp.abs)
    const text = exists ? fs.readFileSync(lp.abs, 'utf8') : ledger.render(db, app, { sandboxRoot: sb })
    return send(res, 200, { ok: true, path: lp.rel, exists, stats: ledger.statsOf(list),
      generated_at: exists ? fs.statSync(lp.abs).mtime.toISOString() : '',
      entries: list.map(e => ({
        task_id: e.task.id, title: e.task.title, status: e.task.status,
        task_kind: e.task.task_kind || (e.task.is_routine ? 'routine' : 'flow'),
        owner: e.task.owner || '', closed_at: e.task.closed_at || '',
        due_at: e.task.due_at || '', due_text: e.task.due_text || '',
        archived_at: e.rec.archived_at, archive_path: e.rec.archive_path || '',
        folder_path: e.task.folder_path || '',
        file_count: e.archivedFiles.length, chain_length: e.chain.length,
        files: e.archivedFiles.map(f => ({
          name: f.original_name, version_tag: f.version_tag,
          file_path: f.file_path, sha256: String(f.file_sha256 || '').slice(0, 16)
        })),
        note: e.task.note || ''
      })),
      text })
  }
  if (method === 'POST' && p === '/api/archive/ledger/rebuild') {
    const lg = ledger.rebuild(db, app, { dry_run: !apply, sandboxRoot: body.sandbox_root || '' })
    if (!apply) return send(res, 200, lg)
    events.logEvent(db, { actor, action: 'rebuild-ledger', target_table: 'archive_records',
      target_id: '', new_value: `${lg.path}（${lg.entries} 条记录）` })
    return send(res, 200, lg)
  }

  if (method === 'GET' && p === '/api/archive/tasks') {
    return send(res, 200, { ok: true, items: dbx.all(db,
      `SELECT a.*, t.title, t.status, t.is_routine, t.close_mode, t.closed_at,
        t.folder_path, t.archived_at AS task_archived_at
       FROM archive_records a
       LEFT JOIN tasks t ON t.id=a.task_id ORDER BY a.archived_at DESC`) })
  }

  // ---- file_refs 单独 PATCH / DELETE（表里没有 updated_at，不走通用 patchRow） ----
  const frM = p.match(/^\/api\/file-refs\/([^/]+)$/)
  if (frM && (method === 'PATCH' || method === 'PUT')) {
    const row = dbx.get(db, 'file_refs', frM[1])
    if (!row) return send(res, 404, { ok: false, reason: '文件登记不存在' })
    const keys = ['version_tag', 'selected_for_archive', 'note', 'source', 'source_ref', 'folder_role', 'college']
    const patch = {}
    for (const k of keys) if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k]
    if (!Object.keys(patch).length) return send(res, 400, { ok: false, reason: '没有可更新字段' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false, preview: patch })
    return send(res, 200, dbx.tx(db, () => {
      dbx.update(db, 'file_refs', row.id, patch)
      const eids = events.logPatch(db, { actor, action: 'update', table: 'file_refs',
        id: row.id, before: row, patch })
      return { ok: true, dry_run: false, applied: true, row: dbx.get(db, 'file_refs', row.id), event_ids: eids }
    }))
  }
  if (frM && method === 'DELETE') {
    const row = dbx.get(db, 'file_refs', frM[1])
    if (!row) return send(res, 404, { ok: false, reason: '文件登记不存在' })
    const deleteCopy = body.delete_copy === true || body.delete_copy === 1 || body.delete_copy === '1'
    const task = dbx.get(db, 'tasks', row.task_id)
    const copyAbs = row.file_path ? folders.fromRel(app, row.file_path) : ''
    // 用登记路径与任务文件夹路径做同格式前缀比较：两者都来自 file_refs/tasks，
    // 正常是项目内相对路径；不要再用 taskAbs+sandboxRoot 拼一次，否则测试沙箱会变成
    // workbench/data/_sandbox/x/workbench/data/_sandbox/x/...，误判成“不在任务文件夹”。
    const normP = (x) => String(x || '').replace(/\\/g, '/').replace(/\/+$/, '')
    const taskFolder = normP(task?.folder_path)
    const fileP = normP(row.file_path)
    const copyInTask = !!taskFolder && !!fileP &&
      fileP.toLowerCase().startsWith(taskFolder.toLowerCase() + '/')
    let copyExists = false
    try { copyExists = copyInTask && fs.existsSync(copyAbs) && fs.statSync(copyAbs).isFile() } catch { /* 当不存在 */ }
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      preview: { delete_registration: row.id, delete_copy: deleteCopy,
        copy_path: row.file_path || '', copy_in_task_folder: copyInTask,
        copy_exists: copyExists,
        note: deleteCopy
          ? '删除登记，并尝试删除任务文件夹内的副本；QQ_files 原文件不动'
          : '只删除登记记录，磁盘文件不动' } })
    const out = dbx.tx(db, () => {
      // 手动取消 = 这个任务不再要它：同路径同内容不再扫描回来（只影响自动扫描，手动登记仍可随时重新登记）。
      // 收进任务后登记路径是任务文件夹副本，原始来源另存在 source_path；两边都记，
      // 否则下次扫描 QQ_files 原文件时还会被重新登记。
      const ignoreSha = String(row.file_sha256 || '')
      // 同内容副本登记（不同路径的同一份内容）跟着主档一起撤：它们的路径也一并忽略，
      // 否则主档取消后副本路径会被扫描成新的主档再回来；留下的孤儿副本还会挡住手动重新登记。
      const childDups = ignoreSha
        ? dbx.all(db, 'SELECT id, file_path, source_path FROM file_refs WHERE task_id=? AND duplicate_of=?', row.task_id, row.id)
        : []
      const ignorePaths = [...new Set([
        row.file_path, row.source_path,
        ...childDups.flatMap(c => [c.file_path, c.source_path])
      ].map(x => String(x || '')).filter(Boolean))]
      let ignored = 0
      if (ignoreSha) {
        for (const pth of ignorePaths) {
          const existed = dbx.one(db,
            'SELECT id FROM file_ignores WHERE task_id=? AND file_path=? AND file_sha256=?',
            row.task_id, pth, ignoreSha)
          if (existed) continue
          dbx.insert(db, 'file_ignores', {
            id: dbx.newId('fi'), task_id: row.task_id,
            file_path: pth, file_sha256: ignoreSha,
            original_name: row.original_name || '', ignored_by: actor,
            ignored_at: dbx.now(), note: '手动取消登记；同路径同内容不再扫描'
          })
          ignored++
        }
      }
      for (const c of childDups) db.prepare('DELETE FROM file_refs WHERE id=?').run(c.id)
      db.prepare('DELETE FROM file_refs WHERE id=?').run(row.id)
      events.logEvent(db, { actor, action: 'delete', target_table: 'file_refs',
        target_id: row.id, old_value: row.original_name })
      return { ok: true, dry_run: false, applied: true, deleted: row.id,
        ignored, removed_duplicates: childDups.length, copy_deleted: false, copy_path: row.file_path || '', copy_error: '' }
    })
    if (deleteCopy) {
      if (!copyInTask) {
        out.copy_error = '登记路径不在任务文件夹内，未删除磁盘文件'
      } else if (!copyExists) {
        out.copy_error = '任务文件夹里已经没有这份副本'
      } else {
        try {
          fs.rmSync(copyAbs, { force: true })
          out.copy_deleted = true
        } catch (err) {
          out.copy_error = `删除副本失败：${err.message}`
        }
      }
    }
    return send(res, 200, out)
  }

  // ---- 例程日程（M6c）----
  // 注意：要放在 /api/tasks/:id 之前；/api/routines 不是任务。
  if (method === 'GET' && p === '/api/routines') {
    const items = dbx.all(db, `SELECT s.*, t.title task_title, t.status task_status
      FROM routine_schedules s LEFT JOIN tasks t ON t.id=s.task_id
      WHERE t.task_kind='routine' OR t.task_kind=''
      ORDER BY s.created_at DESC`)
      .map(s => ({ ...routinePublic(s), task_title: s.task_title, task_status: s.task_status }))
    return send(res, 200, { ok: true, items })
  }
  if (method === 'POST' && p === '/api/routines/tick') {
    const at = (body && body.now) ? new Date(body.now) : new Date()
    if (Number.isNaN(at.getTime())) return send(res, 400, { ok: false, reason: 'now 不是合法时间' })
    if (!isApply(body)) return send(res, 200, { ok: true, dry_run: true,
      note: 'tick 会真正建子任务并跑工具；确认时传 dry_run:false',
      now: routineSchedule.isoLocal(at), schedules: dbx.one(db, 'SELECT count(*) c FROM routine_schedules WHERE enabled=1').c })
    return routineTick(at, { params: body.params }).then(r => send(res, 200, { ok: true, dry_run: false, ...r }))
      .catch(e => send(res, 500, { ok: false, reason: e.message }))
  }
  const routineOneMatch = p.match(/^\/api\/routines\/([^/]+)$/)
  if (routineOneMatch && method === 'GET') {
    const taskId = decodeURIComponent(routineOneMatch[1])
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    let s = routineScheduleRow(db, taskId)
    if (!s) {
      if (!Number(task.is_routine || 0)) return send(res, 400, { ok: false, reason: '不是例程任务' })
      if (!apply) return send(res, 200, { ok: true, dry_run: true, item: null,
        note: '该例程还没有日程；PATCH 一次即可创建（不写业务数据）' })
      s = ensureRoutineSchedule(db, task, { actor, routine_kind: task.routine_kind, enabled: 0 })
    }
    return send(res, 200, { ok: true, item: routinePublic(s) })
  }
  if (routineOneMatch && method === 'PATCH') {
    const taskId = decodeURIComponent(routineOneMatch[1])
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (!Number(task.is_routine || 0)) return send(res, 400, { ok: false, reason: '不是例程任务' })
    let before = routineScheduleRow(db, taskId)
    if (!before && apply) before = ensureRoutineSchedule(db, task, { actor, routine_kind: task.routine_kind, enabled: 0 })
    if (!before) {
      const d = routineTimeDefaults(task.routine_kind)
      before = { id: '(new)', task_id: taskId, freq: d.freq, month_day: d.month_day,
        days_json: JSON.stringify(d.days),
        times_json: JSON.stringify(d.times), timezone: 'Asia/Shanghai', enabled: 0,
        tool_id: '', profile_code: '', output_root: routineDefaultRoot(task.title),
        data_offset_days: d.data_offset_days, catchup_days: d.catchup_days,
        params_json: '{}', next_run_at: '', last_run_at: '', last_error: '',
        created_at: '', updated_at: '' }
    }
    const patch = {}
    if (Object.prototype.hasOwnProperty.call(body, 'freq')) {
      const freq = routineSchedule.normalizeFreq(body.freq)
      patch.freq = freq
      if (freq === 'manual') patch.enabled = 0
      else if (String(before.freq || '') === 'manual' && !Object.prototype.hasOwnProperty.call(body, 'enabled')) patch.enabled = 1
    }
    if (Object.prototype.hasOwnProperty.call(body, 'month_day')) {
      const n = Number(body.month_day)
      if (!Number.isInteger(n) || n < 1 || n > 31) return send(res, 400, { ok: false, reason: '每月日期必须是 1~31 的整数' })
      patch.month_day = n
    }
    if (Object.prototype.hasOwnProperty.call(body, 'times')) {
      const times = routineSchedule.normalizeTimes(body.times)
      if (!times.length) return send(res, 400, { ok: false, reason: '至少保留一个启动时间（HH:MM）' })
      patch.times_json = JSON.stringify(times)
    }
    if (Object.prototype.hasOwnProperty.call(body, 'days')) {
      const days = routineSchedule.normalizeDays(body.days)
      if (!days.length) return send(res, 400, { ok: false, reason: '至少保留一个星期几' })
      patch.days_json = JSON.stringify(days)
    }
    if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
      patch.enabled = body.enabled ? 1 : 0
    }
    if (routineSchedule.normalizeFreq(patch.freq || before.freq) === 'manual') patch.enabled = 0
    if (Object.prototype.hasOwnProperty.call(body, 'tool_id')) {
      const toolId = String(body.tool_id || '')
      if (toolId && !toolRunner.getTool(toolId)) return send(res, 400, { ok: false, reason: `工具不存在：${toolId}` })
      patch.tool_id = toolId
    }
    if (Object.prototype.hasOwnProperty.call(body, 'profile_code')) patch.profile_code = String(body.profile_code || '')
    if (Object.prototype.hasOwnProperty.call(body, 'output_root')) {
      const root = String(body.output_root || '').replace(/\\/g, '/').replace(/\/+$/, '')
      if (!root) return send(res, 400, { ok: false, reason: '产出目录不能为空' })
      const abs = path.resolve(app.projectRoot, root)
      if (abs !== app.projectRoot && !abs.startsWith(app.projectRoot + path.sep)) {
        return send(res, 400, { ok: false, reason: '产出目录必须在工作区内（相对路径）' })
      }
      patch.output_root = root
    }
    if (Object.prototype.hasOwnProperty.call(body, 'data_offset_days')) {
      const n = Number(body.data_offset_days)
      if (!Number.isInteger(n) || n < -31 || n > 31) return send(res, 400, { ok: false, reason: '统计日偏移必须是 -31~31 的整数' })
      patch.data_offset_days = n
    }
    if (Object.prototype.hasOwnProperty.call(body, 'catchup_days')) {
      const n = Number(body.catchup_days)
      if (!Number.isInteger(n) || n < 0 || n > 31) return send(res, 400, { ok: false, reason: '补跑天数必须是 0~31 的整数' })
      patch.catchup_days = n
    }
    if (Object.prototype.hasOwnProperty.call(body, 'params')) {
      if (typeof body.params === 'string') {
        try { JSON.parse(body.params) } catch { return send(res, 400, { ok: false, reason: 'params 不是合法 JSON' }) }
        patch.params_json = body.params
      } else patch.params_json = JSON.stringify(body.params || {})
    }
    if (!Object.keys(patch).length) return send(res, 200, { ok: true, dry_run: !apply, item: routinePublic(before) })
    const merged = { ...before, ...patch }
    patch.updated_at = dbx.now()
    patch.last_error = ''
    patch.next_run_at = !routineSchedule.isSchedulable(merged) || merged.enabled === 0 ? '' : routineSchedule.nextRunAt(merged)
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      before: routinePublic(before), after: routinePublic({ ...before, ...patch }),
      note: '确认时传 dry_run:false' })
    dbx.tx(db, () => {
      dbx.update(db, 'routine_schedules', before.id, patch)
      events.logEvent(db, { actor, action: 'routine-schedule-update', target_table: 'routine_schedules',
        target_id: before.id, new_value: `times=${merged.times_json} enabled=${merged.enabled ? 1 : 0} tool=${merged.tool_id}` })
    })
    return send(res, 200, { ok: true, dry_run: false, applied: true,
      item: routinePublic(routineScheduleRow(db, taskId)) })
  }
  const routineRunMatch = p.match(/^\/api\/routines\/([^/]+)\/run$/)
  if (routineRunMatch && method === 'POST') {
    const taskId = decodeURIComponent(routineRunMatch[1])
    const routine = dbx.get(db, 'tasks', taskId)
    if (!routine) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (!Number(routine.is_routine || 0)) return send(res, 400, { ok: false, reason: '不是例程任务' })
    const s = routineScheduleRow(db, taskId)
    if (!s) return send(res, 400, { ok: false, reason: '该例程还没有日程，请先保存运行规则' })
    const runDate = String(body.run_date || routineSchedule.localDate(new Date()))
    if (!routineSchedule.parseDate(runDate)) return send(res, 400, { ok: false, reason: 'run_date 必须是 YYYY-MM-DD' })
    // 手动运行不再按「同一天只允许一次」拦截：每次生成独立槽位，重复跑仍归入同一周期文件夹。
    const stamp = routineSchedule.isoLocal(new Date()).slice(11).replace(/:/g, '') + '-' + Date.now().toString(36).slice(-4)
    const slot = `manual-${stamp}`
    const folderPath = routineChildFolder(s, runDate, routine)
    const periodLabel = path.basename(folderPath) || routinePeriodLabel(s, routine, runDate)
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      run_date: runDate, slot, period_label: periodLabel,
      folder_path: folderPath,
      note: '确认时传 dry_run:false；会立即建当天子任务并跑工具；同一天可重复运行' })
    routineRunNow(s, routine, runDate, { slot, force: true, params: body.params })
      .then(r => send(res, 200, { ok: true, dry_run: false, applied: true, ...r }))
      .catch(e => send(res, 500, { ok: false, reason: e.message }))
    return
  }

  // ---- 任务 ----
  if (method === 'GET' && p === '/api/tasks') {
    const hideRoutineChildren = ['1', 'true'].includes(String(q.get('hide_routine_children') || '').toLowerCase())
    const activeOnly = ['1', 'true'].includes(String(q.get('active_only') || '').toLowerCase())
    const rows = dbx.all(db, `SELECT t.*, p.task_kind AS parent_task_kind, p.is_routine AS parent_is_routine
      FROM tasks t LEFT JOIN tasks p ON p.id=t.parent_id
      ORDER BY t.created_at DESC LIMIT 500`)
    const items = rows.filter(t => !hideRoutineChildren ||
      !(t.parent_id && (t.parent_task_kind === 'routine' || Number(t.parent_is_routine) === 1)))
      .filter(t => !activeOnly ||
        (t.status !== 'done' && t.status !== 'cancelled' && !t.archived_at))
      .map(t => ({
        ...t,
        blockers: sm.checkClose(db, t.id).blockers.length,
        delivery_count: dbx.one(db, 'SELECT count(*) c FROM delivery_targets WHERE task_id=?', t.id).c,
        college_count: dbx.one(db, 'SELECT count(*) c FROM task_colleges WHERE task_id=? AND selected=1', t.id).c,
        news_count: dbx.one(db, 'SELECT count(*) c FROM news_posts WHERE task_id=?', t.id).c,
        file_count: dbx.one(db, 'SELECT count(*) c FROM file_refs WHERE task_id=?', t.id).c,
        check_total: dbx.one(db, 'SELECT count(*) c FROM check_items WHERE task_id=?', t.id).c,
        check_done: dbx.one(db, "SELECT count(*) c FROM check_items WHERE task_id=? AND state='passed'", t.id).c,
        phase_total: dbx.one(db, 'SELECT count(*) c FROM task_phases WHERE task_id=?', t.id).c,
        phase_done: dbx.one(db, "SELECT count(*) c FROM task_phases WHERE task_id=? AND state IN ('done','skipped')", t.id).c
      }))
    return send(res, 200, { ok: true, items })
  }
  if (method === 'POST' && p === '/api/tasks') {
    if (!body.title) return send(res, 400, { ok: false, reason: '缺少 title' })
    return send(res, 200, createTask(db, body, apply, actor))
  }

  // M5c：把「写了截止原话但没解析出具体日期」的任务补解析一遍（只填空着的 due_at，不覆盖已有）
  if (method === 'POST' && p === '/api/tasks/reparse-due') {
    const rows = dbx.all(db,
      "SELECT * FROM tasks WHERE (due_at IS NULL OR due_at='') AND due_text IS NOT NULL AND due_text<>''")
    const changes = rows.map(t => {
      const p2 = dueDate.parseDue(t.due_text, { app })
      return { id: t.id, title: t.title, status: t.status, due_text: t.due_text,
        due_at: p2.due_at, due_precision: p2.due_precision, label: p2.label }
    })
    const willUpdate = changes.filter(c => c.due_at)
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      total: changes.length, updatable: willUpdate.length, skipped: changes.length - willUpdate.length,
      changes, note: '只填空着的截止，不覆盖已有 due_at' })
    if (!willUpdate.length) return send(res, 200, { ok: true, dry_run: false, applied: false,
      updated: 0, skipped: changes.length, changes, note: '没有可解析的截止原话' })
    const out = dbx.tx(db, () => {
      for (const c of willUpdate) {
        dbx.update(db, 'tasks', c.id, { due_at: c.due_at, due_precision: c.due_precision,
          updated_at: dbx.now() })
        events.logEvent(db, { actor, action: 'reparse-due', target_table: 'tasks', target_id: c.id,
          field: 'due_at', old_value: '', new_value: `${c.due_at}（原话 ${c.due_text}）` })
      }
      return { ok: true, dry_run: false, applied: true, updated: willUpdate.length,
        skipped: changes.length - willUpdate.length, changes }
    })
    return send(res, 200, out)
  }

  // 任务子资源
  const sub = p.match(/^\/api\/tasks\/([^/]+)\/(phases|checks|deliveries|colleges|pitfalls|news|attachments|links|events|close|close-check)$/)
  if (sub) {
    const [, taskId, kind] = sub
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) return send(res, 404, { ok: false, reason: '任务不存在' })
    if (method === 'GET') {
      if (kind === 'close' || kind === 'close-check') return send(res, 200, sm.checkClose(db, taskId))
      if (kind === 'events') return send(res, 200, { ok: true, items: events.listEvents(db, { target_id: taskId }) })
      if (kind === 'links') {
        return send(res, 200, { ok: true, items: dbx.all(db, 'SELECT * FROM task_links WHERE from_task_id=? ORDER BY created_at', taskId) })
      }
      const map = { phases: ['task_phases', 'sort_order'], checks: ['check_items', 'created_at'],
        deliveries: ['delivery_targets', 'created_at'], colleges: ['task_colleges', 'college'],
        pitfalls: ['task_pitfalls', 'created_at'],
        news: ['news_posts', 'created_at'], attachments: ['attachments', 'uploaded_at'] }
      const [table, order] = map[kind]
      return send(res, 200, { ok: true, items: dbx.all(db, `SELECT * FROM ${table} WHERE task_id=? ORDER BY ${order}`, taskId) })
    }
    if (method === 'POST' && kind === 'close') {
      return send(res, 200, sm.closeTask(db, taskId, {
        actor, dryRun: !apply, mode: body.mode || 'final',
        to_task_id: body.to_task_id || '', note: body.note || ''
      }))
    }
    if (method === 'POST' && ['phases', 'checks', 'deliveries', 'colleges', 'pitfalls', 'news', 'attachments', 'links'].includes(kind)) {
      const out = addChild(db, kind, taskId, body, apply, actor)
      // 新加的「汇总 / 通知」环节：顺手带出默认 6 院 / 补默认状态，免得学院矩阵是空的
      if (apply && out.ok && kind === 'phases' && out.row) {
        out.colleges_seeded = dbx.tx(db, () => seedCollegesOnPhase(app, db, taskId, out.row, actor))
      }
      return send(res, 200, out)
    }
  }

  const taskById = p.match(/^\/api\/tasks\/([^/]+)$/)
  if (taskById) {
    const id = taskById[1]
    if (method === 'GET') {
      const d = taskDetail(db, id)
      return d ? send(res, 200, { ok: true, item: d }) : send(res, 404, { ok: false, reason: '任务不存在' })
    }
    if (method === 'PATCH' || method === 'PUT') return send(res, 200, patchRow(db, 'tasks', id, body, apply, actor))
    if (method === 'DELETE') {
      if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
        preview: { delete_task: id, cascading: ['task_phases', 'check_items', 'delivery_targets',
          'task_colleges', 'task_pitfalls', 'news_posts', 'attachments', 'task_links', 'task_folders', 'file_refs', 'archive_records',
          'routine_schedules', 'routine_runs'] } })
      const hadArchive = dbx.one(db, 'SELECT count(*) c FROM archive_records WHERE task_id=?', id).c > 0
      // 删已归档任务要重算总账：优先用请求里的 sandbox_root；没给就按这条记录当初
      // 写进哪份总账来定位（否则验收脚本删自己的任务会误写真 QQ_files）
      const lastRec = hadArchive
        ? dbx.one(db, 'SELECT ledger_path FROM archive_records WHERE task_id=? ORDER BY archived_at DESC, id DESC', id)
        : null
      const ledgerSb = body.sandbox_root
        || (lastRec ? ledger.rootFromPath(app, lastRec.ledger_path) : '')
      const out = dbx.tx(db, () => {
        for (const t of ['task_phases', 'check_items', 'delivery_targets', 'task_colleges',
          'task_pitfalls', 'news_posts', 'attachments', 'task_folders', 'file_refs', 'file_ignores', 'archive_records']) {
          db.prepare(`DELETE FROM ${t} WHERE task_id=?`).run(id)
        }
        // task_links 没有 task_id 列，只有 from/to
        db.prepare('DELETE FROM task_links WHERE from_task_id=? OR to_task_id=?').run(id, id)
        // 例程域跟着任务一起清；否则验收/删除会留下孤儿日程
        db.prepare('DELETE FROM routine_schedules WHERE task_id=?').run(id)
        db.prepare('DELETE FROM routine_runs WHERE routine_task_id=? OR task_id=?').run(id, id)
        db.prepare('DELETE FROM tasks WHERE id=?').run(id)
        events.logEvent(db, { actor, action: 'delete', target_table: 'tasks', target_id: id, old_value: taskById[1] })
        return { ok: true, dry_run: false, applied: true, deleted: id,
          note: 'events 保留以便追溯；磁盘上的文件夹与文件不会被删除' }
      })
      // 删掉的若是已归档任务，总账要跟着重算（否则总账里会留着已不存在的任务）
      if (hadArchive) {
        try {
          const lg = ledger.rebuild(db, app, { dry_run: false, sandboxRoot: ledgerSb })
          out.ledger_path = lg.path
        } catch { /* 总账写失败不影响删除结果，可手动重建 */ }
      }
      return send(res, 200, out)
    }
  }

  // 通用子资源 PATCH
  const patchMatch = p.match(/^\/api\/(phases|checks|deliveries|colleges|pitfalls|news|risks|reminders|links|sop-cards)\/([^/]+)$/)
  if (patchMatch && (method === 'PATCH' || method === 'PUT')) {
    return send(res, 200, patchRow(db, patchMatch[1], patchMatch[2], body, apply, actor))
  }

  // 通用子资源删除（白名单表；默认预览；删除也写 events）
  const delMatch = p.match(/^\/api\/(phases|checks|deliveries|colleges|pitfalls|news|risks|reminders|links|sop-cards)\/([^/]+)$/)
  if (method === 'DELETE' && delMatch) {
    const real = PATCH_TABLES[delMatch[1]]
    const row = dbx.get(db, real, delMatch[2])
    if (!row) return send(res, 404, { ok: false, reason: '记录不存在' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      preview: { delete_from: real, id: row.id } })
    return send(res, 200, dbx.tx(db, () => {
      db.prepare(`DELETE FROM ${real} WHERE id=?`).run(row.id)
      events.logEvent(db, { actor, action: 'delete', target_table: real, target_id: row.id,
        old_value: row.name || row.address || row.college || row.title || '' })
      return { ok: true, dry_run: false, applied: true, deleted: row.id }
    }))
  }

  // ---- 解除任务链连接（只删关系，不删任务、不删文件） ----
  const tlM = p.match(/^\/api\/task-links\/([^/]+)$/)
  if (method === 'DELETE' && tlM) {
    const row = dbx.get(db, 'task_links', tlM[1])
    if (!row) return send(res, 404, { ok: false, reason: '任务链接不存在' })
    if (!apply) return send(res, 200, { ok: true, dry_run: true, applied: false,
      preview: { delete_link: row.id, from: row.from_task_id, to: row.to_task_id } })
    return send(res, 200, dbx.tx(db, () => {
      db.prepare('DELETE FROM task_links WHERE id=?').run(row.id)
      events.logEvent(db, { actor, action: 'delete', target_table: 'task_links',
        target_id: row.id, old_value: `${row.from_task_id} → ${row.to_task_id}` })
      return { ok: true, dry_run: false, applied: true, deleted: row.id }
    }))
  }

  // ---- M2b：工具独立页静态资源（只读白名单；run.js 等后端源码一律不对外） ----
  if (method === 'GET' && p.startsWith('/tools/')) {
    const sf = fsBrowser.staticFile(p)
    if (!sf) return send(res, 404, { ok: false, reason: '工具静态资源不存在或被拒绝' })
    const buf = fs.readFileSync(sf.abs)
    res.writeHead(200, {
      'Content-Type': sf.mime, 'Content-Length': buf.length, 'Cache-Control': 'no-store'
    })
    return res.end(buf)
  }

  // ---- 静态界面 ----
  if (method === 'GET' && (p === '/' || p === '/index.html')) {
    const f = path.join(UI_DIR, 'index.html')
    const buf = fs.readFileSync(f)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' })
    return res.end(buf)
  }
  if (method === 'GET' && /^\/(app\.js|style\.css)$/.test(p)) {
    const f = path.join(UI_DIR, path.basename(p))
    const buf = fs.readFileSync(f)
    res.writeHead(200, {
      'Content-Type': p.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8',
      'Content-Length': buf.length, 'Cache-Control': 'no-store'
    })
    return res.end(buf)
  }

  return send(res, 404, { ok: false, reason: `未找到路由 ${method} ${p}` })
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

if (process.argv.includes('--check')) {
  const out = selfCheck()
  console.log(JSON.stringify(out, null, 2))
  process.exit(out.ok ? 0 : 1)
}

const db = dbx.openDb(app)
const initInfo = init(db)
if (!process.argv.includes('--check')) {
  const n = ensureAllRoutineSchedules(db)
  if (n.added || n.cleaned) console.log(`[workbench] routine schedules backfilled=${n.added} cleaned=${n.cleaned}（历史例程默认暂停）`)
}
console.log(`[workbench] v${app.version} schema ok, seeded=${JSON.stringify(initInfo.seeded)}, migrations=${initInfo.migrations.length}`)

const server = http.createServer((req, res) => {
  handle(req, res, db).catch(e => {
    console.error('[workbench] error:', e.stack || e.message)
    if (!res.headersSent) send(res, 500, { ok: false, error: e.message })
  })
})
let routineTimer = null

const listenHost = app.lan ? '0.0.0.0' : app.host
server.listen(app.port, listenHost, () => {
  console.log(`[workbench] http://${app.host}:${app.port}/`)
  if (app.lan) {
    const lan = Object.values(require('node:os').networkInterfaces()).flat()
      .filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n.address)
    if (lan.length) {
      console.log(`[workbench] 局域网（手机/平板同 WiFi 可直接打开）:`)
      for (const ip of lan) console.log(`[workbench]   http://${ip}:${app.port}/`)
    }
    console.log('[workbench] 关闭局域网访问：config/app.json 里把 lan 改成 false 并重启')
  }
  if (!process.argv.includes('--check') && !process.env.WORKBENCH_DISABLE_SCHEDULER) {
    let busy = false
    const tick = async () => {
      if (busy) return
      busy = true
      try {
        const r = await routineTick(new Date())
        if (r.ran || r.failed) console.log(`[routine] ran=${r.ran} failed=${r.failed} skipped=${r.skipped}`)
      } catch (e) { console.error('[routine] tick failed:', e.message) }
      finally { busy = false }
    }
    setTimeout(tick, 1500).unref()
    routineTimer = setInterval(tick, 30000)
    routineTimer.unref()
  }
})

function shutdown() {
  if (routineTimer) clearInterval(routineTimer)
  server.close(() => { try { db.close() } catch { /* ignore */ } process.exit(0) })
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
