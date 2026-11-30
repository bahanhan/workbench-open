'use strict'
/**
 * tool-assets.js — 工具中间产物目录的只读出口（M5）
 *
 * 为什么需要它：PDF 类工具要在界面上显示**页面缩略图**，而缩略图是后端渲染出来的 PNG，
 * 没有它前端就只能拿到 base64 塞进 JSON（4MB 上限、几百页必爆）。所以给一个只读的
 * 静态出口，让 `<img src>` 直接取图。
 *
 * 硬红线：
 *   · 只读：本模块**没有任何写/删接口**，写入由工具自己（tools/_shared/js/pdfbridge.js）
 *     在 data/tool-assets/ 下完成；本模块只负责「把已存在的文件按字节吐出去」
 *   · 路径必须落在 workbench/data/tool-assets/ 内（resolve + realpath 双重校验，拒绝 .. 与符号链接外指）
 *   · 扩展名白名单：png / jpg / jpeg / webp / pdf / txt —— 绝不放行 .js .html .exe 之类
 *     （txt 只用于工具生成的剪贴板片段，以 text/plain 输出，不会当 HTML 执行）
 *   · 不加缓存头（no-store）：重跑同名会话要能立刻看到新图
 *
 * 目录约定（工具自己遵守）：
 *   data/tool-assets/<tool-id>/<session>/...      会话级缩略图
 *   data/tool-assets/cache/<tool>-<session>/...   转换中间件（可整目录删）
 */

const fs = require('node:fs')
const path = require('node:path')

const WORKBENCH = path.resolve(__dirname, '..')
const ROOT = path.join(WORKBENCH, 'data', 'tool-assets')

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8'
}

function inside(child, parent) {
  return child === parent || child.startsWith(parent + path.sep)
}

function ensureRoot() {
  fs.mkdirSync(ROOT, { recursive: true })
  return ROOT
}

/** 把工具给的相对路径解析成绝对路径；越界/非法一律返回 null（调用方回 404，不泄露细节）。 */
function resolve(rel) {
  let raw = String(rel === undefined || rel === null ? '' : rel).trim()
  if (!raw) return null
  raw = raw.replace(/\\/g, '/')
  if (raw.startsWith('/')) return null
  if (raw.includes('\0')) return null
  const ext = path.extname(raw).toLowerCase()
  const mime = MIME[ext]
  if (!mime) return null
  const abs = path.resolve(ROOT, raw)
  if (!inside(abs, ROOT)) return null
  let real
  try { real = fs.realpathSync(abs) } catch { return null }
  if (!inside(real, ROOT)) return null
  let st
  try { st = fs.statSync(real) } catch { return null }
  if (!st.isFile()) return null
  return { abs: real, mime, size: st.size, name: path.basename(real), mtime: st.mtime.toISOString() }
}

/** 工具侧写入用（不暴露给 HTTP）：确保目录存在 */
function dir(sub) {
  const d = path.join(ROOT, String(sub || ''))
  fs.mkdirSync(d, { recursive: true })
  return d
}

/** 统计占用，给「清理」按钮用 */
function stats() {
  let files = 0
  let bytes = 0
  const walk = d => {
    let list = []
    try { list = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of list) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else {
        try { bytes += fs.statSync(p).size; files++ } catch { /* ignore */ }
      }
    }
  }
  walk(ROOT)
  return { root: path.relative(WORKBENCH, ROOT).split(path.sep).join('/'), files, bytes }
}

module.exports = { WORKBENCH, ROOT, MIME, ensureRoot, resolve, dir, stats }
