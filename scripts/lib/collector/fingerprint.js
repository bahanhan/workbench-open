'use strict'
/**
 * fingerprint.js — 表头指纹与相似度
 *
 * 用途：学院交回来的表，文件名往往被改得面目全非，
 *       但**表头结构**通常还是原样。所以按表头认表，比按文件名可靠得多。
 */

const crypto = require('node:crypto')

/**
 * 表头归一化：全角转半角、去空白、去结尾星号、小写。
 * 例：「学 号 」→「学号」；「姓名＊」→「姓名」；「Ａ」→「a」
 */
function normalizeHeader(name) {
  return String(name ?? '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, '')
    .replace(/[*＊]+$/, '')
    .toLowerCase()
    .trim()
}

/** 把表头行变成去重后的归一化集合（丢掉空列） */
function headerSet(header) {
  const s = new Set()
  for (const h of header || []) {
    const n = normalizeHeader(h)
    if (n) s.add(n)
  }
  return s
}

/** Jaccard 相似度：|交集| / |并集|，范围 0~1 */
function jaccard(a, b) {
  const A = a instanceof Set ? a : headerSet(a)
  const B = b instanceof Set ? b : headerSet(b)
  if (!A.size && !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  const union = A.size + B.size - inter
  return union === 0 ? 0 : inter / union
}

/** 稳定指纹：把归一化列名排序后哈希（列顺序不同也算同一个表） */
function fingerprintOf(header) {
  const names = [...headerSet(header)].sort()
  return crypto.createHash('sha1').update(names.join('\u0001')).digest('hex').slice(0, 16)
}

module.exports = { normalizeHeader, headerSet, jaccard, fingerprintOf }
