#!/usr/bin/env node
'use strict'
/**
 * library.js — 备忘库 / 资料库（通知、模板）与任务主档同步
 *
 * 设计口径（2026-11-27）：
 *   · 任务文件夹是工作主档：文件先收进任务，在任务里改；归档按当前哈希保存。
 *   · 备忘卡附件、通知、模板都复制到独立目录（备忘库 / 资料库），
 *     不直接引用任务文件夹绝对路径，任务归档或移动不会让卡片失效。
 *   · 从备忘卡“登记到任务”的文件带 memo_file_id；任务归档前把当前内容
 *     回写到备忘副本，卡片保留最终版，但任务归档仍是独立快照。
 *   · 无任务归属的资料登记：复制到资料库；原文件默认移入 _待清理。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const folders = require('./folders')

const KIND_LABEL = { notice: '通知', template: '模板', other: '其他' }

function paths(app, opts = {}) {
  const r = folders.roots(app, opts)
  const cfg = r.cfg || {}
  return {
    r, cfg,
    memo: r.abs(cfg.memoRoot || 'QQ_files/研究生处/备忘库'),
    library: r.abs(cfg.libraryRoot || 'QQ_files/研究生处/资料库'),
    cleanup: r.abs(cfg.cleanupRoot || 'QQ_files/研究生处/_待清理'),
    archive: r.abs(cfg.archiveRoot || 'QQ_files/研究生处/任务归档'),
    downloadDone: r.downloadDone,
    taskRoot: r.task
  }
}

function safe(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 80) || '未命名'
}
function under(root, full) {
  const rel = path.relative(root, full)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}
function shaOf(p) { return folders.hashPath(p) }
function sizeOf(p) { return folders.sizePath(p) }
function kindOf(p) {
  const k = folders.pathKind(p)
  return k === 'file' ? (/\.(zip|rar|7z)$/i.test(p) ? path.extname(p).slice(1).toLowerCase() : 'file') : k
}
function uniqueName(dir, name, sha) {
  const ext = path.extname(name)
  const stem = name.slice(0, name.length - ext.length) || '未命名'
  let candidate = name
  let n = 1
  while (fs.existsSync(path.join(dir, candidate))) {
    const p = path.join(dir, candidate)
    try { if (sha && folders.hashPath(p) === sha) return candidate } catch { /* ignore */ }
    n += 1
    candidate = `${stem}_${n}${ext}`
  }
  return candidate
}
function docKey(title) {
  return String(title || '')
    .replace(/\.(pdf|docx?|xlsx?|xls|rar|zip|7z|pptx?)$/i, '')
    .replace(/[（(]\s*研究生处\s*[）)]/g, '')
    .replace(/[-—–]\s*(模板|模版)\s*$/i, '')
    .replace(/〔\s*\d{4}\s*〕/g, '')
    .replace(/(\d{4})年?/g, '')
    .replace(/[《》<>"“”‘’、，,。.;；:：\s]/g, '')
    .trim()
}
function parseNumber(title) {
  const m = String(title || '').match(/〔\s*(\d{4})\s*〕\s*(\d+)\s*号/)
  return m ? { year: m[1], number: `常工政〔${m[1]}〕${m[2]}号` } : { year: '', number: '' }
}
function displayTitle(file) {
  return path.basename(String(file || '')).replace(/\.(pdf|docx?|xlsx?|xls|rar|zip|7z|pptx?)$/i, '')
}
function cardDir(app, card, opts = {}) {
  const p = paths(app, opts)
  return path.join(p.memo, `${safe(card.title)}__${String(card.id || '').slice(-6)}`)
}
function itemDir(app, item, opts = {}) {
  const p = paths(app, opts)
  return path.join(p.library, KIND_LABEL[item.kind] || '其他', `${safe(item.title)}__${String(item.id || '').slice(-6)}`)
}

/** 来源在任务/归档/备忘库/资料库/待清理里时，不能把原件搬走（否则会破坏主档）。 */
function protectedSource(app, db, abs, p) {
  const roots = [
    p.memo, p.library, p.cleanup, p.archive, p.downloadDone
  ].filter(Boolean)
  if (roots.some(r => under(r, abs))) return true
  const taskFolders = db.prepare('SELECT folder_path FROM task_folders').all()
  for (const row of taskFolders) {
    if (!row.folder_path) continue
    try {
      if (under(folders.fromRel(app, row.folder_path), abs)) return true
    } catch { /* ignore */ }
  }
  return false
}

function moveToCleanup(app, db, srcAbs, label, opts = {}) {
  const p = paths(app, opts)
  if (!fs.existsSync(srcAbs)) return { moved: false, reason: '源文件不存在' }
  if (protectedSource(app, db, srcAbs, p)) {
    return { moved: false, reason: '来源在任务/资料库/归档内，保留原处（只复制副本）' }
  }
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const dir = path.join(p.cleanup, '资料库登记', `${stamp}_${safe(label)}`)
  fs.mkdirSync(dir, { recursive: true })
  const sha = shaOf(srcAbs)
  const name = uniqueName(dir, path.basename(srcAbs), sha)
  const dest = path.join(dir, name)
  try {
    fs.renameSync(srcAbs, dest)
  } catch {
    folders.copyPath(srcAbs, dest)
    if (shaOf(dest) !== sha) {
      try { folders.removePath(dest) } catch { /* ignore */ }
      throw new Error('移入待清理校验失败')
    }
    folders.removePath(srcAbs)
  }
  return { moved: true, path: folders.toRel(app, dest), dir: folders.toRel(app, dir) }
}

/**
 * 给备忘卡添加一个附件：复制到备忘库，登记元数据。
 * 同一张卡内相同内容默认复用一条记录，避免重复加入同一文件。
 * 没有任务归属的源文件：复制成功后移入 _待清理；有 link_task_id 的按任务线走。
 */
function addCardFile(app, db, card, srcRel, opts = {}) {
  const srcAbs = folders.fromRel(app, srcRel)
  if (!fs.existsSync(srcAbs)) throw new Error('源文件不存在：' + srcRel)
  const k = folders.pathKind(srcAbs)
  if (k === 'dir') throw new Error('备忘附件暂只支持文件，不支持文件夹；文件夹请用卡片原来的文件夹入口')
  const sha = shaOf(srcAbs)
  const linkTaskId = String(opts.link_task_id || '')
  const cleanupAfterCopy = file => {
    if (linkTaskId || String(file && file.link_task_id || '')) {
      return { moved: false, reason: '有任务归属，按任务线在归档时清理' }
    }
    if (opts.move_original === false) return { moved: false, reason: '保留原件' }
    try {
      return moveToCleanup(app, db, srcAbs, card.title || '备忘附件', opts)
    } catch (e) {
      return { moved: false, reason: e.message }
    }
  }
  const existing = db.prepare('SELECT * FROM sop_card_files WHERE card_id=? AND file_sha256=?').get(card.id, sha)
  if (existing && fs.existsSync(folders.fromRel(app, existing.stored_path))) {
    return { file: existing, duplicate: true, moved: cleanupAfterCopy(existing) }
  }
  const dir = cardDir(app, card, opts)
  fs.mkdirSync(dir, { recursive: true })
  const display = String(opts.display_name || path.basename(srcAbs)).trim() || path.basename(srcAbs)
  const name = uniqueName(dir, display, sha)
  const dest = path.join(dir, name)
  if (!fs.existsSync(dest)) {
    folders.copyPath(srcAbs, dest)
    if (shaOf(dest) !== sha) {
      try { folders.removePath(dest) } catch { /* ignore */ }
      throw new Error('复制到备忘库后校验失败')
    }
  }
  const at = new Date().toISOString()
  const row = {
    id: `scf-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    card_id: card.id,
    display_name: display,
    category: String(opts.category || '').trim(),
    stored_path: folders.toRel(app, dest),
    original_path: folders.toRel(app, srcAbs),
    file_sha256: sha,
    size_bytes: sizeOf(dest),
    file_kind: kindOf(dest),
    doc_key: String(opts.doc_key || docKey(display)),
    version: Number(opts.version) || 1,
    link_task_id: linkTaskId,
    link_ref_id: String(opts.link_ref_id || ''),
    sync_mode: String(opts.sync_mode || 'copy'),
    is_current: 1,
    note: String(opts.note || ''),
    created_at: at,
    updated_at: at
  }
  db.prepare(`INSERT INTO sop_card_files
    (id,card_id,display_name,category,stored_path,original_path,file_sha256,size_bytes,file_kind,doc_key,version,link_task_id,link_ref_id,sync_mode,is_current,note,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.id, row.card_id, row.display_name, row.category, row.stored_path, row.original_path,
    row.file_sha256, row.size_bytes, row.file_kind, row.doc_key, row.version,
    row.link_task_id, row.link_ref_id, row.sync_mode, row.is_current, row.note, row.created_at, row.updated_at)
  db.prepare('UPDATE sop_cards SET updated_at=? WHERE id=?').run(at, card.id)
  return { file: row, duplicate: false, moved: cleanupAfterCopy(row) }
}

/**
 * 资料库条目（通知 / 模板）：
 *   · 新增条目 → 自动建目录并复制首个文件；
 *   · 同 kind + doc_key 已存在 → 直接作为新版本追加，而不是建重复条目；
 *   · 无任务归属的源文件，复制后默认移入 _待清理。
 */
function createLibraryItem(app, db, body = {}, opts = {}) {
  const kind = ['notice', 'template', 'other'].includes(body.kind) ? body.kind : 'notice'
  const paths = Array.isArray(body.file_paths) && body.file_paths.length
    ? body.file_paths.map(x => String(x || '').trim()).filter(Boolean)
    : [String(body.file_path || '').trim()].filter(Boolean)
  if (!paths.length) throw new Error('缺少文件路径')
  const srcRel = paths[0]
  const srcAbs = folders.fromRel(app, srcRel)
  if (!fs.existsSync(srcAbs)) throw new Error('源文件不存在')
  if (folders.pathKind(srcAbs) === 'dir') throw new Error('资料库条目暂只支持文件，不支持文件夹')

  let item = null
  if (body.item_id) item = db.prepare('SELECT * FROM library_items WHERE id=?').get(body.item_id)
  if (!item) {
    const title = String(body.title || '').trim() || displayTitle(srcAbs)
    const parsed = parseNumber(title)
    const key = String(body.doc_key || docKey(title))
    item = db.prepare('SELECT * FROM library_items WHERE kind=? AND doc_key=? LIMIT 1').get(kind, key)
    if (!item) {
      const at = new Date().toISOString()
      item = {
        id: `li-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        kind, title,
        number: String(body.number || parsed.number || ''),
        year: String(body.year || parsed.year || ''),
        tags: String(body.tags || ''),
        summary: String(body.summary || ''),
        doc_key: key,
        source_task_id: String(body.source_task_id || ''),
        enabled: 1, created_at: at, updated_at: at
      }
      db.prepare(`INSERT INTO library_items
        (id,kind,title,number,year,tags,summary,doc_key,source_task_id,enabled,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        item.id, item.kind, item.title, item.number, item.year, item.tags, item.summary,
        item.doc_key, item.source_task_id, item.enabled, item.created_at, item.updated_at)
    }
  }
  // 同一条目加新年度版本时，标题/年份/标签跟着新文件更新；旧版本文件仍在 library_files。
  if (item) {
    const patch = {}
    if (body.title && String(body.title).trim() && String(body.title).trim() !== item.title) patch.title = String(body.title).trim()
    if (body.year) patch.year = String(body.year)
    if (body.number) patch.number = String(body.number)
    if (body.tags) patch.tags = String(body.tags)
    if (body.summary) patch.summary = String(body.summary)
    if (Object.keys(patch).length) {
      patch.updated_at = new Date().toISOString()
      db.prepare('UPDATE library_items SET title=?,number=?,year=?,tags=?,summary=?,updated_at=? WHERE id=?').run(
        patch.title ?? item.title, patch.number ?? item.number, patch.year ?? item.year,
        patch.tags ?? item.tags, patch.summary ?? item.summary, patch.updated_at, item.id)
      item = { ...item, ...patch }
    }
  }

  const files = []
  const moves = []
  const displayNames = Array.isArray(body.display_names) ? body.display_names : []
  for (let i = 0; i < paths.length; i++) {
    const rel = paths[i]
    const abs = folders.fromRel(app, rel)
    if (!fs.existsSync(abs)) throw new Error('源文件不存在：' + rel)
    const f = addLibraryFile(app, db, item, rel, {
      display_name: displayNames[i] || (i === 0 ? body.display_name : ''),
      category: body.category,
      note: body.note,
      version: i === 0 ? body.version : undefined,
      companion: i > 0
    })
    files.push(f)
    if (body.move_original !== false) {
      try { moves.push(moveToCleanup(app, db, abs, item.title, opts)) }
      catch (e) { moves.push({ moved: false, reason: e.message }) }
    } else {
      moves.push({ moved: false, reason: '保留原件' })
    }
  }
  return { item, file: files[0], files, moved: moves[0] || { moved: false, reason: '保留原件' }, moves }
}

function addLibraryFile(app, db, item, srcRel, opts = {}) {
  const srcAbs = folders.fromRel(app, srcRel)
  if (!fs.existsSync(srcAbs)) throw new Error('源文件不存在')
  if (folders.pathKind(srcAbs) === 'dir') throw new Error('资料库条目暂只支持文件，不支持文件夹')
  const sha = shaOf(srcAbs)
  const current = db.prepare('SELECT * FROM library_files WHERE item_id=? AND is_current=1 ORDER BY version DESC LIMIT 1').get(item.id)
  const sameCurrent = db.prepare('SELECT * FROM library_files WHERE item_id=? AND is_current=1 AND file_sha256=? LIMIT 1').get(item.id, sha)
  if (sameCurrent && fs.existsSync(folders.fromRel(app, sameCurrent.stored_path))) {
    return { ...sameCurrent, duplicate: true }
  }
  const dir = itemDir(app, item)
  fs.mkdirSync(dir, { recursive: true })
  const display = String(opts.display_name || path.basename(srcAbs)).trim() || path.basename(srcAbs)
  const name = uniqueName(dir, display, sha)
  const dest = path.join(dir, name)
  if (!fs.existsSync(dest)) {
    folders.copyPath(srcAbs, dest)
    if (shaOf(dest) !== sha) {
      try { folders.removePath(dest) } catch { /* ignore */ }
      throw new Error('复制到资料库后校验失败')
    }
  }
  const max = db.prepare('SELECT COALESCE(MAX(version),0) v FROM library_files WHERE item_id=?').get(item.id).v
  // companion：同一批附件（如一份 Excel + 一份 Word）挂在同一个条目、同一个版本下，
  // 不把已有当前文件降级；普通「新版本」才把旧当前文件置 0。
  const companion = !!opts.companion
  const version = Number(opts.version) || (companion
    ? Number(current && current.version) || Number(max) || 1
    : Number(max) + 1)
  const at = new Date().toISOString()
  const row = {
    id: `lif-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    item_id: item.id,
    display_name: display,
    category: String(opts.category || ''),
    stored_path: folders.toRel(app, dest),
    original_path: folders.toRel(app, srcAbs),
    file_sha256: sha,
    size_bytes: sizeOf(dest),
    file_kind: kindOf(dest),
    version,
    is_current: 1,
    note: String(opts.note || ''),
    created_at: at,
    updated_at: at
  }
  if (!companion) {
    db.prepare('UPDATE library_files SET is_current=0, updated_at=? WHERE item_id=?').run(at, item.id)
  }
  db.prepare(`INSERT INTO library_files
    (id,item_id,display_name,category,stored_path,original_path,file_sha256,size_bytes,file_kind,version,is_current,note,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.id, row.item_id, row.display_name, row.category, row.stored_path, row.original_path,
    row.file_sha256, row.size_bytes, row.file_kind, row.version, row.is_current, row.note,
    row.created_at, row.updated_at)
  db.prepare('UPDATE library_items SET updated_at=? WHERE id=?').run(at, item.id)
  return row
}

/**
 * 任务为主档：把任务文件当前内容回写到它绑定的备忘卡副本。
 * 只在归档/显式同步时调用；不反向改任务文件，也不改任务归档快照。
 */
function syncTaskMirrors(app, db, taskId, opts = {}) {
  const refs = db.prepare("SELECT * FROM file_refs WHERE task_id=? AND memo_file_id<>''").all(taskId)
  const updated = [], skipped = [], errors = []
  for (const ref of refs) {
    const memo = db.prepare('SELECT * FROM sop_card_files WHERE id=?').get(ref.memo_file_id)
    if (!memo) { skipped.push({ ref_id: ref.id, reason: '备忘附件不存在' }); continue }
    const srcAbs = folders.fromRel(app, ref.file_path)
    if (!fs.existsSync(srcAbs)) { skipped.push({ ref_id: ref.id, reason: '任务文件不存在' }); continue }
    let sha
    try { sha = shaOf(srcAbs) } catch (e) { errors.push({ ref_id: ref.id, error: e.message }); continue }
    const destAbs = folders.fromRel(app, memo.stored_path)
    if (sha === memo.file_sha256 && fs.existsSync(destAbs)) {
      skipped.push({ ref_id: ref.id, reason: '已是最新' })
      continue
    }
    try {
      fs.mkdirSync(path.dirname(destAbs), { recursive: true })
      const tmp = `${destAbs}.tmp-${Date.now().toString(36)}`
      folders.copyPath(srcAbs, tmp)
      if (shaOf(tmp) !== sha) {
        try { folders.removePath(tmp) } catch { /* ignore */ }
        throw new Error('同步副本校验失败')
      }
      if (fs.existsSync(destAbs)) folders.removePath(destAbs)
      fs.renameSync(tmp, destAbs)
      const at = new Date().toISOString()
      const nextVersion = Number(memo.version || 1) + (sha !== memo.file_sha256 ? 1 : 0)
      db.prepare(`UPDATE sop_card_files SET file_sha256=?, size_bytes=?, version=?, sync_mode='task_sync',
        link_task_id=?, link_ref_id=?, updated_at=? WHERE id=?`).run(
        sha, sizeOf(destAbs), nextVersion, taskId, ref.id, at, memo.id)
      updated.push({ memo_file_id: memo.id, ref_id: ref.id, path: folders.toRel(app, destAbs), version: nextVersion })
    } catch (e) { errors.push({ ref_id: ref.id, error: e.message }) }
  }
  return { checked: refs.length, updated, skipped, errors }
}

/**
 * 任务归档时清理「已绑定该任务的备忘附件」的外部原件。
 * 任务为主档：任务文件夹内的原件由 moveTaskCopiesToTrash 保护，不会在这里搬；
 * 只处理备忘添加时留在外部、后来又绑定到该任务的原件。备忘库副本始终保留。
 */
function cleanupTaskMemoOriginals(app, db, taskId, opts = {}) {
  const rows = db.prepare('SELECT * FROM sop_card_files WHERE link_task_id=?').all(taskId)
  const skip = opts.skip instanceof Set ? opts.skip : new Set()
  const out = { checked: rows.length, moved: [], skipped: [], errors: [] }
  for (const row of rows) {
    if (!row.original_path) continue
    const abs = folders.fromRel(app, row.original_path)
    if (!fs.existsSync(abs)) { out.skipped.push({ id: row.id, reason: '原件已不存在' }); continue }
    const key = path.resolve(abs).toLowerCase()
    if (skip.has(key)) { out.skipped.push({ id: row.id, reason: '仍被其他任务或收集器引用' }); continue }
    try {
      const r = moveToCleanup(app, db, abs, `备忘-${row.display_name || '附件'}`, opts)
      if (r.moved) out.moved.push({ id: row.id, from: row.original_path, path: r.path })
      else out.skipped.push({ id: row.id, reason: r.reason })
    } catch (e) { out.errors.push({ id: row.id, error: e.message }) }
  }
  return out
}

/** 旧卡片 link_path 迁移：文件型路径复制进备忘库；目录/不存在路径保持原样。 */
function migrateLegacyCards(app, db, opts = {}) {
  const cards = db.prepare("SELECT * FROM sop_cards WHERE enabled=1 AND link_path<>''").all()
  const migrated = [], skipped = []
  for (const card of cards) {
    const has = db.prepare('SELECT COUNT(*) c FROM sop_card_files WHERE card_id=?').get(card.id).c
    if (Number(has) > 0) continue
    const abs = folders.fromRel(app, card.link_path)
    if (!fs.existsSync(abs)) { skipped.push({ card_id: card.id, reason: '路径不存在' }); continue }
    if (folders.pathKind(abs) === 'dir') { skipped.push({ card_id: card.id, reason: '目录入口保留原样' }); continue }
    try {
      // W20：不再把「旧卡片入口」写进分类、也不再留迁移说明——卡片上只显示文件名
      const r = addCardFile(app, db, card, card.link_path, { category: '', note: '', move_original: false })
      db.prepare('UPDATE sop_cards SET link_path=?, updated_at=? WHERE id=?').run('', new Date().toISOString(), card.id)
      migrated.push({ card_id: card.id, file_id: r.file.id })
    } catch (e) { skipped.push({ card_id: card.id, reason: e.message }) }
  }
  return { migrated, skipped }
}

module.exports = {
  paths, safe, uniqueName, docKey, parseNumber, cardDir, itemDir,
  moveToCleanup, addCardFile, addLibraryFile, createLibraryItem,
  syncTaskMirrors, cleanupTaskMemoOriginals, migrateLegacyCards
}
