'use strict'
/**
 * xlsx-add-sheet.js — 给现有 .xlsx **追加一个工作表**（保留其它 sheet 与样式）
 *
 * 为什么不直接改写：`xlsx-writer` 是从零造表，会把原有样式全丢掉。
 * 这里只在 zip 里加一个 sheet 部件，并登记到 workbook.xml / rels / [Content_Types].xml，
 * 其它部件原样搬运。
 *
 * 幂等：同名工作表已存在则跳过。
 */

const fs = require('node:fs')
const path = require('node:path')
const { unzipAll, zipAll, colName } = require('./xlsx-edit')

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 生成一个只含 inlineStr 单元格的简易工作表 XML */
function sheetXml(rows) {
  const body = rows.map((row, r) => {
    const cells = row.map((v, c) => {
      if (v === null || v === undefined || v === '') return ''
      return `<c r="${colName(c)}${r + 1}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`
    }).join('')
    return `<row r="${r + 1}">${cells}</row>`
  }).join('')
  return `${XML_HEAD}\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData>${body}</sheetData></worksheet>`
}

/**
 * @param {string} file xlsx 路径
 * @param {{name:string, rows:(string|number)[][], dryRun?:boolean}} opts
 * @returns {{ok:boolean, added?:string, reason?:string, backup?:string}}
 */
function addSheet(file, opts = {}) {
  const name = String(opts.name || '').trim()
  if (!name) return { ok: false, reason: '工作表名不能为空' }
  if (name.length > 31) return { ok: false, reason: '工作表名不能超过 31 字符' }
  if (/[\\/:*?"\[\]]/.test(name)) return { ok: false, reason: '工作表名含非法字符：\\ / : * ? " [ ]' }
  if (!fs.existsSync(file)) return { ok: false, reason: `文件不存在: ${file}` }

  const entries = unzipAll(fs.readFileSync(file))
  const wbXml = (entries['xl/workbook.xml'] || Buffer.from('')).toString('utf8')

  // 已存在同名 sheet？
  const existing = [...wbXml.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => m[1])
  if (existing.includes(name)) {
    return { ok: false, reason: `工作表「${name}」已存在`, reasonCode: 'exists' }
  }

  // 找一个没被占用的 sheetN.xml
  let n = 1
  while (entries[`xl/worksheets/sheet${n}.xml`]) n++
  const sheetPath = `xl/worksheets/sheet${n}.xml`

  // rels 里下一个空闲 rId
  const relsXml = (entries['xl/_rels/workbook.xml.rels'] || Buffer.from('')).toString('utf8')
  const usedRids = new Set([...relsXml.matchAll(/\bId="(rId\d+)"/g)].map((m) => m[1]))
  let ridN = 1
  while (usedRids.has(`rId${ridN}`)) ridN++
  const newRid = `rId${ridN}`

  // 下一个 sheetId
  const usedIds = [...wbXml.matchAll(/\bsheetId="(\d+)"/g)].map((m) => Number(m[1]))
  const newSheetId = (usedIds.length ? Math.max(...usedIds) : 0) + 1

  // ---- 写 sheet 部件 ----
  entries[sheetPath] = Buffer.from(sheetXml(opts.rows || []), 'utf8')

  // ---- workbook.xml：加 <sheet> ----
  let wb = wbXml
  const sheetTag = `<sheet name="${esc(name)}" sheetId="${newSheetId}" r:id="${newRid}"/>`
  if (/<sheets>[\s\S]*?<\/sheets>/.test(wb)) {
    wb = wb.replace(/(<sheets>[\s\S]*?)(<\/sheets>)/, (m, inner, close) => inner + sheetTag + close)
  } else if (/<sheets\s*\/>/.test(wb)) {
    wb = wb.replace(/<sheets\s*\/>/, `<sheets>${sheetTag}</sheets>`)
  } else {
    return { ok: false, reason: 'workbook.xml 里找不到 <sheets>' }
  }
  entries['xl/workbook.xml'] = Buffer.from(wb, 'utf8')

  // ---- rels：加关系 ----
  const relTag = `<Relationship Id="${newRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/>`
  entries['xl/_rels/workbook.xml.rels'] = Buffer.from(
    relsXml.replace(/<\/Relationships>/, `${relTag}</Relationships>`),
    'utf8',
  )

  // ---- [Content_Types].xml：加 Override ----
  const ct = (entries['[Content_Types].xml'] || Buffer.from('')).toString('utf8')
  const ovTag = `<Override PartName="/${sheetPath}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  if (!ct.includes(`PartName="/${sheetPath}"`)) {
    entries['[Content_Types].xml'] = Buffer.from(
      ct.replace(/<\/Types>/, `${ovTag}</Types>`),
      'utf8',
    )
  }

  if (opts.dryRun) return { ok: true, added: name, dryRun: true }

  const backup = `${file}.bak-${new Date().toISOString().slice(0, 10)}`
  try { if (!fs.existsSync(backup)) fs.copyFileSync(file, backup) } catch { /* ignore */ }

  fs.writeFileSync(file, zipAll(entries))
  return { ok: true, added: name, backup: fs.existsSync(backup) ? backup : undefined }
}

module.exports = { addSheet, sheetXml }
