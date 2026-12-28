'use strict'
/**
 * 联系人查询：读取 contacts.xlsx，建立 QQ → { college, name } 映射。
 * 表头按名称自动识别（不写死列序）；文件变更后自动热加载。
 *
 * 2026-12-04：单位级配置（候选、默认参选、排序、别名）改由 `units` 工作表提供；
 * user 表只保留联系人行级信息（学院、QQ、姓名、监听、发信顺序等）。
 */

const fs = require('node:fs')
const path = require('node:path')
const { setOrderList } = require('./college-order')
const { readUnits } = require('./unit-roster')

let readSheetRows
try {
  ;({ readSheetRows } = require('./xlsx-reader'))
} catch (err) {
  // 允许在 xlsx-reader 尚未就绪时加载本模块（调用时才报错）
  readSheetRows = null
}

const QQ_RE = /^\d{5,12}$/

function normalizeQQ(input) {
  if (input === null || input === undefined) return ''
  let s = String(input).trim()
  if (!s) return ''
  s = s.replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
  s = s.replace(/[\s,，、\-_]/g, '')
  s = s.replace(/\.0+$/, '')
  return s
}

/** 在表头行里找列索引：优先按名称匹配，找不到再退回固定列序。 */
function detectColumns(rows) {
  const scan = Math.min(rows.length, 10)
  for (let i = 0; i < scan; i++) {
    const row = rows[i] || []
    const cells = row.map((c) => String(c ?? '').trim())
    const collegeIdx = cells.findIndex((c) => /学院|部门|单位/.test(c))
    const qqIdx = cells.findIndex((c) => /qq/i.test(c) || /QQ/.test(c))
    const nameIdx = cells.findIndex((c) => /姓名|名字|负责人姓名/.test(c))
    if (qqIdx !== -1 && collegeIdx !== -1) {
      return { headerRow: i, collegeIdx, qqIdx, nameIdx: nameIdx === -1 ? -1 : nameIdx }
    }
  }
  // 退回约定列序：学院 | 负责人QQ | 负责人姓名
  return { headerRow: 0, collegeIdx: 0, qqIdx: 1, nameIdx: 2 }
}

class Contacts {
  constructor(file) {
    this.file = file
    this.mtimeMs = 0
    this.map = new Map()
    this.unitsMap = new Map()
    this.unitAliases = new Map()
    this.error = null
    this.reload(true)
  }

  /** 文件变更时重新加载；失败时保留上一次的映射，不中断监听。 */
  reload(force = false) {
    try {
      const st = fs.statSync(this.file)
      if (!force && st.mtimeMs === this.mtimeMs) return false
      if (!readSheetRows) throw new Error('xlsx-reader 模块未就绪')
      const rows = readSheetRows(this.file, 'user')
      const cols = detectColumns(rows)
      const roster = readUnits(this.file)

      const map = new Map()
      const units = new Map()
      for (const u of roster.units) {
        units.set(u.college, {
          college: u.college,
          category: u.category,
          contact: '',
          qq: '',
          order: u.order,
          isCandidate: u.isCandidate,
          isDefault: u.isDefault,
          aliases: u.aliases.slice(),
        })
      }

      for (let i = cols.headerRow + 1; i < rows.length; i++) {
        const row = rows[i] || []
        const rawCollege = String(row[cols.collegeIdx] ?? '').trim()
        const name = cols.nameIdx === -1 ? '' : String(row[cols.nameIdx] ?? '').trim()
        const canonical = rawCollege ? roster.resolve(rawCollege) : ''
        let u = canonical ? units.get(canonical) : null
        if (canonical && !u) {
          // user 表里有、units 目录里没有：保留为“未入目录”的单位，避免联系人丢失。
          u = {
            college: canonical,
            category: '',
            contact: '',
            qq: '',
            order: 9999,
            isCandidate: false,
            isDefault: false,
            aliases: [],
          }
          units.set(canonical, u)
        }
        if (u) {
          if (!u.contact && name) u.contact = name
          if (rawCollege && rawCollege !== canonical && !u.aliases.includes(rawCollege)) {
            u.aliases.push(rawCollege)
          }
        }

        const qq = normalizeQQ(row[cols.qqIdx])
        if (!QQ_RE.test(qq)) continue
        if (!rawCollege && !name) continue
        if (u && !u.qq) u.qq = qq
        map.set(qq, { college: rawCollege || '', canonical: canonical || '', name: name || '' })
      }

      this.map = map
      this.unitsMap = units

      // units 表「排序」是唯一单位级顺序源；别名也映射到同一个排位，旧任务/旧联系人不会掉到末尾。
      const ordered = [...units.values()]
        .sort((a, b) => (a.order || 9999) - (b.order || 9999)
          || String(a.college).localeCompare(String(b.college), 'zh'))
        .map(u => u.college)
      const aliasMap = {}
      for (const u of units.values()) {
        for (const a of u.aliases) {
          if (a && !ordered.includes(a)) aliasMap[a] = u.college
        }
      }
      setOrderList(ordered, aliasMap)
      this.unitAliases = new Map(Object.entries(aliasMap))
      this.mtimeMs = st.mtimeMs
      this.error = null
      return true
    } catch (err) {
      this.error = err.message
      return false
    }
  }

  /** 查询；未匹配返回 null。 */
  lookup(qq) {
    this.reload()
    return this.map.get(normalizeQQ(qq)) || null
  }

  /** 全部联系人（含 QQ），供指令通道按「学院/姓名」反查。 */
  all() {
    this.reload()
    return [...this.map.entries()].map(([qq, v]) => ({
      qq, college: v.college, canonical: v.canonical, name: v.name,
    }))
  }

  /**
   * 候选单位：units 表里“是否候选=是”的全部单位。
   * 顺序按 units 表「排序」，同序按中文名兜底。
   */
  units() {
    this.reload()
    return [...this.unitsMap.values()]
      .filter(u => u.isCandidate !== false)
      .sort((a, b) => (a.order || 9999) - (b.order || 9999)
        || String(a.college).localeCompare(String(b.college), 'zh'))
      .map(u => ({ ...u, aliases: u.aliases.slice() }))
  }

  /** 默认参选单位（units 表“是否默认参选=是”），供收集器新建任务默认勾选。 */
  defaultUnits() {
    return this.units().filter(u => u.isDefault).map(u => u.college)
  }

  get size() {
    return this.map.size
  }
}

module.exports = { Contacts, normalizeQQ, detectColumns, QQ_RE }
