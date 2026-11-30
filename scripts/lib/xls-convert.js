'use strict'
/**
 * xls-convert.js — 把旧版二进制 .xls 临时转成 .xlsx，供零依赖 xlsx-reader 读取。
 *
 * 为什么走 Excel COM 而不是再加一个 npm 包：
 *   · 本项目的收集器、工作台都刻意保持零依赖；
 *   · .xls 是 BIFF 二进制格式，自己实现解析器不划算；
 *   · 本机装了 Office，用 Excel 只读打开再另存为 .xlsx 最稳，也最接近 Excel 自己看到的内容。
 *
 * 转换结果放在 scripts/.cache/xls/，以「绝对路径 + 大小 + 修改时间」做缓存键；
 * 源文件一改，键就变，下次自动重新转。缓存只是加速，不参与业务判断。
 *
 * 限制：机器上没有 Microsoft Excel 时会抛出明确错误。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')

const CACHE_DIR = path.join(__dirname, '..', '.cache', 'xls')
const PS1 = path.join(__dirname, '..', 'tools', 'xls-to-xlsx.ps1')
const CACHE_MAX_AGE_MS = 14 * 86400000

function cacheKey(src) {
  const st = fs.statSync(src)
  return crypto.createHash('sha1')
    .update(path.resolve(src).toLowerCase())
    .update(String(st.size))
    .update(String(st.mtimeMs))
    .digest('hex')
}

function pruneCache() {
  try {
    const now = Date.now()
    for (const name of fs.readdirSync(CACHE_DIR)) {
      const p = path.join(CACHE_DIR, name)
      try {
        if (now - fs.statSync(p).mtimeMs > CACHE_MAX_AGE_MS) fs.rmSync(p, { force: true })
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * @param {string} src .xls 绝对/相对路径
 * @returns {string} 临时 .xlsx 的绝对路径
 */
function convertXlsToXlsx(src) {
  const abs = path.resolve(src)
  if (!fs.existsSync(abs)) throw new Error(`xls-convert: 源文件不存在：${src}`)
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  pruneCache()

  const dest = path.join(CACHE_DIR, `${cacheKey(abs)}.xlsx`)
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest

  const tmp = `${dest}.part-${process.pid}-${Date.now().toString(36)}`
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
    '-File', PS1, '-InPath', abs, '-OutPath', tmp
  ], { windowsHide: true, timeout: 90000, encoding: 'utf8' })

  if (r.error) throw new Error(`xls-convert: 启动 Excel 转换失败：${r.error.message}`)
  if (r.status !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    const detail = `${r.stdout || ''}\n${r.stderr || ''}`.trim().slice(0, 500)
    throw new Error(`xls-convert: 旧版 .xls 转换失败${detail ? `：${detail}` : '（请确认本机装了 Microsoft Excel，且文件没有加密）'}`)
  }
  fs.renameSync(tmp, dest)
  return dest
}

module.exports = { convertXlsToXlsx, CACHE_DIR }
