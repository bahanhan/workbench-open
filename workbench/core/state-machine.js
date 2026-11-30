#!/usr/bin/env node
'use strict'
/**
 * state-machine.js — 结项闸门（M1 核心防错，M5e 收敛口径）
 *
 * 任务改为 done 之前必须全部满足（见 01 第五节）：
 *   1 所有非 waived 报送口 cleared          ← 挡住「双邮箱只发一个」
 *   2 所有环节 state 为 done                 ← 环节是唯一的手工闸门（不做的环节直接删掉）
 *   3 有 news 环节时，通讯新闻稿件要完成       ← 只对该环节生效
 *   4 关联实体 match_state=pending / 学院矩阵只提示，不硬拦
 *
 * 2026-11-24 用户口径：
 *   · 检查项不再参与结项。环节已经手动切「已完成」，再挂一条「各学院表已交齐」
 *     等于同一件事检查两遍；学院矩阵也只是进度板。
 *   · check_items 保留为历史数据，但不再生成、不再显示、不再挡结项。
 *   · 结项检查只核：环节 / 报送口 / 通讯新闻。
 */

const dbx = require('./db')
const events = require('./events')

const NEWS_LABEL = { event_news: '通讯稿', official_notice: '官网通知', wechat: '微信推文' }

function jparse(s, fallback) {
  try { return JSON.parse(s || '') } catch { return fallback }
}

/** 通讯新闻闸门：只有任务里真的存在 news 环节才生效，普通任务不受影响。 */
function newsGate(db, taskId) {
  const phase = dbx.one(db, "SELECT * FROM task_phases WHERE task_id=? AND (code='news' OR name='通讯新闻') LIMIT 1", taskId)
  if (!phase) return { active: false, blockers: [], rows: [], posts: [] }
  const posts = dbx.all(db, 'SELECT * FROM news_posts WHERE task_id=? ORDER BY created_at', taskId)
  const phaseDone = phase.state === 'done'
  const details = []
  const donePosts = []
  if (!posts.length) {
    details.push('尚未新建稿件：先建一篇通讯稿/通知/推文')
  }
  for (const p of posts) {
    const kind = p.form_type || 'event_news'
    const kindLabel = NEWS_LABEL[kind] || kind
    const title = p.title || '（未填标题）'
    const registry = jparse(p.registry_json, {})
    const registered = !!(registry && (registry.registered || registry.registered_at)) || !!p.registry_at
    const hasUrl = !!String(p.webplus_url || '').trim()
    let done = false, detail = ''
    if (kind === 'event_news') {
      done = hasUrl && p.status === 'archived'
      detail = !hasUrl ? '未回填发布链接' : (p.status === 'archived' ? '已备案' : '待备案')
    } else if (kind === 'official_notice') {
      done = hasUrl && registered
      detail = !hasUrl ? '未回填发布链接' : (!registered ? '电子备案表未填写' : '电子备案表已填写')
    } else {
      done = hasUrl
      detail = hasUrl ? '链接已记录' : '未回填链接'
    }
    donePosts.push(done)
    if (!done) details.push(`${kindLabel}「${title}」：${detail}`)
  }
  const postsDone = posts.length > 0 && donePosts.every(Boolean)
  const overallDone = postsDone && phaseDone
  if (!phaseDone) details.unshift('环节未切到「已完成」')
  const summary = posts.length
    ? `${posts.length} 篇稿件，${donePosts.filter(Boolean).length} 篇完成${phaseDone ? '' : '；环节未完成'}`
    : '0 篇稿件'
  const row = {
    kind: 'news', id: phase.id, label: '通讯新闻',
    state: overallDone ? 'done' : 'doing',
    state_text: overallDone ? '已完成' : '未完成',
    done: overallDone,
    detail: details.length ? `${summary}｜${details.slice(0, 3).join('；')}` : summary
  }
  return {
    active: true, posts, rows: [row],
    blockers: overallDone ? [] : [{
      type: 'news', id: phase.id, label: '通讯新闻',
      detail: details.length ? details.join('；') : summary
    }]
  }
}

/** 环节 → 是否算完成（跳过也算完成，用户明确「跳过」就是这步不做） */
const phaseDone = s => s === 'done'

/** 报送口显示：默认 email 渠道不再当前缀，显示名/地址优先 */
function deliveryLabel(d) {
  const label = String(d.address_label || '').trim()
  const channel = String(d.channel || '').trim()
  const addr = String(d.address || '').trim() || '(未填地址)'
  const prefix = label || ((channel && !/^(email|邮箱|邮件)$/i.test(channel)) ? channel : '')
  return prefix ? `${prefix} · ${addr}` : addr
}

/** 结项检查清单：全部环节 + 通讯新闻 + 全部报送口，逐行给状态（供界面直出） */
function gateRows(db, taskId) {
  const rows = []
  for (const p of dbx.all(db, 'SELECT * FROM task_phases WHERE task_id=? ORDER BY sort_order, created_at', taskId)) {
    // 通讯新闻环节和稿件状态合并成一条，避免结项检查出现两个「通讯新闻」
    if (String(p.code || '') === 'news' || String(p.name || '') === '通讯新闻') continue
    rows.push({
      kind: 'phase', id: p.id, label: p.name, state: p.state,
      state_text: phaseDone(p.state) ? '已完成' : (p.state === 'doing' ? '进行中' : '待办'),
      done: phaseDone(p.state), detail: '环节'
    })
  }
  const ng = newsGate(db, taskId)
  if (ng.active) rows.push(...ng.rows)
  for (const d of dbx.all(db,
    "SELECT * FROM delivery_targets WHERE task_id=? ORDER BY created_at", taskId)) {
    const ok = d.state === 'cleared' || d.state === 'waived'
    rows.push({
      kind: 'delivery_target', id: d.id,
      label: deliveryLabel(d),
      state: d.state, state_text: ok ? (d.state === 'waived' ? '已豁免' : '已核销') : '未核销',
      done: ok, detail: '报送口'
    })
  }
  return rows
}

function checkClose(db, taskId) {
  const task = dbx.get(db, 'tasks', taskId)
  if (!task) {
    return { ok: false, blockers: [{ type: 'task', id: taskId, label: '任务不存在', detail: '' }],
      warnings: [], rows: [] }
  }
  const blockers = []
  const warnings = []

  // 1 · 报送口（一行一出口，逐行核销）
  for (const d of dbx.all(db,
    "SELECT * FROM delivery_targets WHERE task_id=? AND state NOT IN ('cleared','waived')", taskId)) {
    blockers.push({
      type: 'delivery_target', id: d.id, label: deliveryLabel(d),
      detail: `尚未核销｜截止 ${d.deadline || '未填'}｜材料 ${d.materials_json || '[]'}`
    })
  }
  for (const d of dbx.all(db, "SELECT * FROM delivery_targets WHERE task_id=? AND state='waived'", taskId)) {
    warnings.push({ type: 'waived_delivery', id: d.id, label: `报送口被豁免：${deliveryLabel(d)}` })
  }

  // 2 · 环节（待办、进行中都算没完成；跳过算完成）
  const phases = dbx.all(db, "SELECT * FROM task_phases WHERE task_id=? ORDER BY sort_order", taskId)
  const prof = { hasE: false, hasP: false, hasNotify: false }
  for (const p of phases) {
    const code = String(p.code || ''), name = String(p.name || '')
    if (code === 'collect' || (/汇总/.test(name) && !/电子表|纸质表/.test(name))) {
      prof.hasE = true; prof.hasP = true
    }
    if (code === 'collect_e' || /电子表/.test(name)) prof.hasE = true
    if (code === 'collect_p' || /纸质表/.test(name)) prof.hasP = true
    if (code === 'notify' || /通知/.test(name)) prof.hasNotify = true
  }
  for (const p of phases) {
    // 通讯新闻单独由 newsGate 合成一条，不再按环节重复报一次
    if (String(p.code || '') === 'news' || String(p.name || '') === '通讯新闻') continue
    if (phaseDone(p.state)) continue
    blockers.push({
      type: 'phase', id: p.id, label: p.name,
      detail: p.state === 'doing' ? '环节进行中（切到「已完成」或「跳过」才能结项）' : '环节仍为待办'
    })
  }

  // 3 · 通讯新闻（只有存在 news 环节才检查；没有这个环节的任务完全不受影响）
  const ng = newsGate(db, taskId)
  if (ng.active) blockers.push(...ng.blockers)

  // 4 · 学院矩阵不参与闸门。只按存在的环节给一句进度，二元状态：未知/未交，已交算完成。
  const cs = dbx.all(db, 'SELECT * FROM task_colleges WHERE task_id=? AND selected=1', taskId)
  if (cs.length) {
    const isDone = v => v === 'done' || v === 'submitted'
    const eLeft = cs.filter(c => !isDone(c.electronic_status)).length
    const pLeft = cs.filter(c => !isDone(c.paper_status)).length
    const nLeft = cs.filter(c => !isDone(c.notify_status)).length
    const parts = []
    if (prof.hasE) parts.push(`电子表 ${eLeft} 家`)
    if (prof.hasP) parts.push(`纸质表 ${pLeft} 家`)
    if (prof.hasNotify) parts.push(`未通知 ${nLeft} 家`)
    if (parts.length) {
      warnings.push({
        type: 'college_progress',
        label: `学院矩阵还有未完成：${parts.join(' / ')}（只提示，不挡结项）`
      })
    }
  }

  // 5 · 待匹配实体（M3 起有表才检查，只提示）
  const hasEntities = db.prepare("SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='entities'").get().c > 0
  if (hasEntities) {
    const pending = db.prepare("SELECT count(*) c FROM entities WHERE match_state='pending'").get().c
    if (pending > 0) warnings.push({ type: 'pending_match', label: `还有 ${pending} 条学生记录处于待匹配区` })
  }

  return {
    ok: blockers.length === 0,
    task: { id: task.id, title: task.title, status: task.status },
    blockers, warnings,
    rows: gateRows(db, taskId),
    summary: {
      check_items: dbx.one(db, 'SELECT count(*) c FROM check_items WHERE task_id=?', taskId).c,
      delivery_targets: dbx.one(db, 'SELECT count(*) c FROM delivery_targets WHERE task_id=?', taskId).c,
      colleges_selected: dbx.one(db, 'SELECT count(*) c FROM task_colleges WHERE task_id=? AND selected=1', taskId).c,
      news_posts: dbx.one(db, 'SELECT count(*) c FROM news_posts WHERE task_id=?', taskId).c,
      phases: dbx.one(db, 'SELECT count(*) c FROM task_phases WHERE task_id=?', taskId).c
    }
  }
}

/**
 * 结项双出口（M1b）
 *   mode='final'   直接结项，任务线索到此为止，可走最终归档
 *   mode='derive'  结项的同时延伸到一个**已存在**的其他任务，写 task_links(link_type=derive)
 *                  可多层持续串联：校内比赛 → 线下参赛 → 省级比赛 → …
 * 两种模式都必须先过闸门。dryRun=true 只返回闸门结果 + 延伸计划，不写任何数据。
 */
function closeTask(db, taskId, opts = {}) {
  const { actor = 'user', dryRun = true, mode = 'final', to_task_id = '', note = '' } = opts
  const result = checkClose(db, taskId)
  const self = dbx.get(db, 'tasks', taskId)
  const extraBlockers = []

  let target = null
  if (mode === 'derive') {
    if (!to_task_id) extraBlockers.push({ type: 'derive', label: '缺少延伸目标：请选择一条已存在的任务' })
    else if (to_task_id === taskId) extraBlockers.push({ type: 'derive', label: '不能延伸到任务自身' })
    else {
      target = dbx.get(db, 'tasks', to_task_id)
      if (!target) extraBlockers.push({ type: 'derive', label: `延伸目标不存在：${to_task_id}` })
      else {
        // 防环：目标的下游链里若已含本任务，则不允许
        const chain = require('./chain').chainOf(db, to_task_id)
        if (chain.nodes.some(n => n.task.id === taskId)) {
          extraBlockers.push({ type: 'derive', label: '延伸会形成环：目标任务的下游已包含本任务' })
        }
      }
    }
  } else if (mode !== 'final') {
    extraBlockers.push({ type: 'close_mode', label: `未知的结项出口：${mode}` })
  }

  const blockers = [...result.blockers, ...extraBlockers]
  const merged = { ...result, blockers, ok: blockers.length === 0 }
  if (dryRun) return { ...merged, dry_run: true, applied: false, mode,
    plan: mode === 'derive' && target
      ? { action: 'create_task_link', link_type: 'derive', from: taskId, to: to_task_id,
          to_title: target.title, note }
      : { action: 'close_only' } }

  if (!merged.ok) return { ...merged, dry_run: false, applied: false, reason: '闸门未通过，任务未结项' }

  return dbx.tx(db, () => {
    const at = dbx.now()
    const patch = { status: 'done', closed_at: at, close_mode: mode, updated_at: at }
    if (mode === 'derive' && target) {
      // chain_id 固定为根任务 id；chain_seq 是当前节点在链中的序号（根=0）
      patch.chain_id = self.chain_id || self.id
      patch.chain_seq = Number(self.chain_seq) || 0
    }
    dbx.update(db, 'tasks', taskId, patch)
    events.logPatch(db, {
      actor, action: 'close', table: 'tasks', id: taskId, before: self, patch
    })
    let link = null
    if (mode === 'derive' && target) {
      const rootId = patch.chain_id
      const nextSeq = Number(patch.chain_seq) + 1
      dbx.update(db, 'tasks', to_task_id, { chain_id: rootId, chain_seq: nextSeq, updated_at: at })
      link = {
        id: dbx.newId('tl'), from_task_id: taskId, to_task_id,
        link_type: 'derive', created_from: 'close', note,
        chain_id: rootId, chain_seq: nextSeq,
        close_mode: 'derive', created_at: at
      }
      dbx.insert(db, 'task_links', link)
      events.logMany(db, [
        { actor, action: 'derive', target_table: 'task_links', target_id: link.id,
          new_value: `${self.title} → ${target.title}`, source_ref: to_task_id },
        { actor, action: 'update', target_table: 'tasks', target_id: to_task_id,
          field: 'chain_seq', new_value: nextSeq }
      ])
    }
    return { ...merged, dry_run: false, applied: true, closed_at: at, mode, link }
  })
}

module.exports = { checkClose, closeTask, gateRows }
