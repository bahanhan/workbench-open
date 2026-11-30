#!/usr/bin/env node
'use strict'
/**
 * events.js — 统一审计写入
 * 所有写操作必须同时写 events；禁止裸 UPDATE（见 01 第六节 / 05 补漏 9 事故复盘闭环）
 */

const dbx = require('./db')

function logEvent(db, e) {
  const row = {
    id: dbx.newId('ev'),
    at: dbx.now(),
    actor: e.actor || 'user',
    action: e.action || 'update',
    target_table: e.target_table || '',
    target_id: e.target_id || '',
    field: e.field || '',
    old_value: e.old_value === undefined ? '' : String(e.old_value),
    new_value: e.new_value === undefined ? '' : String(e.new_value),
    source_ref: e.source_ref || '',
    batch_id: e.batch_id || ''
  }
  dbx.insert(db, 'events', row)
  return row.id
}

function logMany(db, list) {
  return (list || []).map(e => logEvent(db, e))
}

function listEvents(db, { target_table = '', target_id = '', limit = 200 } = {}) {
  const where = []
  const params = []
  if (target_table) { where.push('target_table=?'); params.push(target_table) }
  if (target_id) { where.push('target_id=?'); params.push(target_id) }
  const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC, id DESC LIMIT ?`
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 2000))
  return dbx.all(db, sql, ...params)
}

/** 记录一次字段级变更（对比前后值） */
function logPatch(db, { actor, action, table, id, before, patch, source_ref }) {
  const list = []
  for (const k of Object.keys(patch || {})) {
    if (k === 'id' || k === 'updated_at') continue
    const oldV = before && before[k] !== undefined ? before[k] : ''
    const newV = patch[k]
    if (String(oldV) === String(newV)) continue
    list.push({
      actor, action, target_table: table, target_id: id,
      field: k, old_value: oldV, new_value: newV, source_ref
    })
  }
  return logMany(db, list)
}

module.exports = { logEvent, logMany, listEvents, logPatch }
