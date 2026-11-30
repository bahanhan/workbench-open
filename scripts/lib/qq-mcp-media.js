'use strict'
/**
 * qq-mcp-media.js — 迁移后的本地取源器。
 *
 * 文件：只从 QQ_download 找，按“文件名 + 大小”匹配；找不到就先挂起，等用户下载。
 * 图片：Ori 是原图；Ori 没有时用 Thumb 的 _720/_0 占位，之后由 PreviewTracker
 *       在 Ori 出现时替换。绝不把 Thumb 当原图写进日志的最终结果。
 *
 * 本模块不访问网络、不调用 NapCat、不写数据库。
 */

const fs = require('node:fs')
const path = require('node:path')

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'])
const PREVIEW_BYTES = 20 * 1024

function normName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function localMonth(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}`
}

function listFiles(root, max = 20000) {
  const out = []
  if (!root || !fs.existsSync(root)) return out
  const walk = (dir, depth) => {
    if (out.length >= max) return
    let ents
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of ents) {
      if (out.length >= max) return
      const p = path.join(dir, ent.name)
      if (ent.isDirectory() && depth < 3) walk(p, depth + 1)
      else if (ent.isFile()) {
        try {
          const st = fs.statSync(p)
          out.push({ path: p, name: ent.name, size: st.size, mtime: st.mtimeMs })
        } catch { /* ignore */ }
      }
    }
  }
  walk(root, 0)
  return out
}

class QqMcpMediaResolver {
  constructor({ settings, logger = () => {} } = {}) {
    this.settings = settings || {}
    this.picRoot = this.settings.qqPicRoot
    this.downloadRoot = this.settings.qqDownloadRoot
    this.logger = logger
    this.monthCache = new Map()
    this.downloadCache = { at: 0, byName: new Map() }
  }

  /** 按月扫描 Ori/Thumb，缓存 30 秒。 */
  monthIndex(month) {
    const now = Date.now()
    const old = this.monthCache.get(month)
    if (old && now - old.at < 30_000) return old

    const oriDir = path.join(this.picRoot || '', month, 'Ori')
    const thumbDir = path.join(this.picRoot || '', month, 'Thumb')
    const ori = new Map()
    const thumb = new Map()

    for (const f of listFiles(oriDir, 5000)) {
      const stem = path.basename(f.name, path.extname(f.name)).toLowerCase()
      if (!ori.has(stem)) ori.set(stem, f.path)
    }
    for (const f of listFiles(thumbDir, 10000)) {
      const base = f.name.replace(/^(.+?)(?:_\d+)?(\.[^.]+)$/, '$1').toLowerCase()
      const ext = path.extname(f.name).toLowerCase()
      if (!IMAGE_EXT.has(ext)) continue
      const cur = thumb.get(base)
      // _720 通常比 _0 清晰；优先 _720
      const score = /_720\./.test(f.name) ? 2 : (/_0\./.test(f.name) ? 1 : 0)
      if (!cur || score > cur.score) thumb.set(base, { path: f.path, score, ext })
    }

    const idx = { at: now, ori, thumb }
    this.monthCache.set(month, idx)
    return idx
  }

  downloadIndex(force = false) {
    const now = Date.now()
    if (!force && now - this.downloadCache.at < 10_000) return this.downloadCache.byName
    const byName = new Map()
    for (const f of listFiles(this.downloadRoot, 20000)) {
      const k = normName(f.name)
      if (!byName.has(k)) byName.set(k, [])
      byName.get(k).push(f)
    }
    this.downloadCache = { at: now, byName }
    return byName
  }

  imageStem(item) {
    const md5 = String(item.md5 || '').toLowerCase()
    if (md5) return md5
    const name = String(item.fileName || '')
    if (/^[0-9a-f]{32}\./i.test(name)) return path.basename(name, path.extname(name)).toLowerCase()
    return ''
  }

  async resolve(item, errors = []) {
    if (item.mediaType === 'image') return this.resolveImage(item, errors)
    if (item.mediaType === 'file') return this.resolveFile(item, errors)
    return null
  }

  resolveImage(item, errors) {
    const stem = this.imageStem(item)
    if (!stem) {
      // 少数图片消息只给 mmexport*.jpg 这类非标准名；如果它已经被 QQ
      // 以“文件”形式下载到 QQ_download，就按文件名匹配兜底。
      const fallback = this.resolveFile(item, [])
      if (fallback) return fallback
      errors.push('图片段没有 md5/标准文件名，QQ_download 也没有同名文件')
      return null
    }
    const month = localMonth(item.time)
    const idx = this.monthIndex(month)
    const ori = idx.ori.get(stem)
    if (ori) {
      return {
        kind: 'local', path: ori, via: 'ori',
        destName: `${stem}${path.extname(ori).toLowerCase() || '.jpg'}`,
        preview: false,
      }
    }

    const thumb = idx.thumb.get(stem)
    if (thumb) {
      return {
        kind: 'local', path: thumb.path, via: 'thumb',
        destName: `${stem}.preview${thumb.ext || '.jpg'}`,
        preview: true,
        previewMeta: { md5: stem, month, createdAt: new Date().toISOString() },
      }
    }

    errors.push(`Ori/Thumb 都没有：${stem}（${month}）`)
    return null
  }

  resolveFile(item, errors) {
    const name = normName(path.basename(String(item.fileName || '')))
    if (!name) {
      errors.push('文件段没有文件名，无法从 QQ_download 匹配')
      return null
    }
    let rows = this.downloadIndex().get(name) || []
    // 下载事件常在文件刚出现时到达；10 秒缓存里可能还没有它。
    // 找不到就强制重扫一次，避免“刚刚下载的 3 个文件只处理了缓存里那个”。
    if (!rows.length) rows = this.downloadIndex(true).get(name) || []
    if (!rows.length) {
      errors.push(`QQ_download 尚无该文件：${item.fileName}`)
      return null
    }

    const want = Number(item.size || 0)
    let pick = rows.find((x) => want && Math.abs(x.size - want) <= 1)
    if (!pick && rows.length === 1) pick = rows[0]
    if (!pick) {
      // 同名多版本：取大小最接近、修改时间离消息最近的
      const t = Number(item.time instanceof Date ? item.time.getTime() : item.time) || Date.now()
      pick = rows.slice().sort((a, b) => {
        const da = want ? Math.abs(a.size - want) : 0
        const db = want ? Math.abs(b.size - want) : 0
        if (da !== db) return da - db
        return Math.abs(a.mtime - t) - Math.abs(b.mtime - t)
      })[0]
    }
    if (want && pick && Math.abs(pick.size - want) > Math.max(4096, want * 0.02)) {
      // 缓存外可能刚出现一个大小正确的新版本，再扫一次。
      rows = this.downloadIndex(true).get(name) || rows
      pick = rows.find((x) => Math.abs(x.size - want) <= 1) || pick
      if (Math.abs(pick.size - want) > Math.max(4096, want * 0.02)) {
        errors.push(`同名文件大小不符：${item.fileName} 期望 ${want}，本地 ${pick.size}`)
        return null
      }
    }
    if (!pick) {
      errors.push(`QQ_download 尚无该文件：${item.fileName}`)
      return null
    }
    return {
      kind: 'local', path: pick.path, via: 'qq-download',
      destName: path.basename(pick.name),
      preview: false,
    }
  }
}

/** 小图判定：<20KB 且长边<=300；未知尺寸时不按小图处理。 */
function isSmallImage(item) {
  const size = Number(item.size || 0)
  if (!size || size >= PREVIEW_BYTES) return false
  const w = Number(item.width || 0)
  const h = Number(item.height || 0)
  if (!w || !h) return false
  return Math.max(w, h) <= 300
}

module.exports = { QqMcpMediaResolver, isSmallImage, localMonth }
