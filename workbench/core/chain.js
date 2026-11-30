#!/usr/bin/env node
'use strict'
/**
 * chain.js — 任务链遍历与「完整线索」本地留存
 *
 * 结项出口 derive 会写一条 task_links（link_type=derive），多层可继续串联：
 *   校内比赛（汇总→报送）→ 线下参赛 → 省级比赛（汇总→报送）→ …
 * 本模块从任一节点回溯到根、再向下遍历整棵树，生成可归档的线索 Markdown。
 * 只读数据库，不写盘；写文件由 folders.applyArchive 完成。
 */

const dbx = require('./db')
const events = require('./events')

function chainOf(db, taskId) {
  const all = dbx.all(db, 'SELECT * FROM task_links ORDER BY created_at')
  const byFrom = new Map(), byTo = new Map()
  for (const l of all) {
    if (!byFrom.has(l.from_task_id)) byFrom.set(l.from_task_id, [])
    byFrom.get(l.from_task_id).push(l)
    if (!byTo.has(l.to_task_id)) byTo.set(l.to_task_id, [])
    byTo.get(l.to_task_id).push(l)
  }
  // 向上回溯到根（防环）
  let root = taskId, guard = 0
  const upSeen = new Set([root])
  while (guard++ < 200) {
    const ins = (byTo.get(root) || []).filter(l => l.from_task_id !== root)
    if (!ins.length) break
    const next = ins[0].from_task_id
    if (upSeen.has(next)) break
    upSeen.add(next)
    root = next
  }
  // 从根 BFS 展开
  const nodes = [], edges = [], seen = new Set()
  const queue = [{ id: root, depth: 0, via: null }]
  while (queue.length && nodes.length < 200) {
    const cur = queue.shift()
    if (seen.has(cur.id)) continue
    seen.add(cur.id)
    const t = dbx.get(db, 'tasks', cur.id)
    if (t) nodes.push({ task: t, depth: cur.depth, via: cur.via })
    for (const l of (byFrom.get(cur.id) || [])) {
      edges.push(l)
      queue.push({
        id: l.to_task_id, depth: cur.depth + 1,
        via: { from: l.from_task_id, link_type: l.link_type, note: l.note }
      })
    }
  }
  if (!seen.has(taskId)) {
    const t = dbx.get(db, 'tasks', taskId)
    if (t) nodes.push({ task: t, depth: 0, via: null })
  }
  return {
    root_id: root, requested_id: taskId, nodes, edges, length: nodes.length,
    is_linear: edges.length === Math.max(0, nodes.length - 1)
  }
}

const dt = s => (s ? String(s).slice(0, 19).replace('T', ' ') : '—')

function clueMarkdown(db, taskId, opts = {}) {
  const c = chainOf(db, taskId)
  const start = dbx.get(db, 'tasks', c.root_id)
  const L = []
  L.push(`# 任务线索 · ${start ? start.title : taskId}`)
  L.push('')
  L.push(`> 由本地工作台自动生成于 ${dt(new Date().toISOString())}；共 ${c.length} 个节点、${c.edges.length} 条连接。`)
  L.push('> 本文件随最终归档一并保存，串起从起点到终点的完整痕迹。原始文件仍在各自目录，未移动、未删除。')
  L.push('')
  L.push('## 线索总览（按层级缩进）')
  L.push('')
  L.push('```text')
  for (const n of c.nodes) {
    const indent = '  '.repeat(n.depth) + (n.depth ? '└─ ' : '')
    L.push(`${indent}${n.task.title}  [${n.task.status}]${n.task.closed_at ? '  结项于 ' + dt(n.task.closed_at).slice(0, 10) : ''}`)
  }
  L.push('```')
  L.push('')
  L.push('## 各节点明细')
  for (const n of c.nodes) {
    const t = n.task
    L.push('')
    L.push(`### ${L.filter(x => /^### /.test(x)).length + 1}. ${t.title}`)
    L.push('')
    L.push(`- 任务 ID：\`${t.id}\``)
    L.push(`- 状态：${t.status}　创建：${dt(t.created_at)}　结项：${dt(t.closed_at)}`)
    L.push(`- 截止：${t.due_at || '未填'}${t.due_text && t.due_text !== t.due_at ? `（原话：${t.due_text}；${t.due_precision}）` : ''}`)
    L.push(`- 类型：${t.is_routine ? '例程 · ' + t.routine_kind : '一次性'}　归档策略：${t.archive_policy}　结项出口：${t.close_mode || '未记录'}`)
    if (t.folder_path) L.push(`- 任务文件夹：\`${t.folder_path}\``)
    if (t.archive_path) L.push(`- 最终归档：\`${t.archive_path}\``)
    const dels = dbx.all(db, 'SELECT * FROM delivery_targets WHERE task_id=? ORDER BY created_at', t.id)
    if (dels.length) {
      L.push('- 报送口：')
      for (const d of dels) L.push(`  - ${d.address_label || d.channel} ${d.address || '(未填)'} ｜ ${d.state} ｜ 截止 ${d.deadline || '—'}${d.deadline_text && d.deadline_text !== d.deadline ? '（' + d.deadline_text + '）' : ''}`)
    }
    const cols = dbx.one(db, 'SELECT count(*) c FROM task_colleges WHERE task_id=? AND selected=1', t.id).c
    const phases = dbx.all(db, 'SELECT name,state FROM task_phases WHERE task_id=? ORDER BY sort_order', t.id)
    L.push(`- 环节：${phases.length ? phases.map(p => `${p.name}(${p.state})`).join(' → ') : '无'}　已选学院：${cols}`)
    const refs = dbx.one(db, 'SELECT count(*) c FROM file_refs WHERE task_id=?', t.id).c
    const finals = dbx.one(db, "SELECT count(*) c FROM file_refs WHERE task_id=? AND version_tag='final'", t.id).c
    L.push(`- 文件登记：${refs} 条（最终确认版 ${finals} 条）`)
    const evs = events.listEvents(db, { target_id: t.id, limit: 6 })
    if (evs.length) {
      L.push('- 最近操作痕迹：')
      for (const e of evs) {
        L.push(`  - ${dt(e.at)} ${e.actor} ${e.action} ${e.target_table}${e.field ? ' · ' + e.field : ''}${e.new_value ? ' → ' + String(e.new_value).slice(0, 60) : ''}`)
      }
    }
    if (n.via) L.push(`- 由上游延伸而来：\`${n.via.from}\`（${n.via.link_type}）${n.via.note ? ' · ' + n.via.note : ''}`)
  }
  L.push('')
  L.push('## 归档说明')
  L.push('')
  L.push('- 归档目录内 `归档清单.json` 记录本次实际复制的文件、sha256、来源与版本。')
  L.push('- 同一内容（sha256 相同）只归档一份，避免工作台与收集器重复。')
  L.push('- 例程任务不做最终归档，长期留存在「长期任务」目录。')
  L.push('')
  return L.join('\n')
}

module.exports = { chainOf, clueMarkdown }
