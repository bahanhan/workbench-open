'use strict'
/**
 * routine-period.js — 例程运行周期：日期范围 + 校历周次
 *
 * 口径：
 *   · 例程主文件夹 = 长期任务文件夹（routine_schedules.output_root）
 *   · 每次运行在它下面建一个周期子文件夹；文件归到周期子文件夹，不再另建「任务归档」
 *   · 按周：周一到周五为一周期，例程在周一运行时就是「11.30-12.4」
 *   · 周次：每个学期手工设第 1 周周一（params_json.semester_start），系统顺推
 */

const DAY = 24 * 60 * 60 * 1000

function pad(n) { return String(n).padStart(2, '0') }
function parseDate(s) {
  const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Number.isNaN(d.getTime()) ? null : d
}
function dateStr(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }
function addDays(s, n) {
  const d = parseDate(s)
  if (!d) return s
  d.setDate(d.getDate() + n)
  return dateStr(d)
}
/** 周一对齐：周日算上一周的周一，避免跨周把周末算到下一周 */
function mondayOf(s) {
  const d = parseDate(s)
  if (!d) return s
  const day = d.getDay() || 7 // 周日=7
  d.setDate(d.getDate() - (day - 1))
  return dateStr(d)
}
function shortDate(s) {
  const d = parseDate(s)
  if (!d) return String(s || '')
  return `${d.getMonth() + 1}.${d.getDate()}`
}
function yyDate(s) {
  const d = parseDate(s)
  if (!d) return String(s || '')
  return `${String(d.getFullYear()).slice(-2)}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`
}
function daysBetween(a, b) {
  const da = parseDate(a), db = parseDate(b)
  if (!da || !db) return NaN
  return Math.floor((db.getTime() - da.getTime()) / DAY)
}
/** 第几周：第 1 周周一 = 起点所在周的周一；返回 0 表示早于学期 */
function weekNo(date, semesterStart) {
  const start = mondayOf(semesterStart || '')
  if (!parseDate(start)) return 0
  const monday = mondayOf(date)
  const n = Math.floor(daysBetween(start, monday) / 7) + 1
  return Number.isFinite(n) && n > 0 ? n : 0
}
function weekRange(date, semesterStart) {
  const monday = mondayOf(date)
  return {
    start: monday,
    end: addDays(monday, 4), // 周五
    week_no: weekNo(monday, semesterStart)
  }
}
/** 手动例程没有自动节拍时，用 routine_kind 决定周期命名（weekly → 周周期） */
function periodKind(schedule, routineKind) {
  const freq = String(schedule && schedule.freq || '').toLowerCase()
  const params = paramsOf(schedule)
  if (freq === 'manual') return String(params.period_kind || routineKind || 'manual').toLowerCase()
  return freq || 'daily'
}
function paramsOf(schedule) {
  try { return JSON.parse(String(schedule && schedule.params_json || '{}')) || {} } catch { return {} }
}
function labelFor(kind, runDate, semesterStart) {
  const d = String(runDate || '')
  if (kind === 'weekly') {
    const w = weekRange(d, semesterStart)
    const range = `${yyDate(w.start)}-${shortDate(w.end)}`
    return w.week_no ? `${range}（第${w.week_no}周）` : range
  }
  if (kind === 'monthly') {
    const m = parseDate(d)
    return m ? `${String(m.getFullYear()).slice(-2)}.${pad(m.getMonth() + 1)}` : d
  }
  if (kind === 'semester' || kind === 'year') {
    return d
  }
  return d
}
function folderName(kind, runDate, semesterStart) {
  return labelFor(kind, runDate, semesterStart)
}

module.exports = {
  DAY, parseDate, dateStr, addDays, mondayOf, weekNo, weekRange, periodKind,
  paramsOf, labelFor, folderName
}
