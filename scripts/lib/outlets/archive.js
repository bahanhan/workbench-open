'use strict'
/**
 * 出口 1：文件归档
 * 把白名单内消息里的 image / file / video 落盘到 <archiveRoot>/<学院>/。
 *
 * 取源三层（逐层降级，任一层成功即用）：
 *   1. 消息段自带 url          —— 最省事，直接下载
 *   2. get_private/group_file_url —— OneBot 扩展接口拿公网直链
 *   3. get_file → 本地路径     —— NapCat 自己把文件取回本机，直接**复制**
 *
 * ⚠️ 为什么必须有第 3 层：
 *   第 2 层依赖 NapCat 的 packetBackend（走 QQ 原生发包）。实测该后端会整条
 *   不可用（`sendPacket 超时 cmd=OidbSvcTrpcTcp.0x9067_202` → retcode=400），
 *   属于 NapCat 侧配置问题，脚本无法修复。而 `get_file` 不依赖它，
 *   实测能拿到完整文件（字节数与 file_size 完全一致）。
 *
 * 三层都失败时：**不丢消息**，写进归档重试队列（archive-queue），
 * 之后监听器启动 / 定时任务继续补，直到成功或人工删除。
 *
 * 任何一条失败都只记日志，绝不中断其它出口。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { downloadToFile } = require('../download')
const { isSmallImage } = require('../qq-mcp-media')

const pad = (n, w = 2) => String(n).padStart(w, '0')

function stamp(date) {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/**
 * 把任意来源的名字压成**单个安全的文件名**。
 *
 * ⚠️ 必须只取 basename：QQ 发"文件夹"时会给出带 `\` 的路径式文件名
 * （如 `关于开展…通知\附件2-xxx.docx`）。若只把 `\` 替换成 `_`，
 * 会把整个路径拼成超长文件名；而若原样保留分隔符，就会层层嵌套建目录
 * （实测出现过 `卫生所\关于开展…\关于开展…\附件2.docx` 这种结构）。
 */
function sanitize(name) {
  const raw = String(name ?? '')
  // 先按两种分隔符取最后一段，再做字符替换
  const base = raw.split(/[\\/]/).filter(Boolean).pop() || ''
  return base
    .replace(/[*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 180) // 防超长路径
}

/** 从 URL 里猜扩展名。 */
function extFromUrl(url) {
  try {
    const p = new URL(url).pathname
    const e = path.extname(p)
    return e && e.length <= 10 ? e : ''
  } catch {
    return ''
  }
}

/** 同名时追加时间戳：name_YYYYMMDD_HHmmss.ext */
function uniquePath(dir, fileName, date) {
  const target = path.join(dir, fileName)
  if (!fs.existsSync(target)) return target
  const ext = path.extname(fileName)
  const base = path.basename(fileName, ext)
  let candidate = path.join(dir, `${base}_${stamp(date)}${ext}`)
  let i = 1
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}_${stamp(date)}_${i}${ext}`)
    i++
  }
  return candidate
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    const s = fs.createReadStream(file)
    s.on('data', (d) => h.update(d))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}

/** 只保留最近 1 份旧版，避免“每改一次就塞一份”。 */
function pruneOldVersions(oldDir, baseName) {
  try {
    const files = fs.readdirSync(oldDir)
      .filter((n) => n.startsWith(`${baseName}_`) && !n.endsWith('.tmp'))
      .map((n) => path.join(oldDir, n))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    for (const p of files.slice(1)) {
      try { fs.unlinkSync(p) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function createArchiveOutlet(ctx) {
  const { settings, napcat, logger } = ctx
  const queue = ctx.archiveQueue || null
  const errorLog = path.join(settings.logRoot, 'archive-error.log')
  const allowed = new Set(settings.allowedTypes)

  function logError(line) {
    try {
      fs.mkdirSync(settings.logRoot, { recursive: true })
      fs.appendFileSync(errorLog, `${line}\n`, 'utf8')
    } catch (err) {
      logger('warn', `写 archive-error.log 失败: ${err.message}`)
    }
  }

  /** 一条待归档项对应的目标目录。 */
  function targetDir(item) {
    let dir = path.join(settings.archiveRoot, sanitize(item.college) || settings.unmatchedDir)
    if (settings.archiveGroupBy === 'college-contact' && item.senderName) {
      dir = path.join(dir, sanitize(item.senderName))
    }
    if (item.mediaType === 'image' && isSmallImage(item)) dir = path.join(dir, '_小图')
    return dir
  }

  /** 一条待归档项对应的文件名。 */
  function targetName(item) {
    const n = sanitize(item.fileName)
    if (n) return n
    const ext = extFromUrl(item.url) || ''
    const t = item.time ? new Date(item.time) : new Date()
    return `文件_${item.senderQq || 0}_${stamp(t)}${ext}`
  }

  /** 记录 QQ_download 源文件 → 归档目标，供下载目录变化时回写新版。 */
  function noteDownloadSource(sourcePath, targetPath, item, hash) {
    if (!ctx.downloadMap || !sourcePath || !targetPath) return
    const root = settings.qqDownloadRoot ? path.resolve(settings.qqDownloadRoot) : ''
    if (!root) return
    const src = path.resolve(sourcePath)
    if (!src.startsWith(`${root}${path.sep}`)) return
    ctx.downloadMap.note({
      sourcePath: src,
      targetPath,
      college: item.college,
      fileName: path.basename(targetPath),
      hash,
      size: (() => { try { return fs.statSync(targetPath).size } catch { return 0 } })(),
    })
  }

  /**
   * 归档成功且目标文件校验通过后，把 QQ_download 里的中转原件移到
   * QQ_download/已复制可删除/<原相对路径>。
   *
   * 默认**不启用**：任务期间用户还要从 QQ 聊天里直接打开原件；多余副本由
   * 工作台在任务归档时统一清理。只有 settings.qqDownloadRetireOnArchive=true
   * 才恢复旧的“归档即搬走”行为。
   */
  function retireDownloadSource(sourcePath, targetPath, item, hash) {
    if (!sourcePath) return ''
    const root = settings.qqDownloadRoot ? path.resolve(settings.qqDownloadRoot) : ''
    if (!root) return ''
    const src = path.resolve(sourcePath)
    if (!src.startsWith(`${root}${path.sep}`)) return ''
    const doneRoot = path.resolve(settings.qqDownloadDoneDir || path.join(root, '已复制可删除'))
    if (src.startsWith(`${doneRoot}${path.sep}`)) return ''
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return ''
    const rel = path.relative(root, src)
    let dest = path.join(doneRoot, rel)
    if (fs.existsSync(dest)) {
      const ext = path.extname(dest)
      dest = `${dest.slice(0, -ext.length)}_${stamp(new Date())}${ext}`
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.renameSync(src, dest)
      if (ctx.downloadMap && typeof ctx.downloadMap.rekey === 'function') {
        ctx.downloadMap.rekey(src, dest)
      }
      return dest
    } catch (err) {
      // 移动失败不影响已归档的目标文件；日志留痕，下次扫描还能处理
      logError(`[${item.timeIso || new Date().toISOString()}] 下载原件移入已复制可删除失败 ${src}: ${err.message}`)
      return ''
    }
  }

  /**
   * 三层取源。
   * @returns {Promise<{kind:'url'|'local', url?:string, path?:string}>}
   */
  async function resolveSource(item, errors) {
    // 迁移后的 qq-mcp 模式：只认本地 QQ_download / Pic，不再向 NapCat 要文件。
    if (typeof ctx.resolveSource === 'function') {
      return ctx.resolveSource(item, errors)
    }

    // 第 1 层：消息段自带 url
    if (item.url) return { kind: 'url', url: item.url }
    if (!item.fileId) {
      errors.push('消息段既无 url 也无 file_id，无法取文件')
      return null
    }

    // 第 2 层：直链接口（依赖 NapCat packetBackend，可能整条不可用）
    try {
      const url =
        item.chatType === 'private'
          ? await napcat.getPrivateFileUrl(item.senderQq, item.fileId)
          : await napcat.getGroupFileUrl(item.groupId, item.fileId)
      if (url) return { kind: 'url', url }
      errors.push('直链接口未返回地址')
    } catch (err) {
      errors.push(`直链接口失败(${err.message.slice(0, 80)})`)
    }

    // 第 3 层：让 NapCat 把文件取回本机，直接复制（不依赖 packetBackend）
    try {
      const local = await napcat.getFile(item.fileId)
      if (local && fs.existsSync(local)) return { kind: 'local', path: local }
      errors.push(local ? `get_file 返回的路径不存在: ${local}` : 'get_file 未返回路径')
    } catch (err) {
      errors.push(`get_file 失败(${err.message.slice(0, 80)})`)
    }
    return null
  }

  /** 把文件从 NapCat 的本地缓存复制进归档目录。 */
  function copyLocal(src, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const tmp = `${dest}.part`
    fs.copyFileSync(src, tmp)
    const bytes = fs.statSync(tmp).size
    fs.renameSync(tmp, dest)
    return bytes
  }

  /**
   * 归档**一条**待归档项。handle 与重试队列共用这一段逻辑。
   * @param {object} item {chatType,senderQq,senderName,groupId,college,mediaType,fileName,fileId,url,size,messageId,timeIso,time}
   * @returns {Promise<object>} {filePath, fileSize, via, error}
   */
  async function archiveItem(item) {
    const errors = []
    const src = await resolveSource(item, errors)
    if (!src) {
      const msg = errors.join('；')
      logError(`[${item.timeIso || new Date().toISOString()}] 取源失败 ${item.mediaType} ${item.fileName} (msg=${item.messageId}): ${msg}`)
      return { filePath: null, fileSize: null, via: null, error: msg }
    }

    const dir = src.destDir || targetDir(item)
    const fileName = src.destName || targetName(item)
    const when = item.time ? new Date(item.time) : new Date()
    const dest = path.join(dir, fileName)

    if (src.kind === 'url') {
      const destUnique = uniquePath(dir, fileName, when)
      try {
        const { bytes } = await downloadToFile(src.url, destUnique, {
          timeoutMs: settings.downloadTimeoutMs,
          maxBytes: settings.maxDownloadBytes,
          retry: settings.downloadRetry,
          onRetry: (n, err) => logger('warn', `下载重试 ${n}/${settings.downloadRetry}: ${err.message}`),
        })
        logger('info', `归档 ${item.mediaType} → ${destUnique} (${bytes} 字节)`)
        return { filePath: destUnique, fileSize: bytes, via: 'url', error: null }
      } catch (err) {
        logError(`[${item.timeIso}] 下载失败 ${item.mediaType} ${fileName} (msg=${item.messageId}): ${err.message}`)
        return { filePath: null, fileSize: null, via: 'url', error: err.message }
      }
    }

    // src.kind === 'local'
    try {
      if (src.preview) {
        const bytes = copyLocal(src.path, dest)
        ctx.previewTracker?.note({
          md5: src.previewMeta?.md5 || path.basename(fileName, path.extname(fileName)).replace(/\.preview$/, ''),
          previewPath: dest,
          messageId: item.messageId,
          date: item.timeIso,
          college: item.college,
          senderName: item.senderName,
          sourceName: item.fileName,
        })
        logger('info', `预览占位 ${item.mediaType} → ${dest} (${bytes} 字节, 等原图)`)
        return {
          filePath: dest, fileSize: bytes, via: 'thumb', error: null,
          preview: true, previewPath: dest,
        }
      }

      const srcHash = await sha256File(src.path)
      let finalDest = dest
      let deduped = false

      // 同一个文件被 QQ 反复下载时，文件名可能变成 xxx(1).pdf。
      // 先在下载映射里按内容哈希找同学院已归档目标，避免再生成第二份。
      if (ctx.downloadMap && typeof ctx.downloadMap.findByHash === 'function') {
        const known = ctx.downloadMap.findByHash(srcHash, item.college)
        if (known && fs.existsSync(known) && fs.statSync(known).isFile()) {
          try {
            if ((await sha256File(known)) === srcHash) finalDest = known
          } catch { /* ignore */ }
        }
      }

      if (fs.existsSync(finalDest)) {
        const destHash = await sha256File(finalDest)
        if (destHash === srcHash) {
          deduped = true
        } else if (settings.archiveVersionMode === 'replace') {
          const oldDir = path.join(dir, '_旧版')
          fs.mkdirSync(oldDir, { recursive: true })
          const ext = path.extname(fileName)
          const base = path.basename(fileName, ext)
          const oldPath = path.join(oldDir, `${base}_${stamp(when)}${ext}`)
          fs.renameSync(finalDest, oldPath)
          pruneOldVersions(oldDir, base)
        } else {
          finalDest = uniquePath(dir, fileName, when)
        }
      }

      if (!deduped) {
        const bytes = copyLocal(src.path, finalDest)
        const expect = Number(item.size) || 0
        // 图片预览/原图大小不一致是正常的；文件必须和消息里的大小一致
        if (item.mediaType !== 'image' && expect && bytes < expect) {
          try { fs.unlinkSync(finalDest) } catch {}
          const msg = `本地文件不完整（${bytes}/${expect} 字节）`
          logError(`[${item.timeIso}] ${msg} ${fileName} (msg=${item.messageId}) src=${src.path}`)
          return { filePath: null, fileSize: null, via: 'local', error: msg }
        }
        logger('info', `归档 ${item.mediaType} → ${finalDest} (${bytes} 字节, 本地复制${src.via ? `/${src.via}` : ''})`)
        noteDownloadSource(src.path, finalDest, item, srcHash)
        // 默认不搬走 QQ_download 原件：任务期间用户还要从 QQ 聊天里直接打开。
        // 旧行为可用 qqDownloadRetireOnArchive=true 打开；多余副本由任务归档时统一清理。
        const retired = settings.qqDownloadRetireOnArchive === true
          ? retireDownloadSource(src.path, finalDest, item, srcHash)
          : ''
        return { filePath: finalDest, fileSize: bytes, via: 'local', error: null, deduped: false, contentHash: srcHash, retiredSource: retired || undefined }
      }

      logger('debug', `已存在相同内容，跳过复制：${finalDest}`)
      noteDownloadSource(src.path, finalDest, item, srcHash)
      const retired = settings.qqDownloadRetireOnArchive === true
        ? retireDownloadSource(src.path, finalDest, item, srcHash)
        : ''
      return { filePath: finalDest, fileSize: fs.statSync(finalDest).size, via: 'local', error: null, deduped: true, contentHash: srcHash, retiredSource: retired || undefined }
    } catch (err) {
      logError(`[${item.timeIso}] 本地复制失败 ${fileName} (msg=${item.messageId}) src=${src.path}: ${err.message}`)
      return { filePath: null, fileSize: null, via: 'local', error: err.message }
    }
  }

  return {
    name: 'archive',

    async handle(ev) {
      const results = []
      for (const media of ev.media) {
        if (!allowed.has(media.type)) continue

        const item = {
          chatType: ev.chatType,
          senderQq: ev.senderQq,
          senderName: ev.senderName,
          groupId: ev.groupId,
          college: ev.college,
          mediaType: media.type,
          fileName: media.fileName,
          fileId: media.fileId,
          url: media.url,
          size: media.size,
          md5: media.md5,
          width: media.width,
          height: media.height,
          raw: media.raw,
          messageId: ev.messageId,
          timeIso: ev.timeIso,
          sourceAt: ev.timeIso, // 消息本身的时间，回填日志要按它定位日期
          time: ev.time instanceof Date ? ev.time.getTime() : ev.time,
        }

        const r = await archiveItem(item)
        results.push({
          ...media,
          filePath: r.filePath,
          fileSize: r.fileSize,
          via: r.via,
          error: r.error,
          preview: Boolean(r.preview),
          previewPath: r.previewPath || null,
          contentHash: r.contentHash || null,
          deduped: Boolean(r.deduped),
        })

        // 失败且**可重试**（有 file_id）→ 入队，之后启动/定时继续补
        if (!r.filePath && r.error && item.fileId && !r.preview) {
          if (queue) {
            const q = queue.enqueue({ ...item, lastError: r.error })
            if (q) logger('info', `归档失败已入队（第 ${q.attempts || 0} 次，将自动重试）：${item.fileName}`)
          }
        } else if (r.filePath && queue && item.fileId) {
          queue.resolve(item) // 之前失败过、这次成功了
        }
      }
      return results
    },

    /**
     * 重试一条队列条目。成功即出队。
     * @returns {Promise<object>} {ok, filePath, error, entry}
     */
    async retryEntry(entry) {
      const r = await archiveItem(entry)
      if (r.filePath) {
        queue?.resolve(entry.key || entry)
        logger('info', `补归档成功：${entry.fileName} → ${r.filePath}`)
      } else {
        queue?.enqueue({ ...entry, lastError: r.error })
      }
      return { ok: Boolean(r.filePath), filePath: r.filePath, error: r.error, entry }
    },
  }
}

module.exports = { createArchiveOutlet, uniquePath, sanitize }
