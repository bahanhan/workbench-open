'use strict'
/**
 * 配置层：负责加载 settings.json / whitelist.json，合并默认值，
 * 并把所有路径解析为绝对路径。所有可调项都在这里集中处理，
 * 核心代码不硬编码任何路径、端口或类型。
 */

const fs = require('node:fs')
const path = require('node:path')
const { Whitelist } = require('./whitelist')

const DEFAULTS = {
  // --- 监听 ---
  wsHost: '127.0.0.1',
  wsPort: 6800,
  wsPath: '/',
  accessToken: '',

  // --- 路径（相对路径按 rootDir 解析）---
  contactsPath: 'config/contacts.xlsx',
  whitelistPath: 'config/whitelist.json',
  // 文件浏览器的快速筛选类目（表格/文字/PDF/图片/压缩包…）
  // 新增类目或子类目只改这份 JSON，不要再写死到前端。
  fileTypesPath: 'config/file-types.json',

  // 白名单来源：contacts = 直接从 contacts.xlsx 推导（推荐，只维护一个文件）
  //             file     = 用独立的 whitelist.json
  whitelistMode: 'contacts',

  archiveRoot: 'QQ_files',
  logRoot: 'logs',
  taskRoot: 'tasks',
  reportRoot: 'reports',
  // 收集任务/进度/样表/汇总的目录（相对 rootDir 或绝对路径）。
  // 单独可配是为了**测试隔离**：e2e 用沙箱目录，
  // 否则沙箱里"学院交回"的文件会被写进生产的 collector/progress.json。
  collectorDir: 'collector',

  // --- 归档 ---
  allowedTypes: ['image', 'file', 'video'],
  unmatchedDir: '未分类',
  // 归档目录层级：college = QQ_files\<学院>\ ；college-contact = QQ_files\<学院>\<联系人>\
  archiveGroupBy: 'college',

  // --- NapCat HTTP API ---
  napcatApi: 'http://127.0.0.1:3000',
  napcatTokenEnv: 'NAPCAT_TOKEN',
  napcatToken: '',
  // 群名仅用于日志展示；NapCat 未配 token 时会 403，可关掉避免噪音
  groupNameEnabled: true,

  // --- 联系人自动发现（只追加基线之后的新好友/群）---
  contactsSyncEnabled: true,
  contactsSyncOnStart: true,
  contactsSyncIntervalMinutes: 15,
  contactsSyncTimeoutMs: 60000,
  contactsSyncStatePath: 'config/contacts-sync-state.json',
  // 联系人数据源：qq-mcp（默认，读本地库） / napcat（旧链路）
  contactsSyncSource: 'qq-mcp',
  qqMcpRunJs: 'workbench/tools/qq-mcp/run.js',
  // QQ 本地文件入口与图片缓存（迁移后不再向 NapCat 要文件）
  qqSource: 'qq-mcp',
  selfQq: '100000001',
  qqDownloadRoot: 'QQ_download',
  qqDownloadDoneDir: 'QQ_download/已复制可删除',
  qqPicRoot: 'QQ缓存/Pic',
  qqPollIntervalMinutes: 1,
  qqPollLookbackDays: 7,
  qqPollBatchSize: 500,
  qqPreviewEnabled: true,
  archiveVersionMode: 'replace',
  runtimeDir: 'runtime',

  // --- 下载 ---
  downloadRetry: 1,
  downloadTimeoutMs: 60000,
  maxDownloadBytes: 209715200,

  // --- 归档失败重试（跨天 / 跨重启续跑）---
  // 归档失败的条目落盘成任务记录（runtime/archive-queue.json），
  // 监听器启动时 + 运行期间定时重试，直到成功或人工删除。
  archiveRetryEnabled: true,
  // 运行期间每隔多少分钟补一轮
  archiveRetryIntervalMinutes: 1,
  // 一条最多自动重试多少次（超过仍保留在队列里，等人工处理）
  archiveQueueMaxAttempts: 30,
  // 启动后延迟多少毫秒开始补归档/收集对账（让回补先跑完）
  archiveRetryStartDelayMs: 8000,

  // --- 任务提取 ---
  taskKeywords: ['会议', '开会', '截止', '提交', '材料', '报名', '时间', '地点', '提醒', '安排'],
  // 关键词提取只作为「低精度候选」，权威任务由 AI 提取后录入 workbench
  keywordExtractEnabled: true,

  // --- 增量提取（AI 参与的那条链路）---
  // 记录上次处理到的日志时间点，避免重复分析、重复消耗 Token
  lastProcessedFile: 'last_processed_time.json',
  // 短于这个长度的消息不送 AI 判断（省 Token）
  extractionMinTextLength: 6,

  // --- 回补历史消息（补上监听没开期间错过的）---
  backfillEnabled: true,
  // 回补窗口天数：只补最近 N 天。
  //
  // 为什么从 3 提到 15：放长假时 3 天不够用——超过 3 天没开机，中间的消息就永久漏了。
  //
  // ⚠️ 上限不在我们这边：实测 NapCat 4.18.28 每个会话只能给到约 20~34 天
  //    （私聊 68 条≈20 天，群 34 条≈34 天），且 count / message_seq / start_time
  //    三个参数都无效（传 1000 也只回 68 条）。所以 15 天是"安全且接近上限"的取值，
  //    再往上调没有收益。
  //
  // 不浪费资源的原因：拉取请求数按**会话数**计，不随天数增长；
  // 重复消息靠日志里的 message_id 去重丢弃，代价只是本地多扫几个 jsonl。
  backfillDays: 15,
  // 监听器启动时是否自动回补一次
  backfillOnStart: true,
  // 每个会话最多拉多少条历史（实测平台单会话上限约 68 条，200 已足够）
  backfillMaxPerChat: 200,

  // --- workbench 插件（只读查询用，零 Token）---
  workbenchDbPath: '', // 空 = ~/.dsh/workbench/workbench.db
  workbenchQueryEnabled: true,

  // --- 指令通道（零 Token 的确定性指令）---
  commandEnabled: true,
  // 群聊里默认不响应指令，避免刷屏
  commandInGroups: false,
  // 允许执行「有副作用」指令的 QQ；留空 = 任何白名单用户都可以
  commandAdmins: [],

  // --- 学院文件收集与汇总（零 Token）---
  collectorEnabled: true,

  // --- 私聊消息分流（记录类回执 vs AI 类）---
  messagingEnabled: true,
  // --- 私聊消息分流（记录类回执 vs AI 类）---
  messagingEnabled: true,
  // ⚠️ 「主人」账号：只有这些 QQ 会收到任何回复（指令 / 回执 / AI）。
  //    其他白名单联系人只归档、只记录，绝不回复。
  //    留空 = 谁都不回复（安全默认）。
  ownerUsers: [],
  // 是否给「记录类」消息回执（零 Token）
  receiptEnabled: true,
  // 日志里回执正文的最大长度
  receiptMaxChars: 30,
  // 出现这些词就认为「需要产生新内容」→ 交给 AI（消耗 Token）
  aiTriggers: [], // 空 = 用 ai-bridge 内置默认词表
  // AI 调用：dsh 的一次性问答入口
  aiProfile: 'headless',
  dshBin: '',
  dshNode: '', // 空 = 用当前 node
  aiTimeoutMs: 300000,
  // 回给 QQ 的 AI 结果最多取多少字符
  aiReplyMaxChars: 1200,

  // --- 其它 ---
  dedupWindowSeconds: 600,
  logLevel: 'info',
}

const PATH_KEYS = ['contactsPath', 'whitelistPath', 'fileTypesPath', 'contactsSyncStatePath', 'archiveRoot', 'logRoot', 'taskRoot', 'reportRoot', 'lastProcessedFile', 'collectorDir', 'qqMcpRunJs', 'qqDownloadRoot', 'qqDownloadDoneDir', 'qqPicRoot', 'runtimeDir']

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`${label} 不存在: ${file}`)
    throw new Error(`${label} 解析失败: ${file}\n  ${err.message}`)
  }
}

function validate(settings) {
  const problems = []
  if (!Number.isInteger(settings.wsPort) || settings.wsPort < 1 || settings.wsPort > 65535) {
    problems.push(`wsPort 必须是 1~65535 的整数，当前: ${settings.wsPort}`)
  }
  if (!Array.isArray(settings.allowedTypes)) problems.push('allowedTypes 必须是数组')
  if (!Array.isArray(settings.taskKeywords)) problems.push('taskKeywords 必须是数组')
  if (!['qq-mcp', 'napcat'].includes(String(settings.contactsSyncSource || 'qq-mcp'))) {
    problems.push(`contactsSyncSource 只能是 qq-mcp / napcat，当前: ${settings.contactsSyncSource}`)
  }
  if (!['qq-mcp', 'napcat'].includes(String(settings.qqSource || 'qq-mcp'))) {
    problems.push(`qqSource 只能是 qq-mcp / napcat，当前: ${settings.qqSource}`)
  }
  if (!/^https?:\/\//.test(String(settings.napcatApi))) problems.push(`napcatApi 必须以 http(s):// 开头，当前: ${settings.napcatApi}`)
  if (problems.length) throw new Error(`settings.json 校验失败:\n  - ${problems.join('\n  - ')}`)
}

function loadWhitelist(file) {
  return new Whitelist({ mode: 'file', whitelistFile: file })
}

/**
 * 加载完整配置。
 * @param {object} [opts]
 * @param {string} [opts.rootDir] 项目根目录，默认 scripts/lib/../..
 * @param {string} [opts.settingsPath] 覆盖 settings.json 路径（也可用环境变量 QQ_LISTENER_SETTINGS）
 */
function loadConfig(opts = {}) {
  const rootDir = opts.rootDir || path.resolve(__dirname, '..', '..')
  const settingsPath =
    opts.settingsPath || process.env.QQ_LISTENER_SETTINGS || path.join(rootDir, 'config', 'settings.json')

  const fileSettings = fs.existsSync(settingsPath) ? readJson(settingsPath, 'settings.json') : {}
  const settings = { ...DEFAULTS, ...fileSettings }

  // 路径解析：相对路径一律相对 rootDir
  const resolved = {}
  for (const key of PATH_KEYS) {
    const v = settings[key]
    resolved[key] = path.isAbsolute(v) ? v : path.join(rootDir, v)
    settings[key] = resolved[key]
  }

  validate(settings)

  const whitelist = new Whitelist({
    mode: settings.whitelistMode,
    contactsFile: settings.contactsPath,
    whitelistFile: settings.whitelistPath,
  })

  return { rootDir, settingsPath, settings, whitelist, paths: resolved }
}

module.exports = { loadConfig, DEFAULTS, PATH_KEYS }
