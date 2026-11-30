'use strict'
/**
 * 事件规范化：把原始 OneBot v11 事件整理成统一结构，供各出口消费。
 * 出口模块因此不需要了解 OneBot 细节。
 */

const path = require('node:path')

const pad = (n, w = 2) => String(n).padStart(w, '0')

/** 本地时间 ISO 串（带时区偏移），如 2026-09-13T09:15:32+08:00 */
function toLocalIso(date) {
  const off = -date.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const a = Math.abs(off)
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`
  )
}

/** 本地日期 YYYY-MM-DD，用于按天分文件 */
function localDate(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const MEDIA_TYPES = new Set(['image', 'file', 'video', 'record'])

/** 从消息段里抽出媒体信息（含 file_id，供后续换直链）。 */
function extractMedia(segments) {
  const out = []
  for (const seg of segments || []) {
    if (!seg || !MEDIA_TYPES.has(seg.type)) continue
    const d = seg.data || {}
    const rawName = d.file || d.name || d.file_name || ''
    out.push({
      type: seg.type,
      fileName: rawName ? path.basename(String(rawName)) : '',
      fileId: d.file_id || d.file || '',
      url: d.url || d.file_url || '',
      size: Number(d.file_size || d.size || 0) || 0,
      md5: String(d.md5 || d.file_md5 || '').toLowerCase(),
      fileUuid: String(d.file_uuid || ''),
      width: Number(d.width || 0) || 0,
      height: Number(d.height || 0) || 0,
      raw: d,
    })
  }
  return out
}

/** 拼接所有文本段。 */
function extractText(segments) {
  const parts = []
  for (const seg of segments || []) {
    if (!seg) continue
    if (seg.type === 'text') parts.push(String(seg.data?.text ?? ''))
    else if (seg.type === 'at') parts.push(`@${seg.data?.qq ?? ''}`)
    else if (seg.type === 'face') parts.push(`[表情${seg.data?.id ?? ''}]`)
  }
  const s = parts.join('').trim()
  return s || null
}

/**
 * @param {object} raw OneBot 原始事件
 * @param {object} ctx { contacts, napcat, settings, logger }
 * @returns {Promise<object|null>} 规范化事件；非消息事件返回 null
 */
async function normalizeEvent(raw, ctx) {
  if (!raw || raw.post_type !== 'message') return null
  if (raw.message_type !== 'private' && raw.message_type !== 'group') return null

  const segments = Array.isArray(raw.message) ? raw.message : []
  const epoch = Number(raw.time || 0)
  const date = epoch ? new Date(epoch * 1000) : new Date()

  const senderQq = String(raw.user_id ?? '')
  const chatType = raw.message_type
  const groupId = chatType === 'group' ? Number(raw.group_id) : null

  const hit = ctx.contacts.lookup(senderQq)
  const nickname = raw.sender?.card || raw.sender?.nickname || ''
  const college = hit?.college || ctx.settings.unmatchedDir
  const senderName = hit?.name || nickname || '未知'

  let groupName = null
  if (groupId !== null) {
    if (typeof ctx.getGroupName === 'function') groupName = await ctx.getGroupName(groupId)
    else if (ctx.napcat) groupName = await ctx.napcat.getGroupName(groupId)
  }

  const rawMessageId = String(raw.message_id ?? raw.messageId ?? '')
  const numericId = Number(rawMessageId || 0)
  const safeMessageId = rawMessageId && !Number.isSafeInteger(numericId) ? rawMessageId : numericId

  return {
    raw,
    time: date,
    timeIso: toLocalIso(date),
    date: localDate(date),
    senderQq,
    senderName,
    college,
    matched: Boolean(hit),
    chatType,
    groupId,
    groupName,
    messageId: safeMessageId,
    segments,
    text: extractText(segments),
    media: extractMedia(segments),
    selfId: String(raw.self_id ?? ''),
  }
}

module.exports = { normalizeEvent, toLocalIso, localDate, extractMedia, extractText }
