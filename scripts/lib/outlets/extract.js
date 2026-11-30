'use strict'
/**
 * 出口 3：任务提取
 * 仅处理文本消息；命中关键词后写一行到 <taskRoot>/YYYY-MM-DD.jsonl。
 */

const fs = require('node:fs')
const path = require('node:path')

function createExtractOutlet(ctx) {
  const { settings, logger } = ctx
  const keywords = (settings.taskKeywords || []).filter(Boolean)

  return {
    name: 'extract',

    async handle(ev) {
      if (!ev.text) return null
      if (!keywords.length) return null

      const hit = keywords.filter((k) => ev.text.includes(k))
      if (!hit.length) return null

      const record = {
        time: ev.timeIso,
        // 时间戳统一用「消息发生时刻」（毫秒），供提醒服务排序与定时
        timeMs: ev.time.getTime(),
        date: ev.date,
        sender_qq: Number(ev.senderQq),
        sender_name: ev.senderName,
        college: ev.college,
        chat_type: ev.chatType,
        group_id: ev.groupId,
        text: ev.text,
        keywords: hit,
        status: 'pending',
      }

      const dir = settings.taskRoot
      const file = path.join(dir, `${ev.date}.jsonl`)
      try {
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
      } catch (err) {
        logger('error', `写任务失败 ${file}: ${err.message}`)
        return null
      }
      logger('info', `提取任务 [${hit.join(',')}] ← ${ev.senderName}`)
      return record
    },
  }
}

module.exports = { createExtractOutlet }
