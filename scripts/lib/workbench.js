'use strict'
/**
 * workbench.js — 只读访问 dsh-personal-workbench 的本地 SQLite 库
 *
 * 为什么要有这一层：
 *   插件提供的是「给 AI 用的工具」，只有模型在会话里才能调用，必然消耗 Token。
 *   但「有哪些待办」这种查询是纯数据读取，不该花 Token。
 *   所以这里用 Node 24 内置的 node:sqlite 直接只读库文件，
 *   让 QQ 指令 / 摘要脚本也能零 Token 拿到任务。
 *
 * 只读：绝不写库；写库一律交给插件（保证它的校验与事件链不被绕过）。
 */

const os = require('node:os')
const path = require('node:path')

let DatabaseSync = null
try {
  ;({ DatabaseSync } = require('node:sqlite'))
} catch {
  DatabaseSync = null
}

/** 未完成状态（字典 status：backlog/todo/doing/blocked/done/cancelled） */
const ACTIVE_STATUSES = ['backlog', 'todo', 'doing', 'blocked']

const PRIORITY_ORDER = { p0: 0, p1: 1, p2: 2, p3: 3 }
const STATUS_LABEL = {
  backlog: '待规划',
  todo: '待办',
  doing: '进行中',
  blocked: '被阻塞',
  done: '已完成',
  cancelled: '已取消',
}

function defaultDbPath() {
  return path.join(os.homedir(), '.dsh', 'workbench', 'workbench.db')
}

class Workbench {
  constructor({ dbPath, logger } = {}) {
    this.dbPath = dbPath || defaultDbPath()
    this.logger = logger || (() => {})
    this.db = null
    this.error = null
    this.lastQueryError = null
    this.open()
  }

  open() {
    if (!DatabaseSync) {
      this.error = 'node:sqlite 不可用（需要 Node 22.5+）'
      return false
    }
    try {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true })
      // 确认表存在，避免库还没初始化时报奇怪的错
      this.db.prepare('SELECT 1 FROM tasks LIMIT 1').get()
      this.error = null
      return true
    } catch (err) {
      this.db = null
      this.error = err.message
      return false
    }
  }

  get available() {
    if (this.db) return true
    return this.open() // 插件后启动时也能自愈
  }

  /** 释放句柄（长驻进程一般不需要；测试与一次性脚本必须调用） */
  close() {
    try {
      if (this.db) this.db.close()
    } catch { /* ignore */ }
    this.db = null
  }

  /** @returns {Array<object>} 未完成任务，按 截止时间 → 优先级 排序 */
  listActive({ limit = 50, includeNoDue = true } = {}) {
    if (!this.available) return []
    try {
      const marks = ACTIVE_STATUSES.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `SELECT id, parent_id, title, description, type_code, status_code, priority_code,
                  due_at, all_day, estimated_minutes, created_at
             FROM tasks
            WHERE COALESCE(archived, 0) = 0
              AND status_code IN (${marks})
         ORDER BY (due_at IS NULL) ASC, due_at ASC, created_at ASC`,
        )
        .all(...ACTIVE_STATUSES)
      this.lastQueryError = null

      const list = includeNoDue ? rows : rows.filter((r) => r.due_at)
      list.sort((a, b) => {
        const da = a.due_at || '9999'
        const db_ = b.due_at || '9999'
        if (da !== db_) return da < db_ ? -1 : 1
        return (PRIORITY_ORDER[a.priority_code] ?? 9) - (PRIORITY_ORDER[b.priority_code] ?? 9)
      })
      return list.slice(0, limit)
    } catch (err) {
      // 绝不能静默返回「空列表」—— 那会让调用者误报「没有任务」。
      // 记录错误，由调用者决定怎么提示。
      this.lastQueryError = err.message
      this.logger('warn', `读取 workbench 任务失败: ${err.message}`)
      return []
    }
  }

  /** 未来 N 小时内到期（含已逾期） */
  listDueSoon(hours = 24, { now = new Date() } = {}) {
    const limit = new Date(now.getTime() + hours * 3600 * 1000)
    return this.listActive({ limit: 200, includeNoDue: false }).filter((t) => {
      const d = new Date(t.due_at)
      return !Number.isNaN(d.getTime()) && d <= limit
    })
  }

  stats() {
    if (!this.available) return null
    try {
      const rows = this.db.prepare('SELECT status_code, COUNT(*) AS c FROM tasks WHERE COALESCE(archived,0)=0 GROUP BY status_code').all()
      const out = {}
      for (const r of rows) out[r.status_code] = r.c
      return out
    } catch {
      return null
    }
  }

  /** 待确认草稿数：草稿未确认前还不算任务，查询时应当区分开 */
  pendingDraftCount() {
    if (!this.available) return 0
    try {
      const r = this.db.prepare("SELECT COUNT(*) AS c FROM task_drafts WHERE status_code = 'pending'").get()
      return r ? Number(r.c) : 0
    } catch {
      return 0
    }
  }

  /**
   * 渲染成适合 QQ 阅读的纯文本。
   * @param {Array} tasks
   * @param {{now?:Date, max?:number}} [opts]
   */
  static render(tasks, { now = new Date(), max = 30 } = {}) {
    if (!tasks.length) return '当前没有未完成的任务。'

    const pad = (n) => String(n).padStart(2, '0')
    const startOfToday = new Date(now)
    startOfToday.setHours(0, 0, 0, 0)
    const endOfToday = new Date(now)
    endOfToday.setHours(23, 59, 59, 999)
    const endOfTomorrow = new Date(endOfToday.getTime() + 86400000)

    /**
     * 时间格式：**只有真的指定了时分才显示 HH:mm**。
     * 00:00 视为「只知日期、不知时刻」，只显示 M/D。
     */
    function fmtDue(d) {
      if (!d) return ''
      const hasTime = !(d.getHours() === 0 && d.getMinutes() === 0)
      const md = `${d.getMonth() + 1}/${d.getDate()}`
      return hasTime ? `${md} ${pad(d.getHours())}:${pad(d.getMinutes())}` : md
    }

    // 分组：🔴 需尽快处理（逾期+今天+明天）· 🟡 后续（有日期）· ⚪ 无日期
    const urgent = []
    const later = []
    const noDate = []
    for (const t of tasks) {
      const d = t.due_at ? new Date(t.due_at) : null
      if (!d || Number.isNaN(d.getTime())) { noDate.push({ t, d: null }); continue }
      if (d <= endOfTomorrow) urgent.push({ t, d })
      else later.push({ t, d })
    }
    const byDue = (a, b) => a.d - b.d
    urgent.sort(byDue)
    later.sort(byDue)

    const groups = [
      { icon: '🔴', title: '需尽快处理', items: urgent },
      { icon: '🟡', title: '后续安排', items: later },
      { icon: '⚪', title: '无日期', items: noDate },
    ]

    // max 只截断「显示条数」，开头的总数永远是真实总数
    let budget = max
    const lines = [`📅 近期待办（共 ${tasks.length} 条）`]
    let omitted = 0
    for (const g of groups) {
      if (!g.items.length) continue
      if (budget <= 0) { omitted += g.items.length; continue }
      const show = g.items.slice(0, budget)
      budget -= show.length
      omitted += g.items.length - show.length
      lines.push('', `${g.icon} ${g.title}`)
      for (const { t, d } of show) {
        // 排版只求清爽：不加勾选框、不加反引号。
        // 逾期不单独标注——它本来就在「需尽快处理」组里，且按时间升序排在最前
        lines.push(`- ${t.title || '(无标题)'}${d ? `  ${fmtDue(d)}` : ''}`)
      }
    }
    if (omitted > 0) lines.push('', `…另有 ${omitted} 条未显示`)
    return lines.join('\n')
  }
}

module.exports = { Workbench, defaultDbPath, ACTIVE_STATUSES, STATUS_LABEL }
