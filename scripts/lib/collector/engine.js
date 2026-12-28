'use strict'
/**
 * engine.js — 收集引擎
 *
 * 职责：拿到一个「刚归档的文件」→ 认表头 → 归属到某个任务 → 更新进度
 *       → 交齐则自动汇总 → QQ 通知。
 *
 * ⚠️ 与需求文档的关键差异（优化点）：
 *   需求原方案用 chokidar 监听 QQ_files 目录。本机 **装不了 npm 包**，
 *   而且监听文件系统本身也绕远路：归档出口**已经知道**文件何时落盘、
 *   落在哪个学院。所以改为**直接由归档出口调用**，零依赖、零延迟、零漏看。
 */

const fs = require('node:fs')
const path = require('node:path')
const { readSheetRows } = require('../xlsx-reader')
const { headerSet, jaccard } = require('./fingerprint')
const { mergeSubmissions, readHeaderRow, parseHeaderRowSpec } = require('./aggregate')
const { sortColleges } = require('../college-order')

/** 能读的表格格式：.xls 由 xlsx-reader 按需转成临时 .xlsx 后再解析。 */
const READABLE_EXT = new Set(['.xlsx', '.xls'])
const KNOWN_TABLE_EXT = new Set(['.xlsx', '.xls', '.csv', '.et'])

/** 两个路径是否指向同一文件（大小写、分隔符、相对/绝对都要兼容） */
function pathEquals(a, b) {
  if (!a || !b) return false
  try {
    return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  } catch {
    return String(a) === String(b)
  }
}

function isTableFile(p) {
  return KNOWN_TABLE_EXT.has(path.extname(String(p || '')).toLowerCase())
}
function isReadableTable(p) {
  return READABLE_EXT.has(path.extname(String(p || '')).toLowerCase())
}

/** 递归列出目录里的表格文件，按修改时间**从新到旧**，可限定只取某时间之后的。 */
function listTableFiles(dir, { since = 0, limit = 50 } = {}) {
  const out = []
  const walk = (d, depth = 0) => {
    if (depth > 4) return
    let entries
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        walk(p, depth + 1)
      } else if (isTableFile(p)) {
        let st
        try {
          st = fs.statSync(p)
        } catch {
          continue
        }
        if (since && st.mtimeMs < since) continue
        out.push({ path: p, mtimeMs: st.mtimeMs })
      }
    }
  }
  walk(dir)
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out.slice(0, limit).map((x) => x.path)
}

/**
 * 文件收集用的"任意文件"列表器。
 *
 * 与 listTableFiles 的唯一差别：**不按扩展名过滤**（zip/rar/docx/照片都要）。
 * 只排除下载过程中的临时文件和我们自己的日志，避免把半截文件收进来。
 */
const JUNK_EXT = new Set(['.part', '.tmp', '.crdownload'])
function isJunkFile(p) {
  const ext = path.extname(String(p || '')).toLowerCase()
  if (JUNK_EXT.has(ext)) return true
  const base = path.basename(String(p || '')).toLowerCase()
  return base === 'archive-error.log' || base.startsWith('.')
}

function listAnyFiles(dir, { since = 0, limit = 200 } = {}) {
  const out = []
  const walk = (d, depth = 0) => {
    if (depth > 3) return
    let entries
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        walk(p, depth + 1)
        continue
      }
      if (isJunkFile(p)) continue
      let st
      try {
        st = fs.statSync(p)
      } catch {
        continue
      }
      if (since && st.mtimeMs < since) continue
      out.push({ path: p, mtimeMs: st.mtimeMs, size: st.size })
    }
  }
  walk(dir)
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out.slice(0, limit)
}

/**
 * 列出某个学院归档目录里的文件（给界面的「浏览 / 指派」用）。
 * @param {string} archiveRoot
 * @param {string} college
 * @param {{limit?:number}} [opts]
 */
function browseCollegeFiles(archiveRoot, college, { limit = 100 } = {}) {
  const dir = path.join(archiveRoot, String(college || ''))
  return listAnyFiles(dir, { limit }).map((x) => ({
    filePath: x.path,
    fileName: path.basename(x.path),
    size: x.size,
    at: new Date(x.mtimeMs).toISOString(),
    isTable: isTableFile(x.path),
  }))
}

class CollectorEngine {
  constructor({ store, contacts, logger, notifier }) {
    this.store = store
    this.contacts = contacts
    this.log = logger || (() => {})
    this.notify = notifier || null
  }

  /** units 表是唯一单位顺序源；每次排序前先让 Contacts 把最新顺序注入 college-order。 */
  orderedColleges(list) {
    try {
      if (this.contacts && typeof this.contacts.units === 'function') this.contacts.units()
    } catch { /* 联系人表暂时读不到时保留上一次顺序 */ }
    return sortColleges(list || [])
  }

  /** 该任务是不是「文件收集」任务（见 Store.isFileTask）。 */
  isFileTask(task) {
    return typeof this.store.isFileTask === 'function'
      ? this.store.isFileTask(task)
      : String(task?.kind || '') === 'file'
  }

  /** 任务的文件名关键词（数组；字符串也兼容，按 , ， ; 空格 拆） */
  keywordsOf(task) {
    const raw = task?.fileKeywords
    const list = Array.isArray(raw)
      ? raw
      : typeof raw === 'string'
        ? raw.split(/[,，;；\s]+/)
        : []
    const seen = new Set()
    const out = []
    for (const k of list) {
      const s = String(k || '').trim().toLowerCase()
      if (!s || seen.has(s)) continue
      seen.add(s)
      out.push(s)
    }
    return out
  }

  /**
   * 按**文件名**找文件收集任务。
   *
   * 为什么只能按名字：zip/rar/docx/照片的内容读不出来，没有表头可比对。
   * 所以约定"分发时就规定好命名"，回传时按名字认领 —— 这是唯一可行的路子。
   *
   * 匹配规则（用户确认）：
   *   · 文件名**包含任一关键词**即算命中（大小写不敏感）；
   *   · 该学院必须在任务的目标单位里（colleges 为空视作不限）；
   *   · 多个任务同时命中时：命中关键词多的优先，同分按 priority 大的优先。
   *
   * 没设关键词的文件任务**不参与**自动匹配（否则空关键词会抢走所有文件）。
   *
   * @param {string} fileName
   * @param {{college?:string|null}} [opts]
   * @returns {{task:object|null, hits:number, matched:string[]}}
   */
  matchFileTask(fileName, { college = null } = {}) {
    const name = String(fileName || '').toLowerCase()
    if (!name) return { task: null, hits: 0, matched: [] }

    let best = null
    let bestHits = 0
    let bestPriority = -Infinity
    let bestMatched = []

    for (const t of this.store.listTasks({ activeOnly: true })) {
      if (!this.isFileTask(t)) continue
      if (t.archivedAt) continue
      const kws = this.keywordsOf(t)
      if (!kws.length) continue

      const targets = Array.isArray(t.colleges) ? t.colleges : []
      if (college && targets.length && !targets.includes(college)) continue

      const matched = kws.filter((k) => name.includes(k))
      if (!matched.length) continue

      const pr = Number(t.priority) || 0
      if (matched.length > bestHits || (matched.length === bestHits && pr > bestPriority)) {
        best = t
        bestHits = matched.length
        bestPriority = pr
        bestMatched = matched
      }
    }
    return { task: best, hits: bestHits, matched: bestMatched }
  }

  /**
   * 尝试按文件名认领给某个文件收集任务。
   * @param {{filePath:string, college:string, fileName?:string}} info
   * @param {{deferAggregate?:boolean}} [opts]
   * @returns {Promise<object|null>} 认领结果；没有命中返回 null（调用方继续走原逻辑）
   */
  async claimFileTask(info, { deferAggregate = false } = {}) {
    const fileName = info.fileName || path.basename(info.filePath)
    const m = this.matchFileTask(fileName, { college: info.college })
    if (!m.task) return null
    return this.registerFileTask(m.task, { ...info, fileName }, {
      hits: m.hits,
      matched: m.matched,
      deferAggregate,
    })
  }

  /**
   * 把一个文件登记到文件收集任务的某学院名下。
   *
   * 与表格分支的区别：不读表头、不算相似度，命中什么关键词就记什么。
   * 其余（幂等、多份追加、收进任务资料夹、收齐自动归集）与表格任务一致。
   */
  async registerFileTask(task, info, { matched = [], deferAggregate = false } = {}) {
    const { filePath, college } = info
    const fileName = info.fileName || path.basename(filePath)

    // 幂等：同一学院同一文件重复喂（重启对账 / 补归档）不重复登记
    const p = this.store.getProgress(task, { create: false })
    const prev = p?.colleges?.[college]
    const isSameAlready =
      prev && prev.status === 'submitted' && prev.filePath &&
      (pathEquals(prev.filePath, filePath) ||
        (Array.isArray(prev.files) &&
          prev.files.some((f) => f && (pathEquals(f.filePath, filePath) || pathEquals(f.sourcePath, filePath)))))
    if (isSameAlready) {
      return {
        handled: true,
        duplicate: true,
        taskId: task.id,
        task: task.name,
        college,
        similarity: null,
        complete: this.isComplete(task),
        aggregated: null,
      }
    }

    const r = typeof this.store.addSubmission === 'function'
      ? this.store.addSubmission(task.id, college, filePath, { similarity: null, manual: false })
      : { ok: false, reason: 'store 不支持 addSubmission' }

    if (!r.ok) {
      this.store.addPending({
        filePath, college, fileName, at: new Date().toISOString(),
        reason: `命中文件任务「${task.name}」但登记失败：${r.reason || '未知原因'}`,
      })
      this.log('warn', `文件收集：${fileName} → 「${task.name}」登记失败：${r.reason}`)
      return { handled: false, reason: 'register-failed' }
    }

    this.log(
      'info',
      `文件收集：${fileName} → 「${task.name}」（${college}，命中关键词 ${matched.join('/') || '-'}` +
        `，该学院共 ${r.files} 份）`,
    )

    const done = this.isComplete(task)
    let aggregated = null
    if (done && !deferAggregate &&
        (this.store.config.autoAggregate !== false || task.autoAggregate === true)) {
      aggregated = await this.aggregate(task, { trigger: 'auto' })
    }
    return {
      handled: true,
      kind: 'file',
      taskId: task.id,
      task: task.name,
      college,
      similarity: null,
      matched,
      complete: done,
      aggregated,
    }
  }

  /** 从样表读出基准表头（尊重任务的表头行设置）。 */
  sampleHeader(task) {
    const p = path.isAbsolute(task.samplePath)
      ? task.samplePath
      : path.join(this.store.rootDir, task.samplePath)
    return readHeaderRow(p, undefined, parseHeaderRowSpec(task.headerRow))
  }

  /** 任务的表头行设置（'auto' 或 0 基行号）。 */
  headerSpecOf(task) {
    return parseHeaderRowSpec(task?.headerRow)
  }

  /**
   * 用表头在活跃任务里找最匹配的一个。
   *
   * ⚠️ 传了 college 就**必须**按目标学院先过滤候选：
   *   两个任务表头相近时，若不过滤，先建的那个会把后建任务的文件全部抢走。
   *   实测复现：用户任务「样表」目标只有「示例大学」，却把示例A/示例I交回表
   *   认领走了，真正该收的任务一条都收不到。
   *
   * @param {string[]} header
   * @param {object} [opts]
   * @param {string} [opts.college] 文件来自哪个学院；给了就只在该学院的目标任务里挑
   * @returns {{task, similarity, runnerUp}}
   */
  matchByHeader(header, { college = null } = {}) {
    const want = headerSet(header)
    if (!want.size) return { task: null, similarity: 0, runnerUp: 0 }

    let best = null
    let bestSim = 0
    let runnerUp = 0
    for (const t of this.store.listTasks({ activeOnly: true })) {
      const targets = Array.isArray(t.colleges) ? t.colleges : []
      // 目标学院不含这个学院 → 不参与竞争（colleges 为空视作"不限学院"）
      if (college && targets.length && !targets.includes(college)) continue

      const sim = jaccard(want, headerSet(t.header || []))
      // 同分时按 priority 大的优先（需求里的"多任务冲突处理"）
      const better =
        sim > bestSim ||
        (sim === bestSim && best && (t.priority || 0) > (best.priority || 0))
      if (better) {
        runnerUp = bestSim
        best = t
        bestSim = sim
      } else if (sim > runnerUp) {
        runnerUp = sim
      }
    }
    return { task: best, similarity: bestSim, runnerUp }
  }

  /**
   * 处理一个刚归档的文件。**由归档出口直接调用**。
   * @param {{filePath:string, college:string, fileName?:string, senderName?:string}} info
   * @param {object} [opts]
   * @param {boolean} [opts.deferAggregate] 只更新进度、先不汇总。
   *        批量补齐（补归档 / 启动对账）时用：否则 N 个文件会触发 N 次汇总，
   *        正确但白做 N-1 次。调用方在批量结束后对每个已完成任务汇总一次即可。
   * @returns {Promise<object>} 处理结果（供日志/调试）
   */
  async onArchivedFile(info, { deferAggregate = false } = {}) {
    const { filePath, college } = info
    if (!filePath || !fs.existsSync(filePath)) return { handled: false, reason: '文件不存在' }

    // ⚠️ 这里**不再**因为"不是表格"就直接跳过：文件收集任务要收的就是
    //    zip/rar/docx/照片这些非表格文件。是否认领由下面的分支决定。
    const fileName = info.fileName || path.basename(filePath)

    // 任务自己生成的汇总稿：不再作为任何学院的“提交”收进来，
    // 否则会复制到学院子目录，形成“汇总的汇总”。
    const aggregateOwner = this.store.listTasks({ activeOnly: true })
      .find((t) => typeof this.store.isAggregateArtifact === 'function' && this.store.isAggregateArtifact(t, filePath))
    if (aggregateOwner) {
      return { handled: false, reason: 'aggregate-artifact', taskId: aggregateOwner.id, task: aggregateOwner.name }
    }

    // 用户已明确忽略过的文件：直接跳过，**不再进待确认**。
    // 这是"忽略过的表格反复出现"的修复点之一。
    if (typeof this.store.isIgnored === 'function' && this.store.isIgnored(filePath)) {
      return { handled: false, reason: 'ignored' }
    }

    // ⚠️ 已经被任意任务认领过的文件：直接当成已处理，**绝不重新进待确认**。
    // 否则会出现"文件明明已在「各学院已收」里，却又躺在待确认里"的怪象。
    if (typeof this.store.claimedPaths === 'function' && this.store.claimedPaths().has(path.resolve(filePath).toLowerCase())) {
      // 返回体保持与正常分支同构，方便调用方统一处理
      const owner = this.store.findClaimer ? this.store.findClaimer(filePath) : null
      return {
        handled: true,
        duplicate: true,
        reason: 'already-claimed',
        taskId: owner?.taskId || null,
        task: owner?.taskName || null,
        college: owner?.college || college,
        similarity: null,
        complete: owner?.taskId ? this.isComplete(this.store.getTask(owner.taskId)) : false,
        aggregated: null,
      }
    }

    if (!isReadableTable(filePath)) {
      // ⚠️ 非 .xlsx：**先让「文件收集」任务按文件名认领**（zip/rar/docx/照片都走这条），
      //    认不掉才落到原来的处理方式。
      const claimedFile = await this.claimFileTask({ filePath, college, fileName }, { deferAggregate })
      if (claimedFile) return claimedFile

      // 文件名像某个文件任务、但这个学院不在它的目标单位里 → 进待确认，让人看见。
      // 只对"关键词命中"的文件做，所以不会把群里的随手截图刷进待确认。
      const loose = this.matchFileTask(fileName, { college: null })
      if (loose.task) {
        this.store.addPending({
          filePath, college, fileName, at: new Date().toISOString(),
          reason: `文件名像「${loose.task.name}」，但「${college}」不在该任务的目标单位里`,
        })
        this.log('info', `文件收集：${fileName}（${college}）未认领 —— 学院不在「${loose.task.name}」的目标里`)
        return { handled: false, reason: 'college-not-target' }
      }

      if (isTableFile(filePath)) {
        // .xls/.csv/.et 这类表格我们读不了：如实标记，不假装成功
        this.store.addPending({
          filePath, college, fileName, at: new Date().toISOString(),
          reason: `暂不支持的文件格式（${path.extname(filePath)}），请另存为 .xlsx`,
        })
        this.log('warn', `收集：${fileName} 格式不支持（${path.extname(filePath)}），已记入待确认`)
        return { handled: false, reason: 'unsupported-format' }
      }

      // 既不是表格、也没有文件任务认领 → 静默跳过。
      // ⚠️ 故意**不**进待确认：群里随手发的截图/表情包会瞬间把待确认刷满。
      //    真要收某个文件，用户可以在文件收集页「浏览学院目录」里手动挑（/api/file/browse）。
      return { handled: false, reason: 'not-a-table' }
    }

    // 先按**自动**规则读表头来匹配任务，再用匹配上的任务自己的
    // 表头行设置复读一次 —— 因为"表头在第几行"是**任务级**的设定。
    let header
    try {
      header = readHeaderRow(filePath)
    } catch (err) {
      header = []
      this.log('warn', `收集：读表头失败 ${fileName}: ${err.message}`)
    }
    if (!header || !header.length) {
      // 读不到表头 → 这张表也可能就是要按文件名收的文件任务的材料
      const claimedFile = await this.claimFileTask({ filePath, college, fileName }, { deferAggregate })
      if (claimedFile) return claimedFile
      this.store.addPending({
        filePath, college, fileName, at: new Date().toISOString(), reason: '读不到表头',
      })
      return { handled: false, reason: 'no-header' }
    }

    const { task, similarity, runnerUp } = this.matchByHeader(header, { college })
    const threshold = Number(this.store.config.threshold) || 0.8

    // matchByHeader 已按学院过滤过；这里再兜一层（例如任务 colleges 为空却别处写入）
    const targets = Array.isArray(task?.colleges) ? task.colleges : []
    const offTarget = Boolean(task) && targets.length > 0 && !targets.includes(college)

    // 匹配到的任务若指定了表头行，用它复读一次。
    // 典型场景：表第 1 行是标题、第 2 行才是表头 —— 自动规则可能读成标题行，
    // 导致相似度偏低而认不出来。这里按任务设定纠正后再判一次。
    let usedHeaderRow = null
    if (task) {
      const spec = this.headerSpecOf(task)
      if (typeof spec === 'number') {
        try {
          const corrected = readHeaderRow(filePath, undefined, spec)
          if (corrected.length) {
            usedHeaderRow = spec + 1
            header = corrected
          }
        } catch { /* 保持自动读出来的那份 */ }
      }
    }

    // 用（可能已纠正的）表头重算相似度
    let sim = similarity
    if (usedHeaderRow !== null) {
      const re = this.matchByHeader(header, { college })
      sim = re.task && re.task.id === task.id ? re.similarity : similarity
    }

    if (!task || offTarget || sim < threshold) {
      // 表头认不出来 → 再给「文件收集」任务一次机会
      //（要收的可能就是一张表头完全不同的表格，只是靠文件名约定）
      const claimedFile = await this.claimFileTask({ filePath, college, fileName }, { deferAggregate })
      if (claimedFile) return claimedFile

      const reason = !task
        ? '没有匹配的任务'
        : offTarget
          ? `表头像「${task.name}」，但「${college}」不在该任务的目标学院里`
          : `最像「${task.name}」但相似度 ${sim.toFixed(2)} < ${threshold}`
      this.store.addPending({
        filePath, college, fileName, at: new Date().toISOString(),
        header, similarity: Number(sim.toFixed(3)),
        headerRow: usedHeaderRow,
        reason,
      })
      this.log('info', `收集：${fileName}（${college}）未认领 —— ${reason}`)
      return {
        handled: false,
        reason: offTarget ? 'college-not-target' : 'below-threshold',
        similarity: sim,
        runnerUp,
      }
    }

    // 归属到任务，更新进度
    const p = this.store.getProgress(task)
    const prev = p.colleges[college]

    // 幂等：同一个学院、同一个文件被重复喂进来（重启对账 / 重复回补 / 补归档）
    // 时不再重复登记，也**不重复触发汇总**。
    //
    // ⚠️ 必须**同时**比对 sourcePath：文件被收进任务资料夹后，
    // 登记的是副本路径；此时若再拿各学院目录里的**原路径**喂进来，
    // 只比 filePath 会认不出是同一份 → 又复制一遍、又汇总一次。
    const isSameAlready =
      prev && prev.status === 'submitted' && prev.filePath &&
      (pathEquals(prev.filePath, filePath) ||
        (Array.isArray(prev.files) &&
          prev.files.some((f) => f && (pathEquals(f.filePath, filePath) || pathEquals(f.sourcePath, filePath)))))
    if (isSameAlready) {
      return {
        handled: true,
        duplicate: true,
        taskId: task.id,
        task: task.name,
        college,
        similarity: sim,
        complete: this.isComplete(task),
        aggregated: null,
      }
    }

    // 同一学院、**不同文件** → 追加而不是覆盖。
    // 用户明确要求：某学院先交 25 级、又交 26 级，两版都要留下、汇总时合并。
    // 同时把文件收进任务资料夹（复制/移动，可关闭），失败不阻断登记。
    let storedPath = filePath
    let storedName = fileName
    try {
      if (typeof this.store.collectIntoTaskFolder === 'function') {
        const r = this.store.collectIntoTaskFolder(task, filePath, college)
        if (r && r.path) {
          storedPath = r.path
          storedName = path.basename(r.path)
        }
      }
    } catch (err) {
      this.log('warn', `收进任务资料夹失败（不影响登记）：${err.message}`)
    }

    const files = Array.isArray(prev?.files) ? prev.files.slice() : []
    if (prev?.filePath && !files.some((f) => pathEquals(f.filePath, prev.filePath))) {
      files.push({
        filePath: prev.filePath,
        fileName: prev.fileName,
        at: prev.at,
        similarity: prev.similarity,
      })
    }
    if (!files.some((f) => pathEquals(f.filePath, storedPath))) {
      files.push({
        filePath: storedPath,
        fileName: storedName,
        at: new Date().toISOString(),
        similarity: Number(sim.toFixed(3)),
        sourcePath: pathEquals(storedPath, filePath) ? undefined : filePath,
      })
    }

    p.colleges[college] = {
      status: 'submitted',
      // 单文件字段 = 最新一份（向后兼容旧界面/旧代码）
      filePath: storedPath,
      fileName: storedName,
      at: new Date().toISOString(),
      similarity: Number(sim.toFixed(3)),
      headerRow: usedHeaderRow,
      // 多文件字段 = 该学院的全部份数（汇总时都用）
      files,
      replaced: prev && prev.status === 'submitted' ? prev.fileName : undefined,
    }
    this.store.saveProgress()
    this.log(
      'info',
      `收集：${fileName} → 任务「${task.name}」（${college}，相似度 ${sim.toFixed(2)}` +
        `${usedHeaderRow ? `，表头第 ${usedHeaderRow} 行` : ''}，该学院共 ${files.length} 份）`,
    )

    const done = this.isComplete(task)
    let aggregated = null
    if (
      done &&
      !deferAggregate &&
      (this.store.config.autoAggregate !== false || task.autoAggregate === true)
    ) {
      aggregated = await this.aggregate(task, { trigger: 'auto' })
    }
    return {
      handled: true,
      taskId: task.id,
      task: task.name,
      college,
      similarity,
      complete: done,
      aggregated,
    }
  }

  /**
   * 对账：把「监听器 / 收集器关闭期间」已经落盘、但没被认领的文件补喂一遍。
   *
   * 为什么需要：归档出口只在**文件落盘的那一刻**调用 onArchivedFile。
   * 如果那一刻收集器不在（进程没开、或 collect 出口异常），
   * 文件就永远躺在 QQ_files 里没人认领，任务卡在"少一个学院"。
   * 监听器每次启动跑一遍这个，跨天/跨重启都能接上。
   *
   * @param {object} opts
   * @param {string} opts.archiveRoot  归档根目录
   * @param {string} [opts.taskId]     只对账某个任务
   * @param {number} [opts.perCollegeLimit] 每个学院最多看几个候选文件
   * @returns {Promise<Array>} 本次新认领的记录
   */
  async reconcile({ archiveRoot, taskId = null, perCollegeLimit = 50, includeSubmitted = false } = {}) {
    const out = []
    if (!archiveRoot) return out
    const tasks = this.store.listTasks({ activeOnly: true }).filter((t) => !taskId || t.id === taskId)
    const touched = new Set()

    // 对账前先清掉僵尸待确认（文件已删 / 已被认领），避免列表越来越长
    if (typeof this.store.prunePending === 'function') {
      const n = this.store.prunePending({ archiveRoot })
      if (n > 0) this.log('info', `对账：清理待确认里的失效条目 ${n} 个`)
    }

    // 一次性收集「已被任何任务认领」的文件路径，用于跳过重复识别
    const claimedPaths = this.store.claimedPaths
      ? this.store.claimedPaths()
      : new Set()

    for (const task of tasks) {
      // 只看任务建立之后落盘的文件，避免把历史文件反复翻出来
      const taskSince = Date.parse(task.createdAt || '') || 0
      for (const college of this.orderedColleges(task.colleges || [])) {
        const p = this.store.getProgress(task, { create: false })
        const st = p?.colleges?.[college]
        // 默认对账只补“还没交”的学院（监听器启动时的历史回填）。
        // 常驻扫描（includeSubmitted=true）还要盯已交学院之后新落盘的文件，
        // 否则学院交了旧版、又下载一版新的，收集器会一直当没看见。
        if (st?.status === 'submitted' && !includeSubmitted) continue
        const since = st?.status === 'submitted'
          ? Math.max(taskSince, (Date.parse(st.at || '') || 0) + 1)
          : taskSince

        // 文件收集任务要对账**任意文件**（zip/rar/照片）；表格任务仍只看表格。
        const files = this.isFileTask(task)
          ? listAnyFiles(path.join(archiveRoot, college), { since, limit: perCollegeLimit }).map((x) => x.path)
          : listTableFiles(path.join(archiveRoot, college), {
            since,
            limit: perCollegeLimit,
          })
        let claimed = 0
        for (const f of files) {
          // 用户忽略过的文件不再参与对账（否则"忽略过的表反复出现"）
          if (typeof this.store.isIgnored === 'function' && this.store.isIgnored(f)) continue
          // ⚠️ 已经被**任意**任务认领过的文件，不再重复识别。
          // 否则"某学院交齐了 A 表、但同目录下还有别任务的文件"时，
          // A 表会被反复扫进待确认 —— 正是用户反馈的"已在各学院已收里能看到，
          // 却又出现在待确认"。
          if (claimedPaths.has(path.resolve(f).toLowerCase())) continue
          let r
          try {
            // 先不汇总：等整轮对账跑完，每个任务只汇总一次
            r = await this.onArchivedFile({ filePath: f, college }, { deferAggregate: true })
          } catch (err) {
            this.log('warn', `对账识别异常 ${path.basename(f)}: ${err.message}`)
            continue
          }
          if (r && r.handled) {
            // 关键：`handled` 只代表"这个文件被某个任务认领成功"，
            // 不一定就是**当前**这个任务。onArchivedFile 内部会自己挑最匹配的任务，
            // 所以必须核对 taskId，否则会把别人任务认领的文件也记到本任务头上。
            if (r.taskId !== task.id) continue
            claimedPaths.add(path.resolve(f).toLowerCase())
            out.push({ task: task.name, college, file: f, duplicate: Boolean(r.duplicate) })
            if (!r.duplicate) {
              touched.add(task.id)
              claimed++
            }
            // 不 break：同一学院可能交了多份（25级+26级、或修改版），都要收进来。
            // 用 claimed 计数配合下面判断"该学院是否还有更多份"
            if (claimed >= perCollegeLimit) break
          }
        }
      }
    }

    // 对账结束：对变完整的任务统一汇总一次
    for (const id of touched) {
      const task = this.store.getTask(id)
      if (!task) continue
      if (!this.isComplete(task)) continue
      if (this.store.config.autoAggregate === false && task.autoAggregate !== true) continue
      try {
        await this.aggregate(task, { trigger: 'reconcile' })
        out.push({ task: task.name, aggregated: true })
      } catch (err) {
        this.log('warn', `对账后汇总失败「${task.name}」: ${err.message}`)
      }
    }
    return out
  }

  /** 目标学院是否都已提交（不含"待确认"） */
  isComplete(task) {
    const p = this.store.getProgress(task, { create: false })
    if (!p) return false
    const targets = task.colleges || []
    if (!targets.length) return false
    return targets.every((c) => p.colleges[c]?.status === 'submitted')
  }

  /**
   * 补汇总：把「其实已经收齐、但没有汇总产物」的任务找出来汇总掉。
   *
   * 为什么需要：正常流程是"最后一个学院到达时触发汇总"。
   * 但如果那一刻进程恰好不在（崩了/被关了），或者当时汇总抛错了，
   * 任务就永远停在 6/6 却**没有汇总表** —— 而且之后再没人交文件，
   * 没有任何事件会把它唤醒。跨天收集场景下这是真实风险。
   *
   * 幂等：已经有 `aggregated` 产物的任务直接跳过，不会重复汇总。
   * @returns {Promise<Array>} 本次补汇总的任务
   */
  async aggregatePending({ taskId = null } = {}) {
    const out = []
    for (const task of this.store.listTasks({ activeOnly: true })) {
      if (taskId && task.id !== taskId) continue
      const p = this.store.getProgress(task, { create: false })
      if (!p) continue
      if (p.aggregated) continue // 已有汇总产物
      if (!this.isComplete(task)) continue
      if (this.store.config.autoAggregate === false && task.autoAggregate !== true) continue
      try {
        const r = await this.aggregate(task, { trigger: 'reconcile-missed' })
        if (r?.ok) out.push({ task: task.name, outputPath: r.outputPath, rowCount: r.rowCount })
      } catch (err) {
        this.log('warn', `补汇总失败「${task.name}」: ${err.message}`)
      }
    }
    return out
  }

  /** 汇总某个任务 */
  async aggregate(task, { trigger = 'manual' } = {}) {
    // 汇总前校准「学院目录原文件 ↔ 任务资料夹副本」：只在新旧两版确实不同时做一次，
    // 避免用户在 QQ/学院目录里改过表，汇总却还读旧副本。校准失败就停下来，
    // 不能用旧副本硬汇总出错误结果。
    let syncError = null
    try {
      const sync = this.store.syncSubmissionCopies?.(task)
      if (sync?.synced) this.log('info', `汇总前校准副本：${sync.synced} 个文件`)
      if (sync?.errors?.length) syncError = `汇总前副本校准失败 ${sync.errors.length} 个：${sync.errors[0].error}`
    } catch (err) {
      syncError = `汇总前副本校准异常：${err.message}`
    }
    if (syncError) {
      this.log('warn', syncError)
      throw new Error(syncError)
    }
    // 文件收集任务没有"合并成一张表"这一步，只做**归拢**（复制到一个文件夹）
    if (this.isFileTask(task)) return this.aggregateFiles(task, { trigger })

    const p = this.store.getProgress(task)
    const files = []

    // ⚠️ **学院顺序 = task.colleges 的数组顺序**，汇总表里就按这个顺序逐学院排下去。
    //    用户要求合并顺序可调（默认：机械→汽车→电气→光电→计信→化工），
    //    界面上调整顺序实际就是重排 task.colleges（见 Store.setCollegeOrder）。
    //    这里不做二次排序，保证"界面看到的顺序"就是"汇总表里的顺序"。
    for (const college of this.orderedColleges(task.colleges || [])) {
      const st = p.colleges[college]
      if (!st || st.status !== 'submitted') continue

      // 同一学院可能交了多份（如 25 级 + 26 级，或修改版）。
      // 用户要求"全部合并"，所以这里把该学院的**所有**文件都收进来，
      // 而不是只用最后一份。用 filePath 去重，避免同一份被算两次。
      const list = Array.isArray(st.files) && st.files.length
        ? st.files
        : [{ filePath: st.filePath, fileName: st.fileName }]

      // 院内多份按**登记时间**升序（早交的在前），让同学院内部顺序也稳定可预期，
      // 不随 files 数组的增删顺序漂移。
      const ordered = list.slice().sort((a, b) => {
        const ta = Date.parse(a?.at || '') || 0
        const tb = Date.parse(b?.at || '') || 0
        if (ta !== tb) return ta - tb
        return String(a?.fileName || '').localeCompare(String(b?.fileName || ''), 'zh-Hans-CN')
      })

      const seen = new Set()
      for (const f of ordered) {
        const fp = f?.filePath
        if (!fp || seen.has(fp.toLowerCase())) continue
        if (!fs.existsSync(fp)) {
          this.log('warn', `汇总：跳过不存在的文件 ${fp}`)
          continue
        }
        seen.add(fp.toLowerCase())
        files.push({ college, filePath: fp })
      }
    }
    if (!files.length) return { ok: false, reason: '没有已提交的文件' }

    const stamp = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const date = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}`
    const safeName = String(task.name || task.id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
    // 输出位置：默认直接落进**任务资料夹**（和该任务各学院的表放在一起，
    // 一个文件夹打包拿完）；关掉 aggregateIntoTasksFolder 时退回 output 目录。
    const outFile = `${safeName}_汇总_${date}.xlsx`
    const outPath = typeof this.store.aggregateOutputPath === 'function'
      ? this.store.aggregateOutputPath(task, outFile)
      : path.join(this.store.absOutputDir, outFile)

    const samplePath = path.isAbsolute(task.samplePath)
      ? task.samplePath
      : path.join(this.store.rootDir, task.samplePath)

    const r = mergeSubmissions({
      samplePath,
      files,
      outputPath: outPath,
      includeCollegeColumn: this.store.config.includeCollegeColumn !== false,
      collegeColumnName: this.store.config.collegeColumnName || '来源学院',
      extraColumns: this.store.config.extraColumns || 'append',
      // 表头行设置（1 基或 'auto'）：样表和所有提交文件都用它
      headerRow: task.headerRow ?? 'auto',
      // 标题行 / 签名栏：同样支持 'auto' 或钉死的行号数组。
      // 不切掉的话，签名栏会被当成一条数据行混进汇总，每学院来一份，格式就乱了。
      titleRows: task.titleRows ?? 'auto',
      signatureRows: task.signatureRows ?? 'auto',
      keepTitle: task.keepTitle !== false,
      keepSignature: task.keepSignature !== false,
    })

    p.aggregated = {
      path: r.outputPath || outPath,
      at: new Date().toISOString(),
      rowCount: r.rowCount,
      fileCount: files.length,
      trigger,
      // 汇总稿里标题/表头/签名落在第几行，界面上直接展示，省得打开文件找
      layout: {
        titleRows: r.titleRowsOut || [],
        headerRow: r.headerRowOut || 0,
        footerRows: r.footerRowsOut || [],
        sheets: r.collegeSheets || [],
      },
      warnings: r.warnings || [],
    }
    p.status = 'aggregated'
    this.store.saveProgress()

    if (r.warnings?.length) {
      for (const w of r.warnings) this.log('warn', `汇总：${w}`)
    }
    this.log('info', `汇总完成：${r.outputPath} （${files.length} 个学院，${r.rowCount} 行数据）`)

    // 通知（零 Token，走 NapCat HTTP）
    if (this.notify && this.store.config.notify?.enabled !== false) {
      try {
        await this.notify(this.renderAggregated(task, p, r))
      } catch (err) {
        this.log('warn', `汇总通知发送失败: ${err.message}`)
      }
    }
    return { ok: true, ...r, outputPath: r.outputPath || outPath }
  }

  /**
   * 文件收集任务的「汇总」＝ **归集**：把确认过的文件平铺复制到任务资料夹根目录。
   *
   * 为什么不需要合并：zip/rar/docx/照片的内容读不出来，也就没有"合并成一张表"这回事。
   * 用户要的只是"一个文件夹，一次打包拿走"——所以这里只做复制，
   * 原文件仍留在各学院目录与任务资料夹的 `<学院>/` 子目录里。
   *
   * 顺序：按 `task.colleges` 的数组顺序（与表格任务的合并顺序是同一个字段）。
   * 幂等：重复点「确认归集」不会堆副本（见 Store.collectFilesFlat）。
   */
  async aggregateFiles(task, { trigger = 'manual' } = {}) {
    const p = this.store.getProgress(task)
    const entries = []
    const missingColleges = []

    for (const college of this.orderedColleges(task.colleges || [])) {
      const st = p.colleges[college]
      if (!st || st.status !== 'submitted') {
        missingColleges.push(college)
        continue
      }
      const list = Array.isArray(st.files) && st.files.length
        ? st.files
        : st.filePath
          ? [{ filePath: st.filePath, fileName: st.fileName, at: st.at }]
          : []
      const ordered = list.slice().sort((a, b) => {
        const ta = Date.parse(a?.at || '') || 0
        const tb = Date.parse(b?.at || '') || 0
        if (ta !== tb) return ta - tb
        return String(a?.fileName || '').localeCompare(String(b?.fileName || ''), 'zh-Hans-CN')
      })
      const seen = new Set()
      for (const f of ordered) {
        const fp = f?.filePath
        if (!fp || seen.has(fp.toLowerCase())) continue
        seen.add(fp.toLowerCase())
        entries.push({ college, filePath: fp })
      }
    }

    if (!entries.length) return { ok: false, reason: '没有已提交的文件' }

    let r
    try {
      r = typeof this.store.collectFilesFlat === 'function'
        ? this.store.collectFilesFlat(task, entries)
        : { dir: null, copied: 0, skipped: 0, missing: 0, files: [] }
    } catch (err) {
      return { ok: false, reason: `归集失败：${err.message}` }
    }

    p.aggregated = {
      kind: 'file',
      // 文件任务没有单个产物，这里记的是**归集目录**
      path: r.dir,
      at: new Date().toISOString(),
      fileCount: r.files.length,
      copied: r.copied,
      skipped: r.skipped,
      collegeCount: (task.colleges || []).length - missingColleges.length,
      trigger,
      warnings: r.missing
        ? [`${r.missing} 个源文件已不在磁盘上，未能复制`]
        : [],
    }
    p.status = 'aggregated'
    this.store.saveProgress()

    this.log(
      'info',
      `归集完成：${r.dir}（${entries.length} 份文件，新复制 ${r.copied}、已存在跳过 ${r.skipped}` +
        `${r.missing ? `、缺失 ${r.missing}` : ''}）`,
    )

    if (this.notify && this.store.config.notify?.enabled !== false) {
      try {
        await this.notify(this.renderAggregated(task, p, { ...r, entries, missingColleges }))
      } catch (err) {
        this.log('warn', `归集通知发送失败: ${err.message}`)
      }
    }
    return { ok: true, ...r, outputPath: r.dir }
  }

  /** 汇总完成的通知文本 */
  renderAggregated(task, p, r) {
    if (this.isFileTask(task)) return this.renderCollected(task, p, r)

    const lines = [`【收集完成】${task.name}`]
    lines.push(`已汇总 ${r.rowCount} 行数据（来自 ${(r.perFile || []).filter((f) => !f.error).length} 个学院）`)
    lines.push(`文件：${r.outputPath}`)
    const missing = (task.colleges || []).filter((c) => p.colleges[c]?.status !== 'submitted')
    if (missing.length) lines.push(`未提交：${missing.join('、')}`)
    const bad = (r.perFile || []).filter((f) => f.error)
    if (bad.length) lines.push(`读取失败：${bad.map((f) => `${f.college}(${f.error})`).join('、')}`)
    return lines.join('\n')
  }

  /** 文件收集任务完成后 的通知文本 */
  renderCollected(task, p, r) {
    const lines = [`【文件收集完成】${task.name}`]
    const n = (r.entries || []).length
    lines.push(`已归集 ${n} 份文件（来自 ${r.collegeCount ?? (task.colleges || []).length} 个单位）`)
    lines.push(`文件夹：${r.dir}`)
    const missing = r.missingColleges || (task.colleges || []).filter((c) => p.colleges[c]?.status !== 'submitted')
    if (missing.length) lines.push(`未提交：${missing.join('、')}`)
    if (r.missing) lines.push(`⚠ ${r.missing} 个源文件已不在磁盘上，未能复制`)
    return lines.join('\n')
  }

  /**
   * 渲染收集进度（QQ 指令回复用，零 Token）
   * @param {Array} tasks 不传则渲染全部活跃任务
   */
  renderProgress(tasks) {
    const list = tasks || this.store.listTasks({ activeOnly: true })
    if (!list.length) return '当前没有进行中的收集任务。'
    const out = []
    for (const t of list) {
      const p = this.store.getProgress(t, { create: false })
      const targets = t.colleges || []
      const submitted = targets.filter((c) => p?.colleges?.[c]?.status === 'submitted')
      const missing = targets.filter((c) => p?.colleges?.[c]?.status !== 'submitted')
      out.push(`${this.isFileTask(t) ? '📎' : '📋'} ${t.name}　${submitted.length}/${targets.length}`)
      if (submitted.length) out.push(`  ✅ ${submitted.join('、')}`)
      if (missing.length) out.push(`  ⏳ ${missing.join('、')}`)
      if (p?.aggregated) {
        out.push(this.isFileTask(t)
          ? `  📄 已归集：${p.aggregated.fileCount || 0} 份文件`
          : `  📄 已汇总：${p.aggregated.rowCount} 行`)
      }
    }
    const pending = this.store.listPending()
    if (pending.length) out.push(`\n⚠️ 待确认文件 ${pending.length} 个，可在工作台处理`)
    return out.join('\n')
  }
}

module.exports = {
  CollectorEngine,
  isTableFile,
  isReadableTable,
  listTableFiles,
  listAnyFiles,
  browseCollegeFiles,
  isJunkFile,
  READABLE_EXT,
}
