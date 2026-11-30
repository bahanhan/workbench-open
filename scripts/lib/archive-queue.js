'use strict'
/**
 * archive-queue.js — 归档失败重试队列
 *
 * 解决的问题：
 *   收集文件常常**跨天**。监听器和收集器中途都可能关掉，而且失败原因
 *   往往不是"文件不存在"，而是**链路临时不可用**（NapCat packetBackend 挂掉、
 *   网络抖动、公网直链超时）。过去这些消息只写进 archive-error.log 就人间蒸发了：
 *   文件永远补不回来，收集任务也就永远差一个学院。
 *
 * 做法：
 *   归档失败的每一条**落盘成任务记录**（runtime/archive-queue.json），
 *   记清"谁、哪个学院、哪条消息、哪个 file_id、失败原因、试了几次"。
 *   之后：
 *     - 监听器每次启动 → 全量重试一遍（链路可能已经恢复）
 *     - 运行期间每 N 分钟 → 重试到期的条目（指数退避，不刷屏）
 *     - 成功即删除；成功落盘后照常喂给收集引擎
 *   条目一直留到**成功**或**人工删除**，天然满足"跨天接着收"。
 *
 * 全部为确定性逻辑，零 Token。
 */

const fs = require('node:fs')
const path = require('node:path')

/** 指数退避（分钟）：失败的条目按这个节奏重试，最长 60 分钟一次。 */
const BACKOFF_MINUTES = [1, 2, 5, 10, 20, 30, 60]
/** 「文件还没下载完 / 还没出现」不是链路故障，别用 60 分钟退避；15 秒后再看。 */
const WAIT_RETRY_MS = 15_000

/** 条目标识：同一条消息里的同一个文件只保留一份。 */
function keyOf(e) {
  return `${e.chatType || 'private'}|${e.messageId}|${e.fileId || e.fileName || '?'}`
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

class ArchiveQueue {
  /**
   * @param {object} opts
   * @param {string} opts.file        队列文件路径（JSON）
   * @param {Function} [opts.logger]
   * @param {number} [opts.maxAttempts] 超过这个次数不再自动重试（仍保留，等人工）
   * @param {number} [opts.maxItems]   上限，防无限增长
   */
  constructor({ file, logger, maxAttempts = 30, maxItems = 500 } = {}) {
    this.file = file
    this.log = logger || (() => {})
    this.maxAttempts = maxAttempts
    this.maxItems = maxItems
    this.items = this._load()
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const list = Array.isArray(raw?.items) ? raw.items : []
      return list.filter((x) => x && x.key)
    } catch {
      return []
    }
  }

  save() {
    try {
      writeJsonAtomic(this.file, { updatedAt: new Date().toISOString(), items: this.items })
    } catch (err) {
      this.log('warn', `归档队列写入失败: ${err.message}`)
    }
  }

  /** 从磁盘重新加载（GUI / 另一个进程改过之后要用）。 */
  reload() {
    this.items = this._load()
    return this
  }

  /**
   * 归档失败时入队。
   * 同一 key 重复失败只更新「试了几次 / 最后错误 / 下次重试时间」，不会堆成多份。
   * @returns {object|null} 入队后的条目
   */
  enqueue(entry) {
    if (!entry || !entry.fileId) return null // 没有 file_id 就无法重试，只能记日志
    const key = keyOf(entry)
    const now = Date.now()
    let it = this.items.find((x) => x.key === key)
    if (it) {
      it.attempts = (it.attempts || 0) + 1
      it.lastError = String(entry.lastError || '').slice(0, 500)
      it.lastTriedAt = new Date(now).toISOString()
      // 文件还没出现 / 还没复制完，先 15 秒后再看；其它错误才走指数退避。
      const waiting = /尚无该文件|本地文件不完整|文件不存在|不完整/.test(it.lastError)
      it.nextAt = new Date(now + (waiting ? WAIT_RETRY_MS : this._backoff(it.attempts))).toISOString()
    } else {
      it = {
        key,
        at: new Date(now).toISOString(),
        lastTriedAt: null,
        attempts: 0,
        nextAt: new Date(now).toISOString(), // 新条目立即可以重试
        lastError: String(entry.lastError || '').slice(0, 500),
        // --- 重试所必需的上下文 ---
        chatType: entry.chatType || 'private',
        senderQq: entry.senderQq ?? null,
        senderName: entry.senderName || '',
        groupId: entry.groupId ?? null,
        college: entry.college || '',
        messageId: entry.messageId ?? null,
        mediaType: entry.mediaType || 'file',
        fileName: entry.fileName || '',
        fileId: entry.fileId,
        fileSize: entry.fileSize ?? null,
        md5: entry.md5 || '',
        width: entry.width ?? null,
        height: entry.height ?? null,
        // ⚠️ 必须是**消息本身的时间**，不是入队时间：
        //    跨天补归档时，"补成功要回填哪一天的日志"按它来定位。
        sourceAt: entry.sourceAt || entry.timeIso || new Date(now).toISOString(),
      }
      this.items.push(it)
      if (this.items.length > this.maxItems) {
        // 丢最老的，但保留还没成功的
        this.items = this.items.slice(-this.maxItems)
      }
    }
    this.save()
    return it
  }

  _backoff(attempts) {
    const i = Math.max(0, Math.min(BACKOFF_MINUTES.length - 1, (attempts || 1) - 1))
    return BACKOFF_MINUTES[i] * 60 * 1000
  }

  /** 归档成功 → 出队。返回是否真的删掉了。 */
  resolve(keyOrEntry) {
    const key = typeof keyOrEntry === 'string' ? keyOrEntry : keyOf(keyOrEntry)
    const i = this.items.findIndex((x) => x.key === key)
    if (i === -1) return false
    this.items.splice(i, 1)
    this.save()
    return true
  }

  list() {
    return this.items.slice()
  }

  /** 人工删除（QQ 指令 / 工作台）。 */
  remove(key) {
    const before = this.items.length
    this.items = this.items.filter((x) => x.key !== key)
    if (this.items.length !== before) {
      this.save()
      return true
    }
    return false
  }

  /** 待重试的条目（到期 && 未超次数）。 */
  due(now = Date.now()) {
    return this.items.filter((x) => {
      if ((x.attempts || 0) >= this.maxAttempts) return false
      return Date.parse(x.nextAt || 0) <= now
    })
  }

  /** 超次数的（仍保留，等人工决定）。 */
  exhausted() {
    return this.items.filter((x) => (x.attempts || 0) >= this.maxAttempts)
  }

  /** 全部拉到现在重试（启动时用；链路可能刚恢复）。 */
  wakeAll({ includeExhausted = false } = {}) {
    const now = new Date().toISOString()
    let n = 0
    for (const x of this.items) {
      if (!includeExhausted && (x.attempts || 0) >= this.maxAttempts) continue
      x.nextAt = now
      n++
    }
    if (n) this.save()
    return n
  }

  /** 只唤醒与这些文件名/md5 有关的条目（下载目录变化时用，避免全队列陪跑）。 */
  wakeMatching(names, { includeExhausted = false } = {}) {
    const set = new Set([...names].map((n) => String(n || '').replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean))
    if (!set.size) return 0
    const now = new Date().toISOString()
    let n = 0
    for (const x of this.items) {
      if (!includeExhausted && (x.attempts || 0) >= this.maxAttempts) continue
      const file = String(x.fileName || '').replace(/\s+/g, ' ').trim().toLowerCase()
      const base = file.split(/[\\/]/).pop()
      const md5 = String(x.md5 || '').toLowerCase()
      if (!set.has(file) && !set.has(base) && !(md5 && set.has(md5))) continue
      x.nextAt = now
      n++
    }
    if (n) this.save()
    return n
  }

  stats() {
    return {
      total: this.items.length,
      due: this.due().length,
      exhausted: this.exhausted().length,
    }
  }

  /** QQ 指令用的渲染（零 Token）。 */
  render({ limit = 10 } = {}) {
    if (!this.items.length) return '✅ 没有待补的归档（队列为空）。'
    const lines = [`📥 待补归档 ${this.items.length} 个：`]
    for (const x of this.items.slice(0, limit)) {
      const age = Math.round((Date.now() - Date.parse(x.at)) / 60000)
      const ageText = age >= 1440 ? `${Math.floor(age / 1440)} 天` : age >= 60 ? `${Math.floor(age / 60)} 小时` : `${age} 分钟`
      lines.push(`• ${x.fileName || '(无名)'}　${x.college || '未分类'}`)
      lines.push(`  ${x.senderName || x.senderQq || '?'} 发来，已 ${ageText}，重试 ${x.attempts || 0} 次`)
      lines.push(`  最后错误：${String(x.lastError || '').slice(0, 60)}`)
    }
    if (this.items.length > limit) lines.push(`…还有 ${this.items.length - limit} 个`)
    return lines.join('\n')
  }
}

module.exports = { ArchiveQueue, keyOf, BACKOFF_MINUTES }
