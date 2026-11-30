'use strict'
/**
 * qq-mcp-preview.js — Thumb 占位与 Ori 替换。
 *
 * 规则：
 *   - 只有 Thumb 时，先把 _720/_0 复制成 `<md5>.preview.jpg|png`，并在 json 里记一笔。
 *   - 每次 poll 检查 Ori；发现 `<md5>.<ext>` 后复制成 `<md5>.<ext>`，删除预览占位。
 *   - 同时回填日志 file_path，避免日志仍指向已删除的预览文件。
 *
 * 不删除 Ori/Thumb 源文件；不把 Thumb 当原图记成最终结果。
 */

const fs = require('node:fs')
const path = require('node:path')
const { patchArchiveResult } = require('./outlets/journal')
const { localMonth } = require('./qq-mcp-media')

class PreviewTracker {
  constructor({ file, picRoot, logRoot, logger = () => {} } = {}) {
    this.file = file
    this.picRoot = picRoot
    this.logRoot = logRoot
    this.logger = logger
    this.items = new Map()
    this.load()
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      for (const x of data.items || []) if (x && x.md5 && x.previewPath) this.items.set(this.key(x), x)
    } catch { /* 首次运行没有文件 */ }
  }

  key(x) {
    return `${x.md5}|${x.destDir || path.dirname(x.previewPath || '')}|${x.messageId || ''}`
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), items: [...this.items.values()] }, null, 2), 'utf8')
      fs.renameSync(tmp, this.file)
    } catch (err) {
      this.logger('warn', `保存预览占位清单失败: ${err.message}`)
    }
  }

  note({ md5, previewPath, messageId, date, college, senderName, sourceName }) {
    if (!md5 || !previewPath) return null
    const x = {
      md5: String(md5).toLowerCase(),
      previewPath,
      destDir: path.dirname(previewPath),
      messageId: String(messageId || ''),
      date: String(date || '').slice(0, 10),
      college: college || '',
      senderName: senderName || '',
      sourceName: sourceName || '',
      createdAt: new Date().toISOString(),
    }
    this.items.set(this.key(x), x)
    this.save()
    return x
  }

  findOri(month, md5) {
    const dir = path.join(this.picRoot || '', month, 'Ori')
    if (!fs.existsSync(dir)) return null
    try {
      const hit = fs.readdirSync(dir).find((n) => path.basename(n, path.extname(n)).toLowerCase() === md5)
      return hit ? path.join(dir, hit) : null
    } catch {
      return null
    }
  }

  /** @returns {Promise<{replaced:number, pending:number}>} */
  async reconcile() {
    let replaced = 0
    for (const [k, x] of [...this.items.entries()]) {
      const month = localMonth(x.date || x.createdAt)
      const ori = this.findOri(month, x.md5)
      if (!fs.existsSync(x.previewPath)) {
        // 预览文件被手动清掉：如果 Ori 已出现，仍补最终图；没有 Ori 就丢弃占位记录。
        if (ori) {
          const ext = path.extname(ori).toLowerCase() || '.jpg'
          const dest = path.join(x.destDir, `${x.md5}${ext}`)
          try {
            fs.copyFileSync(ori, dest)
            const bytes = fs.statSync(dest).size
            if (x.messageId && x.date) patchArchiveResult({ logRoot: this.logRoot, messageId: x.messageId, date: x.date, filePath: dest, fileSize: bytes })
            replaced++
          } catch (err) {
            this.logger('warn', `补最终图失败 ${x.md5}: ${err.message}`)
            continue
          }
        }
        this.items.delete(k)
        continue
      }
      if (!ori) continue

      const ext = path.extname(ori).toLowerCase() || '.jpg'
      const dest = path.join(x.destDir, `${x.md5}${ext}`)
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        const tmp = `${dest}.part`
        fs.copyFileSync(ori, tmp)
        const bytes = fs.statSync(tmp).size
        fs.renameSync(tmp, dest)
        if (path.resolve(dest) !== path.resolve(x.previewPath)) {
          try { fs.unlinkSync(x.previewPath) } catch { /* ignore */ }
        }
        if (x.messageId && x.date) {
          patchArchiveResult({ logRoot: this.logRoot, messageId: x.messageId, date: x.date, filePath: dest, fileSize: bytes })
        }
        this.items.delete(k)
        replaced++
        this.logger('info', `原图已替换预览：${x.md5} → ${dest} (${bytes} 字节)`)
      } catch (err) {
        this.logger('warn', `原图替换失败 ${x.md5}: ${err.message}`)
      }
    }
    if (replaced) this.save()
    return { replaced, pending: this.items.size }
  }
}

module.exports = { PreviewTracker }
