#!/usr/bin/env node
'use strict'
/**
 * folders.js — 本地文件夹联动（纯函数 + 受控 IO）
 *
 * 红线：
 *   · 收集器同名任务文件夹**优先复用**，不重复建（只读 collector/config.json）
 *   · 普通建夹/扫描默认 dry_run；收进任务与最终归档是明确的两步例外：
 *     - 收进任务：只复制到任务文件夹根目录，复核 sha256 + 大小；原件保留
 *     - 最终归档：先校准各副本中最新的一版，再把任务文件夹内文件移入归档；
 *       其余来源副本移入 _待清理（不直接删除）
 *   · sha256 判重：同一任务内同内容只登记一条 → 工作台 / 收集器 / 工具台不会重复
 *   · 全部 root 可配置；sandboxRoot 或 WORKBENCH_SANDBOX_ROOT 非空时落沙箱（验收用）
 *   · 汇总结果只登记引用（source=collector），不复制，避免与收集器重复落盘
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

function filesConfig(app, override) {
  if (override && override.cfg) return override.cfg
  return JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'workbench', 'config', 'files.json'), 'utf8'))
}
function collectorConfig(app, cfg) {
  try { return JSON.parse(fs.readFileSync(path.join(app.projectRoot, cfg.collectorConfig), 'utf8')) }
  catch { return {} }
}

function roots(app, opts = {}) {
  const cfg = filesConfig(app, opts)
  const sb = opts.sandboxRoot || process.env.WORKBENCH_SANDBOX_ROOT || cfg.sandboxRoot || ''
  const abs = rel => {
    const s = String(rel || '')
    // 图片目录等可能在项目之外：绝对路径不拼 projectRoot；沙箱只作用于项目内路径。
    if (path.isAbsolute(s)) return sb && s.startsWith(app.projectRoot) ? path.join(sb, path.relative(app.projectRoot, s)) : s
    return sb
      ? path.join(sb, String(s).replace(/^QQ_files(?:[\\/]|$)/, ''))
      : path.join(app.projectRoot, s)
  }
  const imageRoots = Array.isArray(cfg.localImageRoots) ? cfg.localImageRoots.map(abs).filter(Boolean) : []
  return {
    cfg, sandbox: sb, abs,
    task: abs(cfg.taskFolderRoot), archive: abs(cfg.archiveRoot),
    routine: abs(cfg.routineRoot), college: abs(cfg.collegeFolderRoot),
    download: abs(cfg.qqDownloadRoot || 'QQ_download'),
    downloadDone: abs(cfg.downloadDoneDir || 'QQ_download/已复制可删除'),
    imageRoots
  }
}
function toRel(app, full) {
  const rel = path.relative(app.projectRoot, full).split(path.sep).join('/')
  // 项目外的文件（本地图片目录等）记绝对路径，避免 ../ 路径在打开/收进时解析错。
  return rel.startsWith('..') || path.isAbsolute(rel) ? full.split(path.sep).join('/') : rel
}
function fromRel(app, rel) { return path.isAbsolute(rel) ? rel : path.resolve(app.projectRoot, rel) }

function sanitize(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 80) || '未命名任务'
}
function formatDate(v, fmt) {
  const d = v ? new Date(v) : new Date()
  if (Number.isNaN(d.getTime())) return ''
  const yy = String(d.getFullYear()).slice(-2)
  return String(fmt || 'yy.M.d')
    .replace('yyyy', String(d.getFullYear()))
    .replace('yy', yy)
    .replace('M', String(d.getMonth() + 1))
    .replace('d', String(d.getDate()))
}

/** 命名与收集器对齐：优先用 collector/config.json 的 taskFolderPattern */
function folderName(app, task, opts = {}) {
  const r = roots(app, opts)
  const c = r.cfg.alignCollectorPattern ? collectorConfig(app, r.cfg) : {}
  const pattern = c.taskFolderPattern || r.cfg.taskFolderPattern
  const dateSrc = task.start_at || task.created_at || new Date().toISOString()
  return sanitize(String(pattern)
    .replace('{date}', formatDate(dateSrc, r.cfg.dateFormat))
    .replace('{taskName}', sanitize(task.title)))
}

/** 规划主任务文件夹：同名已存在（多半是收集器建的）→ 复用，不重复建 */
function planMainFolder(app, task, opts = {}) {
  const r = roots(app, opts)
  const c = r.cfg.alignCollectorPattern ? collectorConfig(app, r.cfg) : {}
  const rootRel = c.taskFolderRoot || r.cfg.taskFolderRoot
  const base = task.is_routine ? r.routine : r.abs(rootRel)
  const name = folderName(app, task, opts)
  const full = path.join(base, name)
  const exists = fs.existsSync(full)
  return {
    folder_path: toRel(app, full), abs_path: full, name, exists,
    source: exists ? 'collector_or_existing' : 'workbench',
    will_create: !exists && task.folder_mode !== 'none',
    role: task.is_routine ? 'routine' : 'main', reused: exists
  }
}
function ensureMainFolder(app, task, opts = {}) {
  const plan = planMainFolder(app, task, opts)
  if (plan.exists || task.folder_mode === 'none') return { ...plan, created: false, dry_run: false }
  if (opts.dry_run !== false) return { ...plan, created: false, dry_run: true }
  fs.mkdirSync(plan.abs_path, { recursive: true })
  return { ...plan, created: true, dry_run: false }
}

function hashFile(p) {
  const h = crypto.createHash('sha256')
  h.update(fs.readFileSync(p))
  return h.digest('hex')
}
function pathKind(p) {
  try {
    const st = fs.statSync(p)
    if (st.isDirectory()) return 'dir'
    return 'file'
  } catch { return 'missing' }
}
function listTree(root) {
  const out = []
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile()) out.push(full)
    }
  }
  walk(root)
  return out
}
/** 目录用「相对路径 + 大小 + 文件 sha256」组成树哈希；文件仍用普通 sha256。 */
function hashPath(p) {
  const kind = pathKind(p)
  if (kind === 'missing') throw new Error('路径不存在')
  if (kind === 'file') return hashFile(p)
  const h = crypto.createHash('sha256')
  for (const f of listTree(p).sort()) {
    const rel = path.relative(p, f).split(path.sep).join('/')
    h.update(rel + '\0' + fs.statSync(f).size + '\0' + hashFile(f) + '\n')
  }
  return h.digest('hex')
}
function sizePath(p) {
  const kind = pathKind(p)
  if (kind === 'missing') throw new Error('路径不存在')
  if (kind === 'file') return fs.statSync(p).size
  return listTree(p).reduce((n, f) => n + fs.statSync(f).size, 0)
}
function copyPath(src, dest) {
  const kind = pathKind(src)
  if (kind === 'missing') throw new Error('源路径不存在')
  if (kind === 'dir') fs.cpSync(src, dest, { recursive: true, force: false, errorOnExist: true })
  else fs.copyFileSync(src, dest)
}
function removePath(p) {
  const kind = pathKind(p)
  if (kind === 'dir') fs.rmSync(p, { recursive: true, force: false })
  else if (kind === 'file') fs.unlinkSync(p)
}
function listDirs(root) {
  try { return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(root, d.name)) }
  catch { return [] }
}

const TASK_SCAN_SKIP_DIRS = new Set(['任务归档', '长期任务', '_待清理', '宣传发布', '备忘库', '资料库', 'node_modules', '.git', '.svn'])
const EXTRA_SCAN_SKIP_DIRS = new Set(['任务归档', '长期任务', '_待清理', '已复制可删除', '备忘库', '资料库', 'node_modules', '.git', '.svn'])
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.bmp', '.gif', '.webp', '.tif', '.tiff', '.heic'])

/** 通用只读遍历：只返回文件，跳过工作台已知的归档/清理目录。 */
function walkScanFiles(root, { maxDepth = 4, exts = null } = {}) {
  const out = []
  const walk = (dir, depth) => {
    let ents = []
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of ents) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (depth >= maxDepth) continue
        if (ent.name.startsWith('.')) continue
        if (EXTRA_SCAN_SKIP_DIRS.has(ent.name)) continue
        walk(full, depth + 1)
        continue
      }
      if (!ent.isFile()) continue
      if (exts && !exts.has(path.extname(ent.name).toLowerCase())) continue
      out.push(full)
    }
  }
  if (fs.existsSync(root)) walk(root, 0)
  return out
}

/**
 * 扫描二级学院文件夹，按「任务关键词 + 最近 N 天」过滤。
 * 另扫「研究生处」下的相关文件：任务相关的表格、截图、照片常常直接放在任务文件夹或临时目录里，
 * 文件名或相对路径命中关键词即可参与，不再只限图片格式。
 * 不写盘、不移动文件；返回候选清单供 API 去重后登记。
 */
function scanCollegeFiles(app, task, opts = {}) {
  const r = roots(app, opts)
  const rules = opts.fileRules || { fileWindowDays: 5 }
  // 扫描默认只看最近 5 天：同一个关键词在学院目录里可能躺着几年前的旧表，
  // 不设时间窗会把整年的同主题文件都扫进来。界面可传 windowDays 覆盖。
  const rawDays = Number(opts.windowDays ?? rules.fileWindowDays ?? 5)
  const windowDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(3650, Math.round(rawDays)) : 5
  let keywords = []
  try { keywords = JSON.parse(task.keywords_json || '[]') } catch { keywords = [] }
  keywords = keywords.filter(Boolean).map(String)
  const since = Date.now() - windowDays * 86400000
  const maxBytes = (r.cfg.maxFileMB || 50) * 1024 * 1024
  const excl = r.cfg.excludeNames || []
  const colleges = (opts.colleges || []).filter(Boolean)
  const dirs = colleges.length ? colleges.map(c => path.join(r.college, c)) : listDirs(r.college)
  const items = [], skipped = [], errors = []
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    const college = path.basename(dir)
    let ents = []
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { errors.push({ dir, error: e.message }); continue }
    for (const ent of ents) {
      if (!ent.isFile()) continue
      const name = ent.name
      if (excl.some(x => name.startsWith(x) || name.endsWith(x))) { skipped.push({ name, reason: 'exclude_name' }); continue }
      const full = path.join(dir, name)
      let st
      try { st = fs.statSync(full) } catch (e) { errors.push({ name, error: e.message }); continue }
      if (st.size > maxBytes) { skipped.push({ name, reason: 'too_large' }); continue }
      if (st.mtimeMs < since) { skipped.push({ name, reason: 'outside_window' }); continue }
      if (keywords.length && !keywords.some(k => name.includes(k))) { skipped.push({ name, reason: 'keyword_miss' }); continue }
      let sha
      try { sha = hashFile(full) } catch (e) { errors.push({ name, error: e.message }); continue }
      items.push({
        file_path: toRel(app, full), original_name: name, file_sha256: sha,
        size_bytes: st.size, college, mtime: new Date(st.mtimeMs).toISOString(), source: 'qq'
      })
    }
  }

  // 研究生处相关文件：递归 3 层，跳过归档/长期任务/待清理/工具产出目录。
  let taskDirs = 0
  const taskRoot = r.task
  function walkTaskFiles(dir, depth) {
    let ents = []
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { errors.push({ dir, error: e.message }); return }
    taskDirs++
    for (const ent of ents) {
      const name = ent.name
      if (ent.isDirectory()) {
        if (depth >= 3) continue
        if (name.startsWith('.')) continue
        if (TASK_SCAN_SKIP_DIRS.has(name)) continue
        if (excl.some(x => name.startsWith(x) || name.endsWith(x))) continue
        walkTaskFiles(path.join(dir, name), depth + 1)
        continue
      }
      if (!ent.isFile()) continue
      if (excl.some(x => name.startsWith(x) || name.endsWith(x))) { skipped.push({ name, reason: 'exclude_name' }); continue }
      const full = path.join(dir, name)
      let st
      try { st = fs.statSync(full) } catch (e) { errors.push({ name, error: e.message }); continue }
      if (st.size > maxBytes) { skipped.push({ name, reason: 'too_large' }); continue }
      if (st.mtimeMs < since) { skipped.push({ name, reason: 'outside_window' }); continue }
      const rel = path.relative(taskRoot, full).split(path.sep).join('/')
      if (keywords.length && !keywords.some(k => name.includes(k) || rel.includes(k))) {
        skipped.push({ name, reason: 'keyword_miss' }); continue
      }
      let sha
      try { sha = hashFile(full) } catch (e) { errors.push({ name, error: e.message }); continue }
      items.push({
        file_path: toRel(app, full), original_name: name, file_sha256: sha,
        size_bytes: st.size, college: '研究生处', mtime: new Date(st.mtimeMs).toISOString(), source: 'qq'
      })
    }
  }
  if (fs.existsSync(taskRoot)) walkTaskFiles(taskRoot, 0)

  // 新增两个只读扫描源：QQ 下载入口、本地图片目录。
  // QQ_download 命中任务关键词；图片目录优先收「扫描/scan」或命中关键词的最近图片。
  const sources = Array.isArray(opts.sources) ? new Set(opts.sources) : new Set(['college', 'task', 'download', 'pictures'])
  let extraDirs = 0
  const addFile = (full, source, college, { allowAll = false } = {}) => {
    const name = path.basename(full)
    if (excl.some(x => name.startsWith(x) || name.endsWith(x))) { skipped.push({ name, reason: 'exclude_name' }); return }
    let st
    try { st = fs.statSync(full) } catch (e) { errors.push({ name, error: e.message }); return }
    if (st.size > maxBytes) { skipped.push({ name, reason: 'too_large' }); return }
    if (st.mtimeMs < since) { skipped.push({ name, reason: 'outside_window' }); return }
    const hitKeyword = keywords.some(k => name.includes(k) || full.includes(k))
    if (!allowAll && keywords.length && !hitKeyword) { skipped.push({ name, reason: 'keyword_miss' }); return }
    let sha
    try { sha = hashFile(full) } catch (e) { errors.push({ name, error: e.message }); return }
    items.push({
      file_path: toRel(app, full), original_name: name, file_sha256: sha,
      size_bytes: st.size, college, mtime: new Date(st.mtimeMs).toISOString(), source
    })
  }

  if (sources.has('download') && fs.existsSync(r.download)) {
    extraDirs++
    for (const full of walkScanFiles(r.download, { maxDepth: 2 })) addFile(full, 'download', 'QQ下载')
  }
  if (sources.has('pictures')) {
    for (const root of r.imageRoots) {
      if (!fs.existsSync(root)) continue
      extraDirs++
      for (const full of walkScanFiles(root, { maxDepth: 3, exts: IMAGE_EXT })) {
        const name = path.basename(full)
        const scanLike = /(^|\s)(扫描|scan|扫描件|scanned)/i.test(name) || /scanned documents/i.test(full)
        // 图片源允许两种命中：任务关键词，或文件名/目录明确是扫描件。
        addFile(full, 'picture', '本地图片', { allowAll: scanLike })
      }
    }
  }

  return {
    items, skipped, errors, keywords, dirs: dirs.length + taskDirs + extraDirs, window_days: windowDays,
    scanned_root: toRel(app, r.college), task_root: toRel(app, taskRoot),
    download_root: toRel(app, r.download), image_roots: r.imageRoots.map(x => toRel(app, x))
  }
}

/** sha256 去重：existingShaSet 为同任务已登记的哈希集合 */
function dedup(items, existingShaSet) {
  const seen = new Set(existingShaSet || [])
  const unique = [], duplicates = []
  for (const it of items) {
    if (seen.has(it.file_sha256)) { duplicates.push(it); continue }
    seen.add(it.file_sha256)
    unique.push(it)
  }
  return { unique, duplicates }
}

/** 在二级学院文件夹下建任务子文件夹并**复制**命中文件（原文件不动） */
function ensureCollegeSubfolders(app, task, items, opts = {}) {
  const r = roots(app, opts)
  const name = folderName(app, task, opts)
  const plan = items.map(it => {
    const dir = path.join(r.college, it.college, name)
    return { ...it, target_dir: toRel(app, dir), target_name: it.original_name }
  })
  if (opts.dry_run !== false) return { plan, copied: 0, skipped: 0, dry_run: true }
  let copied = 0, skipped = 0
  const results = []
  for (const p of plan) {
    const dir = fromRel(app, p.target_dir)
    let src
    try { src = fromRel(app, p.file_path); if (!fs.existsSync(src)) throw new Error('源文件不存在') }
    catch (e) { results.push({ ...p, result: 'error', error: e.message }); continue }
    fs.mkdirSync(dir, { recursive: true })
    let dest = path.join(dir, p.target_name)
    if (fs.existsSync(dest)) {
      if (hashFile(dest) === p.file_sha256) { skipped++; results.push({ ...p, result: 'already_exists' }); continue }
      const ext = path.extname(dest)
      dest = `${dest.slice(0, -ext.length)}_${Date.now().toString(36)}${ext}`
    }
    fs.copyFileSync(src, dest)
    copied++
    results.push({ ...p, result: 'copied', dest: toRel(app, dest) })
  }
  return { plan, results, copied, skipped, dry_run: false }
}

/** 当前任务的活动文件夹；预览阶段没有 folder_path 时按命名规则推算 */
function taskAbs(app, task, opts = {}) {
  const r = roots(app, opts)
  return task.folder_path ? r.abs(task.folder_path) : planMainFolder(app, task, opts).abs_path
}

function under(root, full) {
  const rel = path.relative(root, full)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : ''
}

function uniqueName(dir, name, sha) {
  const ext = path.extname(name)
  const stem = name.slice(0, name.length - ext.length) || '未命名'
  let candidate = name
  let n = 1
  while (fs.existsSync(path.join(dir, candidate))) {
    const p = path.join(dir, candidate)
    try {
      if (sha && hashPath(p) === sha) return candidate
    } catch { /* ignore */ }
    n += 1
    candidate = `${stem}_${n}${ext}`
  }
  return candidate
}

/**
 * 规划「收进任务」：接收的文件直接复制到任务文件夹根目录（不再单列 00_原稿），
 * 但**不移动原件**；原文件在归档前一直保留在原处。
 * 票据显式传 targetSubdir='票据'，仍保留票据子目录。
 * 这里只做计划，不移动任何文件。
 */
function planIntake(app, task, items, opts = {}) {
  const r = roots(app, opts)
  const base = opts.taskAbs || taskAbs(app, task, opts)
  const targetSubdir = String(opts.targetSubdir ?? '')
  const destDir = targetSubdir ? path.join(base, targetSubdir) : base
  const trashDir = path.join(path.dirname(base), '_待清理', path.basename(base))
  const qqRoot = r.abs('QQ_files')
  const plan = []
  for (const it of items || []) {
    const srcAbs = path.isAbsolute(String(it.file_path || '')) ? String(it.file_path) : r.abs(it.file_path)
    const srcRel = String(it.file_path || '')
    let status = 'ready', error = ''
    let kind = String(it.file_kind || '').toLowerCase()
    let sha = String(it.file_sha256 || '')
    let size = Number(it.size_bytes || 0)
    if (!fs.existsSync(srcAbs)) {
      status = 'missing_source'; error = '源文件不存在'
    } else {
      try {
        const actualKind = pathKind(srcAbs)
        kind = kind || actualKind
        if (actualKind === 'dir' && kind !== 'dir') kind = 'dir'
        else if (actualKind === 'file' && kind === 'dir') kind = 'file'
        size = sizePath(srcAbs)
        sha = hashPath(srcAbs)
        if (it.file_sha256 && sha !== it.file_sha256) {
          status = 'hash_mismatch'; error = '源文件内容与登记哈希不一致'
        } else if (it.size_bytes && Number(it.size_bytes) !== size) {
          status = 'hash_mismatch'; error = '源文件大小与登记不一致'
        }
      } catch (e) {
        status = 'error'; error = e.message
      }
    }
    const insideTask = under(base, srcAbs)
    if (insideTask) status = 'already_in_task'
    let destName = it.original_name || path.basename(srcAbs)
    let destAbs = path.join(destDir, destName)
    if (status === 'ready') {
      destName = uniqueName(destDir, destName, sha)
      destAbs = path.join(destDir, destName)
      if (fs.existsSync(destAbs) && sha && hashPath(destAbs) === sha) status = 'already_copied'
    }
    const relQq = under(qqRoot, srcAbs)
    const trashAbs = insideTask ? '' : path.join(trashDir, relQq || path.join('外部', path.basename(srcAbs)))
    plan.push({
      ...it, status, error, file_kind: kind, file_sha256: sha, size_bytes: size,
      source_abs: srcAbs, source_path: srcRel,
      target_name: destName, target_dir: toRel(app, destDir), target_path: toRel(app, destAbs),
      target_abs: destAbs, trash_path: trashAbs ? toRel(app, trashAbs) : '', trash_abs: trashAbs,
      trash_dir: toRel(app, trashDir)
    })
  }
  return { plan, dest_dir: toRel(app, destDir), dest_subdir: targetSubdir, trash_dir: toRel(app, trashDir), task_folder: toRel(app, base) }
}

/**
 * 执行「收进任务」：复制到任务文件夹并复核 sha/大小。
 *
 * 这里**不再移动原件**。任务进行期间，QQ_download、学院目录、任务文件夹三处副本
 * 都保留，任何一处路径失效都不会把记录打断；原件也能在 QQ 里直接打开。
 * 多副本最终在归档时校准最新版，并把多余副本移入 _待清理。
 */
function applyIntake(app, task, items, opts = {}) {
  const preview = planIntake(app, task, items, opts)
  if (opts.dry_run !== false) return { ...preview, copied: 0, moved: 0, skipped: 0, errors: 0, dry_run: true }
  fs.mkdirSync(fromRel(app, preview.dest_dir), { recursive: true })
  let copied = 0, skipped = 0, errors = 0
  const results = []
  for (const p of preview.plan) {
    if (p.status === 'already_in_task') {
      skipped++; results.push({ ...p, result: 'already_in_task' }); continue
    }
    if (p.status === 'missing_source' || p.status === 'hash_mismatch' || p.status === 'error') {
      errors++; results.push({ ...p, result: p.status }); continue
    }
    try {
      fs.mkdirSync(path.dirname(p.target_abs), { recursive: true })
      if (p.status !== 'already_copied') {
        copyPath(p.source_abs, p.target_abs)
        const gotSha = hashPath(p.target_abs)
        const gotSize = sizePath(p.target_abs)
        if (gotSha !== p.file_sha256 || gotSize !== p.size_bytes) {
          try { removePath(p.target_abs) } catch { /* ignore */ }
          throw new Error('复制后校验失败')
        }
        copied++
      } else skipped++
      results.push({ ...p, result: p.status === 'already_copied' ? 'already_copied' : 'copied' })
    } catch (e) {
      errors++
      results.push({ ...p, result: 'error', error: e.message })
    }
  }
  return { ...preview, copied, moved: 0, skipped, errors, results, dry_run: false, manifest_path: '' }
}

function intakeStatus(app, task, opts = {}) {
  const r = roots(app, opts)
  const base = opts.taskAbs || taskAbs(app, task, opts)
  const dir = path.join(path.dirname(base), '_待清理', path.basename(base))
  if (!fs.existsSync(dir)) return { exists: false, path: toRel(app, dir), count: 0, files: [] }
  const manifestNames = ['待清理清单.json', '副本清理清单.json', '冲突版本清单.json']
  let items = []
  for (const name of manifestNames) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      items = items.concat(meta.items || [])
    } catch { /* ignore */ }
  }
  const files = []
  const seen = new Set()
  for (const it of items) {
    const rel = it.trash_path
    if (!rel) continue
    const abs = r.abs(rel)
    if (fs.existsSync(abs) && !seen.has(abs.toLowerCase())) {
      seen.add(abs.toLowerCase())
      files.push({
        ...it,
        original_name: it.original_name || path.basename(it.source_path || it.original_path || abs),
        source_path: it.source_path || it.original_path || '',
        path: rel,
        size: sizePath(abs)
      })
    }
  }
  return { exists: true, path: toRel(app, dir), count: files.length, files }
}

function clearIntake(app, task, opts = {}) {
  const r = roots(app, opts)
  const base = opts.taskAbs || taskAbs(app, task, opts)
  const dir = path.join(path.dirname(base), '_待清理', path.basename(base))
  if (!fs.existsSync(dir)) return { ok: true, exists: false, path: toRel(app, dir), deleted: 0 }
  let meta = {}
  for (const name of ['待清理清单.json', '副本清理清单.json']) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      if (!meta.task_id && m.task_id) meta = m
    } catch { /* ignore */ }
  }
  if (meta.task_id && meta.task_id !== task.id) throw new Error('待清理目录不属于当前任务，已拒绝删除')
  if (opts.dry_run !== false) return { ok: true, dry_run: true, exists: true, path: toRel(app, dir), files: intakeStatus(app, task, opts).files }
  const count = intakeStatus(app, task, opts).count
  fs.rmSync(dir, { recursive: true, force: true })
  return { ok: true, dry_run: false, exists: true, path: toRel(app, dir), deleted: count }
}

/** 覆盖写入：先写临时文件，校验后再替换，避免 Excel 正开着时留下半截文件。 */
function replaceFileVerified(src, dest, expectedSha) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.syncing-${process.pid}-${Date.now().toString(36)}`
  copyPath(src, tmp)
  const got = hashPath(tmp)
  if (expectedSha && got !== expectedSha) {
    try { removePath(tmp) } catch { /* ignore */ }
    throw new Error('副本校准后哈希不一致')
  }
  try { fs.copyFileSync(tmp, dest) }
  finally { try { fs.unlinkSync(tmp) } catch { /* ignore */ } }
  if (hashPath(dest) !== got) throw new Error('副本校准写入不完整')
}

/**
 * 归档前校准同一个逻辑文件的多个副本。
 *
 * 判断原则（不做常驻双向同步，也不引入版本库）：
 *   1. 登记时的 sha256 是「基线」；谁偏离基线，谁就是被改过的那份。
 *   2. 只有一份偏离基线 → 用这一份覆盖任务主档和其余现存副本。
 *   3. 多份偏离基线且内容不同 → 以修改时间最新者为主档；其余分歧版本复制到
 *      _待清理/<任务>/冲突版本/，不静默丢掉，然后把所有现存副本统一到主档。
 *   4. 多份都等于基线 → 不动。
 * 归档动作随后以任务文件夹主档为准，因此最终进归档的是最新版本。
 */
function reconcileTaskCopies(app, task, refs, opts = {}) {
  const r = roots(app, opts)
  const base = opts.taskAbs || taskAbs(app, task, opts)
  const trashDir = path.join(path.dirname(base), '_待清理', path.basename(base))
  const dry = opts.dry_run !== false
  const groups = new Map()
  for (const ref of refs || []) {
    const key = String(ref.duplicate_of || ref.id)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(ref)
  }

  const updates = [], conflicts = [], errors = [], plans = []
  for (const group of groups.values()) {
    const main = group.find(x => !x.duplicate_of) || group.find(x => Number(x.selected_for_archive) === 1) || group[0]
    if (!main) continue
    // 文件夹/压缩包不做内容级校准；压缩包内部改动不会改外层文件，按 mtime 也没意义。
    if (String(main.file_kind || '').toLowerCase() === 'dir') continue
    const infos = []
    for (const ref of group) {
      for (const p of [ref.file_path, ref.source_path]) {
        if (!p) continue
        const abs = fromRel(app, p)
        try {
          if (!fs.existsSync(abs) || pathKind(abs) !== 'file') continue
          const st = fs.statSync(abs)
          infos.push({ ref, path: p, abs, sha: hashPath(abs), size: st.size, mtimeMs: st.mtimeMs })
        } catch (e) { errors.push({ path: p, error: e.message }) }
      }
    }
    if (!infos.length) continue

    // 同一路径只留一条（file_path 与 source_path 可能相同）
    const byAbs = new Map()
    for (const info of infos) {
      const k = path.resolve(info.abs).toLowerCase()
      if (!byAbs.has(k)) byAbs.set(k, info)
    }
    const uniq = [...byAbs.values()]
    const hashes = new Set(uniq.map(x => x.sha))
    if (hashes.size <= 1) continue

    const baseline = String(main.file_sha256 || '')
    const off = uniq.filter(x => baseline ? x.sha !== baseline : false)
    let winner
    if (off.length === 1) winner = off[0]
    else {
      const pool = off.length ? off : uniq
      winner = pool.slice().sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
    }
    if (!winner) continue

    let destAbs = fromRel(app, main.file_path || '')
    if (!under(base, destAbs)) {
      let name = main.original_name || path.basename(winner.abs)
      const existing = path.join(base, name)
      if (fs.existsSync(existing) && hashPath(existing) === winner.sha) name = path.basename(existing)
      else name = uniqueName(base, name, winner.sha)
      destAbs = path.join(base, name)
    }
    const destInfo = uniq.find(x => path.resolve(x.abs).toLowerCase() === path.resolve(destAbs).toLowerCase())
    const destHash = destInfo ? destInfo.sha : (fs.existsSync(destAbs) ? hashPath(destAbs) : '')

    const conflict = []
    const conflictKeys = new Set()
    const addConflict = x => {
      if (!baseline || !x || x === winner || x.sha === baseline) return
      const k = path.resolve(x.abs).toLowerCase()
      if (conflictKeys.has(k)) return
      conflictKeys.add(k)
      conflict.push(x)
    }
    addConflict(destInfo)
    for (const x of uniq) addConflict(x)

    // 目标：主档 + 同一逻辑文件的所有现存副本。只要有一处不是 winner 的哈希，就要覆盖；
    // 这样归档前三个路径（下载/学院/任务）看到的是同一版，而不是只把任务主档改成最新。
    const targets = uniq.filter(x => x !== winner && x.sha !== winner.sha).map(x => ({ abs: x.abs, sha: x.sha }))
    if (destHash !== winner.sha && !destInfo) targets.push({ abs: destAbs, sha: destHash })
    if (!targets.length && !conflict.length) continue

    const plan = {
      ref_id: main.id, source_path: toRel(app, winner.abs),
      target_path: toRel(app, destAbs), sha256: winner.sha,
      size_bytes: winner.size,
      main_changed: destHash !== winner.sha,
      sync_paths: targets.map(x => toRel(app, x.abs)),
      conflict_paths: conflict.map(x => toRel(app, x.abs)),
    }
    plans.push(plan)
    if (dry) continue
    try {
      // 先保留分歧版本，再覆盖所有副本；分歧版本进待清理，供人工判断
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      for (const x of conflict) {
        const safe = `${path.basename(x.abs).replace(/\./g, '_')}_${stamp}${path.extname(x.abs)}`
        const dst = path.join(trashDir, '冲突版本', safe)
        fs.mkdirSync(path.dirname(dst), { recursive: true })
        copyPath(x.abs, dst)
        conflicts.push({ path: toRel(app, x.abs), conflict_copy: toRel(app, dst) })
      }
      for (const t of targets) {
        if (path.resolve(t.abs).toLowerCase() === path.resolve(destAbs).toLowerCase()) {
          replaceFileVerified(winner.abs, destAbs, winner.sha)
          updates.push({
            id: main.id, file_path: toRel(app, destAbs), file_sha256: winner.sha,
            size_bytes: winner.size, mtime: new Date(winner.mtimeMs).toISOString(),
            source_path: main.source_path || (winner.abs === destAbs ? '' : toRel(app, winner.abs))
          })
        } else {
          replaceFileVerified(winner.abs, t.abs, winner.sha)
        }
      }
    } catch (e) {
      errors.push({ path: plan.source_path, error: e.message })
    }
  }
  if (!dry && conflicts.length) {
    try {
      const manifest = path.join(trashDir, '冲突版本清单.json')
      fs.mkdirSync(trashDir, { recursive: true })
      let old = []
      try { old = JSON.parse(fs.readFileSync(manifest, 'utf8')).items || [] } catch { /* ignore */ }
      fs.writeFileSync(manifest, JSON.stringify({
        task_id: task.id, task_title: task.title, updated_at: new Date().toISOString(),
        items: old.concat(conflicts.map(c => ({
          original_name: path.basename(c.path),
          source_path: c.path,
          trash_path: c.conflict_copy,
          kind: 'conflict'
        })))
      }, null, 2), 'utf8')
    } catch { /* 清单写失败不影响副本清理 */ }
  }
  return { plans, updates, conflicts, errors, dry_run: dry }
}

/**
 * 归档成功后清理外部副本：只处理这个任务登记过、且不在任务文件夹/归档/备忘/资料库里的路径。
 * 共享给其他在办任务、或收集器还没汇总完的路径由 server 通过 opts.skip 传入，绝不硬搬。
 */
function moveTaskCopiesToTrash(app, task, refs, opts = {}) {
  const r = roots(app, opts)
  const base = opts.taskAbs || taskAbs(app, task, opts)
  const trashDir = path.join(path.dirname(base), '_待清理', path.basename(base))
  const skip = opts.skip instanceof Set ? opts.skip : new Set()
  const dry = opts.dry_run !== false
  const candidates = new Map()
  const add = (p, ref) => {
    if (!p) return
    const abs = fromRel(app, p)
    if (!under(base, abs) && !under(r.archive, abs) && !under(r.abs(r.cfg.memoRoot), abs) &&
        !under(r.abs(r.cfg.libraryRoot), abs) && !under(r.abs(r.cfg.cleanupRoot), abs)) {
      const k = path.resolve(abs).toLowerCase()
      if (!candidates.has(k)) candidates.set(k, { abs, path: p, ref })
    }
  }
  for (const ref of refs || []) {
    if (ref.duplicate_of) add(ref.file_path, ref)
    else {
      add(ref.source_path, ref)
      add(ref.file_path, ref)
    }
  }
  const moved = [], skipped = [], errors = []
  for (const c of candidates.values()) {
    if (!fs.existsSync(c.abs) || pathKind(c.abs) !== 'file') continue
    if (skip.has(path.resolve(c.abs).toLowerCase())) {
      skipped.push({ path: c.path, reason: '仍被其他在办任务或收集器引用' })
      continue
    }
    const rel = path.relative(app.projectRoot, c.abs).split(path.sep).join('/')
    const insideProject = !rel.startsWith('..') && !path.isAbsolute(rel)
    const destRel = insideProject ? rel : path.join('外部', path.basename(c.abs))
    let dest = path.join(trashDir, '副本', destRel)
    if (fs.existsSync(dest)) {
      const ext = path.extname(dest)
      dest = `${dest.slice(0, -ext.length)}_${Date.now().toString(36)}${ext}`
    }
    if (dry) {
      moved.push({ ref_id: c.ref.id, source_path: toRel(app, c.abs), trash_path: toRel(app, dest), dry_run: true })
      continue
    }
    try {
      const sha = hashPath(c.abs)
      const size = sizePath(c.abs)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      try { fs.renameSync(c.abs, dest) }
      catch {
        copyPath(c.abs, dest)
        if (hashPath(dest) !== sha) throw new Error('副本移入待清理校验失败')
        removePath(c.abs)
      }
      moved.push({
        ref_id: c.ref.id, original_name: path.basename(c.abs),
        source_path: toRel(app, c.abs), trash_path: toRel(app, dest),
        sha256: sha, size_bytes: size, moved_at: new Date().toISOString()
      })
    } catch (e) { errors.push({ path: c.path, error: e.message }) }
  }
  const manifest = path.join(trashDir, '副本清理清单.json')
  if (!dry && moved.length) {
    fs.mkdirSync(trashDir, { recursive: true })
    let old = []
    try { old = JSON.parse(fs.readFileSync(manifest, 'utf8')).items || [] } catch { /* ignore */ }
    fs.writeFileSync(manifest, JSON.stringify({
      task_id: task.id, task_title: task.title, updated_at: new Date().toISOString(),
      items: old.concat(moved)
    }, null, 2), 'utf8')
  }
  return {
    moved, skipped, errors, dry_run: dry,
    trash_dir: toRel(app, trashDir), manifest_path: moved.length ? toRel(app, manifest) : ''
  }
}

/** 递归删除空目录；任务归档后如果源任务文件夹已经空了，整夹一并移除。 */
function pruneEmptyDirs(root) {
  let removed = 0
  function walk(dir) {
    let ents = []
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue
      const full = path.join(dir, ent.name)
      walk(full)
      if (pathKind(full) === 'dir' && fs.readdirSync(full).length === 0) {
        try { fs.rmdirSync(full); removed++ } catch { /* ignore */ }
      }
    }
  }
  if (pathKind(root) === 'dir') {
    walk(root)
    if (fs.readdirSync(root).length === 0) {
      try { fs.rmdirSync(root); removed++ } catch { /* ignore */ }
    }
  }
  return { removed, removed_root: pathKind(root) === 'missing' }
}

/** 最终归档计划：只归档任务活动文件夹内的文件；任务文件夹外的旧登记（如早期 宣传发布 产物）不进归档，避免归档根出现同名多份。 */
function planArchive(app, task, refs, opts = {}) {
  const r = roots(app, opts)
  const name = folderName(app, task, opts)
  const dir = opts.archive_dir
    ? (path.isAbsolute(opts.archive_dir) ? opts.archive_dir : r.abs(opts.archive_dir))
    : path.join(r.archive, name)
  const active = taskAbs(app, task, opts)
  const selectedAll = refs.filter(x => Number(x.selected_for_archive) === 1 && x.version_tag !== 'superseded')
  const inside = selectedAll.filter(x => !!under(active, fromRel(app, x.file_path)))
  const outside = selectedAll.filter(x => !under(active, fromRel(app, x.file_path)))
  const selectedFiles = opts.include_outside ? selectedAll : inside
  const d = dedup(selectedFiles, [])
  // 经费报账票据全部在任务文件夹的 票据/ 下；归档时保留这个子层，避免散落到归档根。
  const files = d.unique.map(x => ({
    ...x,
    dest_name: x.folder_role === 'receipt' ? path.join('票据', x.original_name) : x.original_name
  }))
  const nameCount = new Map()
  for (const f of files) {
    const k = String(f.dest_name).toLowerCase()
    if (!nameCount.has(k)) { nameCount.set(k, 0); continue }
    const n = nameCount.get(k) + 1
    nameCount.set(k, n)
    const ext = path.extname(f.dest_name)
    f.dest_name = `${f.dest_name.slice(0, -ext.length)}_${n}${ext}`
  }
  return {
    archive_path: toRel(app, dir), abs_path: dir, name, files,
    duplicates: d.duplicates,
    ignored_outside: opts.include_outside ? [] : outside.map(x => ({ original_name: x.original_name, file_path: x.file_path })),
    task_folder: toRel(app, active),
    exists: fs.existsSync(dir),
    chain_length: opts.chain_length || 0
  }
}

/**
 * 执行归档：过程文件复制/移动到归档目录 + 写 归档清单.json；任务文件夹内文件成功后移除，
 * 空子目录先递归清理，整夹空了再移除。任务文件夹外的原文件绝不动。
 * 绝不移动/删除任务文件以外的原文件；files 为空时**不建空目录**（由 server 决定不调用本函数）。
 */
function applyArchive(app, task, plan, opts = {}) {
  if (opts.dry_run !== false) return { ...plan, copied: 0, skipped: 0, dry_run: true }
  fs.mkdirSync(plan.abs_path, { recursive: true })
  let copied = 0, skipped = 0, moved = 0, archivedCount = 0, hashChanged = 0
  const copiedList = []
  const active = taskAbs(app, task, opts)
  for (const f of plan.files) {
    const src = fromRel(app, f.file_path)
    if (!fs.existsSync(src)) { skipped++; copiedList.push({ ...f, result: 'missing_source' }); continue }
    let srcHash = ''
    let srcSize = 0
    try {
      // 以磁盘上的当前内容为准，而不是登记时的旧哈希：Excel/Word 在登记后被打开、
      // 改人数、另存一次，哈希就会变；旧逻辑会把它判成 hash_mismatch 并跳过，
      // 结果归档目录只剩没改过的文件，任务文件夹也清不掉。
      srcHash = hashPath(src)
      srcSize = sizePath(src)
    } catch (e) {
      skipped++; copiedList.push({ ...f, result: 'source_error', error: e.message }); continue
    }
    const registeredSha = f.file_sha256 || ''
    const changed = !!(registeredSha && registeredSha !== srcHash)
    if (changed) hashChanged++
    f.file_sha256 = srcHash
    f.size_bytes = srcSize
    let dest = path.join(plan.abs_path, f.dest_name)
    try {
      if (fs.existsSync(dest)) {
        if (hashPath(dest) === srcHash) {
          // 目标已有同内容：任务文件夹内的源文件可直接移走，避免再留一份
          const inside = !!under(active, src)
          if (inside && path.resolve(src) !== path.resolve(dest)) {
            try { removePath(src); moved++ } catch { /* ignore */ }
          }
          archivedCount++
          copiedList.push({ ...f, file_sha256: srcHash, registered_sha256: registeredSha,
            hash_changed: changed, result: 'already_exists', dest: toRel(app, dest) })
          continue
        }
        const ext = path.extname(dest)
        dest = `${dest.slice(0, -ext.length)}_${Date.now().toString(36)}${ext}`
        f.dest_name = path.relative(plan.abs_path, dest).split(path.sep).join('/')
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      copyPath(src, dest)
      const got = hashPath(dest)
      if (got !== srcHash) {
        try { removePath(dest) } catch { /* ignore */ }
        skipped++; copiedList.push({ ...f, result: 'copy_hash_mismatch' }); continue
      }
      copied++
      archivedCount++
      // 只认当前内容哈希，保证清单、任务卡和磁盘一致。
      f.file_sha256 = srcHash
      // 只说任务文件夹内的文件是「移动」；外部原文件保持原样
      const inside = !!under(active, src)
      if (inside && path.resolve(src) !== path.resolve(dest)) {
        try {
          removePath(src)
          moved++
          copiedList.push({ ...f, registered_sha256: registeredSha, hash_changed: changed,
            result: 'moved', dest: toRel(app, dest) })
          continue
        } catch { /* 删源失败则保留副本，结果仍算 copied */ }
      }
      copiedList.push({ ...f, registered_sha256: registeredSha, hash_changed: changed,
        result: 'copied', dest: toRel(app, dest) })
    } catch (e) {
      skipped++
      copiedList.push({ ...f, result: 'error', error: e.message })
    }
  }
  // 文件全部移走后，任务文件夹可能只剩空壳。递归删掉空子目录；
  // 如果根也空了就整夹移除，避免研究生处残留「空的大运河文件夹」。
  let folderCleanup = { removed: 0, removed_root: false }
  if (plan.files.length && path.resolve(active) !== path.resolve(plan.abs_path)) {
    folderCleanup = pruneEmptyDirs(active)
  }
  const manifest = {
    task_id: task.id, task_title: task.title, archived_at: new Date().toISOString(),
    archived_by: opts.actor || 'user', chain_length: plan.chain_length,
    policy: '任务文件夹内文件归档后移动；任务文件夹外的登记副本归档后移入待清理（仍被其他在办任务或收集器引用的除外）；以 version_tag=final 为最终确认版；任务与线索统一记入任务总账.md',
    ledger: opts.ledgerRel || '',
    files: copiedList.map(f => ({
      name: f.original_name, dest: f.dest_name, sha256: f.file_sha256,
      registered_sha256: f.registered_sha256 || '', hash_changed: !!f.hash_changed,
      source: f.source, source_path: f.file_path, college: f.college,
      version_tag: f.version_tag, result: f.result
    })),
    skipped_duplicates: (plan.duplicates || []).length
  }
  const manifestPath = path.join(plan.abs_path, '归档清单.json')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  return {
    ...plan, copied, skipped, moved, archived_count: archivedCount, hash_changed: hashChanged, dry_run: false,
    manifest_path: toRel(app, manifestPath),
    copied_list: copiedList,
    folder_cleanup: folderCleanup
  }
}

module.exports = {
  filesConfig, roots, toRel, fromRel, folderName, planMainFolder, ensureMainFolder,
  hashFile, hashPath, sizePath, pathKind, copyPath, removePath, scanCollegeFiles, dedup, ensureCollegeSubfolders, planArchive, applyArchive,
  taskAbs, planIntake, applyIntake, intakeStatus, clearIntake,
  reconcileTaskCopies, moveTaskCopiesToTrash
}
