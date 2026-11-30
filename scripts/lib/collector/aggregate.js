'use strict';

/**
 * aggregate.js — 多份提交的 .xlsx 汇总器（零依赖，CommonJS）
 *
 * 设计要点：
 *   - 只使用 Node 内置模块；读写全部复用仓库已有的零依赖实现：
 *       ../xlsx-reader.js  -> readSheetRows(filePath[, sheet]) / readSheetNames(filePath)
 *       ../xlsx-writer.js  -> writeXlsx(filePath, [{ name, rows }])
 *   - 以「样表」的表头作为基准列顺序（canonical）。
 *   - 各学院提交的列 **按表头名匹配**（不是按位置），允许乱序、缺列、多列。
 *   - 单个文件读取失败 / 找不到表头 **不会中断** 汇总：记录到 perFile[].error + warnings。
 *
 * 输出工作表名：固定为 "汇总"（长度 2，远小于 Excel 的 31 字符上限；如需改名请改 SHEET_NAME）。
 *
 * ---------------------------------------------------------------------------
 * 表头归一化规则（用于列名匹配，normalizeHeader）
 * ---------------------------------------------------------------------------
 *   1. 去掉首尾空白；
 *   2. 删除换行符（\r\n 等），内部连续空白（含全角空格 \\u3000）折叠为单个半角空格；
 *   3. 全角字符转半角：U+FF01..U+FF5E 减 0xFEE0；U+3000 转半角空格；
 *      （因此全角 "＊ＵＳＥＲ" -> "*USER"）
 *   4. 去掉末尾的 "*"（含全角 ＊ 转换后的结果，允许连续多个）；
 *   5. 转小写。
 *   两个表头归一化后相等即视为同一列；同一份文件中出现重复列名时取 **第一次出现** 的那一列。
 */

const fs = require('node:fs');
const path = require('node:path');

const { readSheetRows } = require('../xlsx-reader');
const { writeXlsx } = require('../xlsx-writer');

/** 输出工作表的名称（固定值，见文件头说明）。 */
const SHEET_NAME = '汇总';

/** findHeaderRow 只在前 N 行里找表头。 */
const HEADER_SEARCH_LIMIT = 10;

/** 表头行至少要有的非空单元格数量。 */
const HEADER_MIN_CELLS = 3;

// ---------------------------------------------------------------------------
// 表头工具
// ---------------------------------------------------------------------------

/**
 * 把任意值转成字符串并去掉首尾空白。
 * @param {unknown} v
 * @returns {string}
 */
function toText(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

/**
 * 全角 -> 半角：U+FF01..U+FF5E 平移到 ASCII，U+3000 视为空格。
 * @param {string} s
 * @returns {string}
 */
function toHalfWidth(s) {
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 0xff01 && cp <= 0xff5e) out += String.fromCodePoint(cp - 0xfee0);
    else if (cp === 0x3000) out += ' ';
    else out += ch;
  }
  return out;
}

/**
 * 表头归一化（规则见文件头注释）。
 * @param {unknown} name
 * @returns {string}
 */
function normalizeHeader(name) {
  let s = toText(name);
  if (!s) return '';
  s = s.replace(/[\r\n\u2028\u2029]+/g, ' '); // 删除换行 -> 空格
  s = toHalfWidth(s);                         // 全角转半角
  s = s.replace(/[\s\u3000]+/g, ' ').trim();  // 折叠内部空白
  s = s.replace(/\*+$/, '').trim();           // 去掉末尾 *
  return s.toLowerCase();
}

/**
 * 统计一行里的非空单元格数量。
 * @param {unknown[]} row
 * @returns {number}
 */
function countNonEmpty(row) {
  if (!Array.isArray(row)) return 0;
  let n = 0;
  for (const cell of row) if (toText(cell) !== '') n++;
  return n;
}

/**
 * 表头行定位的核心实现：在前 10 行内取「非空单元格最多」的行；
 * 并列时取最靠前的一行；该行的非空单元格数必须 >= minCells。
 * @param {unknown[][]} rows
 * @param {number} minCells
 * @returns {number} 0 基行号，找不到为 -1
 */
function locateHeaderRow(rows, minCells) {
  if (!Array.isArray(rows) || rows.length === 0) return -1;

  const limit = Math.min(HEADER_SEARCH_LIMIT, rows.length);
  let bestIndex = -1;
  let bestCount = 0;

  for (let i = 0; i < limit; i++) {
    const n = countNonEmpty(rows[i]);
    if (n > bestCount) {
      bestCount = n;
      bestIndex = i;
    }
  }

  if (bestIndex < 0 || bestCount < minCells) return -1;
  return bestIndex;
}

/**
 * 解析表头行的用户指定值。
 *
 * 支持两种写法，都可选：
 *   - 纯数字 `2`      → 固定用第 2 行（1 基，用户视角）
 *   - `"auto"` / 空   → 自动定位（取前 10 行里非空最多的那行）
 *
 * ⚠️ 为什么要这个开关：**有些表第 1 行是标题、第 2 行才是表头**
 *    （如「XX学院2026年奖学金信息表」这种合并单元格大标题）。
 *    自动定位在"标题行比表头行字少"时一般能猜对，但
 *    「标题行本身也写满了很多格子」时就会猜错，必须能人工钉死。
 *
 * @param {unknown} v 任务里的 headerRow 字段
 * @returns {number|'auto'} 0 基行号，或 'auto'
 */
function parseHeaderRowSpec(v) {
  if (v === null || v === undefined || v === '') return 'auto'
  if (typeof v === 'string' && /^auto$/i.test(v.trim())) return 'auto'
  const n = Number(v)
  if (Number.isFinite(n) && n >= 1) return Math.floor(n) - 1 // 1 基 → 0 基
  return 'auto'
}

/**
 * 定位表头行（带指定值）。
 *
 * - `spec` 是数字（0 基）→ 直接用它，但仍然校验那一行非空；
 *   指定行读不出内容时**降级为自动定位**并给出警告，而不是整份丢掉。
 * - `spec` 是 'auto'      → 自动：前 10 行里非空最多、并列取最靠前的，
 *   且至少 minCells 个非空单元格。
 *
 * @param {unknown[][]} rows
 * @param {object} [opts]
 * @param {number|'auto'} [opts.spec] 用户指定的表头行（0 基）或 'auto'
 * @param {number} [opts.minCells]
 * @returns {{index:number, source:'指定'|'自动'|'指定失效转自动', warn:string|null}}
 */
function resolveHeaderRow(rows, { spec = 'auto', minCells = HEADER_MIN_CELLS } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { index: -1, source: '自动', warn: null }
  }

  if (typeof spec === 'number') {
    if (spec >= 0 && spec < rows.length && countNonEmpty(rows[spec]) > 0) {
      return { index: spec, source: '指定', warn: null }
    }
    const auto = locateHeaderRow(rows, minCells)
    return {
      index: auto,
      source: '指定失效转自动',
      warn:
        `指定表头为第 ${spec + 1} 行，但该行是空的或超出范围（共 ${rows.length} 行）` +
        `，已自动改用第 ${auto === -1 ? '?' : auto + 1} 行。请检查任务的表头行设置。`,
    }
  }

  return { index: locateHeaderRow(rows, minCells), source: '自动', warn: null }
}

/**
 * 找表头行（自动规则）。保留原签名，老代码不受影响。
 * @param {unknown[][]} rows
 * @returns {number} 0 基行号，找不到为 -1
 */
function findHeaderRow(rows) {
  return locateHeaderRow(rows, HEADER_MIN_CELLS);
}

/**
 * 读取某个文件的表头行（已 trim）。任何失败都返回 []，不抛异常。
 * @param {string} filePath
 * @param {string|number} [sheet]
 * @param {number|'auto'} [spec] 指定表头行（0 基）或 'auto'
 * @returns {string[]}
 */
function readHeaderRow(filePath, sheet, spec = 'auto') {
  try {
    const rows = readSheetRows(filePath, sheet);
    const { index } = resolveHeaderRow(rows, { spec });
    if (index === -1) return [];
    return (rows[index] || []).map(toText);
  } catch {
    return [];
  }
}

/**
 * 表头预览：把一个样表的前若干行原样读出来，供 GUI 展示、
 * 让人确认「表头到底是第几行」。
 *
 * @param {string} filePath
 * @param {object} [opts]
 * @param {string|number} [opts.sheet]
 * @param {number} [opts.limit] 最多返回几行（默认 8）
 * @param {number} [opts.maxCols] 每行最多几列（默认 15，防止超宽表撑爆界面）
 * @param {number|'auto'} [opts.spec] 当前指定的表头行，用于标注"这就是表头"
 * @returns {{rows:string[][], limit:number, maxCols:number, autoIndex:number,
 *            resolvedIndex:number, source:string, warn:string|null, truncatedRows:boolean}}
 */
function previewHeaderRows(filePath, { sheet, limit = 8, maxCols = 15, spec = 'auto' } = {}) {
  let rows = [];
  try {
    rows = readSheetRows(filePath, sheet);
  } catch {
    return {
      rows: [], limit, maxCols, autoIndex: -1, resolvedIndex: -1,
      source: '自动', warn: '读取失败', truncatedRows: false,
    };
  }
  const auto = locateHeaderRow(rows, HEADER_MIN_CELLS);
  const res = resolveHeaderRow(rows, { spec });
  const out = [];
  const n = Math.min(limit, rows.length);
  for (let i = 0; i < n; i++) {
    out.push((rows[i] || []).slice(0, maxCols).map(toText));
  }
  return {
    rows: out,
    limit,
    maxCols,
    autoIndex: auto,
    resolvedIndex: res.index,
    source: res.source,
    warn: res.warn,
    truncatedRows: rows.length > limit,
    totalRows: rows.length,
  };
}

// ---------------------------------------------------------------------------
// 内部小工具
// ---------------------------------------------------------------------------

/** 某行是否整行为空（trim 后全为 ''） */
function isBlankRow(row) {
  return countNonEmpty(row) === 0;
}

/**
 * 建立「归一化列名 -> 列下标」的映射，重复列名取第一次出现。
 * @param {unknown[]} header
 * @returns {Map<string, number>}
 */
function buildColumnIndex(header) {
  const map = new Map();
  if (!Array.isArray(header)) return map;
  for (let i = 0; i < header.length; i++) {
    const key = normalizeHeader(header[i]);
    if (!key) continue;
    if (!map.has(key)) map.set(key, i);
  }
  return map;
}

// ---------------------------------------------------------------------------
// 标题行 / 签名栏（表头之外的多余行）
// ---------------------------------------------------------------------------

/** 签名栏关键词（归一化后做「包含」判断，命中一个就算签名格） */
const SIGNATURE_WORDS = [
  // 签字/盖章类
  '签字', '签名', '签章', '盖章', '盖章处', '公章',
  // 审批签批类（表尾签批栏常见）
  '负责人', '管理员', '责任人', '填报人', '填表人', '制表人',
  '审核人', '审批人', '经办人', '申请人', '批准人', '批准',
  '意见', '签批',
  // 日期类（签名栏几乎必带）
  '日期', '年月日', '时间',
];

/**
 * 单个单元格像不像签名栏文案（用于把签名文字从列名里剔掉）。
 *
 * 与 isSignatureRow 的区别：这个只看一格，所以门槛更低 ——
 * 只要这一格含签名类关键词就算。用在"表头里混进签名"这种补救场景。
 *
 * @param {unknown} cell
 * @returns {boolean}
 */
function looksLikeSignatureLabel(cell) {
  const c = normalizeHeader(cell);
  if (!c) return false;
  return SIGNATURE_WORDS.some((w) => c.includes(normalizeHeader(w)));
}

/**
 * 某一行是不是签名栏。
 *
 * 判定规则（宽松，宁可多判也不要漏）：
 *   · 整行只有 1 个非空单元格，且这个单元格里含签名类关键词 → 是
 *     （表格里「负责人签字：____」通常是合并单元格，读出来就是 1 个格子）
 *   · 或者这一行出现了 >= 2 个**像签名的格子** → 是
 *     （「部门负责人签字：＿＿  日期：＿＿」这种横排签名栏，
 *       注意是两个格子各含一个关键词，不是同一个格子出现两次）
 *
 * ⚠️ 为什么不按"关键词种类数"判：真实表里常见
 *    `["","日期：","","","","日期：","","",""]` —— 两格都是"日期"，
 *    种类只有 1 种但这是标准签名栏。按种类判会漏。
 *
 * 注意：**数据行一般不会中招** —— 数据行的每一格都是人名/数字/班级，
 * 除非某个学生真的叫「负责人」，这种情况用户可以手动把该行排除。
 *
 * @param {unknown[]} row
 * @returns {boolean}
 */
function isSignatureRow(row) {
  if (!Array.isArray(row)) return false;
  const cells = row.map((c) => normalizeHeader(c)).filter(Boolean);
  if (cells.length === 0) return false;

  const hitCells = cells.filter((c) => SIGNATURE_WORDS.some((w) => c.includes(normalizeHeader(w))));
  if (cells.length === 1) return hitCells.length >= 1;
  return hitCells.length >= 2;
}

/**
 * 解析「标题行」「签名栏」的行号设置。
 *
 * 支持三种写法，都允许为空：
 *   · `"auto"` / 空 / undefined  → 自动识别
 *   · 数字 `1`                   → 固定第 1 行（1 基）
 *   · 数组 `[3,4]`               → 固定第 3、4 行（1 基，**签名栏可能是多行**）
 *
 * @param {unknown} v
 * @param {{autoOnNaN?:boolean}} [opts] 解析不出时是否退回 'auto'（默认 true）
 * @returns {'auto'|number[]} 1 基行号数组，或 'auto'
 */
function parseRowSpecList(v) {
  if (v === null || v === undefined || v === '') return 'auto';
  if (typeof v === 'string' && /^auto$/i.test(v.trim())) return 'auto';
  const arr = Array.isArray(v) ? v : [v];
  const out = [];
  for (const x of arr) {
    const n = Number(x);
    if (Number.isFinite(n) && n >= 1) out.push(Math.floor(n));
  }
  return out.length ? [...new Set(out)].sort((a, b) => a - b) : 'auto';
}

/**
 * 自动识别标题行（表头**上方**的内容行）。
 *
 * 收集器不会去猜哪行是"大标题"，只做一件确定的事：
 * 把表头**上方**那些非空行原样收下来（合并单元格的标题读出来通常只占 1 格）。
 * 汇总时取**所有文件里最长的那一组**，只出现一次。
 *
 * @param {unknown[][]} rows
 * @param {number} headerIdx 表头行的 0 基下标
 * @returns {number[]} 0 基下标数组（升序）
 */
function detectTitleRows(rows, headerIdx) {
  if (!Array.isArray(rows) || !Number.isInteger(headerIdx) || headerIdx <= 0) return [];
  const out = [];
  for (let i = 0; i < headerIdx; i++) {
    if (!isBlankRow(rows[i])) out.push(i);
  }
  return out;
}

/**
 * 自动识别签名栏（表头**下方**的签名行）。
 *
 * 策略分两层，先严后松：
 *
 *  ① **尾部连续**（首选）：从最后一行往上走，跳过尾部空行，收集连续的签名行，
 *     遇到第一行"不像签名"的就停。这是最常见也最可靠的形状。
 *
 *  ② **尾部窗口**（兜底）：有些表在签名行下面还有零星内容（比如示例E学院那份
 *     签名下面还跟着"日期："占位、或者末尾有说明性文字），导致 ① 直接断掉。
 *     这时在**表格后 1/3 区域**里找签名行，但要求：
 *       · 命中行必须落在数据区的后段（不能是表头附近）；
 *       · 从第一个命中行到末尾，命中的行必须占多数，
 *         这样中间偶尔出现"负责人"字样的真实数据不会被误切。
 *
 * @param {unknown[][]} rows 整张表
 * @param {number} headerIdx 表头行的 0 基下标
 * @returns {number[]} 0 基下标数组（升序）
 */
function detectSignatureRows(rows, headerIdx) {
  if (!Array.isArray(rows) || !Number.isInteger(headerIdx) || headerIdx < 0) return []

  // ① 尾部连续
  const tail = []
  for (let i = rows.length - 1; i > headerIdx; i--) {
    if (isBlankRow(rows[i])) continue
    if (!isSignatureRow(rows[i])) break
    tail.push(i)
  }
  if (tail.length) return tail.sort((a, b) => a - b)

  // ② 尾部窗口兜底
  const bodyStart = headerIdx + 1
  const bodyLen = rows.length - bodyStart
  if (bodyLen < 3) return []

  const candidates = []
  for (let i = bodyStart; i < rows.length; i++) {
    if (isSignatureRow(rows[i])) candidates.push(i)
  }
  if (!candidates.length) return []

  const first = candidates[0]
  const span = rows.length - first
  // 命中行必须占"从它到末尾"这段的多数，否则宁可不动（保守）
  if (candidates.length * 2 < span) return []
  // 而且不能落到数据区太靠前的位置
  if (first < bodyStart + Math.floor(bodyLen / 2)) return []

  return candidates
}

/** 生成人类可读的错误信息。 */
function errText(err) {
  if (!err) return 'unknown error';
  return err.message ? `${err.name || 'Error'}: ${err.message}` : String(err);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 把多份提交文件汇总成一个工作簿。
 *
 * @param {object} options
 * @param {string} options.samplePath          样表路径（决定基准列顺序）
 * @param {Array<{college:string, filePath:string}>} options.files 提交列表
 * @param {string} options.outputPath          输出 .xlsx 路径
 * @param {string} [options.collegeColumnName='来源学院'] 学院列名
 * @param {boolean} [options.includeCollegeColumn=true]   是否在最前面插入学院列
 * @param {'append'|'drop'} [options.extraColumns='append'] 非基准列的处置方式
 * @param {number|'auto'} [options.headerRow='auto'] 表头在第几行（1 基）或 'auto'。
 *        各学院交回的表通常同构，所以默认**对所有文件用同一个值**；
 *        需要逐文件不同时用 headerRowByFile。
 * @param {Object<string, number|'auto'>} [options.headerRowByFile]
 *        按文件路径覆盖表头行（例如某个学院多加了一行表头）。
 * @param {number[]|'auto'} [options.titleRows='auto']
 *        标题行在第几行（1 基，可多个），'auto' = 表头上方所有非空行。
 * @param {number[]|'auto'} [options.signatureRows='auto']
 *        签名栏在第几行（1 基，可多个），'auto' = 表格结尾连续的签名行。
 * @param {boolean} [options.keepTitle=true]     是否把标题搬进汇总（只出现一次）
 * @param {boolean} [options.keepSignature=true] 是否把签名栏搬进汇总（只留一组空行）
 * @returns {{
 *   ok: boolean,
 *   outputPath: string,
 *   header: string[],
 *   rowCount: number,
 *   titleRowsOut: number[],
 *   headerRowOut: number,
 *   footerRowsOut: number[],
 *   perFile: Array<{college:string,filePath:string,rowCount:number,matchedColumns:string[],
 *                   missingColumns:string[],extraColumns:string[],error:string|null,
 *                   headerRow:number,titleRows:number[],signatureRows:number[],
 *                   titleText:string[],signatureText:string[]}>,
 *   warnings: string[],
 * }}
 */
function mergeSubmissions(options) {
  const opts = options || {};
  const samplePath = typeof opts.samplePath === 'string' ? opts.samplePath : '';
  const files = Array.isArray(opts.files) ? opts.files : [];
  const outputPath = typeof opts.outputPath === 'string' ? opts.outputPath : '';
  const collegeColumnName = toText(opts.collegeColumnName) || '来源学院';
  const includeCollegeColumn = opts.includeCollegeColumn !== false;
  const extraMode = opts.extraColumns === 'drop' ? 'drop' : 'append';
  // 表头行：默认自动；任务里钉死了一个值就对所有文件生效
  const specRaw = parseHeaderRowSpec(opts.headerRow);
  const specByFile = opts.headerRowByFile && typeof opts.headerRowByFile === 'object' ? opts.headerRowByFile : {};
  // 标题行 / 签名栏：同样默认自动，可以钉死成一组行号
  const titleSpec = parseRowSpecList(opts.titleRows);
  const signSpec = parseRowSpecList(opts.signatureRows);
  // 是否把标题/签名搬进汇总；关掉就纯粹"只汇总数据"
  const keepTitle = opts.keepTitle !== false;
  const keepSignature = opts.keepSignature !== false;

  const warnings = [];
  const perFile = [];

  // --- 1. 基准表头 ---------------------------------------------------------
  let canonical = readHeaderRow(samplePath, undefined, specRaw);
  if (canonical.length === 0) {
    warnings.push(
      `样表不可用或未找到表头行，无法确定基准列顺序：${samplePath || '(未提供 samplePath)'}`
    );
  }

  // --- 2. 逐个文件读取与列匹配 --------------------------------------------
  /** @type {Array<{college:string,filePath:string,header:string[],rows:string[][],colIndex:Map<string,number>,missing:string[],extra:string[]}>} */
  const parsed = [];

  files.forEach((entry, i) => {
    const college = toText(entry && entry.college);
    const filePath = toText(entry && entry.filePath);
    const record = {
      college,
      filePath,
      rowCount: 0,
      matchedColumns: [],
      missingColumns: [],
      extraColumns: [],
      error: null,
    };

    let rows;
    try {
      rows = readSheetRows(filePath);
    } catch (err) {
      record.error = errText(err);
      perFile.push(record);
      warnings.push(`跳过 ${college || `#${i + 1}`}（${filePath}）：读取失败 — ${record.error}`);
      return;
    }

    // 该文件的表头行：优先用它自己的覆盖值，否则用任务级设置
    const spec = Object.prototype.hasOwnProperty.call(specByFile, filePath)
      ? parseHeaderRowSpec(specByFile[filePath])
      : specRaw;

    // 指定了行号就尊重它（取不到再降级自动）；否则自动定位。
    // 自动定位分两档：严格（>= 3 个非空单元格）优先；
    // 某些学院确实只提交了 2 列（缺列），此时用宽松规则兜底
    // （仍然取「非空最多且最靠前」的那一行，只要它非空即可），
    // 这样「缺列」不会被误判成「没有表头」而整份丢弃。
    const resolved = resolveHeaderRow(rows, { spec });
    let headerIdx = resolved.index;
    let lenient = false;
    if (resolved.warn) warnings.push(`${college || `#${i + 1}`}（${filePath}）：${resolved.warn}`);
    if (headerIdx === -1 && typeof spec !== 'number') {
      headerIdx = locateHeaderRow(rows, 1);
      lenient = headerIdx !== -1;
    }
    if (headerIdx === -1) {
      record.error = typeof spec === 'number'
        ? `指定的表头行（第 ${spec + 1} 行）取不到内容，且自动定位也失败`
        : `未找到表头行（前 ${HEADER_SEARCH_LIMIT} 行中没有任何一行包含 >= ${HEADER_MIN_CELLS} 个非空单元格）`;
      perFile.push(record);
      warnings.push(`跳过 ${college || `#${i + 1}`}（${filePath}）：${record.error}`);
      return;
    }
    record.headerRow = headerIdx + 1; // 1 基，方便展示

    // 从表头行取列名；如果基准表头缺失，用第一个成功读取的提交表头兜底。
    //
    // ⚠️ 关键：签名栏如果紧贴表头下方（表里一行数据都没有时才这样），
    //    `locateHeaderRow` 可能把「表头 + 签名」这一整块当成多行表头，
    //    于是签名文字（"负责人签字："）会被当成一个**列名**混进汇总，
    //    结果就是汇总表凭空多出一列、且只出现一次但位置很怪。
    //    这里把签名文字从列名里剔掉，确保"列名"只来自真正的表头。
    let rawHeader = (rows[headerIdx] || []).map(toText);
    {
      const cleaned = rawHeader.map((label) => (looksLikeSignatureLabel(label) ? '' : label));
      if (cleaned.some((c, k) => c === '' && rawHeader[k] !== '')) {
        warnings.push(
          `${college || `#${i + 1}`}（${filePath}）第 ${headerIdx + 1} 行里混有签名栏内容，已从列名中剔除。` +
          `如果整行都是签名，请手动指定表头行。`
        );
        rawHeader = cleaned;
      }
    }
    if (lenient) {
      warnings.push(
        `${college || `#${i + 1}`}（${filePath}）表头只有 ${countNonEmpty(rawHeader)} 个非空单元格（< ${HEADER_MIN_CELLS}），已按宽松规则识别第 ${headerIdx + 1} 行为表头。`
      );
    }
    if (canonical.length === 0 && parsed.length === 0) {
      canonical = rawHeader.filter((h) => h !== '');
      warnings.push(`已改用第一个可读提交的表头作为基准列顺序（${filePath}）。`);
    }

    const colIndex = buildColumnIndex(rawHeader);

    // --- 把「标题行」「签名栏」从数据里切出去 ---------------------------------
    // 标题行 = 表头**上方**的非空行；签名栏 = 表格**结尾**的连续签名行。
    // 不切的话数据行会一直取到文件末尾，签名（负责人签字/日期）就被当成
    // 一条数据行混进汇总，每个学院来一份，格式就乱了。
    const explicitTitle = titleSpec === 'auto' ? null : titleSpec.map((n) => n - 1);
    const explicitSign = signSpec === 'auto' ? null : signSpec.map((n) => n - 1);

    const titleIdxs = (explicitTitle || detectTitleRows(rows, headerIdx))
      .filter((i) => i >= 0 && i < headerIdx && !isBlankRow(rows[i]));

    const bodyEndExclusive = rows.length; // 签名栏之前的数据边界
    let signIdxs = [];
    if (explicitSign) {
      signIdxs = explicitSign.filter((i) => i >= 0 && i < rows.length && i > headerIdx);
    } else {
      signIdxs = detectSignatureRows(rows, headerIdx);
    }
    const firstSign = signIdxs.length ? signIdxs[0] : rows.length;

    const dataRows = rows
      .slice(headerIdx + 1, firstSign)
      .filter((r) => !isBlankRow(r));

    // 记录识别结果，界面和日志里能看见"到底切掉了哪几行"
    record.titleRows = titleIdxs.map((i) => i + 1);
    record.signatureRows = signIdxs.map((i) => i + 1);
    if (titleIdxs.length) {
      record.titleText = titleIdxs
        .map((i) => (rows[i] || []).map(toText).filter(Boolean).join(' '))
        .filter(Boolean);
    }
    if (signIdxs.length) {
      record.signatureText = signIdxs
        .map((i) => (rows[i] || []).map(toText).filter(Boolean).join(' '))
        .filter(Boolean);
    }

    const canonicalKeys = new Set();
    const missing = [];
    const matched = [];
    for (const col of canonical) {
      const key = normalizeHeader(col);
      if (!key) continue;
      canonicalKeys.add(key);
      if (colIndex.has(key)) matched.push(col);
      else missing.push(col);
    }
    if (missing.length) {
      warnings.push(
        `${college || `#${i + 1}`}（${filePath}）缺少 ${missing.length} 个基准列：${missing.join('、')}`
      );
    }

    const extra = [];
    const extraCols = [];
    const seenExtra = new Set();
    for (let c = 0; c < rawHeader.length; c++) {
      const label = rawHeader[c];
      const key = normalizeHeader(label);
      if (!key || canonicalKeys.has(key) || seenExtra.has(key)) continue;
      seenExtra.add(key);
      extra.push(key);
      extraCols.push(c);
      if (!record.extraColumns.some((n) => normalizeHeader(n) === key)) {
        record.extraColumns.push(label);
      }
    }

    record.rowCount = dataRows.length;
    record.matchedColumns = matched;
    record.missingColumns = missing;
    perFile.push(record);

    parsed.push({
      college,
      filePath,
      header: rawHeader,
      rawRows: rows,
      dataRows,
      colIndex,
      missing,
      extra,
      extraCols,
      titleRows: titleIdxs,
      signRows: signIdxs,
      titleText: record.titleText || [],
      signatureText: record.signatureText || [],
    });
  });

  // --- 3. 组装最终表头 -----------------------------------------------------
  // 基准列去重后的「归一化名 / 展示名」序列；输出列顺序完全由此决定。
  const baseCols = [];
  const baseLabels = [];
  const canonicalKeys = new Set();
  for (const col of canonical) {
    const key = normalizeHeader(col);
    if (!key || canonicalKeys.has(key)) continue;
    canonicalKeys.add(key);
    baseCols.push(key);
    baseLabels.push(col);
  }

  const finalHeader = [];
  if (includeCollegeColumn) finalHeader.push(collegeColumnName);
  for (const label of baseLabels) finalHeader.push(label);

  /** @type {Array<{key:string,label:string}>} */
  const extraDefs = [];
  if (extraMode === 'append') {
    const seen = new Set();
    for (const p of parsed) {
      for (let k = 0; k < p.extra.length; k++) {
        const key = p.extra[k];
        if (seen.has(key)) continue;
        seen.add(key);
        const label = toText(p.header[p.extraCols[k]]) || key;
        extraDefs.push({ key, label });
        finalHeader.push(label);
      }
    }
  }

  // --- 4. 组装数据行（按列名取值，不按位置） -------------------------------
  const outRows = [];
  const titleRowsOut = [];
  let headerRowOut = 0;
  const footerRowsOut = [];

  // 4.0 标题行：**只出现一次**，放在最上面。
  //     各学院可能只有个别交了带标题的版本，取"最长的那一组"当代表；
  //     其余学院没交标题也不影响，汇总开头有一条就够了。
  if (keepTitle) {
    let best = [];
    for (const p of parsed) {
      if (p.titleText && p.titleText.length > best.length) best = p.titleText;
    }
    for (const line of best) {
      outRows.push([line]);
      titleRowsOut.push(outRows.length); // 1 基
    }
    if (outRows.length) outRows.push([]); // 标题与表头之间空一行，好看
  }

  outRows.push(finalHeader);
  headerRowOut = outRows.length; // 1 基
  let rowCount = 0;

  for (const p of parsed) {
    for (const row of p.dataRows) {
      const out = [];
      if (includeCollegeColumn) out.push(p.college);

      for (const key of baseCols) {
        const idx = p.colIndex.get(key);
        out.push(idx === undefined ? '' : toText(row[idx]));
      }

      for (const def of extraDefs) {
        const idx = p.colIndex.get(def.key);
        // 缺列 / 该文件没有这一列 -> 填空
        out.push(idx === undefined ? '' : toText(row[idx]));
      }

      outRows.push(out);
      rowCount++;
    }
  }

  // 4.1 签名栏：同样**只出现一次**，放在最下面。
  //     各学院的签名栏内容不一致（各自的人名/日期），所以不照搬某一家的，
  //     而是按"最多那一家"的行数留出空行，由人工填/盖章。
  //     各学院原始的签名文字记在 perFile[].signatureText 里备查。
  if (keepSignature) {
    let bestCols = 0;
    for (const p of parsed) if (p.signRows.length > bestCols) bestCols = p.signRows.length;
    if (bestCols > 0) {
      outRows.push([]); // 数据与签名之间空一行
      for (let i = 0; i < bestCols; i++) {
        outRows.push(new Array(finalHeader.length).fill(''));
        footerRowsOut.push(outRows.length); // 1 基
      }
    }
  }

  // --- 5. 写出 -------------------------------------------------------------
  let ok = true;
  const collegeSheets = [];
  try {
    if (!outputPath) throw new Error('未提供 outputPath');
    // 输出目录不存在时自动创建（例如 .../collector/output/）。
    fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
    // 汇总 sheet + 每个学院一张“原表复制”sheet：
    //   · sheet 名只取来源学院，不取源文件名；
    //   · 内容直接放源文件读出来的原始行（标题/表头/数据/签名都保留），
    //     不按基准列重排、不裁标题，方便在同一个工作簿里直接改学院原表。
    //   · 同一学院如果交了多份，按文件顺序拼接，中间空一行；通常一院一份。
    const collegeRaw = new Map();
    for (const p of parsed) {
      if (!collegeRaw.has(p.college)) collegeRaw.set(p.college, []);
      collegeRaw.get(p.college).push({ filePath: p.filePath, rows: p.rawRows });
    }
    const usedNames = new Set([SHEET_NAME]);
    for (const [college, blocks] of collegeRaw) {
      const raw = [];
      for (const b of blocks) {
        if (raw.length) raw.push([]);
        for (const r of b.rows) raw.push(r);
      }
      let name = safeSheetName(college);
      if (usedNames.has(name)) {
        let n = 2;
        while (usedNames.has(`${name.slice(0, 28)}_${n}`)) n++;
        name = `${name.slice(0, 28)}_${n}`;
      }
      usedNames.add(name);
      collegeSheets.push({ name, rows: raw, files: blocks.map(b => b.filePath) });
    }
    writeXlsx(outputPath, [{ name: SHEET_NAME, rows: outRows }].concat(collegeSheets));
  } catch (err) {
    ok = false;
    warnings.push(`写出失败：${errText(err)}`);
  }

  return {
    ok,
    outputPath,
    header: finalHeader,
    rowCount,
    // 汇总稿里各区块实际落在第几行（1 基），界面显示用
    titleRowsOut,
    headerRowOut,
    footerRowsOut,
    perFile,
    collegeSheets: collegeSheets.map(s => ({ name: s.name, rowCount: s.rows.length, files: s.files.length })),
    warnings,
  };
}

/** Excel sheet 名：≤31 字符，去掉 []:*?/\\ 等非法字符，空名兜底。 */
function safeSheetName(name) {
  const raw = toText(name) || '未命名学院';
  const clean = raw.replace(/[\[\]:*?\/\\]/g, '_').replace(/^\s+|\s+$/g, '');
  return (clean || '未命名学院').slice(0, 31);
}

module.exports = {
  mergeSubmissions,
  readHeaderRow,
  findHeaderRow,
  locateHeaderRow,
  resolveHeaderRow,
  parseHeaderRowSpec,
  parseRowSpecList,
  detectTitleRows,
  detectSignatureRows,
  isSignatureRow,
  previewHeaderRows,
  SIGNATURE_WORDS,
};
