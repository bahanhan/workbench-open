'use strict'
/**
 * download-watcher.js — 监听 QQ_download，有新文件/文件变化就把归档队列唤起来。
 *
 * 目的：不再只靠 1 分钟轮询。QQ 把文件写进下载目录后，通常几百毫秒内触发
 * archive retry，而不是等下一轮定时器；也能覆盖“消息先到、文件后下载”的常见情况。
 *
 * 只负责发信号，不判断文件归属；匹配、去重、复制仍由 archive 出口处理。
 */

const fs = require('node:fs')
const path = require('node:path')

const IGNORE_NAMES = /(^~\$|\.tmp$|\.part$|\.crdownload$|\.download$)/i

function isFile(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}

class DownloadWatcher {
  constructor({ root, logger = () => {}, debounceMs = 800, onSettled = () => {} } = {}) {
    this.root = root ? path.resolve(root) : ''
    this.logger = logger
    this.debounceMs = Math.max(200, Number(debounceMs) || 800)
    this.onSettled = onSettled
    this.watcher = null
    this.timer = null
    this.scanTimer = null
    this.pending = new Set()
    this.known = new Map()
    this.started = false
  }

  start() {
    if (this.started) return
    this.started = true
    if (!this.root || !fs.existsSync(this.root)) {
      this.logger('warn', `QQ_download 监听未启动：目录不存在 ${this.root || '(空)'}`)
      return
    }
    this.seedKnown()
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, (event, filename) => {
        if (!filename) { this.schedule(); return }
        const full = path.join(this.root, String(filename))
        if (IGNORE_NAMES.test(path.basename(full))) return
        this.pending.add(full)
        this.schedule()
      })
      this.watcher.on('error', (err) => {
        this.logger('warn', `QQ_download 监听异常，改用 2 秒扫描：${err.message}`)
        this.closeNative()
        this.startScanFallback()
      })
      this.logger('info', `文件目录监听已启动：${this.root}`)
    } catch (err) {
      this.logger('warn', `QQ_download 递归监听不支持，改用 2 秒扫描：${err.message}`)
      this.startScanFallback()
    }
  }

  /** 记录启动时已有文件，扫描兜底时用来识别“新增/变化”。 */
  seedKnown() {
    const walk = (dir, depth) => {
      let ents
      try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const ent of ents) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          if (depth < 4) walk(full, depth + 1)
          continue
        }
        if (!ent.isFile() || IGNORE_NAMES.test(ent.name)) continue
        try {
          const st = fs.statSync(full)
          this.known.set(full, `${st.size}:${st.mtimeMs}`)
        } catch { /* ignore */ }
      }
    }
    walk(this.root, 0)
  }

  startScanFallback() {
    if (this.scanTimer) return
    const scan = () => {
      const seen = new Set()
      const walk = (dir, depth) => {
        let ents
        try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const ent of ents) {
          const full = path.join(dir, ent.name)
          if (ent.isDirectory()) {
            if (depth < 4) walk(full, depth + 1)
            continue
          }
          if (!ent.isFile() || IGNORE_NAMES.test(ent.name)) continue
          let st
          try { st = fs.statSync(full) } catch { continue }
          const sig = `${st.size}:${st.mtimeMs}`
          seen.add(full)
          if (this.known.get(full) !== sig) {
            this.known.set(full, sig)
            this.pending.add(full)
          }
        }
      }
      walk(this.root, 0)
      // 删除的文件不必触发归档
      for (const p of this.known.keys()) if (!seen.has(p)) this.known.delete(p)
      if (this.pending.size) this.schedule()
    }
    this.scanTimer = setInterval(scan, 2000)
  }

  schedule() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flush(), this.debounceMs)
  }

  flush() {
    this.timer = null
    const files = []
    for (const p of this.pending) {
      if (isFile(p)) files.push(p)
      // 文件还在下载/尚未落盘时不报；下一次事件或扫描会再触发
    }
    this.pending.clear()
    if (!files.length) return
    try {
      this.onSettled(files)
    } catch (err) {
      this.logger('warn', `QQ_download 变化回调失败：${err.message}`)
    }
  }

  closeNative() {
    if (this.watcher) {
      try { this.watcher.close() } catch { /* ignore */ }
      this.watcher = null
    }
  }

  stop() {
    this.started = false
    this.closeNative()
    if (this.timer) clearTimeout(this.timer)
    if (this.scanTimer) clearInterval(this.scanTimer)
    this.timer = null
    this.scanTimer = null
    this.pending.clear()
  }
}

module.exports = { DownloadWatcher }
