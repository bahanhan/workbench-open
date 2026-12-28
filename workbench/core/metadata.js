#!/usr/bin/env node
'use strict'
/**
 * metadata.js — 字段注册表 / 字典 / 链接 / SOP 模板
 * 核心原则：凡是会变的东西都是数据。新增字段、环节、字典值 = 加一行记录，不改代码。
 */

const fs = require('node:fs')
const path = require('node:path')
const dbx = require('./db')
const toolRunner = require('./tool-runner')

const DICT_SEED = {
  // M5e：任务状态只留三个（进行中 / 已完成 / 已取消）；新建默认「进行中」。
  //   draft / planned / blocked / reviewing 是历史值，启动时一次性归到 doing（见 server init）。
  task_status: [['doing', '进行中'], ['done', '已完成'], ['cancelled', '已取消']],
  phase_state: [['pending', '待办'], ['doing', '进行中'], ['done', '已完成']],
  check_type: [['manual', '人工勾选'], ['auto', '自动判定'], ['lookup', '主数据比对']],
  check_state: [['pending', '待检查'], ['passed', '通过'], ['failed', '未通过'], ['waived', '豁免']],
  delivery_channel: [['email', '邮箱'], ['system', '系统上传'], ['paper', '纸质送达'], ['qq', 'QQ'], ['other', '其他']],
  delivery_state: [['pending', '待核销'], ['sent', '已发送'], ['cleared', '已核销'], ['waived', '豁免']],
  college_mode: [['electronic', '只要电子'], ['paper', '要纸质'], ['both', '两者都要'], ['none', '不参与']],
  // M5e：矩阵每格只有三个可点状态（不同来源的历史值都归到这三类显示）
  //   电子表 / 纸质表：unknown 未交・done 已交・na 无需提交
  //   通知：unknown 未通知・done 已通知・na 无需通知
  electronic_status: [['unknown', '未交'], ['pending', '未交'], ['submitted', '已交'], ['done', '已交']],
  paper_status: [['unknown', '未交'], ['pending', '未交'], ['done', '已交']],
  notify_status: [['unknown', '未通知'], ['done', '已通知']],
  // 用户口径是「在学 / 休学 / 未报到 / 退学」——按用户原话，不写「在读」
  student_status: [['in_school', '在学'], ['leave', '休学'], ['not_reported', '未报到'], ['graduated', '毕业'], ['withdrawn', '退学']],
  // M4c：教师不适用「在读」，改为在职 / 离职 / 退休（旧数据 in_school 由校准步骤迁到 active）
  teacher_status: [['active', '在职'], ['left', '离职'], ['retired', '退休'], ['unknown', '未知']],
  yes_no_unknown: [['yes', '是'], ['no', '否'], ['unknown', '未知']],
  grade_band: [['25', '25级'], ['26', '26级']],
  sensitivity: [['public', '公开'], ['internal', '内部'], ['secret', '敏感']],
  match_state: [['confirmed', '已确认'], ['pending', '待匹配']],
  entity_type: [['student', '学生'], ['teacher', '教师'], ['joint', '联合培养'], ['account', '账号']],
  task_source: [['manual', '手工'], ['qq', 'QQ消息'], ['import', '导入'], ['tool', '工具产出']],
  attachment_kind: [['sample', '表样'], ['notice', '通知'], ['stamped', '盖章件'], ['signed', '签字件'], ['receipt', '发送凭证'], ['scan', '扫描件'], ['other', '其他']],
  link_type: [['derived', '延伸'], ['derive', '结项延伸'], ['followup', '后续'], ['blocked_by', '依赖']],
  reminder_state: [['unread', '未读'], ['read', '已读'], ['dismissed', '已忽略']],
  due_precision: [['exact', '精确日期'], ['approx', '模糊（已推算）'], ['calendar', '按校历推算'], ['none', '未定']],
  routine_kind: [['daily', '按天'], ['weekly', '按周'], ['monthly', '按月'], ['semester', '按学期'], ['year', '按学年'], ['custom', '自定义'], ['manual', '手动（不自动运行）']],
  folder_role: [['main', '任务主文件夹'], ['college', '学院子文件夹'], ['aggregate', '汇总结果'], ['archive', '最终归档'], ['routine', '长期/例程']],
  file_source: [['qq', 'QQ 落盘'], ['manual', '手动放入'], ['collector', '收集器汇总'], ['tool', '工具台产出'], ['scan', '扫描登记'], ['import', '导入']],
  file_version: [['draft', '过程稿'], ['final', '最终确认版'], ['superseded', '被替代']],
  archive_policy: [['final', '最终归档'], ['none', '不归档（例程）']],
  close_mode: [['final', '直接结项'], ['derive', '延伸到其他任务']],
  phase_code: [['design', '表文设计'], ['notify', '通知下发'], ['collect_e', '电子表汇总'], ['collect_p', '纸质表汇总'], ['collect', '汇总 / 材料收集（历史）'], ['deliver', '材料报送']],
  folder_mode: [['bind_existing', '优先绑定已有'], ['create', '新建'], ['none', '不关联文件夹']],
  // M1c：新建任务三大类 + AI 暂存队列状态
  task_kind: [['flow', '流程任务'], ['routine', '例程任务'], ['blank', '空白任务']],
  import_queue_status: [['pending', '待确认'], ['confirmed', '已建任务'], ['discarded', '已丢弃']],
  // M3：主数据域字典（全部是数据行，新增枚举不改代码）
  insurance_status: [['yes', '已参保'], ['no', '未办/弃保'], ['waived', '弃保'], ['unknown', '未知']],
  student_category: [['graduate', '研究生'], ['joint', '联合培养'], ['undergraduate', '本科'], ['other', '其他']],
  contact_kind: [['phone', '手机'], ['landline', '座机'], ['qq', 'QQ'], ['email', '邮箱'], ['wechat', '微信'], ['office', '办公'], ['other', '其他']],
  candidate_type: [['email', '邮箱'], ['account', '账号'], ['name', '姓名'], ['phone', '电话'], ['url', '网址']],
  candidate_state: [['pending', '待确认'], ['accepted', '已转正'], ['rejected', '已忽略'], ['merged', '已合并']],
  import_state: [['preview', '仅预览'], ['applied', '已应用'], ['rolled_back', '已回滚']],
  import_decision: [['keep', '保留现有'], ['new', '采用新值'], ['merge', '合并'], ['ignore', '忽略']],
  view_kind: [['filter', '筛选查询'], ['pivot', '分组统计']]
}

// 五环节：电子表与纸质表各自独立；collect 只作为历史兼容，不再出现在新任务里。
// 环节池的真正数据源是 config/phase-catalog.json；这里只作为模板内嵌的快照备份。
const DEFAULT_PHASES = [
  { code: 'design', name: '表文设计', sort_order: 10 },
  { code: 'notify', name: '通知下发', sort_order: 20 },
  { code: 'collect_e', name: '电子表汇总', sort_order: 30 },
  { code: 'collect_p', name: '纸质表汇总', sort_order: 35 },
  { code: 'deliver', name: '材料报送', sort_order: 40 }
]

const DEFAULT_CHECKS = [
  { phase_code: 'design', name: '核对领导/联系人姓名（与教师主数据比对）', check_type: 'lookup', required: 1 },
  { phase_code: 'notify', name: '通知内所有报送口、截止时间、材料清单已列全', check_type: 'manual', required: 1 },
  { phase_code: 'collect_e', name: '各学院电子表已交齐', check_type: 'auto', required: 1 },
  { phase_code: 'collect_p', name: '各学院纸质表已交齐', check_type: 'auto', required: 1 },
  { phase_code: 'deliver', name: '每个报送口已逐项核销（材料/命名/发送凭证）', check_type: 'auto', required: 1 }
]

function cfg(app, name) {
  return JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'workbench', 'config', name), 'utf8'))
}

function seedDicts(db) {
  let n = 0
  for (const [kind, list] of Object.entries(DICT_SEED)) {
    list.forEach(([code, label], i) => {
      // 种子即真源：已存在的字典项也要把 label / sort_order 刷成种子里的值
      // （M4d 踩过：只 INSERT OR IGNORE 时，把「在读」改成「在学」不生效）
      const r = db.prepare(`INSERT INTO dicts (id,kind,code,label,sort_order,enabled) VALUES (?,?,?,?,?,1)
        ON CONFLICT(kind,code) DO UPDATE SET label=excluded.label, sort_order=excluded.sort_order
        WHERE dicts.label <> excluded.label OR dicts.sort_order <> excluded.sort_order`)
        .run(`dict-${kind}-${code}`, kind, code, label, (i + 1) * 10)
      n += r.changes
    })
  }
  // M6：二元状态上线，历史字典里的 na（无需）不再对外提供；保留行但停用
  n += db.prepare(`UPDATE dicts SET enabled=0 WHERE code='na'
    AND kind IN ('electronic_status','paper_status','notify_status')`).run().changes
  return n
}

function seedFieldDefs(db, app) {
  const defs = cfg(app, 'field_defs.seed.json')
  let n = 0
  for (const d of defs) {
    const at = dbx.now()
    const r = db.prepare(`INSERT OR IGNORE INTO field_defs
      (id,entity_type,code,label,value_type,enum_dict,required,"unique",sensitivity,filterable,groupable,sort_order,source_hint,enabled,show_by_default,multi_value,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      `fd-${d.entity_type}-${d.code}`, d.entity_type, d.code, d.label,
      d.value_type || 'text', d.enum_dict || '', d.required || 0, d.unique || 0,
      d.sensitivity || 'internal', d.filterable ?? 1, d.groupable ?? 1,
      d.sort_order || 0, d.source_hint || '', d.enabled ?? 1, d.show_by_default || 0,
      d.multi_value || 0, at, at
    )
    n += r.changes
    // 种子是字段定义的唯一真源：已存在的行也按种子回填
    // （M4c 起包含 enabled / filterable / groupable —— 字段「彻底下线」只需种子标 enabled:0）
    if (!r.changes) {
      db.prepare(`UPDATE field_defs SET show_by_default=?, multi_value=?,
          enabled=?, filterable=?, groupable=?, label=?, enum_dict=?, sort_order=?
        WHERE entity_type=? AND code=?`)
        .run(d.show_by_default || 0, d.multi_value || 0, d.enabled ?? 1,
          d.filterable ?? 1, d.groupable ?? 1, d.label, d.enum_dict || '', d.sort_order || 0,
          d.entity_type, d.code)
    }
  }
  return n
}

function seedLinks(db, app) {
  const { links } = cfg(app, 'links.json')
  let n = 0
  for (const l of links) {
    const r = db.prepare(`INSERT OR IGNORE INTO links
      (id,name,url,grp,health_check_url,health_method,sort_order,note)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      l.id, l.name, l.url, l.group || '外部系统', l.health_check_url || l.url,
      l.health_method || 'GET', l.order || 0, l.note || ''
    )
    n += r.changes
  }
  return n
}

// 模板＝数据行，多样化选择靠加记录，不改代码。default_phase_codes 是「加法」的起始勾选集。
const TEMPLATE_SEED = [
  { code: 'general', name: '电子 + 纸质汇总 + 报送（默认）', phases: ['collect_e', 'collect_p', 'deliver'], is_routine: 0, routine_kind: '',
    note: '最常用；只收电子表就取消纸质汇总，只收纸质表就取消电子汇总' },
  { code: 'notify-report', name: '下发 + 电子 + 纸质 + 报送', phases: ['notify', 'collect_e', 'collect_p', 'deliver'], is_routine: 0, routine_kind: '',
    note: '有通知下发环节的常规报送' },
  { code: 'full-report', name: '文表设计 + 下发 + 电子 + 纸质 + 报送', phases: ['design', 'notify', 'collect_e', 'collect_p', 'deliver'], is_routine: 0, routine_kind: '',
    note: '从设计表样开始的全流程；自带领导姓名比对检查项' },
  { code: 'collect-e-only', name: '只收电子表', phases: ['collect_e'], is_routine: 0, routine_kind: '',
    note: '只汇总电子表，矩阵里不会出现纸质表' },
  { code: 'collect-p-only', name: '只收纸质表', phases: ['collect_p'], is_routine: 0, routine_kind: '',
    note: '只汇总纸质表，矩阵里不会出现电子表' },
  { code: 'design-only', name: '仅文表设计', phases: ['design'], is_routine: 0, routine_kind: '',
    note: '只做表样/通知文稿设计' },
  { code: 'blank', name: '即时任务（不建环节）', phases: [], is_routine: 0, routine_kind: '',
    note: '没有环节的短任务：开会、参加活动、打个电话。以后需要流程再「加环节」' },
  { code: 'routine-daily', name: '例程 · 按天（收电子表）', phases: ['collect_e'], is_routine: 1, routine_kind: 'daily',
    note: '例程不做最终归档；默认只收电子表，需要纸质表就加 collect_p' },
  { code: 'routine-monthly', name: '例程 · 按月', phases: ['collect_e', 'collect_p', 'deliver'], is_routine: 1, routine_kind: 'monthly',
    note: '例程不做最终归档' },
  { code: 'routine-semester', name: '例程 · 按学期 / 学年', phases: ['collect_e', 'collect_p', 'deliver'], is_routine: 1, routine_kind: 'semester',
    note: '例程不做最终归档' }
]

function seedTemplates(db) {
  const at = dbx.now()
  let inserted = 0, updated = 0
  for (const t of TEMPLATE_SEED) {
    const vals = [
      t.name, 'additive', JSON.stringify(t.phases), t.is_routine, t.routine_kind,
      JSON.stringify(['final', 'derive']), JSON.stringify(DEFAULT_PHASES),
      JSON.stringify(DEFAULT_CHECKS), t.note
    ]
    const ex = db.prepare('SELECT id FROM task_templates WHERE code=?').get(t.code)
    if (ex) {
      db.prepare(`UPDATE task_templates SET name=?,selection_mode=?,default_phase_codes=?,is_routine=?,routine_kind=?,
        close_modes=?,phase_json=?,check_json=?,changelog=?,enabled=1,updated_at=? WHERE id=?`)
        .run(...vals, at, ex.id)
      updated++
    } else {
      db.prepare(`INSERT INTO task_templates
        (id,code,name,version,phase_json,check_json,delivery_json,college_default_rule,schedule_default,
         changelog,enabled,created_at,updated_at,selection_mode,default_phase_codes,is_routine,routine_kind,close_modes)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(`tpl-${t.code}`, t.code, t.name, 1, JSON.stringify(DEFAULT_PHASES), JSON.stringify(DEFAULT_CHECKS),
          '[]', '', '', t.note, 1, at, at, 'additive', JSON.stringify(t.phases),
          t.is_routine, t.routine_kind, JSON.stringify(['final', 'derive']))
      inserted++
    }
  }
  return { inserted, updated, total: TEMPLATE_SEED.length }
}

function seedAll(db, app) {
  return {
    dicts: seedDicts(db),
    field_defs: seedFieldDefs(db, app),
    links: seedLinks(db, app),
    templates: seedTemplates(db)
  }
}

function getFieldDefs(db, entityType) {
  const sql = entityType
    ? 'SELECT * FROM field_defs WHERE entity_type=? AND enabled=1 ORDER BY sort_order'
    : 'SELECT * FROM field_defs WHERE enabled=1 ORDER BY entity_type, sort_order'
  return entityType ? dbx.all(db, sql, entityType) : dbx.all(db, sql)
}

function getDicts(db) {
  const out = {}
  for (const r of dbx.all(db, 'SELECT * FROM dicts WHERE enabled=1 ORDER BY kind, sort_order')) {
    ;(out[r.kind] = out[r.kind] || []).push({ code: r.code, label: r.label })
  }
  return out
}

function getLinks(db) {
  return dbx.all(db, 'SELECT id,name,url,grp AS "group",health_check_url,health_method,sort_order AS "order",note FROM links ORDER BY sort_order')
}

function jparse(s, fallback) {
  try { return JSON.parse(s || '') } catch { return fallback }
}

function getTemplates(db) {
  return dbx.all(db, 'SELECT * FROM task_templates WHERE enabled=1 ORDER BY name').map(t => ({
    ...t,
    phase_json: jparse(t.phase_json, []),
    check_json: jparse(t.check_json, []),
    delivery_json: jparse(t.delivery_json, []),
    default_phase_codes: jparse(t.default_phase_codes, []),
    close_modes: jparse(t.close_modes, ['final', 'derive'])
  }))
}

function getPhaseCatalog(app) { return cfg(app, 'phase-catalog.json') }
function getDueRules(app) { return cfg(app, 'due-rules.json') }
function getFileRules(app) { return cfg(app, 'file-rules.json') }
function getFilesConfig(app) { return cfg(app, 'files.json') }
// M1c：三大类与日历周期都是配置，新增一类/一周期＝改 JSON，不改 UI
function getTaskKinds(app) { return cfg(app, 'task-kinds.json') }
function getCalendarConfig(app) { return cfg(app, 'calendar.json') }

// 通讯发布渠道：父级 media 写进备案稿；children 只做登记细分，未来加子项只改 JSON
function getPublishChannels(app) {
  const data = cfg(app, 'publish-channels.json')
  const channels = Array.isArray(data.channels) ? data.channels : []
  return channels.map(c => ({
    id: String(c.id || ''),
    label: String(c.label || c.id || ''),
    media: String(c.media || c.label || ''),
    children: (Array.isArray(c.children) ? c.children : []).map(x => ({
      id: String(x.id || ''), label: String(x.label || x.id || '')
    }))
  })).filter(c => c.id && c.label)
}

/**
 * 候选单位：唯一来源是 config/contacts.xlsx 的 units 工作表。
 *   · units 表「是否候选=否」的单位不进矩阵、不进收集器可选单位
 *   · 「是否默认参选=是」的新任务自动勾选；否的只加载不参与
 *   · 联系人 QQ/姓名仍从 user 表按 units 的正式名或别名匹配
 */
function getCollegeCandidates(app) {
  const rowReader = require('../../scripts/lib/xlsx-reader')
  const { readUnits } = require('../../scripts/lib/unit-roster')
  const p = path.join(app.projectRoot, app.contactsFile)
  const roster = readUnits(p)
  const rows = rowReader.readSheetRows(p, 'user')
  const head = rows[0] || []
  const iCollege = head.findIndex(h => String(h).includes('学院'))
  const iQQ = head.findIndex(h => String(h).includes('负责人QQ') || String(h).includes('QQ'))
  const iName = head.findIndex(h => String(h).includes('负责人姓名'))
  if (iCollege < 0) throw new Error(`contacts user 表缺少“学院”列：${p}`)

  let owners = []
  try {
    const s = JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'config/settings.json'), 'utf8'))
    owners = (s.ownerUsers || []).map(String)
  } catch { /* 读不到就按非本体处理 */ }

  const contacts = new Map()
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r] || []
    const raw = String(row[iCollege] ?? '').trim()
    if (!raw) continue
    const canonical = roster.resolve(raw)
    let c = contacts.get(canonical)
    if (!c) {
      c = { qq: '', contact: '' }
      contacts.set(canonical, c)
    }
    const qq = iQQ < 0 ? '' : String(row[iQQ] ?? '').trim()
    const name = iName < 0 ? '' : String(row[iName] ?? '').trim()
    if (!c.qq && qq) c.qq = qq
    if (!c.contact && name) c.contact = name
  }

  return roster.units.map(u => {
    const c = contacts.get(u.college) || { qq: '', contact: '' }
    const isSelf = owners.length > 0 && !!c.qq && owners.includes(c.qq)
    return {
      college: u.college,
      qq: c.qq,
      contact: c.contact,
      order: u.order,
      category: u.category,
      aliases: u.aliases.slice(),
      isSelf,
      isCandidate: u.isCandidate,
      isDefault: u.isDefault,
      kind: isSelf ? 'self' : (u.category === '学院' ? 'college' : 'department'),
    }
  })
}

function metaPayload(db, app) {
  return {
    version: app.version,
    projectRoot: app.projectRoot,
    host: app.host,
    port: app.port,
    field_defs: getFieldDefs(db),
    dicts: getDicts(db),
    links: getLinks(db),
    templates: getTemplates(db),
    phase_catalog: getPhaseCatalog(app),
    due_rules: getDueRules(app),
    file_rules: getFileRules(app),
    files_config: getFilesConfig(app),
    task_kinds: getTaskKinds(app),
    publish_channels: getPublishChannels(app),
    calendar: getCalendarConfig(app),
    tools: toolRunner.listTools().map(t => ({
      id: t.id, name: t.name, version: t.version, description: t.description || '',
      runtime: t.runtime, enabled: t.enabled, order: t.order,
      inputs: t.inputs || [], options: t.options || [], outputs: t.outputs || [],
      default_dry_run: t.default_dry_run, needs_confirm: t.needs_confirm,
      timeout_ms: t.timeout_ms, task_binding: t.task_binding,
      ui: t.ui || 'ui.html',
      ui_url: `/tools/${t.id}/${t.ui || 'ui.html'}`
    })),
    capabilities: {
      tasks: true, additive_phases: true, due_text: true, ai_import: true,
      ai_stage: true, ai_inbox: true, calendar: true, task_kinds: true,
      close_modes: ['final', 'derive'], task_chain: true,
      task_folders: true, file_refs: true, archive: true, archive_ledger: true, routine: true,
      phases: true, check_items: true, delivery_targets: true,
      task_colleges: true, risk_library: true, events: true, backup: true,
      tools: true, tool_task_binding: true, tool_ui: true, file_browser: true,
      collector_sync: 'M4',
      entities: true, views: true, field_sources: true, pending_match: true,
      excel_import: true, excel_mirror: true, mirror_reconcile: true,
      credentials: true, entity_candidates: true, dynamic_fields: true,
      schedules: 'M7', search: 'M5'
    }
  }
}

module.exports = {
  DICT_SEED, DEFAULT_PHASES, DEFAULT_CHECKS, TEMPLATE_SEED, cfg,
  seedAll, seedTemplates, getFieldDefs, getDicts, getLinks, getTemplates,
  getPhaseCatalog, getDueRules, getFileRules, getFilesConfig,
  getTaskKinds, getCalendarConfig, getCollegeCandidates, getPublishChannels, metaPayload
}
