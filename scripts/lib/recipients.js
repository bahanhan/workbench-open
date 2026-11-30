'use strict'
/**
 * recipients.js — 从 contacts.xlsx 解析**该发给谁**
 *
 * 背景：同一个单位往往有多位联系人（如化工学院有冯老师、薛老师；
 * 研究生处有李/陆/孙/杨四位）。发通知时到底发给谁，需要可配置的规则。
 *
 * contacts.xlsx 的 `user` 表列：
 *   学院 | 负责人QQ | 负责人姓名 | 监听 | 发信顺序 | 管理条线
 *
 * 选人规则（按优先级从高到低）：
 *   ① 明确指定了 QQ                    → 就用这个人
 *   ② 指定了「管理条线」                → 该单位内条线命中的人里，发信顺序最小的
 *   ③ 什么都没指定                      → 该单位内发信顺序最小的（默认发信人）
 *
 * 「发信顺序」：数字，越小越优先；留空视为∞（排在所有人之后）。
 *             同序时保持表内出现顺序（稳定）。
 * 「管理条线」：自由文本，**关键字模糊匹配**（填「心理」能匹配「心理口」）；
 *             一人可负责多条线，用 ; ， 、/ 空格 分隔，任一命中即可。
 */

const fs = require('node:fs')
const path = require('node:path')
const { readSheetRows } = require('./xlsx-reader')

/** 表头别名：容忍用户表头写法略有差异 */
const HEAD_ALIASES = {
  unit: [/^学院$/, /^单位$/, /^部门$/, /学院|部门|单位/],
  qq: [/^负责人QQ$/i, /^QQ$/i, /qq/i],
  name: [/^负责人姓名$/, /^姓名$/, /姓名|名字/],
  watch: [/^监听$/, /监听/],
  order: [/^发信顺序$/, /^顺序$/, /^优先级$/, /发信顺序|顺序|优先级/],
  line: [/^管理条线$/, /^条线$/, /^业务条线$/, /管理条线|条线/],
}

function pickColIndex(header, aliases) {
  for (const re of aliases) {
    for (let i = 0; i < header.length; i++) {
      const h = String(header[i] || '').trim()
      if (h && re.test(h)) return i
    }
  }
  return -1
}

/** 归一化：去空白、全角转半角空格、小写 */
function norm(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
}

/** 监听列的真值判断（是/1/true/y/√ 都算） */
function isTruthy(v) {
  const s = norm(v).toLowerCase()
  if (!s) return false
  return ['是', '1', 'true', 'y', 'yes', '√', '✓', 'on'].includes(s)
}

/**
 * 读 contacts.xlsx 的 user 表 → 结构化联系人数组（保持表内顺序）
 * @param {string} file
 * @returns {{ok:boolean, contacts:Array, header:string[], reason?:string}}
 */
function loadContacts(file) {
  if (!fs.existsSync(file)) return { ok: false, contacts: [], header: [], reason: `文件不存在: ${file}` }
  let rows
  try {
    rows = readSheetRows(file, 'user')
  } catch (err) {
    return { ok: false, contacts: [], header: [], reason: `读 user 表失败: ${err.message}` }
  }
  if (!rows.length) return { ok: false, contacts: [], header: [], reason: 'user 表为空' }

  const header = rows[0].map((h) => String(h || ''))
  const ci = {
    unit: pickColIndex(header, HEAD_ALIASES.unit),
    qq: pickColIndex(header, HEAD_ALIASES.qq),
    name: pickColIndex(header, HEAD_ALIASES.name),
    watch: pickColIndex(header, HEAD_ALIASES.watch),
    order: pickColIndex(header, HEAD_ALIASES.order),
    line: pickColIndex(header, HEAD_ALIASES.line),
  }
  if (ci.unit === -1 || ci.qq === -1) {
    return { ok: false, contacts: [], header, reason: `表头缺少必要列（学院/负责人QQ）：${header.join(' | ')}` }
  }

  const contacts = []
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || []
    const unit = norm(r[ci.unit])
    const qqRaw = norm(r[ci.qq]).replace(/[^\d]/g, '')
    if (!unit || !qqRaw) continue
    const orderRaw = ci.order === -1 ? '' : norm(r[ci.order])
    const orderNum = orderRaw === '' ? null : Number(orderRaw)
    contacts.push({
      row: i + 1,                       // 表里的行号（1 基，方便用户定位）
      unit,
      qq: Number(qqRaw),
      name: ci.name === -1 ? '' : norm(r[ci.name]),
      watch: ci.watch === -1 ? true : isTruthy(r[ci.watch]),
      orderRaw,
      order: Number.isFinite(orderNum) && orderNum > 0 ? orderNum : null,
      line: ci.line === -1 ? '' : norm(r[ci.line]),
      _seq: i,                          // 表内顺序，用于稳定排序
    })
  }
  return { ok: true, contacts, header, colIndex: ci }
}

/** 一个联系人的「管理条线」拆成若干关键字 */
function lineTokens(contact) {
  return String(contact.line || '')
    .split(/[;；,，、/|\s]+/)
    .map((s) => norm(s).toLowerCase())
    .filter(Boolean)
}

/** 该联系人的条线是否命中查询（模糊：包含即可，双向） */
function lineMatches(contact, query) {
  const q = norm(query).toLowerCase()
  if (!q) return false
  const tokens = lineTokens(contact)
  if (!tokens.length) return false
  return tokens.some((t) => t.includes(q) || q.includes(t))
}

/** 排序：发信顺序小的优先；留空排最后；同序保持表内顺序 */
function byOrder(a, b) {
  const oa = a.order === null ? Number.POSITIVE_INFINITY : a.order
  const ob = b.order === null ? Number.POSITIVE_INFINITY : b.order
  if (oa !== ob) return oa - ob
  return a._seq - b._seq
}

/**
 * 选一个收件人。
 *
 * @param {Array} contacts loadContacts 的结果
 * @param {string} unit 单位名（可模糊：传入「化工」能匹配「化工与材料学院」）
 * @param {{qq?:number|string, line?:string, requireWatch?:boolean}} [opts]
 * @returns {{ok:boolean, to?:object, candidates:Array, reason:string, unit?:string}}
 */
function pickRecipient(contacts, unit, opts = {}) {
  const wantUnit = norm(unit)
  if (!wantUnit) return { ok: false, candidates: [], reason: '未指定单位' }

  // 单位：先精确，再唯一包含匹配
  let pool = contacts.filter((c) => c.unit === wantUnit)
  let matchedUnit = wantUnit
  if (!pool.length) {
    const fuzzy = contacts.filter((c) => c.unit.includes(wantUnit) || wantUnit.includes(c.unit))
    const units = [...new Set(fuzzy.map((c) => c.unit))]
    if (units.length === 1) {
      matchedUnit = units[0]
      pool = fuzzy
    } else if (units.length > 1) {
      return { ok: false, candidates: [], reason: `单位「${unit}」匹配到多个：${units.join('、')}`, unit: undefined }
    }
  }
  if (!pool.length) {
    const all = [...new Set(contacts.map((c) => c.unit))]
    return { ok: false, candidates: [], reason: `找不到单位「${unit}」。可用单位：${all.join('、')}` }
  }

  // 可选：只考虑「监听=是」的（默认不限制，因为发信对象不一定要监听）
  const eligible = opts.requireWatch ? pool.filter((c) => c.watch) : pool
  const usePool = eligible.length ? eligible : pool

  // ① 指定 QQ
  if (opts.qq !== undefined && opts.qq !== null && String(opts.qq).trim() !== '') {
    const wantQq = Number(String(opts.qq).replace(/[^\d]/g, ''))
    const hit = contacts.find((c) => c.qq === wantQq)
    if (!hit) return { ok: false, candidates: usePool, reason: `找不到 QQ ${wantQq}`, unit: matchedUnit }
    const inUnit = hit.unit === matchedUnit
    return {
      ok: true,
      to: hit,
      candidates: usePool,
      unit: matchedUnit,
      reason: inUnit
        ? `按指定 QQ 选中 ${hit.name || hit.qq}`
        : `按指定 QQ 选中 ${hit.name || hit.qq}（注意：他属于「${hit.unit}」，不是「${matchedUnit}」）`,
    }
  }

  // ② 指定管理条线
  if (opts.line !== undefined && opts.line !== null && String(opts.line).trim() !== '') {
    const hits = usePool.filter((c) => lineMatches(c, opts.line)).sort(byOrder)
    if (!hits.length) {
      const lines = [...new Set(usePool.map((c) => c.line).filter(Boolean))]
      return {
        ok: false,
        candidates: usePool,
        unit: matchedUnit,
        reason: lines.length
          ? `「${matchedUnit}」没有管「${opts.line}」这条线的人。已填条线：${lines.join('、')}`
          : `「${matchedUnit}」的联系人都没填「管理条线」列，无法按条线选人`,
      }
    }
    return {
      ok: true,
      to: hits[0],
      candidates: hits,
      unit: matchedUnit,
      reason: `按条线「${opts.line}」选中 ${hits[0].name || hits[0].qq}（条线：${hits[0].line}）`,
    }
  }

  // ③ 默认：发信顺序最靠前
  const sorted = usePool.slice().sort(byOrder)
  return {
    ok: true,
    to: sorted[0],
    candidates: sorted,
    unit: matchedUnit,
    reason: sorted[0].order !== null
      ? `默认发信人：发信顺序 ${sorted[0].order} → ${sorted[0].name || sorted[0].qq}`
      : `默认发信人：${sorted[0].name || sorted[0].qq}（该单位都没填发信顺序，取表内第一个）`,
  }
}

/**
 * 给一批单位批量选收件人（用于群发前的预览）。
 * @param {Array} contacts
 * @param {string[]} units
 * @param {(unit:string)=>({line?:string,qq?:number|string})} [optsFor]
 */
function pickForUnits(contacts, units, optsFor) {
  return units.map((u) => {
    const o = typeof optsFor === 'function' ? (optsFor(u) || {}) : {}
    const r = pickRecipient(contacts, u, o)
    return { unit: u, request: o, ...r }
  })
}

/** 汇总每个单位的可选联系人（给界面/CLI 展示用） */
function summarizeUnits(contacts) {
  const map = new Map()
  for (const c of contacts) {
    if (!map.has(c.unit)) map.set(c.unit, [])
    map.get(c.unit).push(c)
  }
  const out = []
  for (const [unit, list] of map) {
    const sorted = list.slice().sort(byOrder)
    out.push({
      unit,
      count: list.length,
      defaultTo: sorted[0] || null,
      contacts: sorted,
      lines: [...new Set(list.map((c) => c.line).filter(Boolean))],
    })
  }
  return out
}

/** contacts.xlsx 的默认路径 */
function defaultContactsPath(rootDir) {
  return path.join(rootDir || path.join(__dirname, '..', '..'), 'config', 'contacts.xlsx')
}

// ---------------------------------------------------------------------------
// 班级索引：班级 → 学院
// ---------------------------------------------------------------------------

/**
 * 读 `class` 工作表，建立「班级 → 学院」索引。
 *
 * 用途：收到的文件/消息往往只写班级（如「26研储能B」）不写学院，
 *       靠这张表能反查回学院，进而找到该学院的发信人。
 *       **发信仍然以学院为单位**，班级只是索引手段。
 *
 * @param {string} file
 * @returns {{ok:boolean, index:Map<string,string>, byRoster:Array<{cls:string,college:string}>, reason?:string}}
 */
function loadClassIndex(file) {
  if (!fs.existsSync(file)) return { ok: false, index: new Map(), byRoster: [], reason: `文件不存在: ${file}` }
  let rows
  try {
    rows = readSheetRows(file, 'class')
  } catch (err) {
    // 没有 class 表不算错误（向后兼容旧文件）
    return { ok: true, index: new Map(), byRoster: [], reason: '没有 class 工作表（可选）' }
  }
  if (!rows || !rows.length) return { ok: true, index: new Map(), byRoster: [], reason: 'class 表为空' }

  const header = rows[0].map((h) => norm(h))
  let ci = -1
  let ui = -1
  for (let i = 0; i < header.length; i++) {
    if (ci === -1 && /班级/.test(header[i])) ci = i
    if (ui === -1 && /学院|单位|部门/.test(header[i])) ui = i
  }
  if (ci === -1 || ui === -1) {
    return { ok: false, index: new Map(), byRoster: [], reason: `class 表头缺少「班级/学院」：${header.join(' | ')}` }
  }

  const index = new Map()
  const byRoster = []
  for (let i = 1; i < rows.length; i++) {
    const cls = norm(rows[i][ci])
    const college = norm(rows[i][ui])
    if (!cls || !college) continue
    index.set(cls.toLowerCase(), college)
    byRoster.push({ cls, college })
  }
  return { ok: true, index, byRoster }
}

/**
 * 从一段文本里认出班级，再反查学院。
 *
 * 匹配策略（严格 → 宽松）：
 *   ① 班级全名出现（「26研储能B」）
 *   ② 去掉年级前缀后再匹配（「储能B」→「26研储能B」），剩余部分 ≥2 字才敢猜
 *   多个命中时取**最长**的，避免「26研储能」误配「26研储能A」。
 *
 * @param {Map<string,string>|{index:Map<string,string>}} indexOrResult
 * @param {string} text 文件名 / 消息文本 / 班级名
 * @returns {{ok:boolean, cls?:string, college?:string, reason:string}}
 */
function resolveCollegeByClass(indexOrResult, text) {
  const index = indexOrResult instanceof Map
    ? indexOrResult
    : (indexOrResult && indexOrResult.index) || new Map()
  const hay = norm(text)
  if (!hay) return { ok: false, reason: '文本为空' }
  if (!index.size) return { ok: false, reason: '班级索引为空（没有 class 表或未填写）' }

  const low = hay.toLowerCase()

  // ① 全名命中，取最长
  let best = null
  for (const [cls, college] of index) {
    if (low.includes(cls) && (!best || cls.length > best.cls.length)) {
      best = { cls, college }
    }
  }
  if (best) {
    return { ok: true, cls: best.cls, college: best.college, reason: `按班级「${best.cls}」→ ${best.college}` }
  }

  // ② 去年级前缀再试（26研储能B → 储能B）
  for (const [cls, college] of index) {
    const stripped = cls.replace(/^\d{2}\s*研?/, '')
    if (stripped.length >= 2 && stripped !== cls && low.includes(stripped)) {
      if (!best || stripped.length > (best.stripped || '').length) {
        best = { cls, college, stripped }
      }
    }
  }
  if (best) {
    return {
      ok: true,
      cls: best.cls,
      college: best.college,
      reason: `按班级关键词「${best.stripped}」→ ${best.cls} → ${best.college}`,
    }
  }

  return { ok: false, reason: `没认出班级：${hay.slice(0, 40)}` }
}

module.exports = {
  loadContacts,
  pickRecipient,
  pickForUnits,
  summarizeUnits,
  lineMatches,
  lineTokens,
  byOrder,
  isTruthy,
  defaultContactsPath,
  loadClassIndex,
  resolveCollegeByClass,
}
