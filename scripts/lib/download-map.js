'use strict'
/**
 * download-map.js — 记录 QQ_download 源文件曾经被归档到哪些目标文件。
 *
 * 归档成功时记一条 sourcePath → targetPath 的映射。之后用户直接在
 * QQ_download 里改文件，DownloadWatcher 触发的同步可以按这份映射把新版
 * 回写到对应学院/任务子目录，而不是只在“新消息”时处理。
 *
 * 只处理 archiveVersionMode=replace；旧版进目标目录的 _旧版/，保留最近一份。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    const s = fs.createReadStream(file)
    s.on('data', (d) => h.update(d))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}

function stamp(date) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

function pruneOldVersions(oldDir, baseName) {
  try {
    const files = fs.readdirSync(oldDir)
      .filter((n) => n.startsWith(`${baseName}_`) && !n.endsWith('.tmp'))
      .map((n) => path.join(oldDir, n))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    for (const p of files.slice(1)) {
      try { fs.unlinkSync(p) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function normName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().toLowerCase()
}

class DownloadMap {
  constructor({ file, logger = () => {}, maxItems = 2000 } = {}) {
    this.file = file
    this.logger = logger
    this.maxItems = maxItems
    this.items = this.load()
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const items = raw && raw.items && typeof raw.items === 'object' ? raw.items : {}
      return items
    } catch {
      return {}
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      const entries = Object.entries(this.items).sort((a, b) => {
        const at = Date.parse(a[1]?.updatedAt || 0)
        const bt = Date.parse(b[1]?.updatedAt || 0)
        return bt - at
      }).slice(0, this.maxItems)
      fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), items: Object.fromEntries(entries) }, null, 2), 'utf8')
      fs.renameSync(tmp, this.file)
    } catch (err) {
      this.logger('warn', `下载映射写入失败：${err.message}`)
    }
  }

  note({ sourcePath, targetPath, college, fileName, hash, size }) {
    if (!sourcePath || !targetPath) return
    const key = path.resolve(sourcePath)
    const old = this.items[key] || { targets: [] }
    const target = path.resolve(targetPath)
    const rows = (old.targets || []).filter((x) => x && x.path !== target)
    rows.push({
      path: target,
      college: college || '',
      fileName: fileName || path.basename(target),
      hash: hash || '',
      size: Number(size) || 0,
      updatedAt: new Date().toISOString(),
    })
    this.items[key] = { targets: rows.slice(-8), updatedAt: new Date().toISOString() }
    this.save()
  }

  targets(sourcePath) {
    const row = this.items[path.resolve(sourcePath)]
    return row && Array.isArray(row.targets) ? row.targets.slice() : []
  }

  /** 源文件从 QQ_download 移到「已复制可删除」后，把映射键一起搬过去。 */
  rekey(oldSource, newSource) {
    if (!oldSource || !newSource) return false
    const oldKey = path.resolve(oldSource)
    const newKey = path.resolve(newSource)
    if (oldKey === newKey) return true
    const row = this.items[oldKey]
    if (!row) return false
    delete this.items[oldKey]
    this.items[newKey] = { ...row, updatedAt: new Date().toISOString() }
    this.save()
    return true
  }

  /** 按内容哈希找已归档的目标路径；college 用于避免把不同学院的同内容文件误并。 */
  findByHash(hash, college) {
    if (!hash) return null
    for (const row of Object.values(this.items)) {
      if (college && row.college && row.college !== college) continue
      for (const t of (row.targets || [])) {
        if (t.hash === hash && t.path) return t.path
      }
    }
    return null
  }

  /** 源文件变化后，把新版写回记录过的目标文件。返回实际更新数量。 */
  async sync(sourcePath, { versionMode = 'replace' } = {}) {
    const targets = this.targets(sourcePath)
    if (!targets.length) return { updated: 0, skipped: 0, errors: [] }
    if (!fs.existsSync(sourcePath)) return { updated: 0, skipped: 0, errors: ['源文件不存在'] }
    if (versionMode !== 'replace') {
      return { updated: 0, skipped: targets.length, errors: ['archiveVersionMode 不是 replace，未自动回写'] }
    }

    const srcHash = await sha256File(sourcePath)
    const srcSize = fs.statSync(sourcePath).size
    const now = new Date()
    let updated = 0
    let skipped = 0
    const errors = []
    for (const t of targets) {
      const target = t.path
      try {
        if (!target || target === path.resolve(sourcePath)) { skipped++; continue }
        if (!fs.existsSync(target)) { skipped++; continue }
        const dstHash = await sha256File(target)
        if (dstHash === srcHash) { skipped++; continue }

        const dir = path.dirname(target)
        const name = path.basename(target)
        const ext = path.extname(name)
        const base = path.basename(name, ext)
        const oldDir = path.join(dir, '_旧版')
        fs.mkdirSync(oldDir, { recursive: true })
        const oldPath = path.join(oldDir, `${base}_${stamp(now)}${ext}`)
        const tmp = `${target}.part`
        // 先复制到临时文件，成功了再移走旧版；避免复制失败时目标目录空掉
        fs.copyFileSync(sourcePath, tmp)
        if (fs.statSync(tmp).size !== srcSize) {
          try { fs.unlinkSync(tmp) } catch {}
          throw new Error('源文件还在写入，复制不完整')
        }
        fs.renameSync(target, oldPath)
        pruneOldVersions(oldDir, base)
        fs.renameSync(tmp, target)
        t.hash = srcHash
        t.size = srcSize
        t.updatedAt = new Date().toISOString()
        updated++
        this.logger('info', `源文件更新回写：${path.basename(sourcePath)} → ${target}`)
      } catch (err) {
        errors.push(`${target}: ${err.message}`)
        this.logger('warn', `源文件更新回写失败：${path.basename(sourcePath)} → ${target}: ${err.message}`)
      }
    }
    if (updated) this.save()
    return { updated, skipped, errors }
  }

  /** 按文件名词条查找目标（诊断/人工排查用）。 */
  findByName(name) {
    const key = normName(name)
    const out = []
    for (const [source, row] of Object.entries(this.items)) {
      for (const t of (row.targets || [])) {
        if (normName(t.fileName) === key || normName(path.basename(t.path)) === key) out.push({ source, ...t })
      }
    }
    return out
  }

  /**
   * 启动时从最近日志回填映射：日志里有 file_path（已归档目标），QQ_download 里
   * 还有同名源文件，就记一条。这样升级前已归档的文件也能在源文件被改动时回写。
   */
  seedFromLogs({ rootDir, logRoot, downloadRoot, days = 7 } = {}) {
    if (!rootDir || !logRoot || !downloadRoot) return 0
    const byName = new Map()
    const walk = (dir, depth) => {
      let ents
      try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const ent of ents) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          if (depth < 3) walk(full, depth + 1)
          continue
        }
        if (!ent.isFile()) continue
        let st
        try { st = fs.statSync(full) } catch { continue }
        const key = normName(ent.name)
        if (!byName.has(key)) byName.set(key, [])
        byName.get(key).push({ path: full, mtime: st.mtimeMs, size: st.size })
      }
    }
    walk(downloadRoot, 0)

    let logs = []
    try {
      logs = fs.readdirSync(logRoot)
        .filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
        .sort()
        .slice(-Math.max(1, Number(days) || 7))
    } catch { return 0 }

    let count = 0
    const seen = new Map()
    for (const name of logs) {
      const file = path.join(logRoot, name)
      let text
      try { text = fs.readFileSync(file, 'utf8') } catch { continue }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let r
        try { r = JSON.parse(line) } catch { continue }
        if (!r.file_path || !r.file_name) continue
        const target = path.resolve(rootDir, String(r.file_path))
        if (!fs.existsSync(target)) continue
        const key = normName(path.basename(String(r.file_name)))
        const srcs = byName.get(key) || []
        if (!srcs.length) continue
        const src = srcs.slice().sort((a, b) => b.mtime - a.mtime)[0]
        if (path.resolve(src.path) === target) continue
        const pair = `${src.path}→${target}`
        if (seen.has(pair)) continue
        seen.set(pair, 1)
        this.note({
          sourcePath: src.path,
          targetPath: target,
          college: r.college || '',
          fileName: path.basename(target),
          hash: '',
          size: src.size,
        })
        count++
      }
    }
    return count
  }
}

module.exports = { DownloadMap }
