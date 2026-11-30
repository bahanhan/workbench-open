'use strict';

/**
 * xlsx-reader.js — minimal, zero-dependency .xlsx reader for Node.js (CommonJS).
 *
 * Only Node built-ins are used: node:fs, node:zlib, node:buffer.
 * An .xlsx file is a ZIP archive of XML parts; this module implements just enough
 * ZIP (End Of Central Directory -> Central Directory -> Local Header -> inflate)
 * and just enough SpreadsheetML parsing to expose a worksheet as string[][].
 *
 * ZIP support:
 *   - method 0 (stored) and method 8 (deflate, via zlib.inflateRawSync)
 *   - sizes/offsets are taken from the central directory (so data descriptors are fine)
 *   - ZIP64 is NOT supported (not needed for ordinary .xlsx files)
 *
 * Worksheet selection:
 *   xl/workbook.xml + xl/_rels/workbook.xml.rels are used when present, so the FIRST
 *   worksheet in workbook order is returned. If either part is missing/unparseable,
 *   the module falls back to the lowest-numbered xl/worksheets/sheet*.xml entry.
 *
 * Exports:
 *   readSheetRows(filePath)  -> string[][]  (rows x cells, first worksheet)
 *   readSheetNames(filePath) -> string[]    (worksheet names in workbook order)
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

/**
 * .xls（BIFF 二进制）不是 ZIP，不能直接走本读取器。
 * 这里只做一次“按需转换”：交给 Excel COM 转成临时 .xlsx，再按原逻辑读。
 * 缓存键按源文件大小 + 修改时间，源文件改了会自动重转。
 */
function prepareInput(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext !== '.xls') return filePath;
  const { convertXlsToXlsx } = require('./xls-convert');
  return convertXlsToXlsx(filePath);
}

// ---------------------------------------------------------------------------
// ZIP reading
// ---------------------------------------------------------------------------

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

/**
 * Locate the End Of Central Directory record by scanning backwards from the end.
 * The record is followed by an optional comment of at most 0xFFFF bytes.
 * @param {Buffer} buf
 * @returns {number} offset of the EOCD signature, or -1
 */
function findEocdOffset(buf) {
  const minStart = Math.max(0, buf.length - (22 + 0xffff));
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

/** Normalize a ZIP entry name into a safe relative key. */
function normalizeName(name) {
  return name.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * List the central directory entries of a ZIP buffer.
 * @param {Buffer} buf
 * @returns {Array<{name:string, method:number, compressedSize:number, localOffset:number}>}
 */
function readCentralDirectory(buf) {
  const eocd = findEocdOffset(buf);
  if (eocd < 0) throw new Error('xlsx-reader: not a ZIP archive (no End Of Central Directory record)');

  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) break;
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.push({ name: normalizeName(name), method, compressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * Extract a central-directory entry's bytes.
 * @param {Buffer} buf archive
 * @param {{method:number, compressedSize:number, localOffset:number}} entry
 * @returns {Buffer} decompressed content
 */
function readEntryData(buf, entry) {
  const lo = entry.localOffset;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== SIG_LOCAL) {
    throw new Error('xlsx-reader: bad local file header at offset ' + lo);
  }
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const dataStart = lo + 30 + nameLen + extraLen;
  const data = buf.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) return zlib.inflateRawSync(data);
  throw new Error('xlsx-reader: unsupported ZIP compression method ' + entry.method);
}

/** A tiny in-memory view of the zip: name -> entry, with lazy decompression. */
function openArchive(filePath) {
  const buf = fs.readFileSync(filePath);
  const entries = readCentralDirectory(buf);
  const byName = new Map();
  for (const e of entries) byName.set(e.name, e);

  return {
    names: entries.map((e) => e.name),
    has(name) {
      return byName.has(normalizeName(name));
    },
    /** @returns {string|null} entry content as UTF-8 text, or null if absent */
    text(name) {
      const e = byName.get(normalizeName(name));
      if (!e) return null;
      return readEntryData(buf, e).toString('utf8');
    },
    entryNames() {
      return entries.map((e) => e.name);
    },
  };
}

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

const ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g;

/** Decode the XML entities that occur in shared strings / inline text. */
function decodeXmlEntities(s) {
  if (s.indexOf('&') === -1) return s;
  return s.replace(ENTITY_RE, (m, g) => {
    switch (g) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const cp = g[1] === 'x' || g[1] === 'X'
          ? parseInt(g.slice(2), 16)
          : parseInt(g.slice(1), 10);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return m;
        try {
          return String.fromCodePoint(cp);
        } catch {
          return m;
        }
      }
    }
  });
}

/** Read an attribute value out of a tag's attribute source string. */
function attr(attrs, name) {
  const re = new RegExp('\\s' + name + '\\s*=\\s*"([^"]*)"');
  const m = re.exec(attrs);
  return m ? m[1] : null;
}

/**
 * Concatenate every <t> run inside an XML fragment (handles <r><t>..</t></r>).
 * @param {string} fragment
 * @returns {string}
 */
function joinTextRuns(fragment) {
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>|<t\b[^>]*\/>/g;
  let out = '';
  let m;
  while ((m = re.exec(fragment)) !== null) {
    if (m[1] !== undefined) out += decodeXmlEntities(m[1]);
  }
  return out;
}

/** Parse xl/sharedStrings.xml into an index -> string table. */
function parseSharedStrings(xml) {
  const table = [];
  if (!xml) return table;
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    table.push(m[1] === undefined ? '' : joinTextRuns(m[1]));
  }
  return table;
}

// ---------------------------------------------------------------------------
// 数字格式（styles.xml）—— 把"日期格式的数值单元格"渲染成人类可读文本
// ---------------------------------------------------------------------------

/**
 * ECMA-376 内置的日期/时间 numFmtId。
 * 这些 id 没有 formatCode，必须靠 id 段判断。
 */
const BUILTIN_DATE_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

/**
 * 判断一个 formatCode 是否是日期/时间格式。
 *
 * 做法：先剥掉引号字面量、方括号段（[红色]、[$-409]）、转义符，
 * 剩下的字符里只要出现 y/m/d/h/s 就认为是日期时间格式
 * （m 也可能是"月"或"分"，两者都是日期时间语义，不影响判断）。
 */
function isDateFormatCode(code) {
  if (!code) return false;
  const stripped = String(code)
    .replace(/"[^"]*"/g, '')      // "月" 这类字面量
    .replace(/\[[^\]]*\]/g, '')   // [Red] [$-409]
    .replace(/\\./g, '')          // \. 转义
    .replace(/_.|\*./g, '');      // _x 占位、*x 填充
  return /[ymdhs]/i.test(stripped);
}

/**
 * 解析 styles.xml，得出「单元格样式索引 s -> 数字格式码」，
 * 并标出哪些是日期格式。
 *
 * @returns {{numFmtOfStyle:Map<number,string>, dateStyles:Set<number>}}
 */
function parseStyles(xml) {
  const numFmtOfStyle = new Map();
  const dateStyles = new Set();
  if (!xml) return { numFmtOfStyle, dateStyles };

  // 自定义格式：numFmtId -> formatCode
  const custom = new Map();
  for (const m of xml.matchAll(/<numFmt\b([^>]*)\/?>/g)) {
    const id = Number(attr(m[1], 'numFmtId'));
    const code = attr(m[1], 'formatCode');
    if (Number.isFinite(id)) custom.set(id, code === null ? '' : decodeXmlEntities(code));
  }

  // cellXfs 里的 xf 顺序 = 单元格 s 属性的索引
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);
  if (!xfs) return { numFmtOfStyle, dateStyles };

  const list = xfs[1].match(/<xf\b[^>]*?\/>|<xf\b[^>]*?>[\s\S]*?<\/xf>/g) || [];
  list.forEach((xf, i) => {
    const idAttr = /\bnumFmtId="(\d+)"/.exec(xf);
    const id = idAttr ? Number(idAttr[1]) : 0;
    const code = custom.has(id) ? custom.get(id) : '';
    numFmtOfStyle.set(i, code || (BUILTIN_DATE_IDS.has(id) ? `__builtin_${id}` : ''));
    if (BUILTIN_DATE_IDS.has(id) || isDateFormatCode(code)) dateStyles.add(i);
  });

  return { numFmtOfStyle, dateStyles };
}

/** Excel 的 1900 日期系统基准（含著名的 1900 闰年 bug 补偿） */
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30)
const DAY_MS = 86400000

/**
 * 把 Excel 日期序列号转成 Date（UTC 语义，避免本地时区把日期挪一天）。
 */
function serialToDate(serial) {
  return new Date(EXCEL_EPOCH_MS + Math.round(serial * DAY_MS))
}

/**
 * 把日期序列号渲染成文本。
 *
 * 为什么要做这一步：源表里的日期往往存成"数值 + 日期数字格式"
 * （例如 G8 存 46289，显示成 2026/9/24）。旧实现只取字面值，
 * 汇总后就变成裸数字 46289，观感完全变了。
 *
 * 这里不追求 100% 复刻 Excel 的格式引擎，只保证**人读起来正确、稳定**：
 *   · 有整数天 + 有小数 → 日期 + 时间
 *   · 只有整数天        → 只用日期
 *   · 只有小数（<1）    → 只用时间
 *
 * @param {number} serial
 * @param {string} [code] formatCode，用来判断是否需要带时间
 */
function formatSerialAsDate(serial, code) {
  if (!Number.isFinite(serial)) return String(serial)
  const days = Math.floor(serial)
  // 用四舍五入到秒，避免 9.2799999999999994 这类浮点尾巴
  const fracSeconds = Math.round((serial - days) * 86400)
  const hasTime = fracSeconds > 0
  const wantsTime = /[hs]/i.test(String(code || '')) || hasTime

  const d = serialToDate(days)
  const y = d.getUTCFullYear()
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0')
  const da = String(d.getUTCDate()).padStart(2, '0')
  const datePart = `${y}-${mo}-${da}`

  if (!wantsTime) return datePart

  const total = ((fracSeconds % 86400) + 86400) % 86400
  const hh = String(Math.floor(total / 3600)).padStart(2, '0')
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  const timePart = ss === '00' ? `${hh}:${mm}` : `${hh}:${mm}:${ss}`

  return hasTime || days > 0 ? `${datePart} ${timePart}` : timePart
}

/**
 * 把数值渲染成"Excel 常规格式"那样人看的文本。
 *
 * 为什么需要：有些源表里的值本身就是 IEEE754 的近似值，
 * XML 里写着 `9.2799999999999994`（Excel 内部存的就是这个），
 * Excel 按"常规"格式**显示**成 `9.28`。我们若不处理，汇总后就露出长尾巴，
 * 观感与源表不一致（用户明确报过这个问题）。
 *
 * 做法：用 15 位有效数字（IEEE754 双精度可保证的位数）再掐掉尾零，
 * 既消除浮点噪声，又不会把 0.333333333333333 这类真实精度弄丢。
 *
 * @param {string} raw XML 里的原始字面量
 * @returns {string}
 */
function generalNumberText(raw) {
  const s = String(raw).trim()
  // 只处理普通十进制（带 e/E 的科学计数法原样保留）
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return s
  const n = Number(s)
  if (!Number.isFinite(n)) return s

  let out = n.toPrecision(15)
  if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '')
  else if (out.includes('e')) out = String(n)

  // 归一化 "-0" 与首尾（toPrecision 可能给出 "1.23000000000000e+2"）
  if (/e/i.test(out)) out = String(n)
  return out === '-0' ? '0' : out
}

// ---------------------------------------------------------------------------
// Workbook / relationship parsing
// ---------------------------------------------------------------------------

/**
 * Worksheet names in workbook order, plus r:id -> target map from the rels part.
 * @returns {{names:string[], byRid:Map<string,string>}}
 */
function parseWorkbook(xml, relsXml) {
  const names = [];
  const ridOrder = [];
  const byRid = new Map();

  if (xml) {
    const re = /<sheet\b([^>]*)\/?>/g;
    let m;
    while ((m = re.exec(xml)) !== null) {
      const a = m[1];
      const name = attr(a, 'name');
      const rid = attr(a, 'r:id') || attr(a, 'id');
      names.push(name === null ? '' : decodeXmlEntities(name));
      ridOrder.push(rid);
    }
  }

  if (relsXml) {
    const re = /<Relationship\b([^>]*)\/?>/g;
    let m;
    while ((m = re.exec(relsXml)) !== null) {
      const a = m[1];
      const id = attr(a, 'Id');
      const target = attr(a, 'Target');
      if (!id || !target) continue;
      let t = target.replace(/\\/g, '/');
      if (t.startsWith('/')) t = t.replace(/^\/+/, '');
      else t = 'xl/' + t.replace(/^\.\//, '');
      byRid.set(id, normalizeName(t));
    }
  }

  return { names, ridOrder, byRid };
}

/** Fallback: lowest-numbered xl/worksheets/sheetN.xml entry. */
function lowestNumberedSheet(archive) {
  let best = null;
  let bestNum = Infinity;
  for (const name of archive.entryNames()) {
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    if (n < bestNum) {
      bestNum = n;
      best = name;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Worksheet parsing
// ---------------------------------------------------------------------------

/** "C5" -> 2 (zero-based column index). Returns -1 when there is no column part. */
function columnIndexFromRef(ref) {
  if (!ref) return -1;
  let n = 0;
  let seen = false;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c >= 65 && c <= 90) { n = n * 26 + (c - 64); seen = true; }
    else if (c >= 97 && c <= 122) { n = n * 26 + (c - 96); seen = true; }
    else break;
  }
  return seen ? n - 1 : -1;
}

/**
 * Parse a worksheet XML part into rows of strings.
 *
 * 日期样式单元格会被**渲染成可读文本**（46289 → "2026-09-24"），
 * 否则汇总后日期会变成裸数字，观感与源表不一致。
 *
 * @param {string} xml
 * @param {string[]} sharedStrings
 * @param {{numFmtOfStyle?:Map<number,string>, dateStyles?:Set<number>}} [styles]
 * @returns {string[][]}
 */
function parseWorksheet(xml, sharedStrings, styles) {
  const dateStyles = (styles && styles.dateStyles) || new Set();
  const numFmtOfStyle = (styles && styles.numFmtOfStyle) || new Map();
  const rows = [];
  let maxWidth = 0;

  // Handles both <row ...>...</row> and the self-closing <row .../> form.
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rowMatch;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const body = rowMatch[2] === undefined ? '' : rowMatch[2];
    const cells = [];
    let nextCol = 0;

    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(body)) !== null) {
      const attrs = cm[1] || '';
      const inner = cm[2] === undefined ? '' : cm[2];

      const ref = attr(attrs, 'r');
      const col = columnIndexFromRef(ref);
      const idx = col >= 0 ? col : nextCol;
      nextCol = idx + 1;

      if (idx > maxWidth - 1) maxWidth = idx + 1;

      const t = attr(attrs, 't');
      let value = '';

      if (t === 'inlineStr') {
        const isM = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner);
        if (isM) value = joinTextRuns(isM[1]);
      } else {
        const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        if (vM) {
          const raw = decodeXmlEntities(vM[1]);
          if (t === 's') {
            const si = parseInt(raw, 10);
            value = Number.isInteger(si) && si >= 0 && si < sharedStrings.length
              ? sharedStrings[si]
              : '';
          } else if (t === 'b') {
            value = (raw.trim() === '1' || raw.trim().toLowerCase() === 'true') ? 'TRUE' : 'FALSE';
          } else {
            // 纯数值（t 为空 / 'n'）：
            //   · 日期格式 → 渲染成可读日期（46289 → 2026-09-24）
            //   · 其它     → 按"常规格式"消除 IEEE754 浮点噪声（9.27999… → 9.28）
            // 字符串/布尔/公式串一律不碰。
            const isNumeric = t == null || t === 'n';
            const sIdx = Number(attr(attrs, 's'));
            const hasStyle = Number.isFinite(sIdx);
            if (isNumeric && hasStyle && dateStyles.has(sIdx)) {
              const n = Number(raw);
              value = Number.isFinite(n) && raw.trim() !== ''
                ? formatSerialAsDate(n, numFmtOfStyle.get(sIdx))
                : raw;
            } else if (isNumeric) {
              value = generalNumberText(raw);
            } else {
              value = raw;
            }
          }
        }
      }

      // Write at the exact column, filling gaps with empty strings.
      while (cells.length < idx) cells.push('');
      cells[idx] = value;
    }

    rows.push(cells);
  }

  // Pad every row to the sheet's widest row and drop fully-empty trailing rows.
  for (const r of rows) {
    while (r.length < maxWidth) r.push('');
  }
  while (rows.length > 0 && rows[rows.length - 1].every((v) => v === '')) rows.pop();

  return rows;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * 按名称或索引定位工作表部件路径。
 * @param {string|number} [sheet] 表名 或 0 基索引；省略 = 第一个工作表
 */
function resolveSheetPath(archive, wb, sheet, filePath) {
  let idx = 0;
  if (typeof sheet === 'number') {
    idx = sheet < 0 ? wb.names.length + sheet : sheet;
  } else if (typeof sheet === 'string' && sheet) {
    idx = wb.names.indexOf(sheet);
    if (idx === -1) {
      throw new Error(
        `xlsx-reader: 找不到工作表 "${sheet}"（${filePath}）；可用: ${wb.names.join(', ')}`
      );
    }
  }

  const candidates = [];
  const rid = wb.ridOrder[idx];
  const target = rid ? wb.byRid.get(rid) : null;
  if (target) candidates.push(target);
  candidates.push(`xl/worksheets/sheet${idx + 1}.xml`);
  candidates.push('xl/worksheets/sheet1.xml');
  for (const c of candidates) if (c && archive.has(c)) return c;

  const fallback = lowestNumberedSheet(archive);
  if (fallback) return fallback;
  throw new Error('xlsx-reader: no worksheet part found in ' + filePath);
}

/**
 * Read a worksheet of an .xlsx file.
 * @param {string} filePath
 * @param {string|number} [sheet] 表名（如 "group"）或 0 基索引；省略则取第一个工作表
 * @returns {string[][]} rows of cell values as strings
 */
function readSheetRows(filePath, sheet) {
  const archive = openArchive(prepareInput(filePath));
  const sharedStrings = parseSharedStrings(archive.text('xl/sharedStrings.xml'));

  const wb = parseWorkbook(
    archive.text('xl/workbook.xml'),
    archive.text('xl/_rels/workbook.xml.rels')
  );

  const sheetPath = resolveSheetPath(archive, wb, sheet, filePath);
  const xml = archive.text(sheetPath);
  if (xml === null) throw new Error('xlsx-reader: missing worksheet part ' + sheetPath);

  // 数字格式用来把"日期样式的数值"渲染成可读日期（见 parseStyles）
  const styles = parseStyles(archive.text('xl/styles.xml'));
  return parseWorksheet(xml, sharedStrings, styles);
}

/**
 * Worksheet names in workbook order.
 * @param {string} filePath
 * @returns {string[]}
 */
function readSheetNames(filePath) {
  const archive = openArchive(prepareInput(filePath));
  const wb = parseWorkbook(
    archive.text('xl/workbook.xml'),
    archive.text('xl/_rels/workbook.xml.rels')
  );
  return wb.names;
}

module.exports = { readSheetRows, readSheetNames };
