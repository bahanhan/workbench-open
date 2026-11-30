#!/usr/bin/env node
'use strict'
/**
 * backup.js — 备份 / 回滚（01 第六节、05 补漏 4）
 *   · 用 SQLite 的 VACUUM INTO 做在线一致性备份（WAL 安全）
 *   · 只删自己生成的备份文件，保留最近 backupRetention 份
 *   · M1 只实现备份与回滚计划；实际回滚替换主库留到 M7 全量验收
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

function backupDir(app) {
  const d = path.join(app.projectRoot, 'workbench', 'data', 'backups')
  fs.mkdirSync(d, { recursive: true })
  return d
}

function backup(db, app, reason = 'manual') {
  const d = backupDir(app)
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const safeReason = String(reason).replace(/[^a-zA-Z0-9_-]/g, '')
  const name = `workbench-${ts}-${safeReason}-${crypto.randomBytes(2).toString('hex')}.db`
  const dest = path.join(d, name)
  // VACUUM INTO 不接受绑定参数；路径由本函数生成，转义单引号即可
  db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`)
  const size = fs.statSync(dest).size

  const keep = Number(app.backupRetention) || 30
  const files = fs.readdirSync(d).filter(f => /^workbench-.*\.db$/.test(f)).sort()
  const removed = []
  while (files.length > keep) {
    const old = files.shift()
    fs.rmSync(path.join(d, old))
    removed.push(old)
  }
  return { ok: true, file: dest, name, size, removed }
}

function listBackups(app) {
  const d = backupDir(app)
  return fs.readdirSync(d)
    .filter(f => /^workbench-.*\.db$/.test(f))
    .map(f => {
      const st = fs.statSync(path.join(d, f))
      return { name: f, size: st.size, at: st.mtime.toISOString(), path: path.join(d, f) }
    })
    .sort((a, b) => b.at.localeCompare(a.at))
}

/** M1：只给计划，不实际替换主库（需停服、用户确认；M7 全量实现） */
function rollbackPlan(app, name) {
  const d = backupDir(app)
  const target = path.join(d, String(name || ''))
  if (!/^workbench-.*\.db$/.test(String(name || '')) || !fs.existsSync(target)) {
    return { ok: false, reason: '备份文件不存在或名称非法' }
  }
  const dbPath = path.isAbsolute(app.dbPath) ? app.dbPath : path.join(app.projectRoot, app.dbPath)
  return {
    ok: true,
    dry_run: true,
    applied: false,
    plan: [
      '先对当前主库再做一次备份（可回溯）',
      `停止 workbench 服务（POST http://127.0.0.1:6900/stop?name=workbench）`,
      `用 ${path.basename(target)} 覆盖 ${dbPath}`,
      '重启服务并跑 server.js --check 与全量验收'
    ],
    note: 'M1 未实现实际替换；M7 全量验收时落地。任何回滚都必须用户明确确认。'
  }
}

module.exports = { backupDir, backup, listBackups, rollbackPlan }
