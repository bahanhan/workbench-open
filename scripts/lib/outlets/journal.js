'use strict'
/**
 * 出口 2：日志记录
 * 所有白名单内消息写一行 JSON 到 <logRoot>/YYYY-MM-DD.jsonl。
 */

const fs = require('node:fs')
const path = require('node:path')

const pad = (n) => String(n).padStart(2, '0')

/** 本地日期 YYYY-MM-DD（与 event.js 的 localDate 保持一致）。 */
function localDate(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 补归档成功后**回填日志**：把那条记录的 `file_path` / `file_size` 补上、
 * 删掉 `archive_error`。
 *
 * 为什么必须做：日志是"这条消息有没有落盘"的记账依据。
 * 不回填的话，日志会一直挂着 archive_error，`archive-recover.js`
 * 下次再跑就会**重复补同一批文件**（产生一堆 `已填_20260922_xxxx.xlsx`）。
 *
 * ⚠️ 全同步读写：Node 单线程下这一整段不会被**本进程**的 append 打断，
 *    因此对本进程等价于原子操作。
 *
 * @returns {boolean} 是否真的改到了
 */
function patchArchiveResult({ logRoot, messageId, date, filePath, fileSize = null }) {
  if (!messageId) return false
  const day = date instanceof Date ? localDate(date) : String(date || '').slice(0, 10)
  if (!day) return false
  const file = path.join(logRoot, `${day}.jsonl`)
  if (!fs.existsSync(file)) return false

  const lines = fs.readFileSync(file, 'utf8').split('\n')
  let hit = false
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim()
    if (!s) continue
    let r
    try {
      r = JSON.parse(s)
    } catch {
      continue
    }
    if (String(r.message_id) !== String(messageId)) continue
    r.file_path = filePath
    if (fileSize !== null && fileSize !== undefined) r.file_size = fileSize
    delete r.archive_error
    delete r.preview_only
    delete r.archive_note
    r.archive_recovered = true
    lines[i] = JSON.stringify(r)
    hit = true
    break
  }
  if (!hit) return false

  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, lines.join('\n'), 'utf8')
  fs.renameSync(tmp, file)
  return true
}

function createJournalOutlet(ctx) {
  const { settings, logger } = ctx

  /** 主类型：有媒体按第一个媒体，否则按文本。 */
  function primaryType(ev, archived) {
    const first = archived.find((a) => a.filePath) || ev.media[0]
    if (first) return first.type
    return 'text'
  }

  return {
    name: 'journal',

    async handle(ev, archived = []) {
      const okFiles = archived.filter((a) => a.filePath)
      const primary = okFiles[0] || null
      const firstMedia = primary || ev.media[0] || null

      const record = {
        time: ev.timeIso,
        sender_qq: Number(ev.senderQq),
        sender_name: ev.senderName,
        college: ev.college,
        chat_type: ev.chatType,
        group_id: ev.groupId,
        group_name: ev.groupName,
        msg_type: primaryType(ev, archived),
        text_content: ev.text,
        file_name: firstMedia ? firstMedia.fileName || null : null,
        file_path: primary ? primary.filePath : null,
        file_size: primary ? (primary.fileSize ?? firstMedia?.size ?? null) : null,
        message_id: ev.messageId,
      }

      if (primary?.preview) {
        record.preview_only = true
        record.archive_note = '当前为 Thumb 预览占位，Ori 出现后自动替换'
      }

      // 同一条消息含多个媒体时补充 files 数组（对原有字段向后兼容）
      if (archived.length > 1) {
        record.files = archived.map((a) => ({
          type: a.type,
          file_name: a.fileName || null,
          file_path: a.filePath || null,
          file_size: a.fileSize ?? a.size ?? null,
          error: a.error || null,
        }))
      } else if (archived.length === 1 && archived[0].error) {
        record.archive_error = archived[0].error
      }

      // 回补进来的消息打标记，便于和实时记录区分
      if (ev.raw && ev.raw._backfilled) record.backfilled = true

      const dir = settings.logRoot
      const file = path.join(dir, `${ev.date}.jsonl`)
      try {
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
      } catch (err) {
        logger('error', `写日志失败 ${file}: ${err.message}`)
      }
      return record
    },
  }
}

module.exports = { createJournalOutlet, patchArchiveResult, localDate }
