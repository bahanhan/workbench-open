'use strict'
/**
 * xlsx-edit.js — **外科式**改现有 .xlsx（保留原有样式/主题/共享字符串）
 *
 * 为什么需要它：`xlsx-writer.js` 是"从零造一个表"，只写 inlineStr、不带样式。
 * 拿它去重写用户的 contacts.xlsx 会把列宽、字体、打印设置全丢掉。
 * 而"加一列"这种需求，其实只要动 workspace 的 header 行 + sharedStrings，
 * 其余部件原样搬运即可。
 *
 * 所以这里提供：
 *   · unzipAll(buf)                   解出所有内部条目（Buffer）
 *   · addSheetColumns(file, opts)     给某工作表**追加列**（幂等）
 *
 * 零依赖，只用 node:zlib。
 */

const fs = require('node:fs')
const zlib = require('node:zlib')
const path = require('node:path')
const { zipFiles } = require('./xlsx-writer')

// ---------------------------------------------------------------------------
// zip 读写
// ---------------------------------------------------------------------------

/** 解出 xlsx(zip) 的所有条目：{ 名称: Buffer } */
function unzipAll(buf) {
  const out = {}
  let off = 0
  while (off < buf.length - 4) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break // 不是 local file header，停
    const method = buf.readUInt16LE(off + 8)
    const compSize = buf.readUInt32LE(off + 18)
    const nameLen = buf.readUInt16LE(off + 26)
    const extraLen = buf.readUInt16LE(off + 28)
    const name = buf.slice(off + 30, off + 30 + nameLen).toString('utf8')
    const ds = off + 30 + nameLen + extraLen
    const comp = buf.slice(ds, ds + compSize)
    try {
      out[name] = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp)
    } catch {
      out[name] = Buffer.from(comp) // 解不开就原样留着，别丢数据
    }
    off = ds + compSize
  }
  return out
}

/** 把 { 名称: Buffer|string } 重新打成 zip */
function zipAll(entries) {
  const files = Object.entries(entries).map(([name, data]) => ({
    name,
    data: Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'),
  }))
  return zipFiles(files)
}

// ---------------------------------------------------------------------------
// 列号工具
// ---------------------------------------------------------------------------

/** 0 基列号 → A/B/.../AA */
function colName(i) {
  let s = ''
  let n = i + 1
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/** "BC12" → { col: 54, row: 12 }（0 基 col，1 基 row） */
function parseRef(ref) {
  const m = /^([A-Z]+)(\d+)$/.exec(String(ref || ''))
  if (!m) return null
  let col = 0
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64)
  return { col: col - 1, row: Number(m[2]) }
}

function xmlEsc(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// ---------------------------------------------------------------------------
// sharedStrings
// ---------------------------------------------------------------------------

/** 解析 sharedStrings.xml → { items:[{xml}], count, uniqueCount } */
function parseShared(xml) {
  if (!xml) return { items: [], count: 0, uniqueCount: 0 }
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g
  const items = []
  let m
  while ((m = re.exec(xml)) !== null) items.push(m[1] === undefined ? '' : m[1])
  return { items, raw: xml }
}

/** 取字符串在 sharedStrings 里的下标；不存在则追加，返回下标 */
function internString(shared, value) {
  const want = xmlEsc(value)
  // 简单匹配：<si><t>xxx</t></si> 或带 xml:space
  for (let i = 0; i < shared.items.length; i++) {
    const body = shared.items[i] || ''
    const t = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(body)
    if (t && t[1] === want) return i
  }
  shared.items.push(`<t xml:space="preserve">${want}</t>`)
  return shared.items.length - 1
}

/** 把 sharedStrings 重新序列化 */
function buildShared(shared) {
  const body = shared.items.map((s) => `<si>${s}</si>`).join('')
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `count="${shared.items.length}" uniqueCount="${shared.items.length}">${body}</sst>`
}

/** 读某工作表 XML 的表头行（第 1 行的单元格值），用于幂等判断 */
function headerValues(sheetXml, shared) {
  const row1 = /<row\b[^>]*\br="1"[^>]*>([\s\S]*?)<\/row>/.exec(sheetXml)
  if (!row1) return []
  const cells = [...row1[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
  const out = []
  for (const c of cells) {
    const attrs = c[1] || ''
    const inner = c[2] || ''
    const ref = (/r="([A-Z]+\d+)"/.exec(attrs) || [])[1]
    const pos = parseRef(ref)
    const t = (/t="([^"]*)"/.exec(attrs) || [])[1]
    let val = ''
    if (t === 'inlineStr') {
      // ⚠️ inlineStr 的文本在 <is><t>…</t></is> 里，不在 <v>。
      //    早期只处理 t="s"，导致 inlineStr 文件的表头被当成"空列"，
      //    加列时把**原有表头覆盖掉**（测试当场抓到）。
      const tm = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(inner)
      val = tm ? tm[1] : ''
    } else {
      const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)
      if (v) {
        const raw = v[1]
        if (t === 's') {
          const idx = Number(raw)
          const body = shared.items[idx] || ''
          const tm = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(body)
          val = tm ? tm[1] : ''
        } else {
          val = raw
        }
      }
    }
    out.push({ col: pos ? pos.col : out.length, value: val })
  }
  return out
}

// ---------------------------------------------------------------------------
// 主功能
// ---------------------------------------------------------------------------

/**
 * 给某个工作表**追加列**（写入表头，数据行留空）。
 *
 * 幂等：若表头已存在同名列，直接跳过，不重复添加。
 *
 * @param {string} file xlsx 路径
 * @param {{sheet?:string, columns:string[], dryRun?:boolean}} opts
 *        sheet  = 工作表名（默认第一个）
 * @returns {{ok:boolean, added:string[], skipped:string[], sheet:string, backup?:string}}
 */
function addSheetColumns(file, opts = {}) {
  const columns = (opts.columns || []).map((c) => String(c).trim()).filter(Boolean)
  if (!columns.length) return { ok: false, added: [], skipped: [], sheet: '', reason: '没有要添加的列名' }
  if (!fs.existsSync(file)) return { ok: false, added: [], skipped: [], sheet: '', reason: `文件不存在: ${file}` }

  const entries = unzipAll(fs.readFileSync(file))

  // 定位工作表：按名字找（workbook.xml + rels），找不到就用 sheet1
  const wbXml = entries['xl/workbook.xml'] ? entries['xl/workbook.xml'].toString('utf8') : ''
  const relsXml = entries['xl/_rels/workbook.xml.rels'] ? entries['xl/_rels/workbook.xml.rels'].toString('utf8') : ''
  let sheetPath = 'xl/worksheets/sheet1.xml'
  let sheetName = ''
  {
    const sheets = [...wbXml.matchAll(/<sheet\b([^>]*)\/>/g)].map((m) => {
      const name = (/name="([^"]*)"/.exec(m[1]) || [])[1]
      const rid = (/r:id="([^"]*)"/.exec(m[1]) || [])[1]
      return { name, rid }
    })
    const rels = {}
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/>/g)) {
      const id = (/Id="([^"]*)"/.exec(m[1]) || [])[1]
      const target = (/Target="([^"]*)"/.exec(m[1]) || [])[1]
      if (id && target) rels[id] = target
    }
    const want = opts.sheet ? String(opts.sheet) : (sheets[0] ? sheets[0].name : '')
    const hit = sheets.find((s) => s.name === want) || sheets[0]
    if (hit) {
      sheetName = hit.name
      const t = rels[hit.rid]
      if (t) sheetPath = 'xl/' + t.replace(/^\/?xl\//, '').replace(/^\.\//, '')
    }
  }
  if (!entries[sheetPath]) return { ok: false, added: [], skipped: [], sheet: sheetName, reason: `找不到工作表部件 ${sheetPath}` }

  const sharedRaw = entries['xl/sharedStrings.xml'] ? entries['xl/sharedStrings.xml'].toString('utf8') : ''
  const shared = parseShared(sharedRaw)
  const sheetXml = entries[sheetPath].toString('utf8')

  const headers = headerValues(sheetXml, shared)
  const existing = new Set(headers.map((h) => String(h.value || '').trim()))
  const toAdd = columns.filter((c) => !existing.has(c))
  const skipped = columns.filter((c) => existing.has(c))
  if (!toAdd.length) {
    return { ok: true, added: [], skipped, sheet: sheetName, reason: '这些列已存在，未做改动' }
  }

  // 新列的位置：若表头末尾有**空列**，优先复用它们（避免留一道空列很难看）；
  // 复用不够再往后追加。
  const sorted = headers.slice().sort((a, b) => a.col - b.col)
  let tailEmpty = 0
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (String(sorted[i].value || '').trim() === '') tailEmpty++
    else break
  }
  const totalBefore = sorted.length
  let nextCol = tailEmpty > 0 ? (totalBefore - tailEmpty) : totalBefore

  // 新表头单元格：沿用表头行最后一格的样式，保持外观一致
  const styleOfLast = (() => {
    const row1 = /<row\b[^>]*\br="1"[^>]*>([\s\S]*?)<\/row>/.exec(sheetXml)
    if (!row1) return null
    const cells = [...row1[1].matchAll(/<c\b([^>]*?)(?:\/>|>[\s\S]*?<\/c>)/g)]
    for (let i = cells.length - 1; i >= 0; i--) {
      const s = (/\bs="(\d+)"/.exec(cells[i][1]) || [])[1]
      if (s !== undefined) return s
    }
    return null
  })()

  let newCells = ''
  const addedInfo = []
  const reuseCols = []
  for (const name of toAdd) {
    const idx = internString(shared, name)
    const ref = `${colName(nextCol)}1`
    const sAttr = styleOfLast !== null ? ` s="${styleOfLast}"` : ''
    newCells += `<c r="${ref}"${sAttr} t="s"><v>${idx}</v></c>`
    addedInfo.push({ name, ref, col: nextCol })
    reuseCols.push(colName(nextCol))
    nextCol++
  }
  const lastColAfter = nextCol - 1

  let patched = sheetXml

  // ① 表头行：先删掉目标位置上**已有的空单元格**（否则会出现两个同 ref 的 <c>），
  //    再把新单元格续到行尾。行内单元格顺序不影响 Excel 读取（都靠 r 定位）。
  const row1Re = /(<row\b[^>]*\br="1"[^>]*>)([\s\S]*?)(<\/row>)/
  const m1 = row1Re.exec(patched)
  if (!m1) return { ok: false, added: [], skipped, sheet: sheetName, reason: '找不到表头行（第 1 行）' }
  let body = m1[2]
  for (const cn of reuseCols) {
    // 自闭合：<c r="E1" .../>
    body = body.replace(new RegExp(`<c\\b[^>]*\\br="${cn}1"[^>]*\\/>`, 'g'), '')
    // 成对：<c r="E1" ...>...</c>
    body = body.replace(new RegExp(`<c\\b[^>]*\\br="${cn}1"[^>]*>[\\s\\S]*?<\\/c>`, 'g'), '')
  }
  const newRow1 = m1[1] + body + newCells + m1[3]
  patched = patched.slice(0, m1.index) + newRow1 + patched.slice(m1.index + m1[0].length)

  // ② spans="1:N" → 扩到新宽度
  patched = patched.replace(/(<row\b[^>]*\bspans="1:)\d+(")/g, `$1${lastColAfter + 1}$2`)

  // ③ <dimension ref="A1:E31"/> → 扩到新宽度
  patched = patched.replace(/<dimension\b[^>]*\bref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/, (m, c1, r1, c2, r2) => {
    return `<dimension ref="${c1}${r1}:${colName(lastColAfter)}${r2}"`
  })

  // 写回
  const before = Buffer.from(entries[sheetPath])
  entries[sheetPath] = Buffer.from(patched, 'utf8')
  entries['xl/sharedStrings.xml'] = Buffer.from(buildShared(shared), 'utf8')

  if (opts.dryRun) {
    entries[sheetPath] = before
    return { ok: true, added: addedInfo.map((a) => a.name), skipped, sheet: sheetName, dryRun: true }
  }

  // 备份原文件
  const backup = `${file}.bak-${new Date().toISOString().slice(0, 10)}`
  try { if (!fs.existsSync(backup)) fs.copyFileSync(file, backup) } catch { /* 备份失败不阻断 */ }

  fs.writeFileSync(file, zipAll(entries))
  return {
    ok: true,
    added: addedInfo.map((a) => a.name),
    skipped,
    sheet: sheetName,
    backup: fs.existsSync(backup) ? backup : undefined,
  }
}

module.exports = { unzipAll, zipAll, colName, parseRef, addSheetColumns, parseShared, internString }
