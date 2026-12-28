'use strict'
/**
 * units 工作表：单位目录的唯一读取入口。
 *
 * 2026-12-04：单位级配置从联系人表 user 的多行中抽出来，改为 contacts.xlsx 的
 * `units` 工作表，一个单位一行。以后新增单位、改候选/默认参选、调整排序，
 * 都只改这一张表，不再动联系人行。
 *
 * 列：排序 | 单位名称 | 类别 | 是否候选 | 是否默认参选 | 联系人表别名
 *   · 排序：绝对顺序，学院类在前、职能部门在后
 *   · 类别：学院 / 职能 / 其他
 *   · 是否候选：否 = 不进学院矩阵、不进收集器可选单位
 *   · 是否默认参选：是 = 新任务默认勾选（不是全局“只许这些”）
 *   · 联系人表别名：旧名/简称，用来把 user 表里的历史单位名映射到正式单位名
 */
const { readSheetRows } = require('./xlsx-reader')

const SHEET = 'units'
const HEADER = ['排序', '单位名称', '类别', '是否候选', '是否默认参选', '联系人表别名']

function text(v) {
  return String(v ?? '').trim()
}

function yes(v, fallback) {
  const s = text(v)
  if (!s) return fallback
  return /^(是|yes|y|1|true|候选|默认)$/i.test(s)
}

function splitAliases(v) {
  return text(v)
    .split(/[、,，;；]/)
    .map(text)
    .filter(Boolean)
}

function findIndex(head, names) {
  for (const name of names) {
    const i = head.findIndex(h => text(h).includes(name))
    if (i >= 0) return i
  }
  return -1
}

/**
 * 读取单位目录。
 * @param {string} file contacts.xlsx 路径
 * @returns {{
 *   units: Array<{college:string,category:string,order:number,isCandidate:boolean,isDefault:boolean,aliases:string[]}>,
 *   byName: Map<string, object>,
 *   aliasMap: Map<string, string>,
 *   resolve: (name:string)=>string
 * }}
 */
function readUnits(file) {
  const rows = readSheetRows(file, SHEET)
  const head = rows[0] || []
  const iOrder = findIndex(head, ['排序'])
  const iName = findIndex(head, ['单位名称', '单位'])
  const iCategory = findIndex(head, ['类别'])
  const iCandidate = findIndex(head, ['是否候选'])
  const iDefault = findIndex(head, ['是否默认参选', '默认参选'])
  const iAliases = findIndex(head, ['联系人表别名', '别名'])
  if (iName < 0) throw new Error(`units 表缺少“单位名称”列：${file}`)

  const units = []
  const seen = new Set()
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r] || []
    const college = text(row[iName])
    if (!college) continue
    if (seen.has(college)) throw new Error(`units 表单位重复：${college}`)
    seen.add(college)
    const orderNum = iOrder < 0 ? NaN : Number(row[iOrder])
    const order = Number.isFinite(orderNum) && orderNum > 0 ? orderNum : (units.length + 1)
    units.push({
      college,
      category: iCategory < 0 ? '' : text(row[iCategory]),
      order,
      isCandidate: iCandidate < 0 ? true : yes(row[iCandidate], true),
      isDefault: iDefault < 0 ? false : yes(row[iDefault], false),
      aliases: iAliases < 0 ? [] : splitAliases(row[iAliases]),
    })
  }

  units.sort((a, b) => a.order - b.order || units.indexOf(a) - units.indexOf(b))
  const byName = new Map(units.map(u => [u.college, u]))
  const aliasMap = new Map()
  for (const u of units) {
    for (const a of u.aliases) {
      if (byName.has(a)) {
        throw new Error(`units 表别名与正式单位同名：${a}`)
      }
      const old = aliasMap.get(a)
      if (old && old !== u.college) throw new Error(`units 表别名重复：${a}（${old} / ${u.college}）`)
      aliasMap.set(a, u.college)
    }
  }

  function resolve(name) {
    const n = text(name)
    if (!n) return ''
    if (byName.has(n)) return n
    return aliasMap.get(n) || n
  }

  return { units, byName, aliasMap, resolve }
}

module.exports = { SHEET, HEADER, readUnits, splitAliases }
