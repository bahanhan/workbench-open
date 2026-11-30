'use strict'
/**
 * 联系人查询：读取 contacts.xlsx，建立 QQ → { college, name } 映射。
 * 表头按名称自动识别（不写死列序）；文件变更后自动热加载。
 */

const fs = require('node:fs')
const path = require('node:path')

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
    this.error = null
    this.reload(true)
  }

  /** 文件变更时重新加载；失败时保留上一次的映射，不中断监听。 */
  reload(force = false) {
    try {
      const st = fs.statSync(this.file)
      if (!force && st.mtimeMs === this.mtimeMs) return false
      if (!readSheetRows) throw new Error('xlsx-reader 模块未就绪')
      const rows = readSheetRows(this.file)
      const cols = detectColumns(rows)
      const map = new Map()
      for (let i = cols.headerRow + 1; i < rows.length; i++) {
        const row = rows[i] || []
        const qq = normalizeQQ(row[cols.qqIdx])
        if (!QQ_RE.test(qq)) continue
        const college = String(row[cols.collegeIdx] ?? '').trim()
        const name = cols.nameIdx === -1 ? '' : String(row[cols.nameIdx] ?? '').trim()
        if (!college && !name) continue
        map.set(qq, { college: college || '', name: name || '' })
      }
      this.map = map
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
    return [...this.map.entries()].map(([qq, v]) => ({ qq, college: v.college, name: v.name }))
  }

  get size() {
    return this.map.size
  }
}

module.exports = { Contacts, normalizeQQ, detectColumns, QQ_RE }
