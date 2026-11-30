'use strict'
/**
 * contacts-sync.js — NapCat 好友/群发现 + contacts.xlsx 增量维护
 *
 * 设计目标（用户明确要求）：
 *   1. 第一次成功运行只建立基线，绝不把已有几百个好友/群写进表；
 *   2. 之后只追加“基线之后新出现”的 QQ / 群；
 *   3. 新行默认「监听=否」，保留人工改名的字段；
 *   4. 群从“见过”变成“当前不在列表”时，在 contact 里标「已退群」并关监听；
 *   5. 不追踪好友申请，不追踪群成员变化。
 *
 * 状态文件保存的是“首次基线 + 之后新出现过的 ID”，不是每次都把当前全量重写为基线。
 * 这样既能保证不追溯历史，也能稳定发现退群/回群。
 */

const fs = require('node:fs')
const path = require('node:path')

const { unzipAll, zipAll, colName, addSheetColumns } = require('./xlsx-edit')
const { readSheetRows, readSheetNames } = require('./xlsx-reader')

const QQ_RE = /^\d{5,12}$/
const USER_SHEET = 'user'
const GROUP_SHEET = 'group'

const USER_COLUMNS = ['来源', '发现时间']
const GROUP_COLUMNS = ['来源', '群状态', '退群时间']

function nowIso() {
  // 与项目其他日志一致：本地时间 ISO（带 +08:00），不依赖 UTC 显示
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const a = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${sign}${p(Math.floor(a / 60))}:${p(a % 60)}`
}

function today() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function normalizeId(v) {
  if (v === null || v === undefined) return ''
  let s = String(v).trim()
  if (!s) return ''
  s = s.replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
  s = s.replace(/[\s,，、\-_]/g, '')
  s = s.replace(/\.0+$/, '')
  return QQ_RE.test(s) ? s : ''
}

function escXml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw new Error(`状态文件解析失败: ${file}\n  ${err.message}`)
  }
}

function readState(file) {
  const raw = readJson(file)
  if (!raw) return null
  if (!Array.isArray(raw.seen_users) || !Array.isArray(raw.seen_groups)) {
    throw new Error(`状态文件缺少 seen_users / seen_groups: ${file}`)
  }
  return raw
}

function atomicWrite(file, data, { backup = true } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (backup && fs.existsSync(file)) {
    const bak = `${file}.bak-${today()}`
    try { if (!fs.existsSync(bak)) fs.copyFileSync(file, bak) } catch { /* 备份失败不阻断 */ }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

function saveState(file, state) {
  atomicWrite(file, JSON.stringify(state, null, 2) + '\n', { backup: false })
}

/**
 * 定位工作表 XML：与 xlsx-edit 的 addSheetColumns 使用同一套 workbook/rels 规则。
 */
function locateSheet(entries, sheetName) {
  const wbXml = entries['xl/workbook.xml'] ? entries['xl/workbook.xml'].toString('utf8') : ''
  const relsXml = entries['xl/_rels/workbook.xml.rels'] ? entries['xl/_rels/workbook.xml.rels'].toString('utf8') : ''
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
  const hit = sheets.find((s) => s.name === sheetName) || sheets[0]
  if (!hit) return null
  let sheetPath = 'xl/worksheets/sheet1.xml'
  const t = rels[hit.rid]
  if (t) sheetPath = 'xl/' + t.replace(/^\/?xl\//, '').replace(/^\.\//, '')
  if (!entries[sheetPath]) return null
  return { sheetName: hit.name, sheetPath }
}

function getSheetRows(file, sheetName) {
  return readSheetRows(file, sheetName)
}

function getHeaders(file, sheetName) {
  const rows = getSheetRows(file, sheetName)
  return (rows[0] || []).map((x) => String(x ?? '').trim())
}

function headerIndex(headers, name) {
  const i = headers.indexOf(name)
  if (i === -1) throw new Error(`工作表缺少列「${name}」`)
  return i
}

/** 建表时只追加缺失列，已有列/样式不动。 */
function ensureColumns(file, sheetName, columns) {
  const headers = getHeaders(file, sheetName)
  const missing = columns.filter((c) => !headers.includes(c))
  if (!missing.length) return { added: [] }
  const r = addSheetColumns(file, { sheet: sheetName, columns: missing })
  if (!r.ok) throw new Error(`追加列失败(${sheetName}): ${r.reason || '未知原因'}`)
  return r
}

/**
 * 在工作表末尾追加行。
 * @param {string} file
 * @param {string} sheetName
 * @param {Array<Object<string,string>>} rowObjects 以表头名为 key
 */
function appendRows(file, sheetName, rowObjects) {
  if (!rowObjects.length) return { added: 0 }
  const headers = getHeaders(file, sheetName)
  const entries = unzipAll(fs.readFileSync(file))
  const loc = locateSheet(entries, sheetName)
  if (!loc) throw new Error(`找不到工作表: ${sheetName}`)
  let xml = entries[loc.sheetPath].toString('utf8')

  const rowNums = [...xml.matchAll(/<row\b[^>]*\br="(\d+)"/g)].map((m) => Number(m[1]))
  let maxRow = rowNums.length ? Math.max(...rowNums) : 1
  const maxCol = Math.max(headers.length - 1, 0)
  let add = ''
  let added = 0

  for (const obj of rowObjects) {
    maxRow++
    const cells = []
    for (const [key, value] of Object.entries(obj || {})) {
      if (value === undefined || value === null || value === '') continue
      const ci = headerIndex(headers, key)
      const ref = `${colName(ci)}${maxRow}`
      cells.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escXml(value)}</t></is></c>`)
    }
    if (!cells.length) continue
    add += `<row r="${maxRow}" spans="1:${maxCol + 1}">${cells.join('')}</row>`
    added++
  }

  if (!add) return { added: 0 }
  if (!xml.includes('</sheetData>')) throw new Error(`工作表缺少 sheetData 结束标签: ${sheetName}`)
  xml = xml.replace('</sheetData>', `${add}</sheetData>`)
  xml = xml.replace(/<dimension\b[^>]*\bref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/, (m, c1, r1, c2, r2) => {
    return `<dimension ref="${c1}${r1}:${colName(maxCol)}${r2}"`
  })
  entries[loc.sheetPath] = Buffer.from(xml, 'utf8')
  atomicWrite(file, zipAll(entries))
  return { added }
}

/**
 * 更新已有行的若干单元格；按第一列/指定 key 列匹配。
 * updates: [{ key, values: { 表头: 值 } }]
 */
function updateRows(file, sheetName, keyHeader, updates) {
  if (!updates.length) return { updated: 0 }
  const headers = getHeaders(file, sheetName)
  const keyIdx = headerIndex(headers, keyHeader)
  const rows = getSheetRows(file, sheetName)
  const entries = unzipAll(fs.readFileSync(file))
  const loc = locateSheet(entries, sheetName)
  if (!loc) throw new Error(`找不到工作表: ${sheetName}`)
  let xml = entries[loc.sheetPath].toString('utf8')

  let updated = 0
  for (const u of updates) {
    for (let rowIdx = 1; rowIdx < rows.length; rowIdx++) {
      const r = rows[rowIdx] || []
      if (String(r[keyIdx] ?? '').trim() !== String(u.key)) continue
      const rowNum = rowIdx + 1
      const rowRe = new RegExp(`<row\\b([^>]*?\\br="${rowNum}"[^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/row>)`)
      const m = rowRe.exec(xml)
      if (!m) continue
      let open = m[1] || ''
      let body = m[2] || ''
      let changed = false
      for (const [header, value] of Object.entries(u.values || {})) {
        const ci = headerIndex(headers, header)
        const ref = `${colName(ci)}${rowNum}`
        body = body.replace(new RegExp(`<c\\b[^>]*\\br="${ref}"[^>]*\\/>`, 'g'), '')
        body = body.replace(new RegExp(`<c\\b[^>]*\\br="${ref}"[^>]*>[\\s\\S]*?<\\/c>`, 'g'), '')
        if (value !== undefined && value !== null && String(value) !== '') {
          body += `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escXml(value)}</t></is></c>`
        }
        changed = true
      }
      if (!changed) continue
      const full = `<row${open}>${body}</row>`
      xml = xml.slice(0, m.index) + full + xml.slice(m.index + m[0].length)
      updated++
    }
  }

  if (!updated) return { updated: 0 }
  entries[loc.sheetPath] = Buffer.from(xml, 'utf8')
  atomicWrite(file, zipAll(entries))
  return { updated }
}

function listIds(file, sheetName, idHeader) {
  const rows = getSheetRows(file, sheetName)
  const headers = (rows[0] || []).map((x) => String(x ?? '').trim())
  const idx = headers.indexOf(idHeader)
  if (idx === -1) return new Set()
  return new Set(rows.slice(1).map((r) => normalizeId(r[idx])).filter(Boolean))
}

function listGroupStates(file, sheetName) {
  const rows = getSheetRows(file, sheetName)
  const headers = (rows[0] || []).map((x) => String(x ?? '').trim())
  const iId = headers.indexOf('群QQ')
  const iStatus = headers.indexOf('群状态')
  const iDate = headers.indexOf('退群时间')
  const map = new Map()
  if (iId === -1) return map
  for (const r of rows.slice(1)) {
    const id = normalizeId(r[iId])
    if (!id) continue
    map.set(id, {
      status: iStatus === -1 ? '' : String(r[iStatus] ?? '').trim(),
      leftAt: iDate === -1 ? '' : String(r[iDate] ?? '').trim(),
    })
  }
  return map
}

function normalizeFriends(data) {
  const list = Array.isArray(data) ? data
    : Array.isArray(data?.list) ? data.list
      : Array.isArray(data?.friends) ? data.friends : []
  return list.map((x) => {
    const qq = normalizeId(x?.user_id ?? x?.qq ?? x?.uin)
    if (!qq) return null
    const remark = String(x?.remark || '').trim()
    const nick = String(x?.nickname || x?.nick || x?.name || '').trim()
    return { qq, name: remark || nick || '', raw: x }
  }).filter(Boolean)
}

function normalizeGroups(data) {
  const list = Array.isArray(data) ? data
    : Array.isArray(data?.list) ? data.list
      : Array.isArray(data?.groups) ? data.groups : []
  return list.map((x) => {
    const id = normalizeId(x?.group_id ?? x?.group ?? x?.id)
    if (!id) return null
    return { id, name: String(x?.group_name || x?.name || '').trim(), raw: x }
  }).filter(Boolean)
}

/**
 * 从数据源拉取好友/群。只读；不会发消息、不会拉历史。
 * @param {object} source NapCat 客户端或 qq-mcp 适配器（需 call(action)）
 */
async function fetchLists(source, { timeoutMs = 60000 } = {}) {
  const friendsRaw = await source.call('get_friend_list', {}, { timeoutMs })
  const groupsRaw = await source.call('get_group_list', {}, { timeoutMs })
  const friends = normalizeFriends(friendsRaw)
  const groups = normalizeGroups(groupsRaw)
  return { friends, groups }
}

function sortById(list, key) {
  return list.slice().sort((a, b) => Number(a[key]) - Number(b[key]))
}

function stateBase(friends, groups) {
  return {
    version: 1,
    created_at: nowIso(),
    baseline_at: nowIso(),
    seen_users: friends.map((x) => x.qq),
    seen_groups: groups.map((x) => x.id),
    last_run_at: null,
    last_added_users: [],
    last_added_groups: [],
    last_left_groups: [],
  }
}

/**
 * 同步主体。
 *
 * @param {object} opts
 * @param {string} opts.contactsFile
 * @param {string} opts.stateFile
 * @param {object} [opts.source] 数据源（qq-mcp / NapCat，需 call(action)）
 * @param {object} [opts.napcat] 兼容旧调用；source 缺省时使用
 * @param {Function} [opts.logger]
 * @param {boolean} [opts.dryRun]
 * @returns {Promise<object>} 结构化结果（供 CLI/GUI 展示）
 */
async function syncContacts({ contactsFile, stateFile, source, napcat, logger = () => {}, dryRun = false, timeoutMs = 60000 }) {
  const reader = source || napcat
  if (!fs.existsSync(contactsFile)) {
    return { ok: false, error: `联系人表不存在: ${contactsFile}` }
  }
  if (!reader) {
    return { ok: false, error: '联系人同步缺少数据源（source / napcat）' }
  }

  let friends, groups
  try {
    const lists = await fetchLists(reader, { timeoutMs })
    friends = sortById(lists.friends, 'qq')
    groups = sortById(lists.groups, 'id')
  } catch (err) {
    return { ok: false, error: `读取好友/群失败: ${err.message}` }
  }

  let state
  try {
    state = readState(stateFile)
  } catch (err) {
    return { ok: false, error: err.message }
  }

  // 首次成功运行：只建基线，绝不动 contacts.xlsx
  if (!state) {
    if (dryRun) {
      return {
        ok: true,
        dry_run: true,
        baseline: true,
        users: friends.length,
        groups: groups.length,
        added_users: [],
        added_groups: [],
        left_groups: [],
        message: '首次运行（预览）：只建立基线，不写入任何联系人',
      }
    }
    const s = stateBase(friends, groups)
    try { saveState(stateFile, s) } catch (err) {
      return { ok: false, error: `保存基线失败: ${err.message}` }
    }
    logger('info', `联系人同步：建立基线 users=${friends.length} groups=${groups.length}（不追溯历史）`)
    return {
      ok: true,
      baseline: true,
      users: friends.length,
      groups: groups.length,
      added_users: [],
      added_groups: [],
      left_groups: [],
      message: '首次运行：已建立基线，未写入任何历史联系人',
    }
  }

  const seenUsers = new Set(state.seen_users.map(normalizeId).filter(Boolean))
  const seenGroups = new Set(state.seen_groups.map(normalizeId).filter(Boolean))
  const currentUsers = new Map(friends.map((x) => [x.qq, x]))
  const currentGroups = new Map(groups.map((x) => [x.id, x]))

  const newUsers = friends.filter((x) => !seenUsers.has(x.qq))
  const newGroups = groups.filter((x) => !seenGroups.has(x.id))
  const leftGroups = [...seenGroups]
    .filter((id) => !currentGroups.has(id))
    .map((id) => ({ id, name: '' }))

  // 已有联系人不重复追加（即使状态文件里没有它，也按表里的 QQ 去重）
  let existingUsers, existingGroups, groupStates
  try {
    existingUsers = listIds(contactsFile, USER_SHEET, '负责人QQ')
    existingGroups = listIds(contactsFile, GROUP_SHEET, '群QQ')
    groupStates = listGroupStates(contactsFile, GROUP_SHEET)
  } catch (err) {
    return { ok: false, error: `读取联系人表失败: ${err.message}` }
  }

  const addUsers = newUsers.filter((x) => !existingUsers.has(x.qq))
  const addGroups = newGroups.filter((x) => !existingGroups.has(x.id))
  const leftInContacts = leftGroups.filter((x) => existingGroups.has(x.id))

  const addedUsers = []
  const addedGroups = []
  const updatedGroups = []
  const stamp = nowIso()
  const date = today()

  if (!dryRun) {
    try {
      if (addUsers.length) {
        ensureColumns(contactsFile, USER_SHEET, USER_COLUMNS)
        const rows = addUsers.map((x) => ({
          '学院': '',
          '负责人QQ': x.qq,
          '负责人姓名': x.name,
          '监听': '否',
          '发信顺序': '',
          '管理条线': '',
          '来源': '自动发现',
          '发现时间': stamp,
        }))
        const r = appendRows(contactsFile, USER_SHEET, rows)
        if (r.added) addedUsers.push(...addUsers.map((x) => x.qq))
      }

      if (addGroups.length) {
        ensureColumns(contactsFile, GROUP_SHEET, GROUP_COLUMNS)
        const rows = addGroups.map((x) => ({
          '群名': x.name,
          '群QQ': x.id,
          '监听': '否',
          '来源': '自动发现',
          '群状态': '在群',
          '退群时间': '',
        }))
        const r = appendRows(contactsFile, GROUP_SHEET, rows)
        if (r.added) addedGroups.push(...addGroups.map((x) => x.id))
      }

      // 退群：只标记原本就在 contact 里的群；不改无关群
      const updates = []
      for (const x of leftInContacts) {
        const old = groupStates.get(x.id) || { status: '', leftAt: '' }
        if (old.status === '已退群' && old.leftAt === date) continue
        updates.push({
          key: x.id,
          values: {
            '监听': '否',
            '群状态': '已退群',
            '退群时间': date,
          },
        })
      }
      // 回群：状态改回在群；监听保持用户原来的选择，不自动开启
      for (const x of groups) {
        if (!seenGroups.has(x.id)) continue
        if (!existingGroups.has(x.id)) continue
        const old = groupStates.get(x.id) || { status: '', leftAt: '' }
        if (old.status === '在群' && !old.leftAt) continue
        updates.push({ key: x.id, values: { '群状态': '在群', '退群时间': '' } })
      }
      if (updates.length) {
        ensureColumns(contactsFile, GROUP_SHEET, GROUP_COLUMNS)
        const r = updateRows(contactsFile, GROUP_SHEET, '群QQ', updates)
        if (r.updated) updatedGroups.push(...updates.map((u) => u.key))
      }
    } catch (err) {
      return { ok: false, error: `写联系人表失败: ${err.message}`, added_users: addedUsers, added_groups: addedGroups }
    }
  }

  const next = {
    ...state,
    seen_users: [...new Set([...seenUsers, ...friends.map((x) => x.qq)])].sort(),
    seen_groups: [...new Set([...seenGroups, ...groups.map((x) => x.id)])].sort(),
    last_run_at: nowIso(),
    last_added_users: addUsers.map((x) => x.qq),
    last_added_groups: addGroups.map((x) => x.id),
    last_left_groups: leftGroups.map((x) => x.id),
  }
  if (!dryRun) {
    try {
      saveState(stateFile, next)
    } catch (err) {
      return { ok: false, error: `保存同步状态失败: ${err.message}`, added_users: addedUsers, added_groups: addedGroups }
    }
  }

  const result = {
    ok: true,
    dry_run: Boolean(dryRun),
    baseline: false,
    users: friends.length,
    groups: groups.length,
    added_users: dryRun ? addUsers.map((x) => x.qq) : addedUsers,
    added_groups: dryRun ? addGroups.map((x) => x.id) : addedGroups,
    updated_groups: dryRun ? [] : updatedGroups,
    left_groups: leftGroups.map((x) => x.id),
    left_in_contacts: leftInContacts.map((x) => x.id),
    new_users: newUsers.map((x) => x.qq),
    new_groups: newGroups.map((x) => x.id),
    message: dryRun ? '预览：未写入联系人/状态' : '同步完成',
  }
  logger('info', `联系人同步：新增用户 ${result.added_users.length} / 新增群 ${result.added_groups.length} / 退群 ${result.left_groups.length}`)
  return result
}

module.exports = {
  syncContacts,
  fetchLists,
  normalizeFriends,
  normalizeGroups,
  normalizeId,
  appendRows,
  updateRows,
  ensureColumns,
  USER_SHEET,
  GROUP_SHEET,
  USER_COLUMNS,
  GROUP_COLUMNS,
}
