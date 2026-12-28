'use strict'
/**
 * store.js — 收集任务的配置 / 任务 / 进度持久化
 *
 * 全部落盘为 JSON，原子写（先写 .tmp 再 rename），避免读到半个文件。
 * 目录结构：
 *   collector/config.json    全局配置
 *   collector/tasks.json     任务列表（含样表指纹、目标学院）
 *   collector/progress.json  各任务各学院进度
 *   collector/samples/       样表
 *   collector/output/        汇总结果
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const DEFAULT_CONFIG = {
  // 表头相似度阈值：低于它就不自动认领，转「待确认」
  threshold: 0.8,
  // 汇总输出目录（相对项目根）
  outputDir: 'collector/output',
  // 认不出来的文件挪到这里（留空 = 不动，只在进度里标记）
  pendingDir: 'collector/pending',
  // 汇总表里「来源学院」列的位置与名称
  includeCollegeColumn: true,
  collegeColumnName: '来源学院',
  // 学院交了样表里没有的列：append=追加到汇总表；drop=丢弃
  extraColumns: 'append',
  // 汇总完成后是否发 QQ 通知
  notify: { enabled: true, users: [] },
  // 所有学院交齐后自动汇总
  autoAggregate: true,
  // 新建任务时默认勾选的学院。
  //
  // ⚠️ **这个数组的顺序 = 汇总时的默认合并顺序**（谁在前，汇总表里谁的数据排在前）。
  //    用户要求默认顺序为：示例A → 示例B → 示例C → 示例D → 示例E → 示例F → 示例I。
  //    建任务后仍可在界面上逐个调整顺序（见 task.colleges）。
  defaultColleges: [
    '示例A学院',
    '示例C学院',
    '示例D学院',
    '示例E学院',
    '示例F学院',
    '示例I学院',
  ],
  // GUI 页面端口
  uiPort: 6910,
  uiHost: '127.0.0.1',

  // --- 任务资料夹 ---
  // 每个收集任务在这里建一个「日期+任务名」的子文件夹，
  // 各学院发来的原表会**复制**进去，汇总产物也直接落在该文件夹里。
  // 目的：不用再一个个点进各学院子文件夹翻文件，一个文件夹打包拿完。
  //
  // 支持中文路径（Node 的 fs 用 UTF-8，Windows 下没问题）。
  taskFolderRoot: 'QQ_files/研究生处',
  // 子文件夹命名：{date}=2026.10.07（带前导零）/{taskName}=任务名
  taskFolderPattern: '{date}{taskName}',
  // 把各学院文件收进任务文件夹：
  //   copy = 复制（原文件留在各学院目录，推荐）
  //   move = 移动
  //   off  = 不收集
  taskFolderMode: 'copy',
  // 汇总产物是否直接存进任务文件夹（false = 仍存 outputDir）
  aggregateIntoTasksFolder: true,
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** 两个路径是否指向同一文件（大小写、分隔符、相对/绝对都要兼容） */
function pathEquals(a, b) {
  if (!a || !b) return false
  try {
    return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  } catch {
    return String(a) === String(b)
  }
}

/** 文件内容 SHA-256；用于判断两份同名文件是不是完全一样。 */
function fileSha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

/**
 * 路径归一化成去重 key。
 * ⚠️ 必须和 pathEquals 用同一套规则：合并时若图省事写
 * `String(p).toLowerCase()`，就和别处 path.resolve 后的 key 对不上，
 * 去重/删除都会失效（踩过一次："取消忽略"点了没反应）。
 */
function pathKey(p) {
  if (!p) return ''
  try {
    return path.resolve(String(p)).toLowerCase()
  } catch {
    return String(p).toLowerCase()
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

class Store {
  /**
   * @param {string} rootDir 项目根目录
   * @param {string} [dirName] 收集目录名；相对 rootDir，也可传绝对路径
   *   （e2e 测试靠它把收集进度隔离到沙箱，避免污染生产数据）
   */
  constructor(rootDir, dirName = 'collector') {
    this.rootDir = rootDir
    this.dir = path.isAbsolute(dirName) ? dirName : path.join(rootDir, dirName)
    this.samplesDir = path.join(this.dir, 'samples')
    this.configPath = path.join(this.dir, 'config.json')
    this.tasksPath = path.join(this.dir, 'tasks.json')
    this.progressPath = path.join(this.dir, 'progress.json')
    this.config = { ...DEFAULT_CONFIG, ...readJson(this.configPath, {}) }
    this.config.notify = { ...DEFAULT_CONFIG.notify, ...(this.config.notify || {}) }
    this.tasks = readJson(this.tasksPath, { tasks: [] })
    if (!Array.isArray(this.tasks.tasks)) this.tasks = { tasks: [] }
    this.progress = readJson(this.progressPath, { tasks: {} })
    if (!this.progress.tasks) this.progress = { tasks: {} }
    this.#ignoreSeenState()
  }

  /** 本进程内存副本对应的落盘内容指纹（用来判断自己是不是最新的） */
  #stamp = ''

  /** 本进程**历史上见过**的 ignored 路径（含已取消忽略的） */
  #seenIgnored = new Set()

  /** 本进程**历史上见过**的 pending 路径（含已移除的） */
  #seenPending = new Set()

  /** 本进程**历史上见过**的任务 id（含已彻底删除的） */
  #seenTasks = new Set()

  /** 上次落盘时的内存快照，用来判断哪些条目被改动过（见 #bumpRevs） */
  #lastState = null

  /** 把当前 progress 里的 task/pending/ignored 记为"见过" */
  #ignoreSeenState() {
    for (const id of Object.keys(this.progress.tasks || {})) this.#seenTasks.add(id)
    for (const it of this.progress.ignored || []) {
      if (it?.filePath) this.#seenIgnored.add(pathKey(it.filePath))
    }
    for (const it of this.progress.pending || []) {
      if (it?.filePath) this.#seenPending.add(pathKey(it.filePath))
    }
    this.#stamp = JSON.stringify(this.progress)
    this.#lastState = JSON.parse(JSON.stringify(this.progress))
  }

  /** 首次使用时把默认配置落盘，方便用户直接改 */
  ensureScaffold() {
    fs.mkdirSync(this.samplesDir, { recursive: true })
    fs.mkdirSync(this.absOutputDir, { recursive: true })
    if (!fs.existsSync(this.configPath)) writeJsonAtomic(this.configPath, this.config)
    if (!fs.existsSync(this.tasksPath)) writeJsonAtomic(this.tasksPath, this.tasks)
    if (!fs.existsSync(this.progressPath)) writeJsonAtomic(this.progressPath, this.progress)
  }

  /**
   * 从磁盘重新加载。
   *
   * ⚠️ 必须这样：**监听器**和 **GUI** 是两个进程，各自持有一份内存副本。
   * 若 GUI 直接拿旧副本回写，会把监听器刚写入的进度覆盖掉（丢数据）。
   * 所以 GUI 每次处理请求前都先 reload()，拿到最新状态再改。
   */
  reload() {
    this.config = { ...DEFAULT_CONFIG, ...readJson(this.configPath, {}) }
    this.config.notify = { ...DEFAULT_CONFIG.notify, ...(this.config.notify || {}) }
    this.tasks = readJson(this.tasksPath, { tasks: [] })
    if (!Array.isArray(this.tasks.tasks)) this.tasks = { tasks: [] }
    this.progress = readJson(this.progressPath, { tasks: {} })
    if (!this.progress.tasks) this.progress = { tasks: {} }
    this.#ignoreSeenState()
    return this
  }

  get absOutputDir() {
    const d = this.config.outputDir || DEFAULT_CONFIG.outputDir
    return path.isAbsolute(d) ? d : path.join(this.rootDir, d)
  }

  // ------------------------------------------------------------------ 任务资料夹

  /** 任务资料夹的根目录（绝对路径，支持中文） */
  get absTaskFolderRoot() {
    const d = this.config.taskFolderRoot || DEFAULT_CONFIG.taskFolderRoot
    return path.isAbsolute(d) ? d : path.join(this.rootDir, d)
  }

  /**
   * 把任务名清洗成**合法的文件夹名**。
   *
   * Windows 文件名禁用字符：\ / : * ? " < > |，另外去掉首尾空白与点
   * （首尾点会被 Windows 吃掉或出问题）。
   */
  static sanitizeFolderName(name) {
    return String(name || '')
      .replace(/[\\/:*?"<>|]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 80)
      .trim() || '未命名任务'
  }

  /**
   * 任务是不是「文件收集」任务。
   *
   * 两种任务的区别只在**怎么认领**和**收齐后干什么**：
   *   · `table`（默认，老任务都是）—— 读表头比对相似度，收齐后合并成一张表；
   *   · `file`  —— 按**文件名关键词**认领（不解析内容），收齐后把文件**复制**进
   *                任务资料夹根目录（一个包拿完）。
   *
   * 其余（进度、待确认、忽略、归档、任务资料夹、多进程合并写盘）完全共用，
   * 所以没有 `kind` 的老任务行为**一点不变**，不需要迁移数据。
   */
  static isFileTask(task) {
    return String(task?.kind || '') === 'file'
  }

  /**
   * 任务资料夹名：`{date}{taskName}`，date 形如 `26.10.07`。
   *
   * 用**创建日期**而不是"今天"：文件夹名一旦定下就不再变，
   * 否则每次打开都会算出一个新名字，找不到旧文件夹。
   *
   * 日期用 **2 位年**（26.10.07），与用户手工整理的既有习惯一致
   * （现有 `QQ_files\研究生处\` 下就是 `26.9.22新生奖学金` 这种）。
   */
  taskFolderName(task) {
    const pattern = this.config.taskFolderPattern || DEFAULT_CONFIG.taskFolderPattern
    const d = new Date(task.createdAt || Date.now())
    const date = Number.isNaN(d.getTime()) ? new Date() : d
    const dateStr = `${String(date.getFullYear()).slice(-2)}.${date.getMonth() + 1}.${date.getDate()}`
    const name = Store.sanitizeFolderName(task.name)
    return pattern.replace('{date}', dateStr).replace('{taskName}', name)
  }

  /**
   * 任务资料夹的绝对路径。
   *
   * 优先用任务里**已记录**的 `folderPath`（用户可能手改过，或根目录改过），
   * 没有才按「根目录 + 命名规则」算一个。
   */
  taskFolderPath(task) {
    if (task && typeof task.folderPath === 'string' && task.folderPath.trim()) {
      const p = task.folderPath.trim()
      return path.isAbsolute(p) ? p : path.join(this.rootDir, p)
    }
    return path.join(this.absTaskFolderRoot, this.taskFolderName(task))
  }

  /**
   * 确保任务资料夹存在，并把**实际路径**记进任务（首次创建时）。
   *
   * @returns {string} 绝对路径
   */
  ensureTaskFolder(task, { persist = true } = {}) {
    const dir = this.taskFolderPath(task)
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (err) {
      throw new Error(`创建任务资料夹失败：${dir}（${err.message}）`)
    }
    // 首次算出来的路径要落盘，之后就以它为准（用户改根目录不影响已有任务）
    if (persist && task && !task.folderPath) {
      task.folderPath = dir
      this.saveTasks()
    }
    return dir
  }

  /**
   * 把一个任务已有资料夹的文件复制到新的资料夹（不移动原件），并把进度里的
   * filePath 改到新路径。用于「已有收集任务后来才关联工作台待办」：
   * 不迁移的话，旧文件留在旧夹、新文件进任务夹，汇总和归档会分家。
   *
   * 同名但内容不同的文件不会覆盖，改名为 `原名_收集器迁移_时间戳`，并把进度
   * 指到新名字；找不到对应新文件的旧 filePath 保持原样，避免凭空丢记录。
   */
  migrateTaskFolder(task, nextFolderPath) {
    const oldRoot = path.resolve(this.taskFolderPath(task))
    const nextRoot = path.isAbsolute(String(nextFolderPath))
      ? path.resolve(String(nextFolderPath))
      : path.join(this.rootDir, String(nextFolderPath))
    if (oldRoot.toLowerCase() === nextRoot.toLowerCase()) {
      task.folderPath = nextRoot
      this.saveTasks()
      return { oldRoot, nextRoot, copied: 0, skipped: 0, conflicts: [], map: {} }
    }
    const copied = []
    let skipped = 0
    const conflicts = []
    const map = new Map()
    const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')

    function walk(dir) {
      let ents = []
      try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const ent of ents) {
        const src = path.join(dir, ent.name)
        if (ent.isDirectory()) { walk(src); continue }
        if (!ent.isFile()) continue
        const rel = path.relative(oldRoot, src)
        let dest = path.join(nextRoot, rel)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        if (fs.existsSync(dest)) {
          if (fs.statSync(dest).size === fs.statSync(src).size && sha(dest) === sha(src)) {
            skipped++
            map.set(path.resolve(src).toLowerCase(), dest)
            continue
          }
          const ext = path.extname(dest)
          const base = dest.slice(0, -ext.length)
          dest = `${base}_收集器迁移_${Date.now().toString(36)}${ext}`
          conflicts.push({ source: src, target: dest })
        }
        fs.copyFileSync(src, dest)
        try {
          const st = fs.statSync(src)
          fs.utimesSync(dest, st.atime, st.mtime)
        } catch { /* ignore */ }
        copied.push({ source: src, target: dest })
        map.set(path.resolve(src).toLowerCase(), dest)
      }
    }
    if (fs.existsSync(oldRoot)) walk(oldRoot)

    const p = this.getProgress(task, { create: false })
    const relink = (fp) => {
      if (!fp) return fp
      const abs = path.resolve(String(fp))
      const rel = path.relative(oldRoot, abs)
      if (rel.startsWith('..') || path.isAbsolute(rel)) return fp
      return map.get(abs.toLowerCase()) || path.join(nextRoot, rel)
    }
    if (p) {
      for (const st of Object.values(p.colleges || {})) {
        if (st.filePath) st.filePath = relink(st.filePath)
        for (const f of (st.files || [])) if (f.filePath) f.filePath = relink(f.filePath)
      }
      if (p.aggregated && p.aggregated.path) p.aggregated.path = relink(p.aggregated.path)
      this.saveProgress()
    }
    task.folderPath = nextRoot
    this.saveTasks()
    return { oldRoot, nextRoot, copied: copied.length, skipped, conflicts, map: Object.fromEntries(map) }
  }


  /**
   * 各学院文件在任务资料夹里的**子目录名**。
   *
   * 用「学院」再分一层，避免 6 个学院几十份表全平铺在一起。
   */
  collegeSubdirName(college) {
    return Store.sanitizeFolderName(college) || '未分类'
  }


  /**
   * 把一个文件收进任务资料夹（复制或移动），返回目标路径。
   *
   * - 目标已存在且大小相同 → 跳过（幂等，重复汇总不会产生一堆副本）
   * - 同名但内容不同 → 加 `_1`、`_2` 后缀，**绝不覆盖**
   * - 模式为 `off` 或源文件不存在 → 原样返回源路径（不报错）
   *
   * @param {object} task
   * @param {string} srcPath
   * @param {string} college
   * @returns {{path:string, copied:boolean, reason?:string}}
   */
  collectIntoTaskFolder(task, srcPath, college) {
    const mode = this.config.taskFolderMode || DEFAULT_CONFIG.taskFolderMode
    if (mode === 'off') return { path: srcPath, copied: false, reason: 'off' }
    if (!srcPath || !fs.existsSync(srcPath)) return { path: srcPath, copied: false, reason: 'missing' }

    const root = this.ensureTaskFolder(task)
    const dir = path.join(root, this.collegeSubdirName(college))
    const srcAbs = path.resolve(srcPath)
    const rootAbs = path.resolve(root)
    const base = path.basename(srcAbs)

    // 已经在任务资料夹里了。这里分三种情况：
    //   1) 已在目标学院子目录 → 直接复用；
    //   2) 在别的学院子目录 → 不动，避免把别的学院文件搬乱；
    //   3) 在任务根目录 → **移动**进目标学院子目录，消除「根目录 + 子目录」两份。
    let relInside = ''
    try {
      const rel = path.relative(rootAbs, srcAbs)
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) relInside = rel
    } catch { /* 路径异常就继续走正常流程 */ }
    if (relInside) {
      const relParts = relInside.split(path.sep)
      if (relParts.length > 1) return { path: srcPath, copied: false, reason: 'already-inside' }

      fs.mkdirSync(dir, { recursive: true })
      let dest = path.join(dir, base)
      let sourceGone = false
      if (fs.existsSync(dest)) {
        let same = false
        try { same = fileSha256(srcAbs) === fileSha256(dest) } catch { /* 读不到就当不同 */ }
        if (same) {
          // 根目录这份与学院子目录那份完全一样：删掉根目录重复件即可，不覆盖子目录。
          try { fs.unlinkSync(srcAbs); sourceGone = true } catch { /* 删不掉就留着，登记仍指向子目录 */ }
          return { path: dest, copied: false, moved: sourceGone, reason: 'merged-root-duplicate' }
        }
        const ext = path.extname(base)
        const stem = path.basename(base, ext)
        let i = 1
        while (fs.existsSync(dest) && i < 1000) {
          dest = path.join(dir, `${stem}_${i}${ext}`)
          i++
        }
      }
      // 根目录文件 → 学院子目录：优先 rename；跨盘失败则复制 + 校验 + 删源。
      try {
        fs.renameSync(srcAbs, dest)
      } catch {
        fs.copyFileSync(srcAbs, dest)
        try {
          if (fileSha256(dest) !== fileSha256(srcAbs)) throw new Error('根目录文件归并校验失败')
          fs.unlinkSync(srcAbs)
        } catch (err) {
          try { fs.rmSync(dest, { force: true }) } catch { /* ignore */ }
          throw err
        }
      }
      return { path: dest, copied: false, moved: true, reason: 'merged-root' }
    }

    fs.mkdirSync(dir, { recursive: true })

    let dest = path.join(dir, base)

    // 目标已存在：内容一样就跳过，不一样就加后缀，绝不覆盖
    if (fs.existsSync(dest)) {
      try {
        const a = fs.statSync(srcAbs)
        const b = fs.statSync(dest)
        if (a.size === b.size && fileSha256(srcAbs) === fileSha256(dest)) {
          return { path: dest, copied: false, reason: 'duplicate' }
        }
      } catch { /* 读不到大小/哈希就当不同处理 */ }
      const ext = path.extname(base)
      const stem = path.basename(base, ext)
      let i = 1
      while (fs.existsSync(dest) && i < 1000) {
        dest = path.join(dir, `${stem}_${i}${ext}`)
        i++
      }
    }

    if (mode === 'move') {
      // 跨盘移动会失败，退回"复制后删源"
      try {
        fs.renameSync(srcAbs, dest)
      } catch {
        fs.copyFileSync(srcAbs, dest)
        try { fs.unlinkSync(srcAbs) } catch { /* 删不掉就留着，不影响主流程 */ }
      }
    } else {
      fs.copyFileSync(srcAbs, dest)
    }
    return { path: dest, copied: true, reason: mode }
  }

  /**
   * 归档前/汇总前校准「学院原文件 ↔ 任务资料夹副本」。
   *
   * 任务过程中不动原文件，所以两边可能因为 Excel/Word 保存而分叉。这里只在
   * 汇总/归集这个检查点做一次：以修改时间更新的一份为准，覆盖另一份；不建版本库，
   * 需要留旧版的用户应自己「另存为」。旧记录没有 sourcePath 时跳过，不会误改。
   */
  syncSubmissionCopies(task) {
    const p = this.getProgress(task)
    if (!p || !p.colleges) return { checked: 0, synced: 0, errors: [] }
    const changes = []
    const errors = []
    for (const [college, st] of Object.entries(p.colleges || {})) {
      if (!st || st.status !== 'submitted') continue
      const list = Array.isArray(st.files) && st.files.length
        ? st.files
        : st.filePath ? [{ filePath: st.filePath, sourcePath: st.sourcePath }] : []
      for (const f of list) {
        const primary = f?.filePath
        const source = f?.sourcePath
        if (!primary || !source) continue
        if (this.isAggregateArtifact(task, primary) || this.isAggregateArtifact(task, source)) continue
        const pa = path.resolve(primary)
        const sa = path.resolve(source)
        if (pa.toLowerCase() === sa.toLowerCase()) continue
        try {
          if (!fs.existsSync(sa)) continue
          if (!fs.existsSync(pa)) {
            fs.mkdirSync(path.dirname(pa), { recursive: true })
            fs.copyFileSync(sa, pa)
            changes.push({ college, from: source, to: primary, reason: 'restore-task-copy' })
            continue
          }
          const ps = fs.statSync(pa)
          const ss = fs.statSync(sa)
          if (ps.size === ss.size && Math.abs(ps.mtimeMs - ss.mtimeMs) < 1000) continue
          const ph = crypto.createHash('sha256').update(fs.readFileSync(pa)).digest('hex')
          const sh = crypto.createHash('sha256').update(fs.readFileSync(sa)).digest('hex')
          if (ph === sh) continue
          const newer = ss.mtimeMs > ps.mtimeMs ? sa : pa
          const older = newer === sa ? pa : sa
          fs.copyFileSync(newer, older)
          changes.push({ college, from: newer, to: older, reason: 'newer-wins' })
        } catch (e) {
          errors.push({ college, file: primary, error: e.message })
        }
      }
    }
    return { checked: Object.values(p.colleges || {}).length, synced: changes.length, changes, errors }
  }

  /**
   * 文件收集任务的「归集」：把确认过的文件**复制**到任务资料夹**根目录**（平铺）。
   *
   * 与表格任务的 `aggregate()` 的区别：
   *   · 表格任务要把多个 xlsx 解析合并成一张新表；
   *   · 文件任务内容不可解析（zip/rar/docx/照片），所以"汇总"就是**归拢**——
   *     把各学院交来的文件平铺复制到一个文件夹里，一次打包拿走。
   *
   * 原文件**不动**：各学院目录里的、任务资料夹 `<学院>/` 子目录里的都还在。
   *
   * 命名：`学院_原文件名`，一眼能看出是谁交的。
   * 幂等：目标已存在且大小相同 → 跳过（重复点「确认归集」不会堆一堆副本）。
   * 同名不同内容 → 加 `_1`、`_2` 后缀，**绝不覆盖**。
   *
   * @param {object} task
   * @param {Array<{college:string, filePath:string}>} entries
   * @returns {{dir:string, copied:number, skipped:number, missing:number, files:string[]}}
   */
  collectFilesFlat(task, entries) {
    const dir = this.ensureTaskFolder(task)
    let copied = 0
    let skipped = 0
    let missing = 0
    const files = []

    for (const it of entries || []) {
      const src = it && it.filePath
      if (!src || !fs.existsSync(src)) {
        missing++
        continue
      }
      const prefix = Store.sanitizeFolderName(it.college) || '未分类'
      const base = `${prefix}_${path.basename(src)}`
      let dest = path.join(dir, base)

      if (fs.existsSync(dest)) {
        let same = false
        try {
          same = fs.statSync(src).size === fs.statSync(dest).size
        } catch { /* 读不到大小就当不同 */ }
        if (same) {
          skipped++
          files.push(dest)
          continue
        }
        const ext = path.extname(base)
        const stem = path.basename(base, ext)
        let i = 1
        while (fs.existsSync(dest) && i < 1000) {
          dest = path.join(dir, `${stem}_${i}${ext}`)
          i++
        }
      }

      try {
        fs.copyFileSync(src, dest)
        copied++
        files.push(dest)
      } catch {
        missing++
      }
    }
    return { dir, copied, skipped, missing, files }
  }

  /**
   * 汇总输出路径。
   *
   * 默认直接写进任务资料夹（用户要求"一个文件夹打包拿完"），
   * 关掉 aggregateIntoTasksFolder 时退回 absOutputDir。
   */
  aggregateOutputPath(task, fileName) {
    const inFolder = this.config.aggregateIntoTasksFolder !== false
    if (inFolder) {
      try {
        return path.join(this.ensureTaskFolder(task), fileName)
      } catch { /* 建不出文件夹就退回 output */ }
    }
    return path.join(this.absOutputDir, fileName)
  }

  saveTasks() {
    writeJsonAtomic(this.tasksPath, this.tasks)
  }

  /**
   * 保存进度。
   *
   * ⚠️ **关键：写盘前先与磁盘上的最新版本合并**。
   *
   * 为什么必须这样：GUI 和监听器是两个进程，各持一份内存副本。
   * 若监听器用陈旧副本整份覆盖，会把 GUI 刚做的改动（指派、忽略、移除）全部抹掉 ——
   * 实测现象就是"手动补到 5/5，一收到新文件又跳回 3/5""彻底忽略点了没用"。
   *
   * 合并策略（保守，宁可少覆盖也不丢改动）：
   *   · 磁盘上**有**、内存里**没有**的学院 → 保留磁盘的（别人的改动）
   *   · 两边都有 → 比较 `at` 时间戳，取更新的那个
   *   · `pending` / `ignored` → **以内存为准**，只并入"内存从未见过"的磁盘新增项
   *   · 任务的增删 → 磁盘上有的任务不因内存没有而删除
   *
   * 为什么要区分"没见过"和"删掉了"：早先对 pending/ignored 直接做并集，
   * 结果是**任何删除都会被磁盘那份并回来** —— 移除文件、清理失效条目、
   * 取消忽略全都点了没反应（4 个测试套件同时回归）。
   * 所以这里维护"本进程见过的路径"集合：见过的以内存为准（含删除），
   * 没见过的才当作别人的新增并进来。
   */
  saveProgress() {
    this.#bumpRevs()
    const disk = readJson(this.progressPath, null)
    const merged = disk && typeof disk === 'object'
      ? this.#mergeProgress(this.progress, disk)
      : this.progress
    this.progress = merged
    writeJsonAtomic(this.progressPath, merged)
    // 记下本次落盘内容，作为"本进程当前版本"的基线；顺带把新出现的路径记为"见过"
    this.#ignoreSeenState()
    return merged
  }

  /**
   * 给"本进程改动过的"学院/汇总打上递增的 `rev`。
   *
   * 为什么要这个：判断两条记录谁新，光看 `at` 不够 —— 撤掉最后一份文件时
   * 学院退回 pending、`at` 被清空，磁盘里旧的 submitted 反而显得更新，
   * 结果"移除"被合并逻辑撤销。`rev` 是单调计数器，谁后改谁大，没有歧义。
   *
   * 判定"改动过"：把本次内存快照与上次落盘时的快照比（#lastState），
   * 只给真正变化的条目加 rev，避免读一下就无谓地自我抬高版本。
   */
  #bumpRevs() {
    const prev = this.#lastState
    const now = this.progress
    for (const [id, p] of Object.entries(now.tasks || {})) {
      const before = prev?.tasks?.[id]
      for (const [c, st] of Object.entries(p.colleges || {})) {
        const b = before?.colleges?.[c]
        if (!b || JSON.stringify(b) !== JSON.stringify(st)) {
          const bRev = Number(b?.rev) || Number(st.rev) || 0
          st.rev = Math.max(bRev + 1, (Number(st.rev) || 0) + 1)
        }
      }
    }
    this.#lastState = JSON.parse(JSON.stringify(now))
  }

  /**
   * 本进程是否已持有最新数据。
   * 用于避免无谓的 reload；内容级比较，比 mtime 可靠。
   */
  isCurrent() {
    const disk = readJson(this.progressPath, null)
    return Boolean(disk) && JSON.stringify(disk) === this.#stamp
  }

  /** 把内存进度与磁盘进度合并；返回合并结果 */
  #mergeProgress(mem, disk) {
    const out = {
      ...disk,
      ...mem,
      tasks: {},
      pending: [],
      ignored: [],
    }

    // ---- 任务进度：按学院逐条取新 ----
    // ⚠️ 内存里没有的任务，只在"本进程从没见过它"时才当别人的新增收下。
    //   若见过却被删掉（purgeTask 彻底删除），那是我删的，必须以内存为准，
    //   否则刚彻底删掉的任务会被磁盘那份并回来（实测就是这个 bug）。
    const taskIds = new Set([...Object.keys(disk.tasks || {}), ...Object.keys(mem.tasks || {})])
    for (const id of taskIds) {
      const d = disk.tasks?.[id]
      const m = mem.tasks?.[id]
      if (!d) { out.tasks[id] = m; continue }
      if (!m) {
        if (this.#seenTasks.has(id)) continue // 我删的 → 真的删掉
        out.tasks[id] = d                       // 没见过 → 别人新建的，收下
        continue
      }

      const colleges = { ...(d.colleges || {}) }
      for (const [c, st] of Object.entries(m.colleges || {})) {
        const pd = colleges[c]
        if (!pd) { colleges[c] = st; continue }
        // 两边都有 → 判新旧。
        // ⚠️ 不能只看 `at`：把最后一份文件撤掉时，学院会退回 pending 且
        //   `at` 被清成 null，磁盘那份 submitted 的 at 反而"更新"，
        //   于是移除被合并逻辑撤销（实测："移除最后一份后状态还是 submitted"）。
        //   所以另记一个单调递增的 `rev`，谁改得晚谁大。
        const rd = Number(pd.rev) || 0
        const rm = Number(st.rev) || 0
        if (rd || rm) {
          if (rm > rd) colleges[c] = st
          continue
        }
        // 没有 rev（老数据）：退回比较 `at`
        const td = Date.parse(pd.at || '') || 0
        const tm = Date.parse(st.at || '') || 0
        if (tm >= td) colleges[c] = st
      }
      // aggregated：两边都有时取更新的
      const ad = Date.parse(d.aggregated?.at || '') || 0
      const am = Date.parse(m.aggregated?.at || '') || 0
      out.tasks[id] = {
        ...d,
        ...m,
        colleges,
        aggregated: am >= ad ? (m.aggregated ?? d.aggregated) : (d.aggregated ?? m.aggregated),
      }
    }

    // ---- ignored：内存为准，只并入"从没见过"的磁盘新增项 ----
    // ⚠️ 关键是"见过"而不是"现在还留着"：
    //   用户取消忽略后内存里没有了，但它必须仍算"见过"，否则磁盘那份
    //   会被当成别人的新增并回来，"取消忽略"永远无效（历史 bug）。
    //   所以用 #seenIgnored / #seenPending 记录本进程历史上见过的路径。
    const ignored = [...(mem.ignored || [])]
    const iKeys = this.#seenIgnored
    for (const it of ignored) if (it?.filePath) iKeys.add(pathKey(it.filePath))
    for (const it of disk.ignored || []) {
      if (!it || !it.filePath) continue
      const k = pathKey(it.filePath)
      if (iKeys.has(k)) continue
      iKeys.add(k)
      ignored.push(it)
    }
    out.ignored = ignored

    // ---- pending：同上，内存为准 ----
    const pending = [...(mem.pending || [])]
    const pKeys = this.#seenPending
    for (const it of pending) if (it?.filePath) pKeys.add(pathKey(it.filePath))
    for (const it of disk.pending || []) {
      if (!it || !it.filePath) continue
      const k = pathKey(it.filePath)
      if (pKeys.has(k)) continue
      pKeys.add(k)
      pending.push(it)
    }
    out.pending = pending

    return out
  }

  saveConfig() {
    writeJsonAtomic(this.configPath, this.config)
  }

  /**
   * 列出任务。
   *
   * `scope`（优先于 activeOnly）：
   *   · `'active'`   —— 只要**未归档**的（界面任务列表用这个）
   *   · `'archived'` —— 只要**已归档**的（归档区用这个）
   *   · `'all'`      —— 全部
   *
   * 为什么要有"归档"：任务收齐后如果一直留在列表里，
   * 任务列表和"各学院已收文件"会越滚越长。归档后：
   *   · 不再出现在任务列表 / 各学院已收文件
   *   · 但**进度与文件记录保留**，仍可按需查看与下载
   */
  listTasks({ activeOnly = false, scope = null } = {}) {
    let list = this.tasks.tasks
    if (scope === 'active') list = list.filter((t) => !t.archivedAt)
    else if (scope === 'archived') list = list.filter((t) => !!t.archivedAt)
    else if (activeOnly) list = list.filter((t) => t.active !== false)
    return list
  }

  /** 已归档任务 */
  listArchivedTasks() {
    return this.listTasks({ scope: 'archived' })
  }

  /**
   * 归档任务：从活跃列表移出，但**保留**进度与文件记录。
   *
   * 与 removeTask 的区别：removeTask 是删除（进度一起删，文件记录没了）；
   * archiveTask 是收纳（还能查看/下载，只是不再占着列表）。
   *
   * @param {string} id
   * @param {string} [note] 归档备注（可选）
   * @returns {boolean}
   */
  archiveTask(id, note) {
    const t = this.tasks.tasks.find((x) => x.id === id)
    if (!t) return false
    if (t.archivedAt) return false
    t.archivedAt = new Date().toISOString()
    if (note) t.archiveNote = note
    // 归档 = 停止收件，顺手关掉自动收集，避免归档任务又去认领新文件
    t.active = false
    this.saveTasks()
    return true
  }

  /** 取消归档（放回活跃列表）—— 第一步是**可恢复**的 */
  unarchiveTask(id) {
    const t = this.tasks.tasks.find((x) => x.id === id)
    if (!t) return false
    if (!t.archivedAt) return false
    delete t.archivedAt
    delete t.archiveNote
    t.active = true
    this.saveTasks()
    return true
  }

  /**
   * 彻底删除归档任务（第二步，**不可恢复**）。
   *
   * 与 unarchiveTask 的区别：unarchive 是"放回去"（可恢复）；
   * purge 是"抹掉"——任务与进度记录一并从收集器消失，
   * 不再出现在任何列表里。
   *
   * 与 ignore 两步制的对称关系（用户明确要求两边逻辑一致）：
   *   忽略 → 彻底忽略（hard，列表里彻底消失）
   *   归档 → 彻底删除（任务记录彻底消失）
   *
   * ⚠️ **只删收集器的记录，磁盘文件不动**：
   *    原表还在 QQ_files，已汇总的 xlsx 还在 output 目录，需要时能自己去找。
   *
   * 安全约束：只允许删除**已归档**的任务。活跃任务必须先归档，
   * 保证"两步走"不被绕过（也避免误删在收的任务）。
   *
   * @param {string} id
   * @returns {{ok:boolean, reason?:string}}
   */
  purgeTask(id) {
    const i = this.tasks.tasks.findIndex((x) => x.id === id)
    if (i === -1) return { ok: false, reason: '任务不存在' }
    const t = this.tasks.tasks[i]
    if (!t.archivedAt) return { ok: false, reason: '请先归档，再彻底删除（两步走，防止误删）' }
    this.tasks.tasks.splice(i, 1)
    delete this.progress.tasks[id]
    this.saveTasks()
    this.saveProgress()
    return { ok: true, name: t.name }
  }

  /** 彻底删除归档区里**全部**已归档任务，返回删掉的数量 */
  purgeAllArchivedTasks() {
    const ids = this.listArchivedTasks().map((t) => t.id)
    let n = 0
    for (const id of ids) if (this.purgeTask(id).ok) n++
    return n
  }

  getTask(idOrName) {
    const q = String(idOrName || '')
    return (
      this.tasks.tasks.find((t) => t.id === q) ||
      this.tasks.tasks.find((t) => t.name === q) ||
      this.tasks.tasks.find((t) => t.name.includes(q) && q.length >= 2) ||
      null
    )
  }

  addTask(task) {
    this.tasks.tasks.push(task)
    this.saveTasks()
    return task
  }

  /**
   * 设置任务的**汇总合并顺序**（即 `task.colleges` 的数组顺序）。
   *
   * 为什么顺序就是 colleges 的顺序：`engine.aggregate()` 按 `task.colleges`
   * 逐个学院取文件、依次写入行，所以数组顺序 = 汇总表里学院的排列顺序。
   * 因此"调顺序"就是"重排 colleges"，不需要额外的排序字段，
   * 也就天然满足用户要求的"顺序和选中要对应"。
   *
   * ⚠️ 两种模式，别混用（用户既要求"只调顺序不能丢单位"，也要求"改成 4 个/5 个"）：
   *
   *   · `mode: 'reorder'`（默认，安全）—— 只调顺序，**不丢已有单位**。
   *       order 里给出的排前面，没提到的追加在后面。
   *       用于 ↑↓ 微调：绝不会因为一次误传把某个学院悄悄删掉。
   *
   *   · `mode: 'replace'`（精确）—— order 就是**最终名单**，
   *       没提到的一律移出。用于"我就是要改成这 4 个单位"。
   *
   * @param {string} id 任务 id
   * @param {string[]} order 目标学院顺序
   * @param {{mode?:'reorder'|'replace'}} [opts]
   * @returns {{ok:boolean, colleges?:string[], removed?:string[], reason?:string}}
   */
  setCollegeOrder(id, order, opts = {}) {
    const task = this.tasks.tasks.find((t) => t.id === id)
    if (!task) return { ok: false, reason: '任务不存在' }
    if (!Array.isArray(order)) return { ok: false, reason: 'order 必须是数组' }
    const mode = opts.mode === 'replace' ? 'replace' : 'reorder'

    const seen = new Set()
    const next = []
    for (const raw of order) {
      const c = String(raw || '').trim()
      if (!c || seen.has(c)) continue
      seen.add(c)
      next.push(c)
    }

    // reorder 模式下，没提到的现有单位追加在后面（不丢）
    if (mode === 'reorder') {
      for (const c of task.colleges || []) {
        if (!seen.has(c)) {
          seen.add(c)
          next.push(c)
        }
      }
    }
    if (!next.length) return { ok: false, reason: '至少保留一个学院' }

    const before = (task.colleges || []).slice()
    const removed = before.filter((c) => !next.includes(c))

    task.colleges = next
    // 新加入的学院要补上进度条目，否则汇总时取不到状态
    for (const c of next) this.ensureCollegeProgress(task, c)
    this.saveTasks()

    // replace 模式下被移出的单位：进度条目保留（可能已收过文件），
    // 只是不再参与汇总 —— 万一误删，重新加回来数据还在。
    return {
      ok: true,
      colleges: next,
      removed,
      changed: before.join(' > ') !== next.join(' > '),
    }
  }

  /**
   * 把某个学院在合并顺序里**上移/下移**一格。
   * @param {string} id
   * @param {string} college
   * @param {'up'|'down'} dir
   */
  moveCollege(id, college, dir) {
    const task = this.tasks.tasks.find((t) => t.id === id)
    if (!task) return { ok: false, reason: '任务不存在' }
    const list = Array.isArray(task.colleges) ? task.colleges.slice() : []
    const i = list.indexOf(college)
    if (i === -1) return { ok: false, reason: '该学院不在任务里' }
    const j = dir === 'up' ? i - 1 : i + 1
    if (j < 0 || j >= list.length) return { ok: false, reason: '已经到头了' }
    ;[list[i], list[j]] = [list[j], list[i]]
    return this.setCollegeOrder(id, list)
  }

  removeTask(id) {
    const i = this.tasks.tasks.findIndex((t) => t.id === id)
    if (i === -1) return false
    this.tasks.tasks.splice(i, 1)
    delete this.progress.tasks[id]
    this.saveTasks()
    this.saveProgress()
    return true
  }

  /**
   * 取任务进度（不存在则按目标学院初始化）。
   *
   * ⚠️ `create` 的语义要说清：只在**确实没有**该任务的进度时才新建，
   * 且新建时**不会覆盖已有任务**。调用方若只是"想读一下"，
   * 必须显式传 `{ create: false }`，否则会把别的任务进度当成不存在而重建。
   */
  getProgress(task, { create = true } = {}) {
    let p = this.progress.tasks[task.id]
    if (!p && create) {
      p = { status: 'collecting', colleges: {}, aggregated: null }
      for (const c of task.colleges || []) {
        p.colleges[c] = { status: 'pending', filePath: null, fileName: null, at: null, similarity: null }
      }
      this.progress.tasks[task.id] = p
      this.saveProgress()
    }
    return p || null
  }

  /**
   * 只保证某个学院的进度条目存在，**不重建整个任务进度**。
   *
   * 为什么单独写一个：修 bug 前 `resolvePending` 直接调 `getProgress(task)`，
   * 一旦该任务进度缺失（被别的操作清掉、或两个进程各持一份内存副本），
   * 就会当场重建出一个**所有学院都是 pending 的空进度**并落盘，
   * 把"已经交齐的学院"全部抹掉 —— 表现就是"一出现待指派，收集进度就归零"。
   *
   * 这里只补**缺失的那一个学院**，其余原样保留。
   */
  ensureCollegeProgress(task, college) {
    let p = this.progress.tasks[task.id]
    if (!p) {
      // 真的没有进度时才初始化整表（属于首次使用，不是覆盖）
      p = { status: 'collecting', colleges: {}, aggregated: null }
      for (const c of task.colleges || []) {
        p.colleges[c] = { status: 'pending', filePath: null, fileName: null, at: null, similarity: null }
      }
      this.progress.tasks[task.id] = p
    }
    if (!p.colleges[college]) {
      p.colleges[college] = { status: 'pending', filePath: null, fileName: null, at: null, similarity: null }
    }
    return p
  }

  /** 目标学院名单：优先用任务自带的，否则从 contacts.xlsx 的 units 表推导（含无 QQ 的候选单位） */
  collegesFromContacts(contacts) {
    if (contacts.units) return contacts.units().map(u => u.college).filter(Boolean)
    const set = new Set()
    for (const c of contacts.all ? contacts.all() : []) {
      if (c.college) set.add(c.college)
    }
    return [...set]
  }

  // ---------------------------------------------------------------- 待确认队列

  /**
   * 「已忽略」名单：**持久化**记录用户主动忽略过的文件。
   *
   * 两步制（用户明确的模型，与任务归档完全一致）：
   *   · 第一步 `ignore`（soft）—— **可恢复**：留在列表里可见，随时能「恢复」。
   *   · 第二步 `purge`（hard）—— **不可恢复**：从列表消失，且永不参与识别。
   *
   * 所以这里默认**只返回 soft**；`hard` 属于"已经彻底消失"的东西，
   * 不展示、不计数（否则会让用户以为还需要再清一次）。
   * 需要连同 hard 一起看时传 `{ includeHard: true }`（对账、去重等内部用）。
   *
   * @param {{includeHard?:boolean}} [opts]
   */
  listIgnored({ includeHard = false } = {}) {
    const all = Array.isArray(this.progress.ignored) ? this.progress.ignored : []
    return includeHard ? all : all.filter((x) => x.level !== 'hard')
  }

  /**
   * 文件是否在忽略名单里（**含** hard）。
   *
   * ⚠️ 这里必须 includeHard：hard 虽然不显示，但它的意义正是
   * "永不参与识别"——若这里漏掉它，被彻底忽略的文件会立刻重新涌回待确认。
   */
  isIgnored(filePath) {
    return this.listIgnored({ includeHard: true }).some((x) => pathEquals(x.filePath, filePath))
  }

  /**
   * 把 soft 忽略**升级为** hard 彻底忽略。
   *
   * 用途：用户先在"已忽略"里放着的文件，后来确认"这压根不是我发的表"，
   * 想进一步彻底忽略。旧版只能重新走待确认入口，很不顺手。
   *
   * @returns {boolean} 是否发生了升级
   */
  promoteIgnored(filePath, reason) {
    const list = this.listIgnored()
    const it = list.find((x) => pathEquals(x.filePath, filePath))
    if (!it) return false
    if (it.level === 'hard') return false
    it.level = 'hard'
    if (reason) it.reason = reason
    it.at = new Date().toISOString()
    // 顺手把同文件的待确认条目清掉，保证两边一致
    if (Array.isArray(this.progress.pending)) {
      this.progress.pending = this.progress.pending.filter((x) => !pathEquals(x.filePath, filePath))
    }
    this.saveProgress()
    return true
  }

  /** 把「已忽略」里的所有 soft 条目一次性升级为 hard，返回升级条数 */
  promoteAllIgnoredToHard() {
    const list = this.listIgnored()
    let n = 0
    for (const it of list) {
      if (it.level !== 'hard') {
        it.level = 'hard'
        n++
      }
    }
    if (n > 0) this.saveProgress()
    return n
  }

  /**
   * 彻底删除忽略记录（第二步，不可恢复）。
   *
   * 与旧版 `clearIgnored` 的区别（用户明确要求改掉旧做法）：
   *   · 旧版是"一键清空清单"，**把 soft 也一起清掉** —— 太激进、也不实用，
   *     因为 soft 本该是"可恢复"的那一档，被清掉后文件会重新涌回待确认。
   *   · 新版只删**已经 hard 的**条目；soft 必须先在界面上「彻底忽略」升级，
   *     两步走，第一步可恢复、第二步才真正消失。
   *
   * 与"恢复(unmarkIgnored)"的区别：恢复是把 soft 拿回来重新参与识别；
   * 彻底删除是让它**从列表消失**（hard 条目本来也不再参与识别）。
   *
   * ⚠️ 只删名单记录，**磁盘文件不动**。
   *
   * @param {string} [filePath] 只删这一条；省略则删除全部 hard 条目
   * @returns {number} 删掉的条数
   */
  purgeIgnored(filePath) {
    // ⚠️ 必须用 includeHard —— listIgnored() 默认只返回 soft（hard 属于"已消失"），
    //   若拿默认结果来找 hard 条目，会永远找不到，purge 静默无效。
    const list = this.listIgnored({ includeHard: true })
    const before = list.length
    if (filePath) {
      // 单条：只允许删 hard（soft 要用户先显式升级，避免误删可恢复项）
      const it = list.find((x) => pathEquals(x.filePath, filePath))
      if (!it || it.level !== 'hard') return 0
      this.progress.ignored = list.filter((x) => !pathEquals(x.filePath, filePath))
    } else {
      this.progress.ignored = list.filter((it) => it.level !== 'hard')
    }
    const removed = before - this.progress.ignored.length
    if (removed > 0) this.saveProgress()
    return removed
  }

  /** 还剩多少条可恢复（soft）的忽略记录 —— 界面上要显示这个数 */
  countSoftIgnored() {
    return this.listIgnored().filter((x) => x.level !== 'hard').length
  }

  /**
   * 把一个文件加入"已忽略"名单（并顺手从待确认里摘掉）。
   * @param {string} filePath
   * @param {string} [fileName]
   * @param {string} [reason]
   * @param {'soft'|'hard'} [level] hard = 彻底忽略
   */
  markIgnored(filePath, fileName, reason, level = 'soft') {
    if (!Array.isArray(this.progress.ignored)) this.progress.ignored = []
    const existing = this.progress.ignored.find((x) => pathEquals(x.filePath, filePath))
    if (existing) {
      // 已存在：允许从 soft 升级为 hard
      if (level === 'hard') existing.level = 'hard'
    } else {
      this.progress.ignored.push({
        filePath,
        fileName: fileName || path.basename(filePath || ''),
        reason: reason || 'manual',
        level,
        at: new Date().toISOString(),
      })
      // 名单也不无限增长：只裁剪 soft，hard 永不裁剪（用户明确要求"彻底"）
      const hard = this.progress.ignored.filter((x) => x.level === 'hard')
      const soft = this.progress.ignored.filter((x) => x.level !== 'hard')
      if (soft.length > 500) {
        this.progress.ignored = [...hard, ...soft.slice(-500)]
      }
    }
    // 同文件的所有待确认条目一并清掉
    if (Array.isArray(this.progress.pending)) {
      this.progress.pending = this.progress.pending.filter((x) => !pathEquals(x.filePath, filePath))
    }
    this.saveProgress()
    return true
  }

  /**
   * 找出某文件被哪个任务/学院认领了。
   * @returns {{taskId:string, taskName:string, college:string}|null}
   */
  findClaimer(filePath) {
    const want = path.resolve(String(filePath || '')).toLowerCase()
    for (const t of this.tasks.tasks) {
      const p = this.progress.tasks?.[t.id]
      if (!p) continue
      for (const [college, st] of Object.entries(p.colleges || {})) {
        const list = Array.isArray(st?.files) && st.files.length
          ? st.files
          : st?.filePath
            ? [{ filePath: st.filePath }]
            : []
        for (const f of list) {
          // 副本路径与"收进来之前的原路径"都算认领 —— 否则文件已收进
          // 任务资料夹后，拿原路径来问会答"没人认领"（见 claimedPaths 的说明）
          if (f?.filePath && path.resolve(f.filePath).toLowerCase() === want) {
            return { taskId: t.id, taskName: t.name, college }
          }
          if (f?.sourcePath && path.resolve(f.sourcePath).toLowerCase() === want) {
            return { taskId: t.id, taskName: t.name, college }
          }
        }
      }
    }
    return null
  }

  /** 只保留 hard 级别（给 UI 过滤用） */
  listHardIgnored() {
    return this.listIgnored({ includeHard: true }).filter((x) => x.level === 'hard')
  }

  /**
   * 收集「已被任意任务认领」的全部文件路径（小写、绝对化）。
   *
   * 用途：对账时跳过它们，避免已收文件被反复扫进待确认。
   *
   * ⚠️ 必须同时收 **`sourcePath`（收进任务资料夹之前的原路径）**：
   * 现在文件被认领后会复制进任务资料夹，登记的是**副本**路径；
   * 若只登记副本，各学院目录里的**原文件**就会在下次对账时被当成"没人认领"，
   * 又扫回待确认 —— 正是这个指标本来要防的事。
   */
  claimedPaths() {
    const set = new Set()
    for (const t of this.tasks.tasks) {
      const p = this.progress.tasks?.[t.id]
      if (!p) continue
      for (const st of Object.values(p.colleges || {})) {
        if (st?.filePath) set.add(path.resolve(st.filePath).toLowerCase())
        for (const f of st?.files || []) {
          if (f?.filePath) set.add(path.resolve(f.filePath).toLowerCase())
          if (f?.sourcePath) set.add(path.resolve(f.sourcePath).toLowerCase())
        }
      }
    }
    return set
  }

  /**
   * 清理待确认里的**僵尸条目**，返回清掉的数量。
   *
   * 两类僵尸：
   *  ① 磁盘上文件已不存在（用户手动删了，记录还留着）
   *  ② 该文件已被某任务某学院认领（在"各学院已收"里能看到，却又躺在待确认里）
   *
   * 这两类都是历史 bug 的残留，每次对账时顺手清一遍即可自愈。
   */
  prunePending({ archiveRoot }) {
    if (!Array.isArray(this.progress.pending)) return 0

    // 复用 claimedPaths()，保证"哪些路径算已认领"只有一处定义
    // （它同时含副本路径与收进资料夹前的 sourcePath）
    const claimed = this.claimedPaths()

    const before = this.progress.pending.length
    this.progress.pending = this.progress.pending.filter((e) => {
      const fp = e.filePath
      if (!fp) return false
      // ① 文件没了
      if (!fs.existsSync(fp)) return false
      // ② 已被认领
      if (claimed.has(path.resolve(fp).toLowerCase())) return false
      return true
    })
    const removed = before - this.progress.pending.length
    if (removed > 0) this.saveProgress()
    return removed
  }

  /**
   * 取消忽略（用户改主意了）。
   * 合并阶段对"见过的路径"以内存为准，所以这里删掉就是真的删掉，
   * 不会被磁盘那份并回来（历史 bug：点了没反应）。
   */
  unmarkIgnored(filePath) {
    if (!Array.isArray(this.progress.ignored)) return false
    const before = this.progress.ignored.length
    this.progress.ignored = this.progress.ignored.filter((x) => !pathEquals(x.filePath, filePath))
    if (this.progress.ignored.length !== before) {
      this.saveProgress()
      return true
    }
    return false
  }

  /**
   * 认不出来的文件进这里，等人工指定归属。
   * 注意：**不移动文件**——原地保留，避免把用户的数据搬走。
   */
  addPending(entry) {
    if (!Array.isArray(this.progress.pending)) this.progress.pending = []
    // 已被用户忽略的，不再登记（这是"忽略后反复出现"的修复点）
    if (this.isIgnored(entry.filePath)) return null
    // 同一文件重复落盘时不重复登记（按路径判，不按 reason ——
    // 否则同一个文件换了失败理由就会被当成两条）
    const dup = this.progress.pending.find((x) => pathEquals(x.filePath, entry.filePath))
    if (dup) {
      dup.at = entry.at
      // 理由可能有更新，顺便刷一下
      if (entry.reason) dup.reason = entry.reason
      this.saveProgress()
      return dup
    }
    // 上限防止无限增长（保留最近 200 条）
    this.progress.pending.push(entry)
    if (this.progress.pending.length > 200) {
      this.progress.pending = this.progress.pending.slice(-200)
    }
    this.saveProgress()
    return entry
  }

  listPending() {
    return Array.isArray(this.progress.pending) ? this.progress.pending : []
  }

  /**
   * 直接把一个文件登记成「某任务 / 某学院已收」——**不做任何识别**。
   *
   * 两个入口共用这一段：
   *   · 待确认清单里的「指派」（`resolvePending`）；
   *   · 文件收集页的「浏览学院目录 → 收进来」（用户自己挑文件，见 /api/file/assign）。
   *
   * 支持**同一学院多份**（追加到 `files[]`，不覆盖），同时维护单文件字段
   * 指向最新一份，让旧界面/旧代码继续可用。
   *
   * @param {string} taskId
   * @param {string} college
   * @param {string} filePath 源文件（可来自学院归档目录 / 任务资料夹）
   * @param {{similarity?:number|null, manual?:boolean}} [opts]
   * @returns {{ok:boolean, reason?:string, added?:boolean, filePath?:string, files?:number}}
   */
  /**
   * 是否是本任务自己生成的汇总/归集产物。
   *
   * 汇总稿会落在任务资料夹，下一轮对账很容易把它当成“研究生处又交了一份表”
   * 再复制进学院子目录，形成“汇总的汇总”。这里统一识别并排除。
   */
  isAggregateArtifact(task, filePath) {
    if (!task || !filePath) return false
    const abs = path.resolve(filePath)
    const p = this.getProgress(task, { create: false })
    if (p && p.aggregated && p.aggregated.path) {
      try {
        if (path.resolve(p.aggregated.path).toLowerCase() === abs.toLowerCase()) return true
      } catch { /* ignore */ }
    }
    const base = path.basename(abs)
    const safeName = String(task.name || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
    if (!safeName) return false
    return base.startsWith(`${safeName}_汇总`) && /\.(xlsx|xls)$/i.test(base)
  }

  addSubmission(taskId, college, filePath, { similarity = null, manual = true } = {}) {
    const task = this.tasks.tasks.find((t) => t.id === taskId)
    if (!task) return { ok: false, reason: '任务不存在' }
    if (!college) return { ok: false, reason: '请选择学院' }
    if (this.isAggregateArtifact(task, filePath)) {
      return { ok: false, reason: '这是本任务生成的汇总稿，不能再作为学院提交收进来' }
    }
    // ⚠️ 故意**不**因为"文件不存在"就拒绝登记：
    //    手动指派 / 补归档时文件可能已被移走，但用户的登记意图是明确的，
    //    界面会用 exists=false 把它标成"文件已不在磁盘上"，由用户决定去留。
    //    （真正从目录里挑文件的接口 /api/file/assign 会自己先做存在性校验。）

    // ⚠️ 绝不能调 getProgress(task)：那会在进度缺失时重建整表，
    //    把"已经交齐的学院"全部抹成 pending。这里只补这一个学院。
    const p = this.ensureCollegeProgress(task, college)
    const prev = p.colleges[college] || {}

    // 收进任务资料夹（复制/移动，可关），失败不阻断登记
    let storedPath = filePath
    let storedName = path.basename(filePath)
    try {
      const r = this.collectIntoTaskFolder(task, filePath, college)
      if (r && r.path) {
        storedPath = r.path
        storedName = path.basename(r.path)
      }
    } catch (err) {
      this.lastFolderError = err.message
    }

    const files = Array.isArray(prev.files) ? prev.files.slice() : []
    if (prev.filePath && !files.some((f) => pathEquals(f.filePath, prev.filePath))) {
      files.push({ filePath: prev.filePath, fileName: prev.fileName, at: prev.at, similarity: prev.similarity })
    }
    let added = false
    if (!files.some((f) => pathEquals(f.filePath, storedPath))) {
      files.push({
        filePath: storedPath,
        fileName: storedName,
        at: new Date().toISOString(),
        similarity,
        manual,
        // 记住原位置，方便回溯"这份是从哪来的"
        sourcePath: pathEquals(storedPath, filePath) ? undefined : filePath,
      })
      added = true
    }

    p.colleges[college] = {
      status: 'submitted',
      // 单文件字段 = 最新一份（向后兼容）
      filePath: storedPath,
      fileName: storedName,
      at: new Date().toISOString(),
      similarity,
      manual,
      files,
      replaced: prev.fileName && !pathEquals(prev.filePath, storedPath) ? prev.fileName : undefined,
    }
    // 文件有变动 → 之前的汇总/归集产物已过期
    if (p.aggregated) {
      p.aggregated = { ...p.aggregated, stale: true, staleAt: new Date().toISOString() }
    }
    this.saveProgress()
    return { ok: true, added, filePath: storedPath, files: files.length }
  }

  /**
   * 人工把待确认文件指派给某任务 + 学院。
   *
   * 支持**同一学院多份表**（用户明确要求：某学院先交25级、又交26级，
   * 两版都要留下、汇总时合并）。实际登记逻辑见 `addSubmission`。
   *
   * @returns {boolean} 是否成功
   */
  resolvePending(index, taskId, college) {
    const list = this.listPending()
    if (index < 0 || index >= list.length) return false
    const entry = list[index]

    const r = this.addSubmission(taskId, college, entry.filePath, { similarity: null, manual: true })
    if (!r.ok) return false

    this.progress.pending.splice(index, 1)
    this.saveProgress()
    return true
  }

  /**
   * 忽略一条待确认。
   *
   * ⚠️ 不只是"从队列里删掉"——还要**写进忽略名单**，
   * 否则下一轮对账又会把它扫回来（这是用户反馈的"忽略过还反复出现"）。
   */
  clearPending(index) {
    const list = this.listPending()
    if (index < 0 || index >= list.length) return false
    const entry = list[index]
    return this.markIgnored(entry.filePath, entry.fileName, 'manual-ignore')
  }

  /** 从待确认里移除（不加入忽略名单，供"指派"后清理用） */
  dropPending(index) {
    const list = this.listPending()
    if (index < 0 || index >= list.length) return false
    this.progress.pending.splice(index, 1)
    this.saveProgress()
    return true
  }

  /**
   * 从某任务的某学院**移除一份已收文件**。
   *
   * 用途：学院发错版本、或同一任务误收了别的表时，人工撤下来。
   * 撤掉最后一份 → 该学院退回 `pending`（未提交）。
   * 撤掉中间某份 → 其余保留；单文件字段（filePath/fileName）指向剩余的最新一份。
   *
   * **默认不删除磁盘文件**——只解除登记；传 `{deleteCopy:true}` 时，
   * 才删除**任务资料夹内**那一份由“收进来”产生的副本，原文件不动。
   *
   * 无论是否删副本，都会把这份文件（含 sourcePath）写进 hard ignore：
   * 手动移除就是“不是目标文件”，之后扫描/相似度再高也不再自动收进来；
   * 用户仍可在浏览弹窗里手动「收进来」。
   *
   * @param {string} taskId
   * @param {string} college
   * @param {string} filePath 要移除的那一份
   * @param {{deleteCopy?:boolean}} [opts]
   * @returns {{ok:boolean, reason?:string, remaining?:number, copyDeleted?:boolean,
   *           copyPath?:string, copyError?:string}}
   */
  removeSubmission(taskId, college, filePath, { deleteCopy = false } = {}) {
    const task = this.tasks.tasks.find((t) => t.id === taskId)
    if (!task) return { ok: false, reason: '任务不存在' }
    const p = this.getProgress(task, { create: false })
    const st = p?.colleges?.[college]
    if (!st || st.status !== 'submitted') return { ok: false, reason: '该学院没有已收记录' }

    // 归一成数组处理
    let list = Array.isArray(st.files) && st.files.length
      ? st.files.slice()
      : st.filePath
        ? [{ filePath: st.filePath, fileName: st.fileName, at: st.at, similarity: st.similarity }]
        : []

    const before = list.length
    const target = list.find((f) => pathEquals(f.filePath, filePath))
    list = list.filter((f) => !pathEquals(f.filePath, filePath))
    if (list.length === before) return { ok: false, reason: '没找到这份文件' }

    // 是否顺手删任务资料夹里的副本：只删任务根目录内的文件，绝不动 QQ_files 原文件。
    let copyDeleted = false
    let copyError = ''
    const copyPath = target?.filePath || filePath
    if (deleteCopy) {
      try {
        const root = path.resolve(this.taskFolderPath(task))
        const abs = path.resolve(copyPath)
        const inside = abs.toLowerCase().startsWith(root.toLowerCase() + path.sep.toLowerCase())
        if (!inside) copyError = '不在任务资料夹内，原文件不动'
        else if (!fs.existsSync(abs)) copyError = '副本已不存在'
        else if (fs.statSync(abs).isFile()) {
          fs.rmSync(abs, { force: true })
          copyDeleted = true
        } else copyError = '不是文件，跳过'
      } catch (err) {
        copyError = err.message
      }
    }

    // 手动移除 = 不是目标文件：写 hard ignore（含来源路径），扫描不再自动加回来。
    // 仍允许在浏览弹窗里手动「收进来」，不受这里拦截。
    const sourcePath = target?.sourcePath || ''
    const ignoredPaths = [copyPath]
    if (sourcePath && !pathEquals(sourcePath, copyPath)) ignoredPaths.push(sourcePath)
    for (const pth of ignoredPaths) {
      if (!pth) continue
      try {
        this.markIgnored(pth, target?.fileName || path.basename(pth), 'removed-from-collected', 'hard')
      } catch { /* 忽略名单写失败不阻断移除本身 */ }
    }

    if (!list.length) {
      // 最后一份被撤掉 → 退回未提交
      // 显式抬高 rev：磁盘里旧的 submitted 可能和内存同 rev，只靠 saveProgress 的
      // 自增合并会被判成“没更新”，移除又退回 submitted（实测过）。
      p.colleges[college] = {
        status: 'pending',
        filePath: null,
        fileName: null,
        at: null,
        similarity: null,
        files: [],
        rev: Math.max(Number(st.rev) || 0, Date.now() * 1000),
      }
    } else {
      // 新数组按时间升序，单文件字段指向最新一份
      const sorted = list.slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
      const latest = sorted[sorted.length - 1]
      p.colleges[college] = {
        ...st,
        status: 'submitted',
        filePath: latest.filePath,
        fileName: latest.fileName,
        at: latest.at,
        similarity: latest.similarity ?? null,
        files: sorted,
      }
    }

    // 有文件变动 → 之前的汇总产物已过期，清掉以免误导
    if (p.aggregated) {
      p.aggregated = { ...p.aggregated, stale: true, staleAt: new Date().toISOString() }
    }
    this.saveProgress()
    // 再做一次「只强制这一个学院」的落盘：saveProgress 的合并逻辑会把磁盘里
    // 旧的 submitted 和内存 pending 判成同版本而保留旧的，导致界面仍显示文件。
    try {
      const fresh = readJson(this.progressPath, null)
      if (fresh && fresh.tasks && fresh.tasks[task.id] && fresh.tasks[task.id].colleges) {
        fresh.tasks[task.id].colleges[college] = p.colleges[college]
        writeJsonAtomic(this.progressPath, fresh)
        this.progress = fresh
        this.#ignoreSeenState()
      }
    } catch { /* 强制落盘失败时保留上面的结果 */ }
    return {
      ok: true,
      remaining: list.length,
      copyDeleted,
      copyPath,
      copyError,
    }
  }
}

module.exports = { Store, DEFAULT_CONFIG, readJson, writeJsonAtomic }
