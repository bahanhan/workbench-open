#!/usr/bin/env node
'use strict'
/**
 * collector-ui.js — 收集任务的本地图形界面（零依赖）
 *
 * 为什么独立成一个进程而不是并进 supervisor：
 *   · supervisor 面板管的是「进程状态」，这里是「业务操作」，关注点不同；
 *   · 独立进程可以单独重启/停用，不会因为改界面而影响监听器；
 *   · 但仍然注册进 supervisor.json，由它托管生命周期（崩了自动拉起）。
 *
 * 用法：
 *   node scripts/collector-ui.js            # 启动，浏览器打开 http://127.0.0.1:6910
 *   node scripts/collector-ui.js --port 6911
 *
 * ⚠️ 与监听器是两个进程，都写 collector/progress.json。
 *    因此每次请求前先 store.reload()，拿最新状态再改，避免互相覆盖。
 */

const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { loadConfig } = require('./lib/config')
const { Contacts } = require('./lib/contacts')
const { Store } = require('./lib/collector/store')
const { CollectorEngine, browseCollegeFiles } = require('./lib/collector/engine')
const { sortColleges } = require('./lib/college-order')
const { listWorkbenchTasks, getWorkbenchTask, bindCollectorTask } = require('./lib/collector/workbench-link')
const { readHeaderRow, previewHeaderRows, parseHeaderRowSpec, parseRowSpecList, detectTitleRows, detectSignatureRows, resolveHeaderRow, checkHeaderRowChoice } = require('./lib/collector/aggregate')
const { readSheetRows } = require('./lib/xlsx-reader')
const { fingerprintOf } = require('./lib/collector/fingerprint')

const PANEL_FILE = path.join(__dirname, 'lib', 'collector', 'panel.html')
const MAX_UPLOAD = 30 * 1024 * 1024 // 30MB（base64 前的原始大小）

function json(res, obj, code = 200) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length })
  res.end(body)
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 整张表读出来（预览时判断标题行/签名栏用；失败返回空数组） */
function readAllRows(file) {
  try {
    return readSheetRows(file)
  } catch {
    return []
  }
}

/**
 * 文件浏览器的快速筛选类目。
 *
 * 类目、扩展名、子类目全部来自 config/file-types.json：
 * 以后加「PPT / 视频 / 压缩包」只改配置，不改前端；缺文件时只保留「全部」。
 */
function readFileTypes(file, log = () => {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const groups = Array.isArray(raw.groups) ? raw.groups.filter(g => g && g.key && g.label) : []
    if (!groups.length) throw new Error('groups 为空')
    return { version: raw.version || 1, source: file, groups }
  } catch (err) {
    log('warn', `文件类型配置读取失败，回退为「全部」：${err.message}`)
    return {
      version: 1,
      source: file,
      groups: [{ key: 'all', label: '全部', all: true, extensions: [] }],
    }
  }
}

/** 文件名关键词：数组或「逗号/空格分隔的字符串」→ 去重后的数组 */
function parseKeywords(raw) {  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,，;；\s]+/)
  const seen = new Set()
  const out = []
  for (const k of list) {
    const s = String(k || '').trim()
    if (!s) continue
    const key = s.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(s)
  }
  return out
}

/** 采集一个任务的可视化进度 */
function taskView(store, engine, task) {
  const p = store.getProgress(task, { create: false })
  const targets = sortColleges(task.colleges || [])
  const colleges = targets.map((c) => {
    const st = p?.colleges?.[c] || { status: 'pending' }
    // 该学院收上来的**全部**文件（兼容只有单文件字段的老数据）
    const raw = Array.isArray(st.files) && st.files.length
      ? st.files
      : st.filePath
        ? [{ filePath: st.filePath, fileName: st.fileName, at: st.at, similarity: st.similarity }]
        : []
    const files = raw.map((f) => {
      let size = null
      try {
        size = f.filePath && fs.existsSync(f.filePath) ? fs.statSync(f.filePath).size : null
      } catch { /* 文件没了也不报错 */ }
      return {
        filePath: f.filePath,
        fileName: f.fileName || (f.filePath ? path.basename(f.filePath) : '(无名)'),
        at: f.at || null,
        similarity: f.similarity ?? null,
        manual: !!f.manual,
        size,
        exists: Boolean(f.filePath && fs.existsSync(f.filePath)),
      }
    })
    return {
      college: c,
      status: st.status,
      // 单文件字段（最新一份）——保留给旧 UI 逻辑用
      fileName: st.fileName || null,
      filePath: st.filePath || null,
      at: st.at || null,
      similarity: st.similarity ?? null,
      manual: !!st.manual,
      // 多文件字段
      files,
      fileCount: files.length,
      replaced: st.replaced || null,
    }
  })
  const submitted = colleges.filter((c) => c.status === 'submitted').length
  return {
    id: task.id,
    name: task.name,
    // 'file' = 文件收集（按文件名关键词认领，收齐后复制归集）；缺省 = 表格收集
    kind: task.kind === 'file' ? 'file' : 'table',
    fileKeywords: Array.isArray(task.fileKeywords)
      ? task.fileKeywords
      : String(task.fileKeywords || '').split(/[,，;；\s]+/).filter(Boolean),
    active: task.active !== false,
    priority: task.priority || 0,
    autoAggregate: task.autoAggregate !== false,
    header: task.header || [],
    headerRow: task.headerRow ?? 'auto',
    // 标题行 / 签名栏：'auto' 或 1 基行号数组（签名栏可能是多行）
    titleRows: task.titleRows ?? 'auto',
    signatureRows: task.signatureRows ?? 'auto',
    keepTitle: task.keepTitle !== false,
    keepSignature: task.keepSignature !== false,
    samplePath: task.samplePath,
    colleges,
    submitted,
    total: targets.length,
    complete: targets.length > 0 && submitted === targets.length,
    aggregated: p?.aggregated || null,
    createdAt: task.createdAt || null,
    fileTotal: colleges.reduce((n, c) => n + c.fileCount, 0),
    // 归档信息：归档后不再出现在任务列表与"各学院已收文件"，
    // 但本 view 仍然完整（文件可查看/下载），供归档区展示。
    archived: !!task.archivedAt,
    archivedAt: task.archivedAt || null,
    archiveNote: task.archiveNote || null,
    workbenchTaskId: task.workbenchTaskId || '',
    workbenchTaskTitle: task.workbenchTaskTitle || '',
    // 任务资料夹：各学院原表的副本 + 汇总产物都在这儿
    folderPath: typeof store.taskFolderPath === 'function' ? store.taskFolderPath(task) : null,
    folderExists: (() => {
      try {
        const p = typeof store.taskFolderPath === 'function' ? store.taskFolderPath(task) : null
        return Boolean(p && fs.existsSync(p))
      } catch { return false }
    })(),
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const portArg = argv.indexOf('--port')
  const portOverride = portArg !== -1 ? Number(argv[portArg + 1]) : null

  const cfg = loadConfig()
  const contacts = new Contacts(cfg.settings.contactsPath)
  const store = new Store(cfg.rootDir, cfg.settings.collectorDir || 'collector')
  store.ensureScaffold()

  const logger = (lvl, msg) => console.log(`[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${String(lvl).toUpperCase().padEnd(5)} ${msg}`)

  // 通知复用监听器的账号（这里只用于「手动汇总」后的告知）
  const { NapCat } = require('./lib/napcat')
  const napcat = new NapCat({ api: cfg.settings.napcatApi, token: cfg.settings.napcatToken, tokenEnv: cfg.settings.napcatTokenEnv, logger })
  const ownerUsers = (cfg.settings.ownerUsers || []).map(Number)
  const notifier = async (text) => {
    for (const u of ownerUsers) {
      try { await napcat.sendPrivate(u, text) } catch (err) { logger('warn', `通知失败(${u}): ${err.message}`) }
    }
  }
  const engine = new CollectorEngine({ store, contacts, logger, notifier })

  // ---- 常驻扫描：新文件落进 QQ_files 后自动识别 ----
  //
  // 以前只在“归档出口”或监听器启动时喂文件：
  // 用户直接下载到 QQ_files/<学院>/ 的文件没人触发，收集器看起来像死了。
  // 这里做两层兜底：目录变化即时触发 + 15 秒定时对账。
  const desktopRoot = () => {
    const a = path.join(os.homedir(), 'Desktop')
    const b = path.join(os.homedir(), 'OneDrive', 'Desktop')
    return fs.existsSync(a) ? a : fs.existsSync(b) ? b : a
  }

  let rescanPromise = null
  const rescanArchive = (label = '定时') => {
    if (rescanPromise) return rescanPromise
    rescanPromise = (async () => {
      store.reload()
      const details = await engine.reconcile({
        archiveRoot: cfg.settings.archiveRoot,
        includeSubmitted: true,
        perCollegeLimit: 80,
      })
      const fresh = details.filter((d) => d.file && !d.duplicate)
      if (fresh.length) {
        logger('info', `自动对账（${label}）：补认领 ${fresh.length} 个文件`)
        for (const d of fresh) logger('info', `   ${d.college} → 「${d.task}」：${path.basename(d.file)}`)
      }
      return { ok: true, claimed: fresh.length, details }
    })()
      .catch((err) => {
        logger('warn', `自动对账（${label}）失败：${err.message}`)
        return { ok: false, claimed: 0, message: err.message }
      })
      .finally(() => { rescanPromise = null })
    return rescanPromise
  }

  let watchTimer = null
  const scheduleScan = () => {
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => { watchTimer = null; rescanArchive('监听目录') }, 1200)
  }
  try {
    const watcher = fs.watch(cfg.settings.archiveRoot, { recursive: true }, (event, filename) => {
      if (!filename) return
      // 只关心落进来的文件；目录改名/删除也会触发，统一做一次轻量对账即可
      scheduleScan()
    })
    watcher.on('error', (err) => logger('warn', `目录监听异常，定时扫描继续兜底：${err.message}`))
    logger('info', `监听目录已开启：${cfg.settings.archiveRoot}`)
  } catch (err) {
    logger('warn', `目录监听开启失败，退回定时扫描：${err.message}`)
  }
  setInterval(() => rescanArchive('定时'), 15000)


  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`)
    const p = url.pathname
    try {
      // ---- 页面 ----
      // `/` = 表格收集；`/files` = 文件收集（同一个 HTML，前端按路径切换视图）。
      // 两个视图共用一套任务/进度/待确认/忽略/归档状态，只是"怎么认领、收齐后干什么"不同。
      if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/files')) {
        let html
        try {
          html = fs.readFileSync(PANEL_FILE, 'utf8')
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          return res.end(`找不到界面文件 ${PANEL_FILE}: ${err.message}`)
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        return res.end(html)
      }

      // ---- 表头预览（上传样表后 / 改任务表头行时调用）----
      // 传 sampleBase64 看"还没建任务"的样表；传 id 看"已有任务"的样表。
      if (req.method === 'POST' && p === '/api/header/preview') {
        const body = JSON.parse(await readBody(req))
        const lines = Math.max(3, Math.min(20, Number(body.lines) || 8))
        let file = null
        let tmp = null
        let spec = parseHeaderRowSpec(body.headerRow)

        if (body.id) {
          store.reload()
          const t = store.getTask(String(body.id))
          if (!t) return json(res, { ok: false, message: '找不到任务' }, 404)
          file = path.isAbsolute(t.samplePath) ? t.samplePath : path.join(cfg.rootDir, t.samplePath)
          if (body.headerRow === undefined) spec = parseHeaderRowSpec(t.headerRow)
        } else if (body.sampleBase64) {
          const buf = Buffer.from(String(body.sampleBase64), 'base64')
          if (!buf.length) return json(res, { ok: false, message: '样表内容为空' }, 400)
          if (buf.length > MAX_UPLOAD) return json(res, { ok: false, message: '样表过大' }, 400)
          fs.mkdirSync(store.samplesDir, { recursive: true })
          // ⚠️ 临时文件必须保留真实后缀：.xls 是 BIFF 二进制，靠后缀触发 Excel COM 转换；
          //    以前一律存成 .xlsx，xls 样表会被当成 ZIP 打开 → “预览失败 / 解析失败”。
          const nameExt = path.extname(String(body.sampleName || '')).toLowerCase()
          const isZip = buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b
          const sampleExt = isZip ? '.xlsx' : (nameExt === '.xls' ? '.xls' : '.xlsx')
          tmp = path.join(store.samplesDir, `.preview-${Date.now()}-${process.pid}${sampleExt}`)
          fs.writeFileSync(tmp, buf)
          file = tmp
        } else {
          return json(res, { ok: false, message: '请提供 sampleBase64 或任务 id' }, 400)
        }

        if (!file || !fs.existsSync(file)) {
          return json(res, { ok: false, message: `样表不存在：${file}` }, 404)
        }
        try {
          const pv = previewHeaderRows(file, { limit: lines, spec })
          // 标题行 / 签名栏：默认按"自动"，有任务且任务钉死了就用任务的值
          let titleSpec = 'auto'
          let signSpec = 'auto'
          if (body.id) {
            const t0 = store.getTask(String(body.id))
            if (body.titleRows === undefined && t0) titleSpec = t0.titleRows ?? 'auto'
            else if (body.titleRows !== undefined) titleSpec = body.titleRows
            if (body.signatureRows === undefined && t0) signSpec = t0.signatureRows ?? 'auto'
            else if (body.signatureRows !== undefined) signSpec = body.signatureRows
          } else {
            if (body.titleRows !== undefined) titleSpec = body.titleRows
            if (body.signatureRows !== undefined) signSpec = body.signatureRows
          }

          let titleIdx = -1
          let signIdx = []
          let headerRowHint = ''
          try {
            let allRows = readAllRows(file)
            const headerIdx = pv.resolvedIndex
            const choice = checkHeaderRowChoice(allRows, spec)
            if (!choice.ok) {
              headerRowHint = '⚠ ' + choice.message + (choice.suggestedRow ? ` 建议改成第 ${choice.suggestedRow} 行。` : '')
            }
            if (headerIdx >= 0) {
              const tSpec = parseRowSpecList(titleSpec)
              const sSpec = parseRowSpecList(signSpec)
              const tList = tSpec === 'auto'
                ? detectTitleRows(allRows, headerIdx)
                : tSpec.map((n) => n - 1).filter((i) => i >= 0 && i < allRows.length)
              const sList = sSpec === 'auto'
                ? detectSignatureRows(allRows, headerIdx)
                : sSpec.map((n) => n - 1).filter((i) => i >= 0 && i < allRows.length)
              titleIdx = tList
              signIdx = sList
            }
          } catch (err) {
            // ⚠️ 以前这里静默吞异常，导致标题/签名识别坏了也看不出来。
            //    现在写进日志，出问题能查到原因。
            logger('warn', `标题/签名行识别失败 ${path.basename(String(file))}: ${err.message}`)
          }

          return json(res, {
            ok: true,
            ...pv,
            // 给界面直接可用的 1 基行号
            autoRow: pv.autoIndex + 1,
            resolvedRow: pv.resolvedIndex + 1,
            // 选的这一行像不像表头（像盖章/签字栏时给提示）
            headerRowHint,
            header: pv.resolvedIndex >= 0 ? pv.rows[pv.resolvedIndex] || [] : [],
            // 标题行 / 签名栏（1 基行号数组）
            titleRows: (Array.isArray(titleIdx) ? titleIdx : []).map((i) => i + 1),
            signatureRows: (Array.isArray(signIdx) ? signIdx : []).map((i) => i + 1),
            titleSource: parseRowSpecList(titleSpec) === 'auto' ? '自动' : '指定',
            signatureSource: parseRowSpecList(signSpec) === 'auto' ? '自动' : '指定',
          })
        } finally {
          if (tmp) { try { fs.rmSync(tmp, { force: true }) } catch { /* 忽略 */ } }
        }
      }

      // ---- 状态 ----
      if (req.method === 'GET' && p === '/api/state') {
        store.reload()
        // 2026-12-04：默认参选单位跟 contacts.xlsx 的 units 表走；表里没标时回退到本地配置。
        const contactDefaults = contacts.defaultUnits ? contacts.defaultUnits() : []
        const defaultColleges = sortColleges(contactDefaults.length ? contactDefaults : (store.config.defaultColleges || []))
        return json(res, {
          ok: true,
          // 文件浏览器的类型筛选配置（来自 config/file-types.json，随时改随时生效）
          fileTypes: readFileTypes(cfg.settings.fileTypesPath, logger),
          config: {
            threshold: store.config.threshold,
            outputDir: store.config.outputDir,
            autoAggregate: store.config.autoAggregate !== false,
            notifyEnabled: store.config.notify?.enabled !== false,
            defaultColleges,
            extraColumns: store.config.extraColumns,
            absOutputDir: store.absOutputDir,
            // 任务资料夹设置（界面可改）
            taskFolderRoot: store.config.taskFolderRoot,
            absTaskFolderRoot: store.absTaskFolderRoot,
            taskFolderMode: store.config.taskFolderMode,
            aggregateIntoTasksFolder: store.config.aggregateIntoTasksFolder !== false,
          },
          // 可用学院：units 表候选单位（含无 QQ 的部门/新单位）∪ 默认单位
          colleges: sortColleges([...new Set([...store.collegesFromContacts(contacts), ...defaultColleges])]),
          // tasks = 活跃任务（未归档）；archivedTasks = 归档区。
          // 归档任务不再进任务列表，也不再参与"各学院已收文件"。
          tasks: store.listTasks({ scope: 'active' }).map((t) => taskView(store, engine, t)),
          archivedTasks: store.listArchivedTasks().map((t) => taskView(store, engine, t)),
          pending: store.listPending(),
          ignored: store.listIgnored(),
          archiveRoot: cfg.settings.archiveRoot,
        })
      }

      // ---- 手动触发一次扫描（页面「刷新」用：新下载的文件立刻识别，不必等定时） ----
      if (req.method === 'POST' && p === '/api/rescan') {
        const r = await rescanArchive('手动刷新')
        return json(res, r)
      }

      if (req.method === 'GET' && p === '/api/workbench/tasks') {
        return json(res, { ok: true, tasks: listWorkbenchTasks(cfg.rootDir) })
      }

      // ---- 新建任务 ----
      if (req.method === 'POST' && p === '/api/task') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        let name = String(body.name || '').trim()
        if (!name) return json(res, { ok: false, message: '请填任务名称' }, 400)
        if (store.getTask(name)) return json(res, { ok: false, message: `已存在同名任务：${name}` }, 400)

        // 关联已有工作台待办：复用它的任务文件夹，避免收集器和任务台各建一个
        let wbTask = null
        if (body.workbenchTaskId) {
          wbTask = getWorkbenchTask(cfg.rootDir, body.workbenchTaskId)
          if (!wbTask) return json(res, { ok: false, message: '关联的工作台任务不存在' }, 400)
          // 已有资料夹时，收集任务可以叫别的名字，直接复用那个资料夹；
          // 还没建资料夹时，名称必须一致，否则两边会各算一个「日期+任务名」。
          if (wbTask.title !== name && !wbTask.folderPath) {
            return json(res, {
              ok: false,
              message: `工作台任务还没有资料夹，收集任务名必须与它一致：${wbTask.title}`
            }, 400)
          }
          const linked = store.listTasks({ scope: 'active' })
            .find(t => t.workbenchTaskId === wbTask.id)
          if (linked) {
            return json(res, { ok: false, message: `这个工作台任务已有一个收集任务：${linked.name}` }, 400)
          }
        }
        const wbMeta = wbTask ? {
          workbenchTaskId: wbTask.id,
          workbenchTaskTitle: wbTask.title,
          folderPath: wbTask.folderPath || '',
          createdAt: wbTask.startAt || wbTask.createdAt || new Date().toISOString(),
        } : {}

        const colleges = sortColleges(Array.isArray(body.colleges) ? body.colleges.map(String).filter(Boolean) : [])
        if (!colleges.length) return json(res, { ok: false, message: '请至少勾选一个目标学院' }, 400)

        // ---- 文件收集任务：不需要样表 / 表头，只要「文件名关键词」----
        // 内容读不出来（zip/rar/docx/照片），所以靠"分发时约定命名"来认领。
        if (body.kind === 'file') {
          const kws = parseKeywords(body.fileKeywords)
          if (!kws.length) {
            return json(res, { ok: false, message: '请至少填一个文件名关键词（多个用逗号或空格分隔）' }, 400)
          }
          const task = {
            id: `t-${Date.now().toString(36)}`,
            name,
            kind: 'file',
            fileKeywords: kws,
            active: true,
            priority: Number(body.priority) || 0,
            colleges,
            autoAggregate: body.autoAggregate !== false,
            ...wbMeta,
            createdAt: wbMeta.createdAt || new Date().toISOString(),
          }
          store.addTask(task)
          store.getProgress(task)
          logger('info', `GUI 新建文件收集任务「${name}」：${colleges.length} 个单位，关键词 ${kws.join('/')}`)
          const linkResult = wbTask ? await bindCollectorTask(cfg.rootDir, wbTask.id, task.id) : null
          if (linkResult && !linkResult.ok) logger('warn', `工作台关联回写失败：${linkResult.reason || linkResult.status}`)
          return json(res, { ok: true, task: taskView(store, engine, task), workbenchLink: linkResult })
        }

        if (!body.sampleBase64 || !body.sampleName) return json(res, { ok: false, message: '请上传样表（.xlsx / .xls）' }, 400)
        const buf = Buffer.from(String(body.sampleBase64), 'base64')
        if (!buf.length) return json(res, { ok: false, message: '样表内容为空' }, 400)
        if (buf.length > MAX_UPLOAD) return json(res, { ok: false, message: `样表过大（>${Math.round(MAX_UPLOAD / 1048576)}MB）` }, 400)

        const safeBase = String(body.sampleName).replace(/[\\/:*?"<>|]/g, '_')
        if (!/\.(xlsx|xls)$/i.test(safeBase)) return json(res, { ok: false, message: '样表必须是 .xlsx 或 .xls' }, 400)

        fs.mkdirSync(store.samplesDir, { recursive: true })
        const destName = `${Date.now()}-${safeBase}`
        const dest = path.join(store.samplesDir, destName)
        fs.writeFileSync(dest, buf)

        let header
        const spec = parseHeaderRowSpec(body.headerRow)
        const sampleRows = readAllRows(dest)
        try {
          header = readHeaderRow(dest, undefined, spec)
        } catch { header = [] }
        if (!header.length) {
          const where = typeof spec === 'number' ? `第 ${spec + 1} 行` : '自动识别的表头行'
          fs.rmSync(dest, { force: true })
          return json(res, {
            ok: false,
            message: `读不到样表表头：${where}没有内容。请用「表头预览」确认表头在第几行，再指定。`,
          }, 400)
        }
        // 钉的表头行像「盖章/签字栏」或格子数明显偏少 → 拒收。
        // 事故：寒假留校统计把第 2 行（学院盖章/负责人签字）钉成表头，之后所有学院交回的表都认领不了。
        const rowChoice = checkHeaderRowChoice(sampleRows, spec)
        if (!rowChoice.ok) {
          fs.rmSync(dest, { force: true })
          return json(res, {
            ok: false,
            message: `表头行选错了：${rowChoice.message}` +
              (rowChoice.suggestedRow ? `请把「表头行」改成 ${rowChoice.suggestedRow} 再创建。` : ''),
          }, 400)
        }

        // ⚠️ 「自动」也要✍️**落成具体行号**再存。
        //    以前存的是字符串 'auto'，界面显示的永远是"自动"，用户看不到
        //    到底识别成了第几行，也没法在此基础上微调。现在把识别结果钉下来，
        //    界面上直接显示"第 2 行"，想改就在这个数上改。
        const resolvedHeaderIdx = resolveHeaderRow(sampleRows, { spec }).index
        const headerRowPinned = resolvedHeaderIdx >= 0 ? resolvedHeaderIdx + 1 : 'auto'

        // 标题行 / 签名栏：默认自动识别后同样钉成具体行号
        const titleSpec = parseRowSpecList(body.titleRows)
        const signSpec = parseRowSpecList(body.signatureRows)
        const titleIdx = titleSpec === 'auto'
          ? detectTitleRows(sampleRows, resolvedHeaderIdx)
          : titleSpec.map((n) => n - 1).filter((i) => i >= 0 && i < sampleRows.length)
        const signIdx = signSpec === 'auto'
          ? detectSignatureRows(sampleRows, resolvedHeaderIdx)
          : signSpec.map((n) => n - 1).filter((i) => i >= 0 && i < sampleRows.length)

        const task = {
          id: `t-${Date.now().toString(36)}`,
          name,
          active: true,
          priority: Number(body.priority) || 0,
          samplePath: path.relative(cfg.rootDir, dest).replace(/\\/g, '/'),
          header,
          // 1 基存盘；识别不出来才留 'auto'
          headerRow: headerRowPinned,
          // 标题行 / 签名栏：识别不出来就是空数组（表示"这张表没有"）
          titleRows: titleIdx.map((i) => i + 1),
          signatureRows: signIdx.map((i) => i + 1),
          keepTitle: body.keepTitle !== false,
          keepSignature: body.keepSignature !== false,
          fingerprint: fingerprintOf(header),
          colleges,
          autoAggregate: body.autoAggregate !== false,
          ...wbMeta,
          createdAt: wbMeta.createdAt || new Date().toISOString(),
        }
        store.addTask(task)
        store.getProgress(task)
        logger('info', `GUI 新建任务「${name}」：${colleges.length} 个学院，表头 ${header.length} 列，` +
          `表头行=${task.headerRow}，标题行=[${task.titleRows.join(',')}]，签名栏=[${task.signatureRows.join(',')}]`)
        const linkResult = wbTask ? await bindCollectorTask(cfg.rootDir, wbTask.id, task.id) : null
        if (linkResult && !linkResult.ok) logger('warn', `工作台关联回写失败：${linkResult.reason || linkResult.status}`)
        return json(res, { ok: true, task: taskView(store, engine, task), workbenchLink: linkResult })
      }

      // ---- 归档 / 取消归档 ----
      // 归档：从任务列表与"各学院已收文件"移出，但保留文件记录以便查看/下载。
      if (req.method === 'POST' && (p === '/api/task/archive' || p === '/api/task/unarchive')) {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const task = store.getTask(String(body.id || ''))
        if (!task) return json(res, { ok: false, message: '找不到任务' }, 404)

        if (p === '/api/task/archive') {
          const ok = store.archiveTask(task.id, body.note ? String(body.note) : undefined)
          if (!ok) return json(res, { ok: false, message: '该任务已经归档了' }, 400)
          logger('info', `GUI 归档任务「${task.name}」`)
          return json(res, { ok: true, message: '已归档（文件仍可查看/下载）' })
        }
        const ok = store.unarchiveTask(task.id)
        if (!ok) return json(res, { ok: false, message: '该任务不在归档区' }, 400)
        logger('info', `GUI 取消归档「${task.name}」`)
        return json(res, { ok: true, message: '已恢复为在办任务' })
      }

      // ---- 汇总 / 启停 / 删除 ----
      if (req.method === 'POST' && (p === '/api/task/aggregate' || p === '/api/task/toggle' || p === '/api/task/remove')) {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const task = store.getTask(String(body.id || ''))
        if (!task) return json(res, { ok: false, message: '找不到任务' }, 404)

        if (p === '/api/task/aggregate') {
          const isFile = engine.isFileTask(task)
          const r = await engine.aggregate(task, { trigger: 'gui' })
          if (!r.ok) return json(res, { ok: false, message: r.reason || (isFile ? '归集失败' : '汇总失败') }, 400)

          if (isFile) {
            logger('info', `GUI 归集文件任务「${task.name}」→ ${r.dir}（新复制 ${r.copied}、跳过 ${r.skipped}）`)
            return json(res, {
              ok: true,
              message: `已归集 ${r.files.length} 份文件（新复制 ${r.copied}、已存在 ${r.skipped}）`,
              outputPath: r.dir,
              warnings: r.missing ? [`${r.missing} 个源文件已不在磁盘上，未能复制`] : [],
              perFile: [],
            })
          }

          const okCount = (r.perFile || []).filter((f) => !f.error).length
          return json(res, {
            ok: true,
            message: `已汇总 ${r.rowCount} 行（${okCount} 个学院）`,
            outputPath: r.outputPath,
            warnings: r.warnings || [],
            perFile: r.perFile || [],
          })
        }
        if (p === '/api/task/toggle') {
          task.active = body.active !== false
          store.saveTasks()
          return json(res, { ok: true, message: task.active ? '已启用' : '已停用' })
        }
        store.removeTask(task.id)
        logger('info', `GUI 删除任务「${task.name}」`)
        return json(res, { ok: true, message: '已删除' })
      }

      // ---- 调整「汇总合并顺序」（= 重排 task.colleges）----
      // 为什么就是 colleges 的顺序：engine.aggregate() 按 task.colleges 逐学院写入行，
      // 所以数组顺序 = 汇总表里学院的排列顺序。见 Store.setCollegeOrder。
      if (req.method === 'POST' && p === '/api/task/college-order') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const task = store.getTask(String(body.id || ''))
        if (!task) return json(res, { ok: false, message: '找不到任务' }, 404)

        // 三种用法：
        //   · college + dir     → 单步上移/下移（reorder，绝不丢单位）
        //   · order 数组        → 整体重排（默认 reorder：只调顺序不丢单位）
        //   · order + replace   → 精确设定最终名单（没提到的一律移出）
        const r = body.college && body.dir
          ? store.moveCollege(task.id, String(body.college), body.dir === 'up' ? 'up' : 'down')
          : store.setCollegeOrder(task.id, body.order, { mode: body.mode === 'replace' ? 'replace' : 'reorder' })

        if (!r.ok) return json(res, { ok: false, message: r.reason || '调整失败' }, 400)
        if (body.college && body.dir) {
          logger('info', `GUI 调整合并顺序：「${task.name}」${body.college} ${body.dir === 'up' ? '上移' : '下移'}`)
        } else {
          logger('info', `GUI 调整合并顺序：「${task.name}」→ ${r.colleges.join(' > ')}` +
            (r.removed && r.removed.length ? `（移出 ${r.removed.join('、')}）` : ''))
        }
        return json(res, {
          ok: true,
          message: r.removed && r.removed.length
            ? `合并顺序已更新（移出 ${r.removed.length} 个）`
            : '合并顺序已更新',
          colleges: r.colleges,
          removed: r.removed || [],
          task: taskView(store, engine, store.getTask(task.id)),
        })
      }

      // ---- 改任务设置（表头行 / 名称 / 目标学院）----
      if (req.method === 'POST' && p === '/api/task/update') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const task = store.getTask(String(body.id || ''))
        if (!task) return json(res, { ok: false, message: '找不到任务' }, 404)

        const changes = []
        let migration = null
        let workbenchLink = null
        let warnings = []

        // 改名称 / 优先级 / 自动汇总
        if (body.name !== undefined) {
          const next = String(body.name || '').trim()
          if (!next) return json(res, { ok: false, message: '任务名称不能为空' }, 400)
          if (next !== task.name) {
            const dup = store.listTasks({ scope: 'active' }).find(x => x.id !== task.id && x.name === next)
            if (dup) return json(res, { ok: false, message: `已有同名任务：${next}` }, 400)
            task.name = next
            changes.push(`名称 → ${next}`)
          }
        }
        if (body.priority !== undefined) {
          task.priority = Number(body.priority) || 0
          changes.push(`优先级 → ${task.priority}`)
        }
        if (body.autoAggregate !== undefined) {
          task.autoAggregate = !!body.autoAggregate
          changes.push(`自动汇总 → ${task.autoAggregate ? '开' : '关'}`)
        }

        // 关联/更换/取消工作台待办
        if (Object.prototype.hasOwnProperty.call(body, 'workbenchTaskId')) {
          const wanted = String(body.workbenchTaskId || '').trim()
          if (!wanted) {
            if (task.workbenchTaskId) {
              task.workbenchTaskId = ''
              task.workbenchTaskTitle = ''
              changes.push('取消工作台关联')
            }
          } else {
            const wb = getWorkbenchTask(cfg.rootDir, wanted)
            if (!wb) return json(res, { ok: false, message: '关联的工作台任务不存在' }, 400)
            if (wb.collectorTaskId && wb.collectorTaskId !== task.id) {
              return json(res, { ok: false, message: `这个工作台任务已关联另一个收集任务：${wb.collectorTaskId}` }, 400)
            }
            const linked = store.listTasks({ scope: 'active' })
              .find(x => x.id !== task.id && x.workbenchTaskId === wb.id)
            if (linked) {
              return json(res, { ok: false, message: `这个工作台任务已有一个收集任务：${linked.name}` }, 400)
            }
            const currentName = task.name
            if (wb.title !== currentName && !wb.folderPath) {
              return json(res, {
                ok: false,
                message: `工作台任务还没有资料夹，收集任务名必须与它一致：${wb.title}`
              }, 400)
            }
            task.workbenchTaskId = wb.id
            task.workbenchTaskTitle = wb.title
            changes.push(`关联工作台 → ${wb.title}`)

            if (wb.folderPath) {
              const oldFolder = store.taskFolderPath(task)
              const nextFolder = path.isAbsolute(wb.folderPath) ? wb.folderPath : path.join(cfg.rootDir, wb.folderPath)
              if (path.resolve(oldFolder).toLowerCase() !== path.resolve(nextFolder).toLowerCase()) {
                if (body.mergeFolder) {
                  migration = store.migrateTaskFolder(task, nextFolder)
                  changes.push(`迁移旧资料夹 → ${wb.folderPath}（复制 ${migration.copied} 个）`)
                } else {
                  task.folderPath = nextFolder
                  changes.push(`资料夹 → ${wb.folderPath}（旧资料夹文件未迁移）`)
                  warnings.push('旧资料夹文件没有迁移；新收文件会进工作台资料夹，旧文件仍按原进度路径读取')
                }
              }
            } else {
              warnings.push('工作台任务还没有资料夹；请先在工作台点「打开任务文件夹」创建，否则两边仍可能各建一个')
            }
            workbenchLink = await bindCollectorTask(cfg.rootDir, wb.id, task.id)
          }
        }


        // 文件收集任务改「文件名关键词」
        if (body.fileKeywords !== undefined && task.kind === 'file') {
          const kws = parseKeywords(body.fileKeywords)
          if (!kws.length) return json(res, { ok: false, message: '至少要保留一个关键词，否则任务收不到任何文件' }, 400)
          task.fileKeywords = kws
          changes.push(`关键词 → ${kws.join('/')}`)
        }

        if (body.headerRow !== undefined && task.kind !== 'file') {
          const spec = parseHeaderRowSpec(body.headerRow)
          const sample = path.isAbsolute(task.samplePath)
            ? task.samplePath
            : path.join(cfg.rootDir, task.samplePath)
          const header = readHeaderRow(sample, undefined, spec)
          if (!header.length) {
            const where = typeof spec === 'number' ? `第 ${spec + 1} 行` : '自动识别的行'
            return json(res, { ok: false, message: `样表${where}读不到内容，未改动。请先用「表头预览」确认。` }, 400)
          }
          // 同创建：钉到「盖章/签字栏」或格子明显偏少的行 → 拒绝，防止基准列名变成签名标签
          const rowChoice = checkHeaderRowChoice(readAllRows(sample), spec)
          if (!rowChoice.ok) {
            return json(res, {
              ok: false,
              message: `未改动：${rowChoice.message}` +
                (rowChoice.suggestedRow ? `表头行应改成第 ${rowChoice.suggestedRow} 行。` : ''),
            }, 400)
          }
          task.headerRow = typeof spec === 'number' ? spec + 1 : 'auto'
          task.header = header
          task.fingerprint = fingerprintOf(header)
          changes.push(`表头行 → ${typeof spec === 'number' ? `第 ${spec + 1} 行` : '自动'}`)
        }

        // 标题行 / 签名栏：可以改成 'auto'，也可以是行号数组（签名栏允许多行）
        if (body.titleRows !== undefined && task.kind !== 'file') {
          const spec = parseRowSpecList(body.titleRows)
          task.titleRows = spec === 'auto' ? 'auto' : spec
          changes.push(`标题行 → ${spec === 'auto' ? '自动' : spec.length ? `第 ${spec.join('、')} 行` : '无'}`)
        }
        if (body.signatureRows !== undefined && task.kind !== 'file') {
          const spec = parseRowSpecList(body.signatureRows)
          task.signatureRows = spec === 'auto' ? 'auto' : spec
          changes.push(`签名栏 → ${spec === 'auto' ? '自动' : spec.length ? `第 ${spec.join('、')} 行` : '无'}`)
        }
        if (body.keepTitle !== undefined) {
          task.keepTitle = !!body.keepTitle
          changes.push(`标题${task.keepTitle ? '搬进' : '不搬进'}汇总`)
        }
        if (body.keepSignature !== undefined) {
          task.keepSignature = !!body.keepSignature
          changes.push(`签名栏${task.keepSignature ? '搬进' : '不搬进'}汇总`)
        }

        if (Array.isArray(body.colleges) && body.colleges.length) {
          const next = body.colleges.map(String).filter(Boolean)
          // 已经交了的学院不能被移除，否则进度会莫名其妙丢
          const p = store.getProgress(task, { create: false })
          const submitted = (task.colleges || []).filter((c) => p?.colleges?.[c]?.status === 'submitted')
          const lost = submitted.filter((c) => !next.includes(c))
          if (lost.length) {
            return json(res, { ok: false, message: `这些学院已交表，不能移除：${lost.join('、')}` }, 400)
          }
          // 走 setCollegeOrder 的 replace 模式：数组顺序 = 合并顺序，且自动补进度条目
          const r = store.setCollegeOrder(task.id, next, { mode: 'replace' })
          if (!r.ok) return json(res, { ok: false, message: r.reason }, 400)
          const added = next.filter((c) => !(task.colleges || []).includes(c))
          changes.push(`目标学院 → ${next.length} 个（顺序：${r.colleges.join(' > ')}）`)
          if (added.length) changes.push(`新增 ${added.join('、')}`)
        }

        store.saveTasks()
        logger('info', `GUI 修改任务「${task.name}」：${changes.join('；') || '(无变化)'}`)
        return json(res, {
          ok: true,
          message: changes.length ? `已更新：${changes.join('；')}` : '没有需要修改的内容',
          task: taskView(store, engine, task),
          migration,
          workbenchLink,
          warnings,
        })
      }

      // ---- 待确认 ----
      if (req.method === 'POST' && p === '/api/pending/clear') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const index = Number(body.index)
        // hard=true → 彻底忽略（永不参与识别、从界面隐藏）
        const level = body.hard ? 'hard' : 'soft'
        const list = store.listPending()
        const entry = list[index]
        if (!entry) return json(res, { ok: false, message: '序号无效' }, 400)
        store.markIgnored(entry.filePath, entry.fileName, level === 'hard' ? 'hard-ignore' : 'manual-ignore', level)
        logger('info', `GUI ${level === 'hard' ? '彻底忽略' : '忽略'}：${entry.fileName}`)
        return json(res, {
          ok: true,
          message: level === 'hard' ? '已彻底忽略（不会再被识别）' : '已忽略（可在「已忽略」里恢复）',
        })
      }
      if (req.method === 'POST' && p === '/api/pending/resolve') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const index = Number(body.index)
        const task = store.getTask(String(body.taskId || ''))
        if (!task) return json(res, { ok: false, message: '请选择任务' }, 400)
        if (!body.college) return json(res, { ok: false, message: '请选择学院' }, 400)
        const ok = store.resolvePending(index, task.id, String(body.college))
        return json(res, { ok, message: ok ? '已指派' : '指派失败' })
      }

      // ---- 清理待确认里的失效条目 ----
      if (req.method === 'POST' && p === '/api/pending/prune') {
        store.reload()
        const n = store.prunePending({ archiveRoot: cfg.settings.archiveRoot })
        return json(res, { ok: true, message: n ? `已清理 ${n} 个失效条目` : '没有需要清理的条目' })
      }

      // ---- 已收文件：移除某一份 ----
      if (req.method === 'POST' && p === '/api/task/unassign') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const task = store.getTask(String(body.taskId || ''))
        if (!task) return json(res, { ok: false, message: '任务不存在' }, 400)
        const college = String(body.college || '')
        const filePath = String(body.filePath || '')
        if (!college || !filePath) return json(res, { ok: false, message: '缺少学院或文件' }, 400)

        const r = store.removeSubmission(task.id, college, filePath, {
          deleteCopy: body.delete_copy === true || body.delete_copy === 1,
        })
        if (!r.ok) return json(res, { ok: false, message: r.reason || '移除失败' }, 400)
        logger('info', `GUI 移除已收文件：「${task.name}」/${college} ← ${path.basename(filePath)}（剩 ${r.remaining} 份${r.copyDeleted ? '，已删任务资料夹副本' : ''}）`)
        return json(res, {
          ok: true,
          message: (r.remaining > 0
            ? `已移除，该学院还剩 ${r.remaining} 份`
            : '已移除，该学院退回「未提交」') + (r.copyDeleted ? '；任务资料夹副本已删除' : '') +
            (r.copyError ? `（${r.copyError}）` : ''),
          copyDeleted: !!r.copyDeleted,
          copyError: r.copyError || '',
          task: taskView(store, engine, task),
        })
      }

      // ---- 文件收集：浏览某学院归档目录里的文件 ----
      // 为什么需要：内容读不出来的文件（照片、压缩包）没法靠关键词自动认领时，
      // 用户要能自己翻一遍、挑出需要的那份。这就是"预览 + 手动指派"的入口。
      if (req.method === 'POST' && p === '/api/file/browse') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const college = String(body.college || '')
        const source = String(body.source || 'college')
        if (source === 'college' && !college) return json(res, { ok: false, message: '请先选择学院' }, 400)

        const limit = Math.max(1, Math.min(500, Number(body.limit) || 100))
        let root = cfg.settings.archiveRoot
        let sub = college
        if (source === 'download') {
          root = cfg.settings.qqDownloadRoot
          sub = ''
        } else if (source === 'grad') {
          // 研究生处：分发文件、任务资料夹都在这棵树下
          root = path.join(cfg.settings.archiveRoot, '研究生处')
          sub = ''
        } else if (source === 'desktop') {
          root = desktopRoot()
          sub = ''
        } else if (source === 'sample') {
          root = path.dirname(store.samplesDir)
          sub = path.basename(store.samplesDir)
        } else if (source === 'task') {
          const t = body.taskId ? store.getTask(String(body.taskId)) : null
          if (t && typeof store.taskFolderPath === 'function') {
            root = path.dirname(store.taskFolderPath(t))
            sub = path.basename(store.taskFolderPath(t))
          } else {
            root = store.absTaskFolderRoot
            sub = ''
          }
        }
        const dir = path.join(root, sub)
        const files = browseCollegeFiles(root, sub, { limit })

        // 标注"这份已经被本任务收过了"，避免重复点
        let claimed = new Set()
        if (body.taskId) {
          const t = store.getTask(String(body.taskId))
          const pr = t ? store.getProgress(t, { create: false }) : null
          const st = pr?.colleges?.[college]
          const list = Array.isArray(st?.files) && st.files.length
            ? st.files
            : st?.filePath
              ? [{ filePath: st.filePath }]
              : []
          claimed = new Set(
            list.flatMap((f) => [f.filePath, f.sourcePath].filter(Boolean).map((x) => path.resolve(x).toLowerCase())),
          )
        }
        return json(res, {
          ok: true,
          college,
          source,
          dir,
          files: files.map((f) => ({ ...f, claimed: claimed.has(path.resolve(f.filePath).toLowerCase()) })),
        })
      }

      // ---- 文件收集：把挑中的文件登记为「某任务 / 某学院已收」----
      if (req.method === 'POST' && p === '/api/file/assign') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const task = store.getTask(String(body.taskId || ''))
        if (!task) return json(res, { ok: false, message: '请选择任务' }, 400)
        const college = String(body.college || '')
        if (!college) return json(res, { ok: false, message: '请选择学院' }, 400)
        const filePath = String(body.filePath || '')
        if (!filePath || !fs.existsSync(filePath)) {
          return json(res, { ok: false, message: '文件不存在（可能已被移走）' }, 404)
        }
        const r = store.addSubmission(task.id, college, filePath, { similarity: null, manual: true })
        if (!r.ok) return json(res, { ok: false, message: r.reason || '收进来失败' }, 400)
        logger('info', `GUI 手动收文件：「${task.name}」/${college} ← ${path.basename(filePath)}（该学院共 ${r.files} 份）`)
        return json(res, {
          ok: true,
          message: r.added ? `已收进来（该学院共 ${r.files} 份）` : '这份已经在里面了',
          task: taskView(store, engine, store.getTask(task.id)),
        })
      }

      // ---- 文件收集：在资源管理器里定位/打开某个文件（"预览"）----
      // 压缩包、照片没有统一的预览方式，直接调系统默认程序最省事。
      if (req.method === 'POST' && p === '/api/file/reveal') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const abs = path.resolve(String(body.filePath || ''))
        const allowed = [
          path.resolve(store.absOutputDir),
          path.resolve(store.absTaskFolderRoot),
          path.resolve(cfg.settings.archiveRoot),
          path.resolve(cfg.settings.qqDownloadRoot),
          path.resolve(desktopRoot()),
          path.resolve(store.samplesDir),
          path.resolve(cfg.rootDir, 'QQ_files'),
        ]
        if (!allowed.some((a) => abs === a || abs.startsWith(a + path.sep))) {
          return json(res, { ok: false, message: '只允许打开收集目录内的文件' }, 403)
        }
        if (!fs.existsSync(abs)) return json(res, { ok: false, message: `文件不存在：${abs}` }, 404)

        try {
          const { spawn } = require('node:child_process')
          // 单个字符串参数的形式对中文路径最稳（explorer 自己解析 /select,）
          spawn('explorer.exe', [`/select,${abs}`], { detached: true, stdio: 'ignore' }).unref()
        } catch (err) {
          return json(res, { ok: false, message: `打开失败：${err.message}` }, 500)
        }
        logger('info', `GUI 定位文件：${abs}`)
        return json(res, { ok: true, message: '已在资源管理器中定位', path: abs })
      }

      // ---- 已收文件：撤销"已忽略" ----
      if (req.method === 'POST' && p === '/api/pending/unignore') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        const ok = store.unmarkIgnored(String(body.filePath || ''))
        return json(res, { ok, message: ok ? '已恢复，将重新参与识别' : '没找到该忽略记录' })
      }

      // ---- 已忽略：把「忽略」升级为「彻底忽略」（第二步，不可恢复）----
      if (req.method === 'POST' && p === '/api/ignored/promote') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        if (body.filePath) {
          const ok = store.promoteIgnored(String(body.filePath), 'promoted-to-hard')
          return json(res, {
            ok,
            message: ok ? '已彻底忽略：从列表消失，不再参与识别' : '这条已经是彻底忽略了',
            ignored: store.listIgnored(),
          })
        }
        const n = store.promoteAllIgnoredToHard()
        logger('info', `GUI 全部彻底忽略：${n} 条`)
        return json(res, {
          ok: true,
          message: n ? `已把 ${n} 条升级为彻底忽略` : '没有可升级的条目（列表里都已经是彻底忽略了）',
          ignored: store.listIgnored(),
        })
      }

      // ---- 已忽略：彻底删除记录（第二步的收尾，不可恢复）----
      // ⚠️ 只允许删已 hard 的条目；soft 必须先「彻底忽略」升级，两步走防误删。
      //    只删名单记录，磁盘文件不动。
      if (req.method === 'POST' && p === '/api/ignored/purge') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        if (body.filePath) {
          const n = store.purgeIgnored(String(body.filePath))
          return json(res, {
            ok: n > 0,
            message: n > 0 ? '已彻底删除该记录' : '没找到可删除的「彻底忽略」记录（普通忽略请先点「彻底忽略」）',
            removed: n,
            ignored: store.listIgnored(),
          })
        }
        const n = store.purgeIgnored()
        logger('info', `GUI 彻底删除忽略记录：${n} 条`)
        return json(res, {
          ok: true,
          message: n ? `已彻底删除 ${n} 条记录` : '没有可彻底删除的记录',
          removed: n,
          ignored: store.listIgnored(),
        })
      }

      // ---- 归档任务：彻底删除（第二步，不可恢复）----
      if (req.method === 'POST' && p === '/api/task/purge') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        if (body.all) {
          const n = store.purgeAllArchivedTasks()
          logger('info', `GUI 彻底删除全部归档任务：${n} 个`)
          return json(res, { ok: true, message: n ? `已彻底删除 ${n} 个归档任务` : '归档区本来就是空的', removed: n })
        }
        const r = store.purgeTask(String(body.id || ''))
        if (!r.ok) return json(res, { ok: false, message: r.reason }, 400)
        logger('info', `GUI 彻底删除归档任务「${r.name}」`)
        return json(res, { ok: true, message: '已彻底删除（记录已抹掉，磁盘文件未动）' })
      }

      // ---- 设置 ----
      if (req.method === 'POST' && p === '/api/config') {
        const body = JSON.parse(await readBody(req))
        store.reload()
        if (body.threshold !== undefined) {
          const t = Number(body.threshold)
          if (!Number.isFinite(t) || t < 0.3 || t > 1) return json(res, { ok: false, message: '阈值需在 0.3~1 之间' }, 400)
          store.config.threshold = t
        }
        if (body.outputDir) {
          const d = String(body.outputDir)
          const abs = path.isAbsolute(d) ? d : path.join(cfg.rootDir, d)
          try {
            fs.mkdirSync(abs, { recursive: true })
          } catch (err) {
            return json(res, { ok: false, message: `输出目录不可写：${err.message}` }, 400)
          }
          store.config.outputDir = d
        }
        if (body.autoAggregate !== undefined) store.config.autoAggregate = !!body.autoAggregate
        if (body.notifyEnabled !== undefined) store.config.notify = { ...(store.config.notify || {}), enabled: !!body.notifyEnabled }
        if (Array.isArray(body.defaultColleges)) store.config.defaultColleges = body.defaultColleges.map(String)

        // --- 任务资料夹设置 ---
        if (body.taskFolderRoot !== undefined) {
          const d = String(body.taskFolderRoot || '').trim()
          if (!d) return json(res, { ok: false, message: '任务资料夹根目录不能为空' }, 400)
          const abs = path.isAbsolute(d) ? d : path.join(cfg.rootDir, d)
          try {
            fs.mkdirSync(abs, { recursive: true })
          } catch (err) {
            return json(res, { ok: false, message: `任务资料夹根目录不可写：${err.message}` }, 400)
          }
          store.config.taskFolderRoot = d
        }
        if (body.taskFolderMode !== undefined) {
          const m = String(body.taskFolderMode)
          if (!['copy', 'move', 'off'].includes(m)) return json(res, { ok: false, message: '收集方式只能是 copy/move/off' }, 400)
          store.config.taskFolderMode = m
        }
        if (body.aggregateIntoTasksFolder !== undefined) {
          store.config.aggregateIntoTasksFolder = !!body.aggregateIntoTasksFolder
        }

        store.saveConfig()
        return json(res, { ok: true, message: '设置已保存' })
      }

      // ---- 在资源管理器里打开任务资料夹 ----
      // 只允许打开"收集器管得着"的目录：任务资料夹根目录 或 输出目录。
      if (req.method === 'POST' && p === '/api/folder/open') {
        const body = JSON.parse(await readBody(req))
        store.reload()

        let target = null
        if (body.taskId) {
          const task = store.getTask(String(body.taskId))
          if (!task) return json(res, { ok: false, message: '找不到任务' }, 404)
          try {
            target = store.ensureTaskFolder(task) // 不存在就顺手建出来
          } catch (err) {
            return json(res, { ok: false, message: err.message }, 400)
          }
        } else {
          target = store.absTaskFolderRoot
          try { fs.mkdirSync(target, { recursive: true }) } catch { /* 下面统一校验 */ }
        }

        const abs = path.resolve(target)
        // 白名单：任务资料夹根目录 / 输出目录 / 项目根目录下的 QQ_files
        const allowed = [
          path.resolve(store.absTaskFolderRoot),
          path.resolve(store.absOutputDir),
          path.resolve(cfg.rootDir, 'QQ_files'),
        ]
        if (!allowed.some((a) => abs === a || abs.startsWith(a + path.sep))) {
          return json(res, { ok: false, message: '只允许打开任务资料夹或输出目录' }, 403)
        }
        if (!fs.existsSync(abs)) return json(res, { ok: false, message: `目录不存在：${abs}` }, 404)

        try {
          // explorer 打开目录；路径带中文没问题（用数组参数避免引号转义问题）
          const { spawn } = require('node:child_process')
          spawn('explorer.exe', [abs], { detached: true, stdio: 'ignore' }).unref()
        } catch (err) {
          return json(res, { ok: false, message: `打开失败：${err.message}` }, 500)
        }
        logger('info', `GUI 打开资料夹：${abs}`)
        return json(res, { ok: true, message: '已在资源管理器中打开', path: abs })
      }

      // ---- 下载文件（汇总产物 / 已收原表）----
      // 允许范围：输出目录 + 任务资料夹（汇总现在默认落在任务资料夹里）。
      if (req.method === 'GET' && p === '/api/download') {
        const file = url.searchParams.get('file') || ''
        const abs = path.resolve(file)
        const allowed = [
          path.resolve(store.absOutputDir),
          path.resolve(store.absTaskFolderRoot),
          path.resolve(cfg.rootDir, 'QQ_files'),
        ]
        if (!allowed.some((a) => abs === a || abs.startsWith(a + path.sep))) {
          return json(res, { ok: false, message: '只允许下载收集目录内的文件' }, 403)
        }
        if (!fs.existsSync(abs)) return json(res, { ok: false, message: '文件不存在' }, 404)
        const buf = fs.readFileSync(abs)
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}`,
          'Content-Length': buf.length,
        })
        return res.end(buf)
      }

      return json(res, { ok: false, message: `未知接口 ${req.method} ${p}` }, 404)
    } catch (err) {
      logger('error', `GUI 请求异常 ${p}: ${err.message}`)
      return json(res, { ok: false, message: err.message }, 500)
    }
  })

  const host = store.config.uiHost || '127.0.0.1'
  const port = portOverride || store.config.uiPort || 6910

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') logger('error', `端口 ${port} 被占用——可能界面已在运行`)
    else logger('error', `HTTP 服务错误: ${err.message}`)
    process.exit(1)
  })

  server.listen(port, host, () => {
    logger('info', '────────── 收集任务界面已启动 ──────────')
    logger('info', `打开：http://${host}:${port}`)
    logger('info', `任务数：${store.listTasks({ scope: 'active' }).length}（归档 ${store.listArchivedTasks().length}）　输出目录：${store.absOutputDir}`)
    logger('info', '─────────────────────────────────────')
    // 启动先补一轮：界面重启前落盘、还没被认领的文件不用再等 15 秒
    setTimeout(() => rescanArchive('启动'), 300)
  })

  const shutdown = () => { logger('info', '关闭界面...'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('uncaughtException', (e) => logger('error', `uncaughtException: ${e.stack || e.message}`))
}

main().catch((err) => {
  console.error(`✗ 界面启动失败: ${err.stack || err.message}`)
  process.exit(1)
})
