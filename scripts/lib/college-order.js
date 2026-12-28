'use strict'
/**
 * 学院/单位统一展示/汇总顺序。
 *
 * 唯一顺序源是 contacts.xlsx 的 `units` 工作表「排序」列。
 * 工作台学院矩阵、收集器目标单位、汇总工作簿里的学院分表，都通过本模块拿顺序。
 * 静态 COLLEGE_ORDER 只在 units 表还没注入时兜底，避免调用方崩溃。
 */
const COLLEGE_ORDER = [
  '示例A学院',
  '示例B学院',
  '示例C学院',
  '示例D学院',
  '示例E学院',
  '示例F学院',
  '示例G学院',
  '示例H学院',
  '示例I学院',
  '示例J学院',
]

// 2026-12-04：units 表「排序」由 Contacts / workbench 注入；
// 旧名/简称通过 aliasMap 也映射到正式单位的同一排位。
let dynamicOrder = null
let dynamicAliases = new Map()
function setOrderList(list, aliasMap) {
  const names = (list || []).map(x => String(x || '').trim()).filter(Boolean)
  dynamicOrder = names.length ? new Map(names.map((n, i) => [n, i])) : null
  dynamicAliases = new Map()
  if (dynamicOrder && aliasMap) {
    const entries = aliasMap instanceof Map ? [...aliasMap.entries()] : Object.entries(aliasMap)
    for (const [alias, canonical] of entries) {
      const a = String(alias || '').trim()
      const c = String(canonical || '').trim()
      if (a && c && dynamicOrder.has(c)) dynamicAliases.set(a, dynamicOrder.get(c))
    }
  }
}
function getOrderList() {
  return dynamicOrder ? [...dynamicOrder.keys()] : COLLEGE_ORDER.slice()
}
function collegeRank(name) {
  const n = String(name || '').trim()
  if (dynamicOrder) {
    if (dynamicOrder.has(n)) return dynamicOrder.get(n)
    if (dynamicAliases.has(n)) return dynamicAliases.get(n)
    return dynamicOrder.size + 100
  }
  const i = COLLEGE_ORDER.indexOf(n)
  return i === -1 ? COLLEGE_ORDER.length + 100 : i
}

function sortColleges(list) {
  return (list || []).slice().sort((a, b) => {
    const ra = collegeRank(a)
    const rb = collegeRank(b)
    if (ra !== rb) return ra - rb
    return String(a || '').localeCompare(String(b || ''), 'zh-Hans-CN')
  })
}

/** 按对象里的学院字段排序（task_colleges 行、收集器学院对象等）。 */
function sortByCollege(rows, key = 'college') {
  return (rows || []).slice().sort((a, b) => {
    const ra = collegeRank(a && a[key])
    const rb = collegeRank(b && b[key])
    if (ra !== rb) return ra - rb
    return String((a && a[key]) || '').localeCompare(String((b && b[key]) || ''), 'zh-Hans-CN')
  })
}

module.exports = { COLLEGE_ORDER, collegeRank, sortColleges, sortByCollege, setOrderList, getOrderList }
