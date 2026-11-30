'use strict'
/**
 * 下载工具：把 URL 流式写入本地文件，限制大小与超时，支持重试。
 * 归档出口只管调用这里，不关心来源是 message 段的 url 还是 API 换来的直链。
 */

const fs = require('node:fs')
const path = require('node:path')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')

class DownloadError extends Error {}

async function downloadOnce(url, destPath, { timeoutMs = 60000, maxBytes = 0 } = {}) {
  let res
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    throw new DownloadError(`请求失败: ${err.message}`)
  }
  if (!res.ok) throw new DownloadError(`HTTP ${res.status}`)
  if (!res.body) throw new DownloadError('响应没有 body')

  const declared = Number(res.headers.get('content-length') || 0)
  if (maxBytes && declared && declared > maxBytes) {
    throw new DownloadError(`文件过大 (${declared} > ${maxBytes} 字节)`)
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  const tmp = `${destPath}.part`
  let written = 0

  const source = Readable.fromWeb(res.body)
  source.on('data', (chunk) => {
    written += chunk.length
    if (maxBytes && written > maxBytes) {
      source.destroy(new DownloadError(`超过大小上限 ${maxBytes} 字节`))
    }
  })

  try {
    await pipeline(source, fs.createWriteStream(tmp))
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err instanceof DownloadError ? err : new DownloadError(err.message)
  }

  fs.renameSync(tmp, destPath)
  return { bytes: written, contentType: res.headers.get('content-type') || '' }
}

/** 带重试的下载。失败抛 DownloadError。 */
async function downloadToFile(url, destPath, { timeoutMs, maxBytes, retry = 1, onRetry } = {}) {
  let lastErr
  for (let attempt = 0; attempt <= retry; attempt++) {
    try {
      return await downloadOnce(url, destPath, { timeoutMs, maxBytes })
    } catch (err) {
      lastErr = err
      if (attempt < retry && onRetry) onRetry(attempt + 1, err)
    }
  }
  throw lastErr
}

module.exports = { downloadToFile, downloadOnce, DownloadError }
