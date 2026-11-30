#!/usr/bin/env node
'use strict'
/**
 * ledger.js — 任务总账（统一归档台账）
 *
 * 设计目标（M5c）：
 *   · 不是每个任务都有过程文件。归档 = 「过程文件归档（可选）」+「任务记录进总账（必须）」。
 *   · 总账是**一个** Markdown 文件（默认 `QQ_files/研究生处/任务归档/任务总账.md`），
 *     一个任务一条记录：背景字段 + 实施经过（事件时间线）+ 环节/报送口 + 过程文件地址 + 任务链。
 *   · 只查这一份就知道过去做过什么；给以后接手的 AI 直接读。
 *
 * 纪律：
 *   · 只读数据库，写盘只写总账这一个文件；不动任何原文件、不移动不删除。
 *   · 整份重建（幂等）：每次归档 / 删除任务 / 手动重建都按数据库现状重算，避免追加式错位。
 *   · sandbox_root 生效（验收不写真实 QQ_files）。
 *   · 文件头写明「自动生成，勿手改」，并给出机器读取约定（entry 起止标记 + 固定键名）。
 */

const fs = require('node:fs')
const path = require('node:path')
const dbx = require('./db')
const events = require('./events')
const folders = require('./folders')
const chain = require('./chain')

const LEDGER_VERSION = 'v1'

function ledgerPath(app, opts = {}) {
  const r = folders.roots(app, opts)
  const name = String(r.cfg.ledgerFile || '任务总账.md')
  const full = path.join(r.archive, name)
  return { abs: full, rel: folders.toRel(app, full), name, dir: r.archive }
}

const dt = s => (s ? String(s).slice(0, 19).replace('T', ' ') : '—')
const cell = s => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
const yes = v => (Number(v) ? '是' : '否')

/** 一个任务一条记录：取最近一次归档记录；同一任务多次归档只留最新一条并标注次数 */
function collect(db, app, opts = {}) {
  const norm = s => String(s == null ? '' : s).split('\\').join('/')
  // 只收「写进同一份总账」的记录：沙箱归档的记录不许混进真实总账，反之亦然（M5d 修）
  const target = app ? norm(ledgerPath(app, opts).rel) : ''
  const all = dbx.all(db, 'SELECT * FROM archive_records ORDER BY archived_at DESC, id DESC')
  const recs = target ? all.filter(r => norm(r.ledger_path) === target) : all
  const byTask = new Map()
  for (const r of recs) {
    if (!byTask.has(r.task_id)) byTask.set(r.task_id, { rec: r, times: 0 })
    byTask.get(r.task_id).times++
  }
  const out = []
  for (const [taskId, info] of byTask) {
    const task = dbx.get(db, 'tasks', taskId)
    if (!task) continue // 任务已删除：总账不再保留（删除是显式动作）
    const rec = info.rec
    const files = dbx.all(db,
      'SELECT * FROM file_refs WHERE task_id=? ORDER BY registered_at', taskId)
    let manifestFiles = []
    if (rec.manifest_path) {
      try {
        const mf = folders.fromRel(app, rec.manifest_path)
        manifestFiles = JSON.parse(fs.readFileSync(mf, 'utf8')).files || []
      } catch { /* manifest 缺失时退回当前 file_refs 路径 */ }
    }
    const archivedFiles = files.filter(f => Number(f.selected_for_archive) === 1 && f.version_tag !== 'superseded')
      .map(f => {
        const base = String(f.file_path || '').split(/[\\/]/).pop()
        const m = manifestFiles.find(x => String(x.name) === String(f.original_name) && String(x.sha256) === String(f.file_sha256)) ||
          manifestFiles.find(x => String(x.dest) === base)
        return m && m.source_path ? { ...f, _ledger_source: m.source_path } : f
      })
    const phases = dbx.all(db, 'SELECT * FROM task_phases WHERE task_id=? ORDER BY sort_order', taskId)
    const deliveries = dbx.all(db, 'SELECT * FROM delivery_targets WHERE task_id=? ORDER BY created_at', taskId)
    const colleges = dbx.all(db, 'SELECT * FROM task_colleges WHERE task_id=? AND selected=1 ORDER BY college', taskId)
    const checks = dbx.all(db, 'SELECT * FROM check_items WHERE task_id=? ORDER BY created_at', taskId)
    const evs = dbx.all(db, 'SELECT * FROM events WHERE target_id=? ORDER BY at, id', taskId)
    let ch = { nodes: [], edges: [], length: 0 }
    try { ch = chain.chainOf(db, taskId) } catch { /* 线索失败不影响总账 */ }
    out.push({
      task, rec, times: info.times, files, archivedFiles, phases, deliveries,
      colleges, checks, events: evs, chain: ch
    })
  }
  return out
}

function statsOf(list) {
  const withFiles = list.filter(e => e.archivedFiles.length > 0).length
  return {
    entries: list.length,
    with_files: withFiles,
    without_files: list.length - withFiles,
    files: list.reduce((n, e) => n + e.archivedFiles.length, 0)
  }
}

/** 归档目录里「不是工作台建的」历史文件夹（没有 归档清单.json）：只列目录，不当成任务记录 */
function legacyDirs(app, opts = {}) {
  const r = folders.roots(app, opts)
  const ledgerName = String(r.cfg.ledgerFile || '任务总账.md')
  if (!fs.existsSync(r.archive)) return []
  const out = []
  for (const d of fs.readdirSync(r.archive, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const p = path.join(r.archive, d.name)
    if (fs.existsSync(path.join(p, '归档清单.json'))) continue // 工作台建的，已在记录区
    let files = 0
    let bytes = 0
    const walk = dir => {
      for (const x of fs.readdirSync(dir, { withFileTypes: true })) {
        if (x.isDirectory()) walk(path.join(dir, x.name))
        else { files++; try { bytes += fs.statSync(path.join(dir, x.name)).size } catch { /* ignore */ } }
      }
    }
    try { walk(p) } catch { /* ignore */ }
    let mtime = ''
    try { mtime = fs.statSync(p).mtime.toISOString().slice(0, 10) } catch { /* ignore */ }
    out.push({ name: d.name, files, bytes, mtime })
  }
  return out.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime) || '') || a.name.localeCompare(b.name))
}

function render(db, app, opts = {}) {
  const list = collect(db, app, opts)
  const st = statsOf(list)
  const legacy = legacyDirs(app, opts)
  const pendingClose = dbx.all(db,
    "SELECT * FROM tasks WHERE status='done' AND archived_at='' AND is_routine=0 ORDER BY closed_at DESC")
  const L = []

  L.push('# 工作任务总账')
  L.push('')
  L.push(`<!-- 总账:${LEDGER_VERSION} -->`)
  L.push('')
  L.push(`> 本文件由本地工作台 **自动生成**（每次归档 / 删除任务 / 手动重建都会整份重算），**请勿手工编辑**。`)
  L.push('> 用途：一个任务一条记录，记录它的来龙去脉、实施经过和过程文件位置；只要查这一份，就知道过去做过什么。')
  L.push('> 记录起止标记仅供程序识别：每条记录第一行是隐藏的任务开始标记（含任务编号），最后一行是结束标记。')
  L.push('')
  L.push(`- \`生成时间\`: ${dt(dbx.now())}`)
  L.push(`- \`总账版本\`: ${LEDGER_VERSION}`)
  L.push(`- \`记录数\`: ${st.entries}（有过程文件 ${st.with_files} / 无过程文件 ${st.without_files}）`)
  L.push(`- \`归档文件数\`: ${st.files}`)
  L.push(`- \`已结项未归档\`: ${pendingClose.length}`)
  L.push(`- \`历史目录\`: ${legacy.length}（归档目录里的旧文件夹，只列目录、不算任务记录）`)
  L.push('')
  L.push('字段说明：任务编号｜标题｜状态｜类型（流程任务 / 例程任务 / 即时任务）｜负责人｜创建时间｜结项时间｜结项出口（直接结项 / 延伸到其他任务）｜截止时间｜截止原话｜归档时间｜归档目录（无过程文件时为空）｜过程文件数｜备注。')
  L.push('')

  L.push('## 索引（按归档时间，最新在前）')
  L.push('')
  if (!list.length) {
    L.push('（还没有归档记录）')
  } else {
    L.push('| 序号 | 归档时间 | 任务 | 类型 | 过程文件 | 归档目录 | 任务编号 |')
    L.push('|---|---|---|---|---|---|---|')
    list.forEach((e, i) => {
      const t = e.task
      const dir = e.rec.archive_path || '（无过程文件）'
      L.push(`| ${i + 1} | ${dt(e.rec.archived_at)} | ${cell(t.title)} | ${cell(kindName(t))} | ${e.archivedFiles.length} | ${cell(dir)} | \`${t.id}\` |`)
    })
  }
  L.push('')

  if (pendingClose.length) {
    L.push('## 已结项、尚未归档')
    L.push('')
    L.push('> 这些任务已经结项，但还没进归档流程。补归档后会出现在下面的记录区。')
    L.push('')
    for (const t of pendingClose) {
      L.push(`- \`${t.id}\` ${t.title}（结项 ${dt(t.closed_at)}｜过程文件 ${dbx.one(db, 'SELECT count(*) c FROM file_refs WHERE task_id=?', t.id).c} 条登记）`)
    }
    L.push('')
  }

  L.push('## 记录')
  L.push('')
  if (!list.length) {
    L.push('（还没有归档记录。任务完成后再走一次「最终归档」就会写到这里。）')
    L.push('')
  }

  list.forEach((e, i) => {
    const t = e.task, r = e.rec
    const n = i + 1
    L.push(`### ${n}. ${t.title}`)
    L.push('')
    L.push(`<!-- 记录开始 任务编号=${t.id} -->`)
    L.push('')
    L.push(`- \`任务编号\`: ${t.id}`)
    L.push(`- \`标题\`: ${t.title}`)
    L.push(`- \`状态\`: ${statusName(t.status)}`)
    L.push(`- \`类型\`: ${kindName(t)}`)
    L.push(`- \`负责人\`: ${t.owner || '未填'}`)
    L.push(`- \`创建时间\`: ${dt(t.created_at)}`)
    L.push(`- \`结项时间\`: ${dt(t.closed_at)}`)
    L.push(`- \`结项出口\`: ${closeModeName(t.close_mode)}`)
    L.push(`- \`截止时间\`: ${t.due_at || '未解析出具体时间'}`)
    L.push(`- \`截止原话\`: ${t.due_text || t.due_at || '未填'}`)
    L.push(`- \`归档时间\`: ${dt(r.archived_at)}`)
    L.push(`- \`归档目录\`: ${r.archive_path || '（无过程文件，未建目录）'}`)
    L.push(`- \`过程文件数\`: ${e.archivedFiles.length}`)
    if (Number(r.skipped_duplicates)) L.push(`- \`跳过重复\`: ${r.skipped_duplicates}`)
    if (e.times > 1) L.push(`- \`归档次数\`: ${e.times}（本记录为最近一次）`)
    if (t.folder_path) L.push(`- \`任务文件夹\`: ${t.folder_path}`)
    if (t.note) L.push(`- \`备注\`: ${cell(t.note)}`)
    if (r.note) L.push(`- \`归档说明\`: ${cell(r.note)}`)
    L.push('')

    L.push('#### 经过（按时间顺序）')
    L.push('')
    if (!e.events.length) L.push('（无事件记录）')
    else {
      const basics = []
      basics.push(`${dt(t.created_at)} · 创建任务${t.source && t.source !== 'manual' ? '（来源 ' + (t.source === 'collector' ? '收集器' : '工作台') + '）' : ''}`)
      if (e.phases.length) basics.push('环节：' + e.phases.map(p => `${p.name}(${phaseState(p.state)})`).join(' → '))
      if (e.deliveries.length) {
        basics.push('报送口：' + e.deliveries.map(d =>
          `${d.address_label || d.channel} ${d.address || '(未填)'}（${deliveryState(d.state)}）`).join('；'))
      }
      if (e.colleges.length) {
        basics.push('学院：' + e.colleges.map(c =>
          `${c.college}（电子 ${statusName(c.electronic_status)} / 纸质 ${statusName(c.paper_status)}）`).join('；'))
      }
      if (e.checks.length) {
        const done = e.checks.filter(c => c.state === 'passed' || c.state === 'waived').length
        basics.push(`检查项：${done}/${e.checks.length} 已通过`)
      }
      basics.forEach(x => L.push(`- ${x}`))
      L.push('')
      L.push('操作痕迹：')
      L.push('')
      for (const ev of e.events) {
        const f = ev.field ? ` · ${fieldName(ev.field)}` : ''
        const v = ev.new_value ? ` → ${valueText(ev.field, ev.new_value).slice(0, 120)}` : ''
        const o = ev.old_value && ev.action !== 'create' ? `（原 ${valueText(ev.field, ev.old_value).slice(0, 60)}）` : ''
        L.push(`- ${dt(ev.at)} · ${actorName(ev.actor)} · ${actionName(ev.action)} · ${tableName(ev.target_table)}${f}${v}${o}`)
      }
    }
    L.push('')

    L.push('#### 过程文件')
    L.push('')
    if (!e.archivedFiles.length) {
      L.push('无过程文件（本任务只是把事情做完，没有产生需要留档的文件；记录已进总账）。')
      if (e.files.length) L.push('')
      if (e.files.length) {
        L.push(`> 另有 ${e.files.length} 条文件登记未勾选归档（视为草稿 / 中间版本），需要时在任务详情里勾选后重新归档。`)
      }
    } else {
      L.push('| 文件名 | 版本 | 来源 | 学院 | 原始路径 | 归档位置 | 内容哈希 |')
      L.push('|---|---|---|---|---|---|---|')
      for (const f of e.archivedFiles) {
        const at = r.archive_path
          ? `${r.archive_path}/${f.original_name}`
          : '（未复制）'
        const src = String(f._ledger_source || f.file_path || '').replace(/\\/g, '/')
        L.push(`| ${cell(f.original_name)} | ${cell(versionName(f.version_tag))} | ${cell(sourceName(f.source))} | ${cell(f.college || '—')} | ${cell(src)} | ${cell(at.replace(/\\/g, '/'))} | \`${String(f.file_sha256 || '').slice(0, 16)}\` |`)
      }
    }
    L.push('')

    L.push('#### 任务链')
    L.push('')
    if ((e.chain.nodes || []).length <= 1) L.push('单条任务，没有前后延伸。')
    else {
      for (const nd of e.chain.nodes) {
        const indent = '  '.repeat(nd.depth || 0) + ((nd.depth || 0) ? '└─ ' : '')
        L.push(`${indent}${nd.task.title}（\`${nd.task.id}\`，${statusName(nd.task.status)}）`)
      }
    }
    L.push('')
    L.push('<!-- 记录结束 -->')
    L.push('')
  })

  if (legacy.length) {
    L.push('## 历史归档目录（早于本总账，未入库）')
    L.push('')
    L.push('> 归档目录里已经存在、但工作台没有对应任务记录的文件夹（多为手工整理的历史归档）。')
    L.push('> 只列目录与体量，**不作为任务记录**；要看内容按目录名去翻。')
    L.push('')
    L.push('| 目录 | 文件数 | 体积 | 最后更新 |')
    L.push('|---|---|---|---|')
    for (const x of legacy) {
      L.push(`| ${cell(x.name)} | ${x.files} | ${(x.bytes / 1048576).toFixed(1)} MB | ${x.mtime} |`)
    }
    L.push('')
  }

  L.push('---')
  L.push('')
  L.push('## 归档规则（给以后接手的人）')
  L.push('')
  L.push('- 归档 = 过程文件归档（可选）+ 任务记录进本总账（必须）。没有过程文件的任务也能归档，它只在本总账留痕。')
  L.push('- 过程文件只复制、不移动、不删除原文件；同一内容按文件指纹只留一份；归档目录在 `QQ_files/研究生处/任务归档/`；票据统一在任务文件夹的 `票据/` 子目录。')
  L.push('- 例程任务（长期任务：党建 / 工会 / 师德师风）不做最终归档，长期留在 `QQ_files/研究生处/长期任务/`。')
  L.push('- 需要更细的机器可读清单时看归档目录里的 `归档清单.json`（逐文件指纹、来源、结果）。')
  L.push('')
  return L.join('\n')
}

function phaseState(s) {
  return { pending: '待办', doing: '进行中', done: '已完成', skipped: '跳过' }[s] || '未知'
}
function deliveryState(s) {
  return { pending: '未核销', cleared: '已核销', waived: '已豁免', sent: '已发送' }[s] || '未知'
}
function kindName(t) {
  const k = t.task_kind || (t.is_routine ? 'routine' : 'flow')
  return { flow: '流程任务', routine: '例程任务', blank: '即时任务' }[k] || '任务'
}
function statusName(s) {
  return { draft: '草稿', planned: '已计划', doing: '进行中', blocked: '受阻', reviewing: '待复核',
    done: '已完成', cancelled: '已取消', pending: '待办', unknown: '未标记', submitted: '已提交' }[s] || '未标记'
}
function closeModeName(s) {
  return { final: '直接结项', derive: '延伸到其他任务' }[s] || '未记录'
}
function actorName(s) {
  return { user: '用户', ai: '工作台', system: '系统', collector: '收集器' }[s] || '系统'
}
function actionName(s) {
  return {
    create: '创建', delete: '删除', update: '更新', close: '结项', derive: '延伸任务',
    'bind-folder': '绑定文件夹', 'ensure-folder': '创建文件夹', 'college-subfolders': '复制学院副本',
    archive: '最终归档', 'register-file': '登记文件', 'register-receipt': '登记票据',
    'scan-register': '扫描登记', 'intake-task-files': '收进任务', 'clear-intake-trash': '清空待清理',
    'rebuild-ledger': '重建总账', 'export-clue': '导出线索', 'sync-collector': '同步收集器',
    'sync-collector-summary': '同步收集器汇总', 'tool-run': '运行工具', 'tool-preview': '预览工具',
    'tool-failed': '工具失败', import: '导入', 'import.apply': '应用导入', 'import.rollback': '回滚导入',
    'import.reset': '重置导入', 'import.pending': '导入待确认', 'reparse-due': '补解析截止',
    'routine-run': '运行例程', 'routine-catchup': '例程补跑', 'routine-schedule-create': '创建例程日程',
    'routine-schedule-update': '更新例程日程', 'dorm.fill': '填写宿舍', 'dorm.walking': '登记走读',
    'candidate.decide': '处理候选', 'candidate.revert-no-target': '退回无目标候选',
    'conflict.decide': '裁决冲突', 'review.field-ignore': '忽略字段差异', 'review.dup-ignore': '忽略疑似重复',
    'review.purge': '清理核对项', 'review.restore': '恢复核对项', 'calibrate-insurance': '校准医保',
    'calibrate-status': '校准状态', 'calibrate-merge': '校准合并', 'calibrate-major': '校准专业',
    'calibrate-enroll-date': '校准入学日期', 'calibrate-contacts': '校准联系方式',
    'calibrate-teacher-status': '校准教师状态', 'calibrate-retype': '校准类型',
    'calibrate-retire-fields': '下线字段', 'calibrate-drop': '删除字段值',
    'stage': '暂存', 'stage-confirm': '确认暂存', 'stage-discard': '丢弃暂存', 'stage-inbox': '收件暂存',
    'batch-mark': '批量标记', 'union.role': '设置工会角色', 'entity.split': '拆分人员',
    'entity.patch': '修改人员', 'mirror.delete': '删除镜像', 'mirror.reconcile': '核对镜像',
    'view.create': '创建视图', 'view.delete': '删除视图', 'statcard.create': '创建统计卡',
    'statcard.delete': '删除统计卡', 'field-def.create': '创建字段', 'field-def.delete': '删除字段',
    'field_def.delete': '删除字段', 'sopcard.create': '创建备忘卡', 'link-collector': '关联收集器',
    'sync-candidates': '同步候选', 'migrate-task-status-dict': '迁移任务状态字典',
    'migrate-task-status': '迁移任务状态', 'migrate-phase-dict': '迁移环节字典',
  }[s] || '其他操作'
}
function tableName(s) {
  return {
    tasks: '任务', task_phases: '任务环节', task_colleges: '学院矩阵', task_folders: '任务文件夹',
    task_links: '任务链', file_refs: '文件登记', archive_records: '归档记录', delivery_targets: '报送口',
    check_items: '检查项', task_pitfalls: '踩坑提醒', news_posts: '通讯稿件', tool_runs: '工具运行',
    routine_schedules: '例程日程', routine_runs: '例程运行', entities: '人员', entity_candidates: '人员候选',
    import_queue: '导入队列', import_batches: '导入批次', views: '查询视图', stat_cards: '统计卡',
    field_defs: '字段定义', field_sources: '字段来源', review_ignores: '核对忽略', sop_cards: '备忘卡',
    sop_card_files: '备忘附件', library_items: '资料条目', library_files: '资料文件',
    risk_library: '风险库', dicts: '字典', links: '外部链接', reminders: '提醒',
  }[s] || '其他对象'
}
function fieldName(s) {
  return {
    status: '状态', title: '标题', state: '状态', closed_at: '结项时间', close_mode: '结项出口',
    selected: '是否参与', selected_for_archive: '是否归档', version_tag: '版本', due_at: '截止时间',
    due_text: '截止原话', note: '备注', electronic_status: '电子版状态', paper_status: '纸质版状态',
    paper_marked_at: '纸质标记时间', paper_marked_by: '纸质标记人', notify_status: '通知状态',
    folder_path: '文件夹路径', chain_id: '任务链编号', chain_seq: '任务链序号',
    collector_task_id: '收集器任务编号', sort_order: '排序', phase_code: '环节代码',
    archive_path: '归档目录', score: '分数', rank: '排名', type: '类型', content: '内容',
  }[s] || '其他字段'
}
function versionName(s) {
  return { draft: '草稿', review: '待审', final: '最终版', superseded: '已被替代' }[s] || '草稿'
}
function sourceName(s) {
  return { qq: 'QQ文件', scan: '扫描', manual: '手动登记', tool: '工具产出', collector: '收集器',
    download: 'QQ下载', picture: '本地图片' }[s] || '手动登记'
}
function valueText(field, value) {
  const v = String(value == null ? '' : value)
  if (field === 'status') return statusName(v)
  if (field === 'close_mode') return closeModeName(v)
  if (field === 'version_tag') return versionName(v)
  if (field === 'selected' || field === 'selected_for_archive' || field === 'pinned') return Number(v) ? '是' : '否'
  if (field === 'state') return phaseState(v)
  if (field === 'electronic_status' || field === 'paper_status' || field === 'notify_status') return statusName(v)
  return v
}

/**
 * 从一条归档记录里的 ledger_path 反推「总账所在的根」。
 *
 * 用途：删除一条已归档任务时必须重算总账，但删任务请求未必带 sandbox_root
 * （例如验收脚本删自己的任务）。若此时按真实根重算，就会**写真实 QQ_files**，
 * 而那条记录其实是在沙箱里归档的。故以记录自身的 ledger_path 定位同一份总账。
 *
 * 返回 sandboxRoot（相对 projectRoot 的前缀，'' 表示真实根）。
 */
function rootFromPath(app, rel) {
  const name = String(folders.filesConfig(app).ledgerFile || '任务总账.md')
  const archRel = String(folders.filesConfig(app).archiveRoot || 'QQ_files/研究生处/任务归档')
    .replace(/^QQ_files(?=[\\/]|$)/, '').replace(/^[\\/]/, '').split(/[\\/]/).join('/')
  const suffix = `/${archRel}/${name}`
  const s = String(rel || '').split('\\').join('/')
  if (!s.endsWith(suffix)) return ''
  const prefix = s.slice(0, s.length - suffix.length)
  if (prefix === '' || prefix === 'QQ_files') return ''
  return path.resolve(app.projectRoot, prefix)
}

/**
 * 整份重建总账。dry_run 默认 true：只算文本、不写盘。
 * opts: { sandboxRoot, dry_run, actor }
 */
function rebuild(db, app, opts = {}) {
  const p = ledgerPath(app, opts)
  const text = render(db, app, opts)
  if (opts.dry_run !== false) {
    return { ok: true, dry_run: true, applied: false, path: p.rel, abs: p.abs,
      bytes: Buffer.byteLength(text, 'utf8'), entries: collect(db, app, opts).length,
      preview: text.slice(0, 800) }
  }
  fs.mkdirSync(path.dirname(p.abs), { recursive: true })
  fs.writeFileSync(p.abs, text, 'utf8')
  return { ok: true, dry_run: false, applied: true, path: p.rel, abs: p.abs,
    bytes: Buffer.byteLength(text, 'utf8'), entries: collect(db, app, opts).length }
}

module.exports = { ledgerPath, rootFromPath, collect, statsOf, render, rebuild }
