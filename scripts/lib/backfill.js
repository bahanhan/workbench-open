'use strict'
/**
 * backfill.js — 回补「监听没开期间」错过的消息
 *
 * 背景：OneBot 是推送模型。监听器没连着时，事件直接丢失，NapCat 不会替你排队。
 *       但 NapCat 自己保存着聊天历史，可以用历史接口补回来。
 *
 * 关键设计：
 *   · 只补**最近 N 天**（默认 15 天，见 settings.backfillDays）——
 *     比"上次下线点到本次上线点"更简单也更安全，
 *     不怕时钟漂移、也不怕上次异常退出导致窗口算错。
 *     ⚠️ 上限不在我们这边：实测 NapCat 单会话只能给到约 20~34 天，
 *        且 count / message_seq / start_time 三个参数都无效，所以 15 天已接近可用上限。
 *   · **去重靠日志本身**：logs/*.jsonl 里已有的 message_id 一律跳过。
 *     所以"不需要反复读"——处理过的消息会被写进日志，下次自然不会再补。
 *   · 文字消息和文件消息一视同仁：都按 message_id 去重，
 *     所以已经归档过的文件不会重复下载。
 *   · 补回来的消息走**和实时完全一样的出口**（归档/日志/候选），结果一致。
 *
 * 只读 NapCat，不发送任何消息。
 */

const fs = require('node:fs')
const path = require('node:path')

const pad = (n) => String(n).padStart(2, '0')

function localDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 读取最近 N 天的日志，收集已处理过的 message_id。
 *
 * 判重**只认 message_id**（全局唯一）。
 * 曾经还按「学院+文件名」做二次去重，结果误杀：
 * 各学院发的同名模板内容各不相同，却当成同一个文件被丢弃。
 */
function collectSeen(logRoot, days) {
  const ids = new Set()
  const since = Date.now() - days * 86400 * 1000

  if (!fs.existsSync(logRoot)) return { ids }

  const files = fs.readdirSync(logRoot).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
  for (const f of files) {
    // 文件名日期早于窗口的直接跳过，避免越读越慢
    const d = f.slice(0, 10)
    if (Date.parse(`${d}T23:59:59`) < since) continue

    let text
    try {
      text = fs.readFileSync(path.join(logRoot, f), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      try {
        const r = JSON.parse(s)
        if (r.message_id) ids.add(Number(r.message_id))
      } catch { /* 跳过坏行 */ }
    }
  }
  return { ids }
}

/** 把历史接口返回的一条消息，转成与实时事件同构的对象 */
function toEvent(m) {
  const isGroup = m.message_type === 'group'
  return {
    post_type: 'message',
    message_type: isGroup ? 'group' : 'private',
    sub_type: isGroup ? 'normal' : 'friend',
    message_id: Number(m.message_id || m.message_seq || 0),
    user_id: Number(m.user_id || m.sender?.user_id || 0),
    group_id: isGroup ? Number(m.group_id) : undefined,
    self_id: m.self_id,
    time: Number(m.time || 0),
    sender: m.sender || {},
    message: Array.isArray(m.message) ? m.message : [],
    raw_message: m.raw_message || '',
    _backfilled: true,
  }
}

/**
 * 是否是「收到的」消息。
 *
 * 必须把「自己发出去的」排掉，否则回补会把我方发出的文件当成收到的
 * 重新归档（实测出现过：发出去的 PPD 通知 PDF 被归档到诡异目录），
 * 而且会形成自我循环。
 *
 * ⚠️ NapCat 的 get_friend_msg_history 在不同版本下字段不一致，实测：
 *   · 我方发出：message_sent_type="self"，user_id = 自己
 *   · 对方发来：message_sent_type=undefined（**没有这个字段**），
 *               self_id = 自己，user_id = 对方，且常常**没有 sender 字段**
 *   所以判定要兼顾「字段缺失」的情况，不能只依赖 sender。
 */
function isIncoming(m) {
  // 明确标记为我方发出的
  if (m.message_sent_type === 'self') return false
  if (m.post_type === 'message_sent') return false

  const self = String(m.self_id || '')
  const uid = String(m.user_id ?? m.sender?.user_id ?? '')

  // 没有发送者信息 → 宁可不补，也不要错补
  if (!uid) return false

  // user_id 指向自己 = 我方发出
  if (self && uid === self) return false

  // 剩下的都是「别人发来的」。注意这里**不能**再要求 sender 存在：
  // NapCat 该接口常常不返回 sender，加了会让所有对方消息被误判成自己发的。
  return true
}

/**
 * 扫描可回补的消息。
 * @returns {Promise<{messages:Array, stats:object}>}
 */
async function collectBackfill({ settings, whitelist, contacts, napcat, logger, days, maxPerChat }) {
  const log = logger || (() => {})
  const win = Number(days || settings.backfillDays || 3)
  const cap = Number(maxPerChat || settings.backfillMaxPerChat || 200)
  const sinceMs = Date.now() - win * 86400 * 1000

  const { ids: seenIds } = collectSeen(settings.logRoot, win)
  log('info', `回补窗口 ${win} 天，已有日志 message_id ${seenIds.size} 个`)

  // ⚠️ 关键：**不能只扫「最近联系人」**。
  // get_recent_contact 只返回最近有过往来的会话（实测 46 个，覆盖不到半数联系人），
  // 名单里没出现在其中的联系人，其文件**永远不会被回补扫到**。
  // 所以私聊一律**遍历白名单**；群聊才需要借助最近联系人（没有"群白名单历史"接口）。
  const privates = new Set(whitelist.userList)
  const groups = new Set()

  try {
    const recent = (await napcat.call('get_recent_contact', { count: 100 })) || []
    for (const c of recent) {
      const m = c.lastestMsg || c.lastestmsg || c
      if (!m) continue
      if (m.message_type === 'group') {
        const gid = Number(m.group_id)
        if (whitelist.hasGroup(gid)) groups.add(gid)
      } else {
        const qq = Number(m.user_id)
        if (whitelist.hasUser(qq)) privates.add(qq)
      }
    }
  } catch (err) {
    // 最近联系人取不到不影响私聊回补（私聊本来就走白名单遍历）
    log('warn', `get_recent_contact 失败，群聊回补跳过: ${err.message}`)
  }
  log('info', `待查会话：私聊 ${privates.size} 个（遍历白名单）/ 群 ${groups.size} 个`)

  const out = []
  let scanned = 0
  let skippedSeen = 0
  let skippedOld = 0
  let skippedNotWhitelisted = 0

  async function pull(kind, id) {
    const action = kind === 'private' ? 'get_friend_msg_history' : 'get_group_msg_history'
    const params = kind === 'private' ? { user_id: id, count: cap } : { group_id: id, count: cap }
    let data
    try {
      data = await napcat.call(action, params)
    } catch (err) {
      log('warn', `${action}(${id}) 失败: ${err.message}`)
      return
    }
    const msgs = data?.messages || []
    for (const m of msgs) {
      scanned++
      if (!isIncoming(m)) continue
      // 必须和实时监听用**同一条白名单规则**：
      //   私聊要求发送者在 user 白名单；
      //   群聊只看群是否在监听名单，不再要求发送者是好友/白名单用户。
      // 否则群里的非好友发言会被 processMessage 拒掉、写不进日志，
      // 下次回补又被当成新消息，陷入无限重复。
      if (kind === 'private') {
        const senderQq = Number(m.user_id || m.sender?.user_id || 0)
        if (!whitelist.hasUser(senderQq)) { skippedNotWhitelisted++; continue }
      }
      const ts = Number(m.time || 0) * 1000
      if (ts < sinceMs) { skippedOld++; continue }
      const mid = Number(m.message_id || 0)
      if (mid && seenIds.has(mid)) { skippedSeen++; continue }
      // ⚠️ 不要再做「学院+文件名」这种去重！
      // 实测踩坑：同一个模板文件（如「2026级各学院新生普测用户导入模版.xlsx」）
      // 各学院都会各自发一份，文件名相同但**内容完全不同**。
      // 用它去重会把后来学院的文件整条丢弃，导致大量漏归档。
      // 判重一律只认 message_id（上面那行），它是唯一的。
      out.push(toEvent(m))
    }
  }

  for (const qq of privates) await pull('private', qq)
  for (const gid of groups) await pull('group', gid)

  out.sort((a, b) => a.time - b.time)
  return {
    messages: out,
    stats: {
      windowDays: win,
      scanned,
      added: out.length,
      skippedSeen,
      skippedOld,
      skippedNotWhitelisted,
      privates: privates.size,
      groups: groups.size,
    },
  }
}

module.exports = { collectBackfill, collectSeen, toEvent, isIncoming }
