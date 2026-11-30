#!/usr/bin/env node
'use strict'
/**
 * due-date.js — 模糊截止日期解析（配置驱动、纯函数、不写盘）
 *
 * 支持的常见说法（全部走这里，不靠记忆）：
 *   一周后 / 3天内 / 月底 / 下周三 / 本周五 / 尽快
 *   11月9日12:00前 / 2026-11-09 17:00 / 11-17 下午 / 2026年11月25日下午2:30至4:30
 *     → { due_at: 推算出的具体时间（供排序/日历）, due_text: 原话, due_precision, label }
 *
 * 规则策略（M5c 修订）：
 *   1) 先按「整串就是日期」解析（保持历史行为，最不容易误判）；
 *   2) 再在整句话里**找日期**（通知原文经常是「时间：11月25日下午2点半，地点…」）；
 *   3) 时间部分识别 上午/下午/中午/晚上 + 2:30 / 2点半 / 14:30，缺省 18:00；
 *   4) 仍然识别不出时**不猜**：due_at 留空、原话保留、precision=none，界面提示人工确认。
 * 规则全是数据，新增一种说法＝加一行（config/due-rules.json），不改解析主干。
 */

const fs = require('node:fs')
const path = require('node:path')

function loadRules(app, override) {
  if (override) return override
  return JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'workbench', 'config', 'due-rules.json'), 'utf8'))
}
function loadCalendars(app) {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.projectRoot, 'workbench', 'config', 'calendars.json'), 'utf8'))
  } catch { return {} }
}

const pad = n => String(n).padStart(2, '0')
function fmt(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
function cnNum(s, map) {
  if (/^\d+$/.test(s)) return Number(s)
  if (map[s] !== undefined) return map[s]
  const m = String(s).match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/)
  if (m) return (m[1] ? map[m[1]] : 1) * 10 + (m[2] ? map[m[2]] : 0)
  return NaN
}
function add(base, amount, unit) {
  const d = new Date(base.getTime())
  if (unit === 'day') d.setDate(d.getDate() + amount)
  else if (unit === 'week') d.setDate(d.getDate() + amount * 7)
  else if (unit === 'month') d.setMonth(d.getMonth() + amount)
  return d
}
function atTime(d, timeStr) {
  const v = parseTimeValue(timeStr)
  const x = new Date(d.getTime())
  x.setHours(v.hour, v.minute, 0, 0)
  return x
}
function calendarDate(cal, keys) {
  const candidates = [
    ...keys.map(k => cal[k]),
    ...keys.map(k => cal.current_term && cal.current_term[k]),
    ...keys.map(k => cal.current && cal.current[k]),
    ...(Array.isArray(cal.terms) && cal.terms.length ? keys.map(k => cal.terms[cal.terms.length - 1][k]) : []),
    ...(Array.isArray(cal.semesters) && cal.semesters.length
      ? keys.flatMap(k => cal.semesters.map(s => s[k]))
      : [])
  ]
  for (const v of candidates) {
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10)
  }
  return ''
}

// ---------------------------------------------------------------------------
// M5c：全角归一 + 时间（上午/下午/几点半）+ 日期（年月日 / 月日 / 11-17）
// ---------------------------------------------------------------------------

/** 全角数字、全角冒号、中文破折号统一成半角，解析前只做这一层，不改原话 */
function normalize(s) {
  return String(s == null ? '' : s)
    .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/：/g, ':')
    .replace(/[－–—]/g, '-')
    .replace(/\u00a0/g, ' ')
}
function parseTimeValue(timeStr) {
  const parts = String(timeStr || '18:00').split(':')
  return { hour: Number(parts[0]) || 18, minute: Number(parts[1]) || 0 }
}

const PERIOD_RE = /(上午|早上|清晨|凌晨|中午|下午|傍晚|晚上|夜里|晚)/

/** 时段换算：下午2:30 → 14:30；中午12:00 保持 12:00；晚上7点 → 19:00 */
function shiftByPeriod(hour, period) {
  if (!period) return hour
  if (/下午|傍晚|晚上|夜里|晚/.test(period)) return hour < 12 ? hour + 12 : hour
  if (period === '中午') return hour < 12 ? hour + 12 : hour
  if (/上午|早上|清晨|凌晨/.test(period)) return hour === 12 ? 0 : hour
  return hour
}

/** 只说了时段、没说钟点时的默认时刻（比一律 18:00 更贴近真实） */
function periodDefault(period) {
  if (/凌晨/.test(period)) return { hour: 6, minute: 0 }
  if (/上午|早上|清晨/.test(period)) return { hour: 9, minute: 0 }
  if (period === '中午') return { hour: 12, minute: 0 }
  if (/下午/.test(period)) return { hour: 15, minute: 0 }
  if (/傍晚/.test(period)) return { hour: 18, minute: 0 }
  if (/晚上|夜里|晚/.test(period)) return { hour: 20, minute: 0 }
  return { hour: 18, minute: 0 }
}

/**
 * 从一段文字里取出时间。取不到具体钟点时：
 *   · 有「上午/下午/中午/晚上」→ 用该时段的默认时刻
 *   · 什么都没有 → 默认时间
 */
function extractTime(text, rules) {
  const s = normalize(text)
  const def = parseTimeValue(rules.defaultTime)
  const periodM = s.match(PERIOD_RE)
  const period = periodM ? periodM[1] : ''
  let hour = null
  let minute = 0
  let m = s.match(/(\d{1,2})\s*:\s*(\d{1,2})/)
  if (m) { hour = Number(m[1]); minute = Number(m[2]) }
  else {
    m = s.match(/(\d{1,2})\s*点\s*(半|(\d{1,2})\s*分?)?/)
    if (m) { hour = Number(m[1]); minute = m[2] === '半' ? 30 : (m[3] ? Number(m[3]) : 0) }
  }
  if (hour === null) {
    if (!period) return { hour: def.hour, minute: def.minute, explicit: false, period: '' }
    const pd = periodDefault(period)
    return { hour: pd.hour, minute: pd.minute, explicit: true, period }
  }
  return { hour: shiftByPeriod(hour, period), minute, explicit: true, period }
}

/** 月份/日号合法 & 不越界 */
function validMD(mo, da) {
  return mo >= 1 && mo <= 12 && da >= 1 && da <= 31
}
/** 无年份时按锚点推断年份：早于锚点 60 天以上视为明年（跨年通知） */
function guessYear(anchor, mo, da) {
  const d = new Date(anchor.getFullYear(), mo - 1, da)
  if (d.getTime() < anchor.getTime() - 60 * 86400000) return anchor.getFullYear() + 1
  return anchor.getFullYear()
}
function buildDate(y, mo, da, time, rules) {
  const h = time ? time.hour : parseTimeValue(rules.defaultTime).hour
  const mi = time ? time.minute : parseTimeValue(rules.defaultTime).minute
  return new Date(y, mo - 1, da, h, mi, 0)
}

const RE_YMD_FULL = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/
const RE_YMD_DASH = /\d{4}[-/.](\d{1,2})[-/.](\d{1,2})(?![0-9])/
const RE_YMD_CN = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/

/** 整串就是日期（保持 M1b 历史行为） */
function parseAbsolute(text, anchor, rules) {
  const s = normalize(text)
  let m = s.match(RE_YMD_FULL)
  if (m) {
    const time = extractTime(s.slice(m[0].length), rules)
    if (m[4]) { time.hour = Number(m[4]); time.minute = Number(m[5]); time.explicit = true }
    if (!validMD(Number(m[2]), Number(m[3]))) return null
    return { due_at: fmt(buildDate(Number(m[1]), Number(m[2]), Number(m[3]), time, rules)),
      precision: 'exact', label: '精确日期' }
  }
  const ymdcn = parseYmdCn(s, anchor, rules, 'end')
  if (ymdcn) return ymdcn
  const md = parseMdShort(s, anchor, rules)
  if (md) return md
  return null
}

/** 中文年月日：可带年份（2026年11月25日），也可只写 11月25日 11月25号 */
function parseYmdCn(s, anchor, rules, mode) {
  const m = s.match(RE_YMD_CN)
  if (!m) return null
  const mo = Number(m[2]), da = Number(m[3])
  if (!validMD(mo, da)) return null
  const y = m[1] ? Number(m[1]) : guessYear(anchor, mo, da)
  const time = extractTime(s.slice(m.index + m[0].length), rules)
  return { due_at: fmt(buildDate(y, mo, da, time, rules)),
    precision: 'exact',
    label: m[1] ? '精确日期（年月日）' : '精确日期（年份按当前年推算）' }
}

/** 短日期：11-17 / 11/17 / 11.17（可跟「下午2点」）；逐个候选试，前面紧跟数字的不算 */
function parseMdShort(s, anchor, rules) {
  const re = /(\d{1,2})[-/.](\d{1,2})(?![0-9])/g
  let m
  while ((m = re.exec(s))) {
    const start = m.index
    // 「2026-11-17」里的「26-11」不算月-日；只有前后不是数字的才是独立短日期
    if (start > 0 && /\d/.test(s[start - 1])) continue
    const mo = Number(m[1]), da = Number(m[2])
    if (!validMD(mo, da)) continue
    const after = s.slice(start + m[0].length)
    // 排除纯小数/序号误判：「3.5 倍」「1.5 分」这类后面紧跟单位的不是日期
    if (/^\s*(?:倍|分|秒|%|％|km|KG|GB|MB|个|人|元)/.test(after)) continue
    const y = guessYear(anchor, mo, da)
    const time = extractTime(after, rules)
    return { due_at: fmt(buildDate(y, mo, da, time, rules)), precision: 'exact',
      label: '精确日期（月-日）' }
  }
  return null
}

/**
 * 在整句话里找日期（通知原文、备注里带日期时用）。
 * 只在「整串解析」和「模糊说法」都没命中时兜底调用，避免把备注里的无关数字当截止。
 */
function parseEmbedded(text, anchor, rules) {
  const s = normalize(text)
  const ymd = s.match(RE_YMD_DASH)
  if (ymd) {
    const mo = Number(ymd[1]), da = Number(ymd[2])
    if (validMD(mo, da)) {
      const y = Number(s.slice(ymd.index, ymd.index + 4))
      const time = extractTime(s.slice(ymd.index + ymd[0].length), rules)
      return { due_at: fmt(buildDate(y, mo, da, time, rules)), precision: 'exact',
        label: '精确日期（文中提取）' }
    }
  }
  const cn = parseYmdCn(s, anchor, rules, 'any')
  if (cn) return { ...cn, label: cn.label.replace('精确日期', '精确日期（文中提取）') }
  const short = parseMdShort(s, anchor, rules)
  if (short) return { ...short, label: '精确日期（文中提取的月-日）' }
  return null
}

const WEEKDAY = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0,
  '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 0 }

function parseRelative(text, anchor, rules, calendars) {
  for (const r of rules.relative || []) {
    if (!(r.patterns || []).includes(text)) continue
    let d = null
    let precision = r.precision || 'approx'
    let label = `模糊→${r.id}`
    if (r.mode === 'month_end') {
      d = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0)
      d = atTime(d, rules.defaultTime)
    } else if (r.mode === 'calendar:term_end') {
      const s = calendarDate(calendars, ['term_end', 'termEnd', 'end'])
      if (s) d = new Date(`${s}T18:00:00`)
      else precision = 'calendar'
    } else if (r.mode === 'calendar:year_end') {
      const s = calendarDate(calendars, ['year_end', 'yearEnd', 'end'])
      if (s) d = new Date(`${s}T18:00:00`)
      else precision = 'calendar'
    } else if (r.amount !== undefined) {
      d = atTime(add(anchor, r.amount, r.unit), rules.defaultTime)
    } else {
      d = new Date(anchor.getTime())
      d = atTime(d, rules.defaultTime)
    }
    return {
      due_at: d ? fmt(d) : '', precision, resolved: !!d,
      label: d ? label : `${r.id}（校历未配置，请手填具体日期）`
    }
  }
  for (const r of rules.numberUnits || []) {
    const m = normalize(text).match(new RegExp(r.pattern))
    if (!m) continue
    if (r.mode === 'weekday') {
      // 语法：可选「本/下」+ 周/星期 + 周几。不写前缀＝下一个周几（今天就是该天则顺延 7 天）
      const prefix = m[1] || ''
      const target = WEEKDAY[m[3]]
      if (target === undefined) continue
      let delta = (target - anchor.getDay() + 7) % 7
      if (!prefix && delta === 0) delta = 7
      if (prefix === '下') delta += 7
      const d = atTime(add(anchor, delta, 'day'), rules.defaultTime)
      return { due_at: fmt(d), precision: r.precision || 'approx', resolved: true,
        label: `周几→${m[0]}` }
    }
    const n = cnNum(m[1], rules.cnNumbers || {})
    if (!Number.isFinite(n)) continue
    const d = atTime(add(anchor, n, r.unit), rules.defaultTime)
    return { due_at: fmt(d), precision: r.precision || 'approx', resolved: true, label: `${m[0]}` }
  }
  return null
}

/** 主入口。opts: { app, rules, calendars, anchor(Date|ISO), text } */
function parseDue(text, opts = {}) {
  const rules = loadRules(opts.app, opts.rules)
  const calendars = opts.calendars || (opts.app ? loadCalendars(opts.app) : {})
  const anchor = opts.anchor ? new Date(opts.anchor) : new Date()
  if (Number.isNaN(anchor.getTime())) throw new Error('anchor 不是有效日期')
  const original = String(text == null ? '' : text).trim()
  if (!original) return { ok: false, due_at: '', due_text: '', due_precision: 'none', resolved: false, label: '未填' }

  const abs = parseAbsolute(original, anchor, rules)
  if (abs) return { ok: true, due_at: abs.due_at, due_text: original, due_precision: abs.precision, resolved: true, label: abs.label }

  const rel = parseRelative(original, anchor, rules, calendars)
  if (rel) return {
    ok: true, due_at: rel.due_at, due_text: original, due_precision: rel.precision,
    resolved: rel.resolved, label: rel.label
  }

  // 通知原文里夹着日期（「时间为2026年11月25日下午2点半至4点半，会场…」）——兜底在文中找
  if (rules.embedded !== false) {
    const emb = parseEmbedded(original, anchor, rules)
    if (emb) return {
      ok: true, due_at: emb.due_at, due_text: original,
      due_precision: emb.precision, resolved: true, label: emb.label
    }
  }

  return { ok: true, due_at: '', due_text: original, due_precision: 'none', resolved: false,
    label: '未识别，保留原文待人工确认' }
}

/** 给一批字符串批量解析（报送口 deadline、导入待办等复用） */
function parseMany(list, opts = {}) {
  return (list || []).map(s => parseDue(typeof s === 'string' ? s : (s && s.text), opts))
}

module.exports = { parseDue, parseMany, loadRules, fmt, extractTime, normalize }
