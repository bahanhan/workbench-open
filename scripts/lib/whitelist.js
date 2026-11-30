'use strict'
/**
 * whitelist.js — 白名单来源
 *
 * 支持两种模式：
 *   mode = "contacts"  从 config/contacts.xlsx 直接推导（推荐）
 *                      · user  工作表：有「监听」列且为是的行 → users
 *                      · group 工作表：有「监听」列且为是的行 → groups
 *   mode = "file"      沿用独立的 whitelist.json
 *
 * 两种模式都支持按 mtime 热加载：改完 Excel 存盘即可生效，不用重启监听。
 * 推导全部是纯代码，零 Token。
 */

const fs = require('node:fs')

let readSheetRows
try {
  ;({ readSheetRows } = require('./xlsx-reader'))
} catch {
  readSheetRows = null
}

const TRUTHY = new Set(['是', 'y', 'yes', 'true', '1', '√', '✓', 'on', '监听'])

function isTruthy(v) {
  if (v === null || v === undefined) return false
  return TRUTHY.has(String(v).trim().toLowerCase())
}

/** 找表头行与列索引：按名称匹配，找不到再退回固定列序。 */
function detectColumns(rows, { qqPatterns, labelPatterns, watchHeader }) {
  const scan = Math.min(rows.length, 10)
  for (let i = 0; i < scan; i++) {
    const cells = (rows[i] || []).map((c) => String(c ?? '').trim())
    const qqIdx = cells.findIndex((c) => qqPatterns.some((p) => p.test(c)))
    if (qqIdx === -1) continue
    const labelIdx = labelPatterns ? cells.findIndex((c) => labelPatterns.some((p) => p.test(c))) : -1
    const watchIdx = cells.findIndex((c) => /^(监听|启用|enable|watch)/i.test(c))
    return { headerRow: i, qqIdx, labelIdx, watchIdx }
  }
  return { headerRow: 0, qqIdx: watchHeader.qqIdx, labelIdx: watchHeader.labelIdx ?? -1, watchIdx: -1 }
}

function normalizeQQ(v) {
  if (v === null || v === undefined) return ''
  let s = String(v).trim()
  if (!s) return ''
  s = s.replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
  s = s.replace(/[\s,，、\-_]/g, '')
  s = s.replace(/\.0+$/, '')
  return s
}

const QQ_RE = /^\d{5,12}$/

class Whitelist {
  constructor({ mode = 'contacts', contactsFile, whitelistFile, logger } = {}) {
    this.mode = mode === 'file' ? 'file' : 'contacts'
    this.contactsFile = contactsFile
    this.whitelistFile = whitelistFile
    this.logger = logger || (() => {})
    this.users = new Set()
    this.groups = new Set()
    this.stamps = { contacts: 0, file: 0 }
    this.error = null
    this.reload(true)
  }

  mtime(file) {
    try {
      return fs.statSync(file).mtimeMs
    } catch {
      return 0
    }
  }

  /** @returns {boolean} 是否有变化 */
  reload(force = false) {
    if (this.mode === 'file') return this.#reloadFile(force)
    return this.#reloadContacts(force)
  }

  #reloadFile(force) {
    const m = this.mtime(this.whitelistFile)
    if (!force && m === this.stamps.file) return false
    try {
      const raw = JSON.parse(fs.readFileSync(this.whitelistFile, 'utf8'))
      this.users = new Set((raw.users || []).map(Number).filter(Number.isInteger))
      this.groups = new Set((raw.groups || []).map(Number).filter(Number.isInteger))
      this.stamps.file = m
      this.error = null
    } catch (err) {
      this.error = err.message
      this.logger('warn', `白名单(文件模式)加载失败，保留上一次结果: ${err.message}`)
    }
    return true
  }

  #reloadContacts(force) {
    const m = this.mtime(this.contactsFile)
    if (!force && m === this.stamps.contacts) return false
    if (!readSheetRows) {
      this.error = 'xlsx-reader 未就绪'
      return false
    }
    try {
      const users = new Set()
      const groups = new Set()

      // ---- user 工作表 ----
      const userRows = readSheetRows(this.contactsFile, 'user')
      const uc = detectColumns(userRows, {
        qqPatterns: [/qq/i, /^负责人QQ$/],
        labelPatterns: [/学院|部门|单位/],
        watchHeader: { qqIdx: 1, labelIdx: 0 },
      })
      for (let i = uc.headerRow + 1; i < userRows.length; i++) {
        const row = userRows[i] || []
        const qq = normalizeQQ(row[uc.qqIdx])
        if (!QQ_RE.test(qq)) continue
        // 没有「监听」列时，视为全部监听（向后兼容旧表）
        if (uc.watchIdx !== -1 && !isTruthy(row[uc.watchIdx])) continue
        users.add(Number(qq))
      }

      // ---- group 工作表（可选）----
      let groupRows = []
      try {
        groupRows = readSheetRows(this.contactsFile, 'group')
      } catch {
        groupRows = [] // 没有 group 表也正常
      }
      if (groupRows.length) {
        const gc = detectColumns(groupRows, {
          qqPatterns: [/群\s*qq/i, /^qq$/i, /群号/],
          labelPatterns: [/群名|名称/],
          watchHeader: { qqIdx: 1, labelIdx: 0 },
        })
        for (let i = gc.headerRow + 1; i < groupRows.length; i++) {
          const row = groupRows[i] || []
          const gid = normalizeQQ(row[gc.qqIdx])
          if (!QQ_RE.test(gid)) continue
          if (gc.watchIdx !== -1 && !isTruthy(row[gc.watchIdx])) continue
          groups.add(Number(gid))
        }
      }

      this.users = users
      this.groups = groups
      this.stamps.contacts = m
      this.error = null
    } catch (err) {
      this.error = err.message
      this.logger('warn', `白名单(contacts 模式)推导失败，保留上一次结果: ${err.message}`)
    }
    return true
  }

  hasUser(qq) {
    this.reload()
    return this.users.has(Number(qq))
  }

  hasGroup(gid) {
    this.reload()
    return this.groups.has(Number(gid))
  }

  get userList() {
    return [...this.users]
  }

  get groupList() {
    return [...this.groups]
  }
}

module.exports = { Whitelist, isTruthy, normalizeQQ, detectColumns, QQ_RE }
