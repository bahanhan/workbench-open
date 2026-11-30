'use strict'
/**
 * heartbeat.js — 脚本心跳与状态上报
 *
 * 约定：脚本把自身状态写到 runtime/<name>.json，Supervisor 读它来判断
 * 「进程是否活着」之外的「业务链路是否连通」。
 *
 * 脚本名优先取环境变量 MANAGED_SCRIPT_NAME（由 Supervisor 注入），
 * 这样同一个脚本文件被不同实例托管时也不会互相覆盖状态。
 *
 * 用法：
 *   const { Heartbeat, resolveName } = require('./lib/heartbeat')
 *   const hb = new Heartbeat({ name: resolveName('qq-listener'), runtimeDir })
 *   hb.start()
 *   hb.setLink({ connected: true, label: 'NapCat' })
 *   hb.setMetrics({ eventsToday: 3 })
 *   hb.stop()
 */

const fs = require('node:fs')
const path = require('node:path')

const nowIso = () => new Date().toISOString()

class Heartbeat {
  constructor({ name, runtimeDir, intervalMs = 15000, logger }) {
    if (!name) throw new Error('Heartbeat 需要 name')
    this.name = name
    this.dir = runtimeDir
    this.file = path.join(runtimeDir, `${name}.json`)
    this.intervalMs = intervalMs
    this.logger = logger || (() => {})
    this.timer = null
    this.state = {
      name,
      pid: process.pid,
      startedAt: nowIso(),
      lastHeartbeat: nowIso(),
      status: 'running',
      link: null,
      metrics: null,
    }
  }

  /** 原子写，避免 Supervisor 读到半个文件 */
  write() {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      this.state.lastHeartbeat = nowIso()
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8')
      fs.renameSync(tmp, this.file)
    } catch (err) {
      // 心跳写不了不能拖垮业务脚本
      this.logger('debug', `心跳写入失败: ${err.message}`)
    }
  }

  start() {
    this.write()
    this.timer = setInterval(() => this.write(), this.intervalMs)
    if (this.timer.unref) this.timer.unref()
    return this
  }

  setLink(link) {
    this.state.link = { ...(this.state.link || {}), ...link }
    this.write()
    return this
  }

  setMetrics(metrics) {
    this.state.metrics = { ...(this.state.metrics || {}), ...metrics }
    return this
  }

  setStatus(status) {
    this.state.status = status
    this.write()
    return this
  }

  stop(finalStatus = 'stopped') {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.state.status = finalStatus
    this.write()
  }
}

/** 取脚本名：Supervisor 注入的优先，否则用调用方给的兜底名。 */
function resolveName(fallback) {
  return process.env.MANAGED_SCRIPT_NAME || fallback
}

module.exports = { Heartbeat, resolveName, nowIso }
