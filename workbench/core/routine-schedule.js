'use strict'
/**
 * routine-schedule.js — 例程时间的纯函数（不碰 DB、不碰文件）
 *
 * 约定：时间一律按本机时区解释（工作台只服务 Asia/Shanghai），
 * DB 里的 next_run_at / last_run_at 存 ISO 字符串，界面按本地时间显示。
 */

const pad = n => String(n).padStart(2, '0')
function localDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
function parseDate(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}
function addDays(dateStr, n) {
  const d = parseDate(dateStr)
  if (!d) return ''
  d.setDate(d.getDate() + Number(n || 0))
  return localDate(d)
}
function parseTime(s) {
  const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return ''
  const h = Number(m[1]), mi = Number(m[2])
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return ''
  return `${pad(h)}:${pad(mi)}`
}
function normalizeTimes(v) {
  let arr = v
  if (typeof v === 'string') {
    try { arr = JSON.parse(v) } catch { arr = String(v).split(/[,，\s]+/) }
  }
  if (!Array.isArray(arr)) arr = []
  return [...new Set(arr.map(parseTime).filter(Boolean))].sort()
}
function normalizeDays(v) {
  let arr = v
  if (typeof v === 'string') {
    try { arr = JSON.parse(v) } catch { arr = [] }
  }
  if (!Array.isArray(arr) || !arr.length) arr = [1, 2, 3, 4, 5, 6, 0]
  return [...new Set(arr.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))]
}
const FREQS = ['daily', 'weekly', 'monthly', 'manual']
function normalizeFreq(v) {
  const s = String(v || 'daily').trim().toLowerCase()
  return FREQS.includes(s) ? s : 'daily'
}
function normalizeMonthDay(v) {
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 && n <= 31 ? n : 1
}
function isSchedulable(schedule) {
  return normalizeFreq(schedule && schedule.freq) !== 'manual'
}
function atTime(dateStr, time) {
  const d = parseDate(dateStr)
  if (!d) return null
  const [h, mi] = String(time).split(':').map(Number)
  d.setHours(h, mi, 0, 0)
  return d
}
/** 某天该跑的几个时刻；manual / 星期或每月日期不匹配返回 [] */
function slotsForDate(schedule, dateStr) {
  const d = parseDate(dateStr)
  if (!d) return []
  const freq = normalizeFreq(schedule.freq)
  if (freq === 'manual') return []
  if (freq === 'monthly') {
    if (d.getDate() !== normalizeMonthDay(schedule.month_day)) return []
  } else {
    const days = normalizeDays(schedule.days_json)
    if (!days.includes(d.getDay())) return []
  }
  return normalizeTimes(schedule.times_json)
}
/** 从 now 起算下一次运行（不早于 now + 1 分钟）；manual 或没有合法时间返回 '' */
function nextRunAt(schedule, now = new Date()) {
  if (!isSchedulable(schedule)) return ''
  const times = normalizeTimes(schedule.times_json)
  if (!times.length) return ''
  const freq = normalizeFreq(schedule.freq)
  const days = normalizeDays(schedule.days_json)
  const monthDay = normalizeMonthDay(schedule.month_day)
  const base = new Date(now.getTime())
  // 按月最多要跨到下一次匹配，窗口放大到 400 天；其他频次 15 天足够。
  const span = freq === 'monthly' ? 400 : 15
  for (let i = 0; i < span; i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i)
    if (freq === 'monthly' ? d.getDate() !== monthDay : !days.includes(d.getDay())) continue
    for (const t of times) {
      const c = atTime(localDate(d), t)
      if (c && c.getTime() > now.getTime() + 30 * 1000) return c.toISOString()
    }
  }
  return ''
}
function slotForNow(schedule, now = new Date(), graceMin = 5) {
  const today = localDate(now)
  const slots = slotsForDate(schedule, today)
  for (const s of slots) {
    const t = atTime(today, s)
    if (t && now.getTime() >= t.getTime() && now.getTime() <= t.getTime() + graceMin * 60 * 1000) return s
  }
  return ''
}
/** 今天已经过、但可能错过的最后一个时刻（用于开机补跑/一天多时段兜底） */
function latestPassedSlot(schedule, now = new Date()) {
  const today = localDate(now)
  const slots = slotsForDate(schedule, today)
  let out = ''
  for (const s of slots) {
    const t = atTime(today, s)
    if (t && t.getTime() <= now.getTime()) out = s
  }
  return out
}
/** 过去日期的补跑日期：从 last_run_at 的日期（含）到今天，最多 catchupDays 天 */
function catchupDates(schedule, now = new Date()) {
  const today = localDate(now)
  const days = Math.max(0, Number(schedule.catchup_days === undefined ? 7 : schedule.catchup_days) || 0)
  if (!days) return []
  const last = String(schedule.last_run_at || '').slice(0, 10)
  // 系统时间被回拨（或验收脚本按固定日期重放）时，last_run_at 可能落在 today 之后；
  // 此时从 today 起算，否则补跑日期会直接为空，后面的时段永远不执行。
  const start = last && last <= today ? last : today
  const out = []
  let d = parseDate(start)
  if (!d) return []
  while (out.length < days + 1) {
    const ds = localDate(d)
    if (ds > today) break
    out.push(ds)
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)
  }
  return out
}
function isoLocal(now = new Date()) {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
}
function displayLocal(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

module.exports = {
  localDate, parseDate, addDays, parseTime, normalizeTimes, normalizeDays,
  normalizeFreq, normalizeMonthDay, isSchedulable,
  atTime, slotsForDate, nextRunAt, slotForNow, latestPassedSlot,
  catchupDates, isoLocal, displayLocal
}
