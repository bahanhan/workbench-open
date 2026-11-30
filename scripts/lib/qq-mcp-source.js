'use strict'
/**
 * qq-mcp-source.js — 把 workbench 的 qq-mcp 全量快照包装成“类 NapCat”数据源。
 *
 * 只实现联系人同步真正需要的两个接口：
 *   get_friend_list → 完整 buddy_list（不是 recent_contact）
 *   get_group_list  → group_info.db 全量群
 *
 * 不发送消息、不下载文件、不打开 QQ。底层由 workbench/tools/qq-mcp/run.js
 * 直接解密本机数据库，设备口令由该组件自己读取。
 */

const path = require('node:path')
const { spawn } = require('node:child_process')

const SNAPSHOT_TTL_MS = 30_000

function firstJson(text) {
  const i = String(text || '').indexOf('{')
  if (i < 0) throw new Error(`qq-mcp 没有返回 JSON：${String(text).slice(0, 200)}`)
  return JSON.parse(String(text).slice(i))
}

class QqMcpSource {
  constructor({ rootDir, runJs, timeoutMs = 60000, logger } = {}) {
    this.rootDir = path.resolve(rootDir || path.join(__dirname, '..', '..'))
    this.runJs = path.resolve(runJs || path.join(this.rootDir, 'workbench', 'tools', 'qq-mcp', 'run.js'))
    this.timeoutMs = Number(timeoutMs) || 60000
    this.logger = logger || (() => {})
    this.cache = null
    this.cacheAt = 0
  }

  async runAction(params, { timeoutMs = this.timeoutMs } = {}) {
    if (!require('node:fs').existsSync(this.runJs)) throw new Error(`qq-mcp 入口不存在：${this.runJs}`)
    const payload = JSON.stringify({ mode: 'preview', project_root: this.rootDir, params })

    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [this.runJs], {
        cwd: path.dirname(this.runJs),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      let err = ''
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        reject(new Error(`qq-mcp 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      child.stdout.on('data', (d) => { out += d.toString('utf8') })
      child.stderr.on('data', (d) => { err += d.toString('utf8') })
      child.on('error', (e) => { clearTimeout(timer); reject(e) })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code !== 0) return reject(new Error(`qq-mcp 退出码 ${code}: ${err.slice(-500) || out.slice(-500)}`))
        resolve(out)
      })
      child.stdin.end(payload)
    })

    const data = firstJson(result)
    if (!data.ok) throw new Error(data.error || `qq-mcp ${params.action || ''} 失败`)
    return data
  }

  async snapshot({ force = false } = {}) {
    if (!force && this.cache && Date.now() - this.cacheAt < SNAPSHOT_TTL_MS) return this.cache
    const data = await this.runAction({ action: 'contacts_full', friend_limit: 5000, group_limit: 2000 })
    this.cache = data
    this.cacheAt = Date.now()
    return data
  }

  async queryRaw({ since, until, limit = 500, chat = 'all', groupQq, peerQq } = {}) {
    return this.runAction({
      action: 'query_raw',
      chat, limit,
      since: since || undefined,
      until: until || undefined,
      group_qq: groupQq,
      peer_qq: peerQq,
    })
  }

  async call(action) {
    if (action === 'get_friend_list') {
      const s = await this.snapshot()
      return { list: s.friends || [] }
    }
    if (action === 'get_group_list') {
      const s = await this.snapshot()
      return { list: s.groups || [] }
    }
    if (action === 'get_group_info') {
      const s = await this.snapshot()
      return s.groups || []
    }
    throw new Error(`qq-mcp 数据源不支持接口：${action}`)
  }
}

module.exports = { QqMcpSource }
