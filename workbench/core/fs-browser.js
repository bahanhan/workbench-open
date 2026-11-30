'use strict'
/**
 * fs-browser.js — 本地文件浏览（只读）与工具独立页静态服务（M2b）
 *
 * 硬红线：
 *   · 只列目录 / 文件名 / 大小 / 类型；**绝不读文件内容、绝不写入、绝不删除**
 *   · 相对路径仍限制在 allowed_roots；打开「整台电脑」后允许绝对路径（本机工作台专用）
 *   · 拒绝 .. 逃逸、不存在的目录；符号链接按真实路径判断
 *   · 工具静态页只放行 tools/<id>/ui.html|ui.css|ui.js 与 tools/_shared/*.js|*.css
 *     绝不放行 run.js / xlsx-lite.js 等后端源码
 *
 * 新增可浏览根 / 快捷地址＝改配置；新增工具页＝在工具目录放 ui.html，不改本文件。
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..', '..')
const WORK_DIR = path.resolve(__dirname, '..')
const TOOLS_DIR = path.join(WORK_DIR, 'tools')
const CFG_FILE = path.join(WORK_DIR, 'config', 'fs-browser.json')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8'
}

function config() {
  try {
    const j = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'))
    return j && typeof j === 'object' ? j : {}
  } catch { return {} }
}

function inside(child, parent) {
  return child === parent || child.startsWith(parent + path.sep)
}

function slash(p) { return p.split(path.sep).join('/') }

function expandPath(p) {
  return String(p || '')
    .replace(/^~(?=$|[\\/])/, os.homedir())
    .replace(/%([^%]+)%/g, (_, k) => process.env[k] || '')
}

function absPath(p) {
  const s = expandPath(p)
  return path.isAbsolute(s) ? path.resolve(s) : path.resolve(ROOT, s)
}

function jparse(s, fallback) { try { return JSON.parse(s || '') } catch { return fallback } }

/** 允许根列表；allow_absolute=true 时允许整机绝对路径根（桌面/文档/盘符）。 */
function roots(cfg = config()) {
  const out = []
  for (const r of cfg.allowed_roots || []) {
    if (!r || !r.id || !r.label) continue
    const abs = absPath(r.path || '.')
    const absolute = path.isAbsolute(expandPath(r.path || ''))
    if (!absolute && !inside(abs, ROOT)) continue
    if (absolute && !cfg.allow_absolute) continue
    let real = abs
    try { real = fs.realpathSync(abs) } catch { continue }
    const rel = inside(real, ROOT) ? (slash(path.relative(ROOT, real)) || '.') : slash(real)
    out.push({ id: r.id, label: r.label, path: rel, note: r.note || '', _abs: real })
  }
  if (!out.length) out.push({ id: 'work_zone', label: '工作区', path: '.', note: '', _abs: ROOT })
  return out
}

function publicRoots(cfg) {
  return roots(cfg).map(({ _abs, ...r }) => r)
}

/**
 * 把请求里的路径解析成「已验证安全的绝对目录」。
 * - 相对路径：限制在项目根 + allowed_roots
 * - 绝对路径：必须 allow_absolute=true（整台电脑），本机工作台专用
 * 失败抛 Error，由调用方转成 400。
 */
function safeDir(rel, cfg = config()) {
  const rs = roots(cfg)
  const raw = String(rel === undefined || rel === null ? '' : rel).trim()
  const rel0 = raw || String(cfg.start_dir || '.')
  const isAbsolute = path.isAbsolute(expandPath(rel0))
  const abs = absPath(rel0)
  if (isAbsolute && !cfg.allow_absolute) throw new Error('整机浏览未开启，只允许工作区内路径')
  if (!isAbsolute && !inside(abs, ROOT)) throw new Error('路径越出项目根目录，已拒绝')
  const owner = rs.find(r => inside(abs, r._abs)) || { id: 'local', label: '本机', _abs: path.parse(abs).root }
  if (!isAbsolute && !rs.some(r => inside(abs, r._abs))) throw new Error('路径不在允许浏览的根目录内，已拒绝')
  let real
  try { real = fs.realpathSync(abs) } catch { throw new Error('目录不存在或不可访问') }
  if (!isAbsolute && (!inside(real, ROOT) || !rs.some(r => inside(real, r._abs)))) {
    throw new Error('符号链接指向允许范围之外，已拒绝')
  }
  const st = fs.statSync(real)
  const dir = st.isDirectory() ? real : path.dirname(real)
  return {
    abs: dir, real: dir, root: owner, local: isAbsolute,
    rel: inside(dir, ROOT) ? (slash(path.relative(ROOT, dir)) || '.') : slash(dir)
  }
}

function parseExts(raw, cfg) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim()
  const list = s === '' ? (cfg.default_exts || []) : s.split(/[,;\s]+/).filter(Boolean)
  return list.map(e => (e.startsWith('.') ? e : '.' + e).toLowerCase())
}

/**
 * 列目录。opts: { path, exts, show_all, dirs_only }
 * 返回相对项目根的 '/' 风格路径，直接可填进工具参数。
 */
function browse(opts = {}) {
  const cfg = config()
  const cur = safeDir(opts.path, cfg)
  const exts = parseExts(opts.exts, cfg)
  const showAll = opts.show_all === true || opts.show_all === '1' || exts.length === 0
  const dirsOnly = opts.dirs_only === true || opts.dirs_only === '1'
  const excludeDirs = new Set(cfg.exclude_dirs || [])
  const excludeNames = cfg.exclude_names || []
  const max = Number(cfg.max_entries || 400)

  const entries = []
  let truncated = false
  for (const d of fs.readdirSync(cur.abs, { withFileTypes: true })) {
    const name = d.name
    if (excludeNames.some(x => name.startsWith(x))) continue
    const abs = path.join(cur.abs, name)
    let real
    try { real = fs.realpathSync(abs) } catch { continue }
    if (!cur.local && !inside(real, ROOT)) continue
    const isDir = d.isDirectory()
    if (isDir && excludeDirs.has(name)) continue
    if (isDir && !cur.local && !inside(real, cur.root._abs)) continue
    const ext = path.extname(name).toLowerCase()
    if (!isDir) {
      if (dirsOnly) continue
      if (!showAll && !exts.includes(ext)) continue
    }
    let size = 0
    if (!isDir) { try { size = fs.statSync(real).size } catch { /* ignore */ } }
    entries.push({ name, type: isDir ? 'dir' : 'file', ext: isDir ? '' : ext, size,
      path: inside(real, ROOT) ? slash(path.relative(ROOT, real)) : slash(real) })
    if (entries.length >= max) { truncated = true; break }
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh-CN')
    : (a.type === 'dir' ? -1 : 1)))

  const parentAbs = path.dirname(cur.real)
  const parentRel = parentAbs === cur.real
    ? ''
    : (inside(parentAbs, ROOT) ? (slash(path.relative(ROOT, parentAbs)) || '') : slash(parentAbs))
  return {
    ok: true,
    path: cur.rel,
    parent: parentRel,
    root: cur.root.id,
    roots: publicRoots(cfg),
    entries,
    exts,
    show_all: showAll,
    dirs_only: dirsOnly,
    truncated,
    readonly: true,
    note: '只读浏览：仅列名称与大小，不读取内容、不写盘；可浏览整台电脑，选中后返回绝对路径'
  }
}

/**
 * 工具独立页静态文件解析。urlPath 形如
 *   /tools/excel-merge/ui.html、/tools/_shared/tool-client.js
 * 只放行白名单；返回 { abs, mime } 或 null。
 */
function staticFile(urlPath) {
  const m = /^\/tools\/([^/]+)\/([^/]+)$/.exec(String(urlPath || ''))
  if (!m) return null
  const seg = m[1], name = m[2]
  const shared = seg === '_shared'
  // 工具 id 必须以字母/数字开头；_shared 是显式放行的唯一下划线目录
  if (!(shared || /^[a-z0-9][a-z0-9_-]*$/.test(seg))) return null
  const allowed = shared
    ? /^[a-z0-9_-]+\.(js|css)$/.test(name)
    : /^ui\.(html|js|css)$/.test(name)
  if (!allowed) return null
  const ext = path.extname(name)
  const abs = path.resolve(TOOLS_DIR, seg, name)
  if (!inside(abs, TOOLS_DIR)) return null
  if (!fs.existsSync(abs)) return null
  let real
  try { real = fs.realpathSync(abs) } catch { return null }
  if (!inside(real, TOOLS_DIR) || !fs.statSync(real).isFile()) return null
  return { abs: real, mime: MIME[ext] || 'application/octet-stream' }
}

/** selfCheck 用：配置可解析 + 允许根有效 + 各工具 ui 入口存在。 */
function check() {
  const issues = []
  let cfg
  try { cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) }
  catch (e) { return { issues: [`配置解析失败 fs-browser.json: ${e.message}`], roots: [], ui_pages: [] } }
  const rs = publicRoots(cfg)
  if (!rs.length) issues.push('fs-browser 没有有效允许根')
  for (const r of rs) {
    if (!fs.existsSync(absPath(r.path))) issues.push(`允许根不存在: ${r.path}`)
  }
  const uiPages = []
  if (fs.existsSync(TOOLS_DIR)) {
    for (const d of fs.readdirSync(TOOLS_DIR, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('_')) continue
      const mf = path.join(TOOLS_DIR, d.name, 'manifest.json')
      if (!fs.existsSync(mf)) continue
      const m = jparse(fs.readFileSync(mf, 'utf8'), {})
      const ui = String(m.ui || 'ui.html')
      const p = path.join(TOOLS_DIR, d.name, ui)
      if (!fs.existsSync(p)) issues.push(`工具 ${d.name} 缺少独立页 ${ui}`)
      else uiPages.push(`${d.name}/${ui}`)
    }
  }
  return { issues, roots: rs.map(r => r.id), ui_pages: uiPages }
}

module.exports = { ROOT, TOOLS_DIR, config, roots, publicRoots, safeDir, browse, staticFile, check }
