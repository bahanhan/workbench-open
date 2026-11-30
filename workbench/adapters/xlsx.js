#!/usr/bin/env node
'use strict'
/**
 * xlsx.js — 工作台主数据域的 Excel 适配层（M3）
 *
 * 边界：
 *   · 只读写 .xlsx；绝不写 workbench/inbox/ 下任何用户原始表（D8）
 *   · 读取复用项目既有零依赖通用库 scripts/lib/xlsx-reader.js（只读调用，不改该文件）
 *   · 写出复用 scripts/lib/xlsx-writer.js；调用方必须保证目标是新文件或工作台固定镜像
 *   · 与 tools/excel-merge/ 完全独立：工具目录不 import 本文件，本文件也不 import 工具目录
 */
const fs = require('node:fs')
const path = require('node:path')

const reader = require('../../scripts/lib/xlsx-reader.js')
const writer = require('../../scripts/lib/xlsx-writer.js')

function readSheets(file) {
  const names = reader.readSheetNames(file)
  return names.map(name => {
    let rows = []
    try { rows = reader.readSheetRows(file, name) || [] } catch { rows = [] }
    return { name, rows }
  })
}

/** 归一化表头：去所有空白（含 \r\n\t、全角空格）、统一括号、去尾部冒号 */
function normHeader(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\s\u3000\r\n\t]+/g, '')
    .replace(/[（(]/g, '(').replace(/[）)]/g, ')')
    .replace(/[:：*]+$/, '')
}

/** 表头指纹：归一化后按列拼接再 sha256；用于 mapping_templates 复用 */
function headerFingerprint(headers) {
  const crypto = require('node:crypto')
  return crypto.createHash('sha256')
    .update(headers.map(normHeader).filter(Boolean).join('|')).digest('hex')
}

/**
 * 在规则指定的表头行附近定位表头，返回 { rowIndex, headers, matched, missing }。
 * header_row 是 1-based；若命中列太少，会在前 8 行内自动找「匹配规则列最多」的一行。
 */
function locateHeader(rows, ruleColumns, headerRow) {
  const keys = Object.keys(ruleColumns || {})
  const wanted = keys.map(normHeader)
  const candidates = []
  const start = Math.max(0, Number(headerRow || 1) - 1)
  for (let i = 0; i < Math.min(rows.length, 10); i++) candidates.push(i)
  if (!candidates.includes(start)) candidates.unshift(start)
  let best = { rowIndex: start, headers: rows[start] || [], matched: 0, missing: keys.slice() }
  for (const i of candidates) {
    const hs = (rows[i] || []).map(normHeader)
    const colIdx = {}
    const missing = []
    wanted.forEach((w, n) => {
      const exact = hs.indexOf(w)
      if (exact >= 0) { colIdx[keys[n]] = exact; return }
      // 长表头（含换行/括号说明）允许唯一前缀/包含匹配
      const fuzzy = hs.map((h, j) => ({ h, j })).filter(x => x.h && (x.h.startsWith(w) || w.startsWith(x.h)))
      if (fuzzy.length === 1) colIdx[keys[n]] = fuzzy[0].j
      else missing.push(keys[n])
    })
    const matched = Object.keys(colIdx).length
    if (matched > best.matched || (matched === best.matched && i === start)) {
      best = { rowIndex: i, headers: hs, colIdx, matched, missing }
    }
  }
  if (!best.colIdx) best.colIdx = {}
  return best
}

/** 取单元格值（字符串化并 trim） */
function cell(row, idx) {
  if (idx === undefined || idx < 0) return ''
  const v = row ? row[idx] : ''
  return String(v === undefined || v === null ? '' : v).trim()
}

/** 写新文件：若目标已存在自动加 -2/-3，绝不覆盖（D31） */
function writeNew(file, sheets) {
  let target = file
  let n = 2
  while (fs.existsSync(target)) {
    const ext = path.extname(file)
    target = file.slice(0, -ext.length) + `-${n}${ext}`
    n++
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  writer.writeXlsx(target, sheets)
  return target
}

/** 覆盖写工作台自己的固定镜像（调用方须先备份到 mirror/history/） */
function writeMirror(file, sheets) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writer.writeXlsx(file, sheets)
  return file
}

module.exports = {
  readSheets, normHeader, headerFingerprint, locateHeader, cell,
  writeNew, writeMirror
}
