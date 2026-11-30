'use strict'
/**
 * NapCat / OneBot v11 HTTP API 客户端（零依赖，使用内置 fetch）。
 * Token 优先取配置，其次取环境变量；不落盘、不打印。
 */

const { fileURLToPath } = require('node:url')

class NapCatError extends Error {
  constructor(message, { action, retcode, status } = {}) {
    super(message)
    this.name = 'NapCatError'
    this.action = action
    this.retcode = retcode
    this.status = status
  }
}

class NapCat {
  constructor({ api, token = '', tokenEnv = 'NAPCAT_TOKEN', timeoutMs = 15000, logger, groupNameEnabled = true }) {
    this.api = String(api || '').replace(/\/+$/, '')
    this.tokenEnv = tokenEnv
    this.explicitToken = token || ''
    this.timeoutMs = timeoutMs
    this.logger = logger || (() => {})
    this.groupNameEnabled = groupNameEnabled
    this.groupNameCache = new Map()
  }

  get token() {
    if (this.explicitToken) return this.explicitToken
    return process.env[this.tokenEnv] || ''
  }

  headers() {
    const h = { 'Content-Type': 'application/json' }
    const t = this.token
    if (t) h.Authorization = `Bearer ${t}`
    return h
  }

  async call(action, params = {}, { timeoutMs } = {}) {
    const url = `${this.api}/${String(action).replace(/^\/+/, '')}`
    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs || this.timeoutMs),
      })
    } catch (err) {
      throw new NapCatError(`请求 ${action} 失败: ${err.message}`, { action })
    }
    if (res.status === 401 || res.status === 403) {
      throw new NapCatError(
        `NapCat 鉴权失败 (HTTP ${res.status})：请检查 token（配置 napcatToken 或环境变量 ${this.tokenEnv}）`,
        { action, status: res.status },
      )
    }
    const text = await res.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new NapCatError(`${action} 返回非 JSON: ${text.slice(0, 200)}`, { action, status: res.status })
    }
    if (!res.ok) throw new NapCatError(`${action} HTTP ${res.status}: ${text.slice(0, 200)}`, { action, status: res.status })
    const ok = data.retcode === 0 || data.status === 'ok' || data.status === 'async'
    if (!ok) {
      const detail = data.message || data.wording || data.msg || JSON.stringify(data).slice(0, 200)
      throw new NapCatError(`${action} 失败 retcode=${data.retcode ?? '?'} ${detail}`, {
        action,
        retcode: data.retcode,
      })
    }
    return data.data === undefined ? data : data.data
  }

  /** 群名查询（带缓存）。groupNameEnabled=false 时直接跳过，避免无谓的鉴权告警。 */
  async getGroupName(groupId) {
    if (this.groupNameEnabled === false) return null
    const key = String(groupId)
    if (this.groupNameCache.has(key)) return this.groupNameCache.get(key)
    let name = null
    try {
      const data = await this.call('get_group_info', { group_id: Number(groupId), no_cache: false })
      name = data?.group_name || null
    } catch (err) {
      // 群名只是锦上添花；失败降级为 null，并且不再反复重试刷屏
      this.logger('debug', `get_group_info(${groupId}) 失败，本次群名留空: ${err.message}`)
    }
    this.groupNameCache.set(key, name)
    return name
  }

  /** 私聊文件下载直链。 */
  async getPrivateFileUrl(userId, fileId) {
    const data = await this.call('get_private_file_url', { user_id: Number(userId), file_id: fileId })
    return data?.url || data?.file || null
  }

  /**
   * 取文件在**本机的落盘路径**（OneBot 标准接口 `get_file`）。
   *
   * ⚠️ 这是 `get_private_file_url` / `get_group_file_url` 的**兜底方案**：
   *   那两个接口依赖 NapCat 的 packetBackend（走 QQ 原生发包），
   *   实测会因 `sendPacket 超时 cmd=OidbSvcTrpcTcp.0x9067_202` 整条不可用，
   *   且属 NapCat 侧配置问题，我们无法从脚本修复。
   *   而 `get_file` 是 NapCat 自己把文件取回本地磁盘，返回本地绝对路径，
   *   拿到后**直接复制**即可，既不依赖 packetBackend，也不走公网下载。
   */
  async getFile(fileId) {
    const data = await this.call('get_file', { file_id: fileId })
    let p = data?.file || data?.url || null
    if (!p) return null
    p = String(p)
    // 某些版本会返回 file:///D:/xxx 形式
    if (/^file:\/\//i.test(p)) {
      try {
        p = fileURLToPath(p)
      } catch {
        return null
      }
    }
    return p
  }

  /** 私聊发文本（命令通道回复用）。 */
  async sendPrivate(userId, text) {
    return this.call('send_private_msg', {
      user_id: Number(userId),
      message: [{ type: 'text', data: { text } }],
    })
  }

  /** 群聊发文本。 */
  async sendGroup(groupId, text) {
    return this.call('send_group_msg', {
      group_id: Number(groupId),
      message: [{ type: 'text', data: { text } }],
    })
  }

  /** 群文件下载直链。 */
  async getGroupFileUrl(groupId, fileId) {
    const data = await this.call('get_group_file_url', { group_id: Number(groupId), file_id: fileId })
    return data?.url || data?.file || null
  }
}

module.exports = { NapCat, NapCatError }
