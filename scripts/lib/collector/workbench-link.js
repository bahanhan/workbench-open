'use strict'
/**
 * workbench-link.js — 收集器只读访问工作台任务，用于「新建收集任务时直接关联已有待办」。
 *
 * 只读 SQLite，不写工作台数据库；真正回写 collector_task_id 由 collector-ui 调工作台 HTTP。
 * 这样收集器不会绕过工作台的审计/事务，工作台也不会反向写收集器的 JSON。
 */

const fs = require('node:fs')
const path = require('node:path')

function dbPath(root) {
  return path.join(root, 'workbench', 'data', 'workbench.db')
}

function openReadOnly(root) {
  const p = dbPath(root)
  if (!fs.existsSync(p)) return null
  try {
    const { DatabaseSync } = require('node:sqlite')
    return new DatabaseSync(p, { readOnly: true })
  } catch {
    return null
  }
}

function listWorkbenchTasks(root) {
  const db = openReadOnly(root)
  if (!db) return []
  try {
    return db.prepare(`SELECT id, title, status, folder_path, start_at, created_at, collector_task_id
      FROM tasks
      WHERE archived_at IS NULL OR archived_at = ''
      ORDER BY COALESCE(NULLIF(start_at, ''), created_at) DESC
      LIMIT 80`).all().map(r => ({
        id: r.id, title: r.title, status: r.status, folderPath: r.folder_path || '',
        startAt: r.start_at || '', createdAt: r.created_at || '',
        collectorTaskId: r.collector_task_id || ''
      }))
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

function getWorkbenchTask(root, id) {
  if (!id) return null
  const db = openReadOnly(root)
  if (!db) return null
  try {
    const r = db.prepare(`SELECT id, title, status, folder_path, start_at, created_at, collector_task_id
      FROM tasks WHERE id = ?`).get(String(id))
    if (!r) return null
    return {
      id: r.id, title: r.title, status: r.status, folderPath: r.folder_path || '',
      startAt: r.start_at || '', createdAt: r.created_at || '',
      collectorTaskId: r.collector_task_id || ''
    }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

function workbenchBase(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'workbench', 'config', 'app.json'), 'utf8'))
    const port = Number(cfg.port) || 6920
    return `http://${cfg.host || '127.0.0.1'}:${port}`
  } catch {
    return 'http://127.0.0.1:6920'
  }
}

/**
 * 把 collector_task_id 回写到工作台任务。失败不抛错：收集器侧关联仍然保留，
 * 工作台下次可手动同步，不能因为工作台没开就阻止创建收集任务。
 */
async function bindCollectorTask(root, workbenchTaskId, collectorTaskId) {
  if (!workbenchTaskId || !collectorTaskId) return { ok: false, reason: '缺少关联 id' }
  try {
    const r = await fetch(`${workbenchBase(root)}/api/tasks/${encodeURIComponent(workbenchTaskId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collector_task_id: collectorTaskId, apply: true }),
      signal: AbortSignal.timeout(4000)
    })
    return { ok: r.ok, status: r.status, body: await r.text().catch(() => '') }
  } catch (e) {
    return { ok: false, reason: e.message }
  }
}

module.exports = { listWorkbenchTasks, getWorkbenchTask, bindCollectorTask }
