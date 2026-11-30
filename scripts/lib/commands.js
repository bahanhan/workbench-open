'use strict'
/**
 * commands.js — QQ 指令通道（纯代码，零 Token）
 *
 * 监听器收到消息后，若命中指令规则，就直接用 NapCat 回一条结果。
 * 不经过大模型，因此不消耗 Token、速度是毫秒级。
 *
 * 与 onebot-bridge 的关系：
 *   · bridge  = 自然语言前端（要理解「随便说句话」，必然消耗 Token）
 *   · 本模块  = 确定性指令（固定句式 → 固定动作，零 Token）
 *   两者可以并存，但都连同一个 QQ 时会各回一条。要避免重复回复，
 *   就把该 QQ 从 bridge 的 allowUsers 移出，只留本模块处理。
 */

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { Workbench } = require('./workbench')
const { lastResult } = require('./ai-bridge')

const HELP = [
  '可用指令：',
  '  待办 / 日程              查看未完成任务（读工作台，零 Token）',
  '  今日待办 / 今天日程       只看今天到期',
  '  本周待办                 只看 7 天内到期',
  '  逾期待办                 只看已逾期',
  '  上次结果                 重看最近一次 AI 产出（零 Token，不重复消耗）',
  '  收集                     查看学院文件收集进度（零 Token）',
  '  汇总 <任务名>             手动汇总某个收集任务（零 Token）',
  '  归档队列                 查看还没补上的归档（零 Token）',
  '  补归档                   立刻重试一遍待补归档（零 Token）',
  '  帮助                     显示本清单',
  '  状态                     查看脚本与链路运行状态',
  '  分发 <学院> <老师> <消息>  生成分发（会先给你预览，不直接发）',
  '  确认分发                 执行上一条预览的分发',
].join('\n')

function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  const out = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try {
      out.push(JSON.parse(s))
    } catch { /* 跳过坏行 */ }
  }
  return out
}

function createCommander(ctx) {
  const { settings, contacts, napcat, logger, rootDir } = ctx
  const taskDir = settings.taskRoot
  const dispatchFile = path.join(rootDir, 'dispatch', 'tasks.json')
  const sendLog = path.join(rootDir, 'logs', 'send-tasks.log')

  // workbench 只读句柄：权威任务源，查询零 Token
  const wb =
    settings.workbenchQueryEnabled === false
      ? null
      : new Workbench({ dbPath: settings.workbenchDbPath || undefined, logger })

  /** 是否允许该用户执行「有副作用」的指令 */
  function isAdmin(qq) {
    const admins = Array.isArray(settings.commandAdmins) ? settings.commandAdmins : []
    if (!admins.length) return true // 未配置 = 任何白名单用户都可以
    return admins.map(String).includes(String(qq))
  }

  function loadPendingTasks() {
    if (!fs.existsSync(taskDir)) return []
    const files = fs
      .readdirSync(taskDir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort()
      .slice(-15)
    const out = []
    for (const f of files) {
      for (const r of readJsonl(path.join(taskDir, f))) {
        if (r.status !== 'done') out.push(r)
      }
    }
    out.sort((a, b) => (a.timeMs || 0) - (b.timeMs || 0))
    return out
  }

  /**
   * 识别「待办查询」短语，并判断要哪个时间视图。
   *
   * 规则：把常见修饰词全部剥掉后**必须不剩任何实义词**，才算查询。
   * 这样「给我发送待办日程」是查询，而「今天下午开会」不会被误判成查询
   * （后者剩下的「下午开会」不是修饰词 → 判定失败 → 走记录类）。
   */
  const QUERY_WORDS = [
    '待办', '日程', '任务', '安排', '提醒', '清单', '列表', '汇总',
    '今天', '今日', '本周', '这周', '本月', '这个月', '逾期', '过期', '超期',
    '最新', '所有', '全部', '当前', '现在',
    '有什么', '有哪些', '什么', '哪些',
    '发送', '发给', '给我', '帮我', '请', '麻烦', '看看', '查看', '查一下', '查询', '查', '要', '想要',
    '的', '一下', '我', '一份', '来', '个',
  ]

  function detectTaskQuery(text) {
    const s = String(text || '').replace(/[\s，,。.、！!？?：:；;~～]/g, '')
    if (!s || s.length > 24) return null // 太长基本不是纯查询
    let rest = s
    for (const w of QUERY_WORDS) rest = rest.split(w).join('')
    if (rest.length) return null // 还剩实义词 → 不是查询
    // 必须真的提到待办类名词，避免「今天」单独出现被误判
    if (!/(待办|日程|任务|安排|提醒|清单|列表)/.test(s)) return null
    if (/(逾期|过期|超期)/.test(s)) return 'overdue'
    if (/(今天|今日)/.test(s)) return 'today'
    if (/(本周|这周)/.test(s)) return 'week'
    return 'all'
  }

  /** 渲染待办清单（零 Token，直接只读工作台库） */
  function renderTasks(view = 'all') {
    // 权威来源是 workbench（只读库文件，零 Token）
    if (wb && wb.available) {
      const all = wb.listActive({ limit: 200 })
      // 读库出错时不能假装「没有任务」，要如实报错
      if (wb.lastQueryError) return `读取工作台任务失败：${wb.lastQueryError}`

      const now = new Date()
      const endOfToday = new Date(now)
      endOfToday.setHours(23, 59, 59, 999)
      const endOfWeek = new Date(now.getTime() + 7 * 86400 * 1000)
      const dueOf = (t) => (t.due_at ? new Date(t.due_at) : null)

      let list = all
      let title = '当前待办'
      if (view === 'today') {
        list = all.filter((t) => dueOf(t) && dueOf(t) <= endOfToday)
        title = '今天到期'
      } else if (view === 'week') {
        list = all.filter((t) => dueOf(t) && dueOf(t) <= endOfWeek)
        title = '7 天内到期'
      } else if (view === 'overdue') {
        list = all.filter((t) => dueOf(t) && dueOf(t) < now)
        title = '已逾期'
      }

      const drafts = wb.pendingDraftCount()
      const draftNote = drafts ? `\n（另有 ${drafts} 条待确认草稿，需在电脑上的工作台界面确认）` : ''

      if (!list.length) {
        if (view !== 'all') return `${title}：没有。${draftNote}`
        if (drafts) return `当前没有已确认的待办。${draftNote}`
        const stats = wb.stats()
        const total = stats ? Object.values(stats).reduce((a, b) => a + b, 0) : 0
        return total ? '当前没有未完成的任务。' : '工作台里还没有任务。'
      }

      const head = view === 'all' ? '' : `${title}（共 ${list.length} 条）：\n`
      return head + Workbench.render(list) + draftNote
    }

    // workbench 不可用时，退回「候选任务」（由关键词/手工补录产生，精度较低）
    const list = loadPendingTasks()
    if (!list.length) return '当前没有未完成的待办事项。'
    const lines = [`当前候选待办 ${list.length} 条（workbench 不可用，读的是候选文件）：`]
    list.slice(0, 15).forEach((t, i) => {
      const when = t.due_at ? `（${t.due_at}）` : ''
      lines.push(`${i + 1}. [${t.college}] ${t.sender_name}${when}`)
      lines.push(`   ${t.text}`)
    })
    if (list.length > 15) lines.push(`…另有 ${list.length - 15} 条未显示`)
    return lines.join('\n')
  }

  function renderStatus() {
    const f = path.join(rootDir, 'runtime', 'supervisor.json')
    try {
      const s = JSON.parse(fs.readFileSync(f, 'utf8'))
      const lines = [`Supervisor PID ${s.supervisor.pid}，管理 ${s.scripts.length} 个脚本：`]
      for (const x of s.scripts) {
        const st = x.process.state === 'running' ? '运行中' : '已停止'
        const link = x.heartbeat?.link
          ? `${x.heartbeat.link.label}${x.heartbeat.link.connected ? '已连接' : '未连接'}`
          : '—'
        lines.push(`  ${x.name}：${st} · ${link}`)
      }
      return lines.join('\n')
    } catch {
      return '读不到运行状态（Supervisor 可能没在运行）。'
    }
  }

  /** 「分发 学院 老师 消息」→ 找联系人、写 tasks.json、返回预览文本 */
  function buildDispatch(text) {
    const rest = text.replace(/^分发\s*/, '').trim()
    if (!rest) return '用法：分发 <学院> <老师> <消息>\n例如：分发 机械工程学院 王老师 明天上午九点开会'

    const parts = rest.split(/\s+/)
    if (parts.length < 3) {
      return '参数不足。用法：分发 <学院> <老师> <消息>\n例如：分发 机械工程学院 王老师 明天上午九点开会'
    }
    const collegeKey = parts[0]
    const teacherKey = parts[1]
    const message = parts.slice(2).join(' ')

    // 从 contacts 找候选人
    const all = contacts.all ? contacts.all() : []
    let hits = all.filter((c) => c.college.includes(collegeKey) || collegeKey.includes(c.college))

    // 学院没匹配上时，退而用老师名在所有联系人里找
    if (!hits.length) hits = all.filter((c) => c.name.includes(teacherKey))

    const matched = hits.filter((c) => c.name.includes(teacherKey))
    const pool = matched.length ? matched : hits

    if (!pool.length) {
      return `没找到匹配的联系人（学院「${collegeKey}」/ 老师「${teacherKey}」）。\n可以只写老师姓氏，如「分发 机械 王老师 …」。`
    }
    if (pool.length > 1) {
      const names = pool.map((c) => `${c.college} ${c.name}`).join('\n  ')
      return `匹配到多个联系人，请写更具体一些：\n  ${names}`
    }

    const target = pool[0]
    const tasks = [{ qq: target.qq, name: `${target.name}（${target.college}）`, message }]
    fs.mkdirSync(path.dirname(dispatchFile), { recursive: true })
    fs.writeFileSync(dispatchFile, JSON.stringify(tasks, null, 2), 'utf8')

    return [
      '已生成分发预览（尚未发送）：',
      `  收件人：${target.college} ${target.name}  QQ ${target.qq}`,
      `  内容：${message}`,
      '',
      '确认无误请回复「确认分发」；要改就直接重新发一次「分发 …」。',
    ].join('\n')
  }

  /** 「确认分发」→ 调用 send-tasks.js --yes */
  function confirmDispatch() {
    if (!fs.existsSync(dispatchFile)) return '还没有待确认的分发，请先发送「分发 学院 老师 消息」。'
    let tasks
    try {
      tasks = JSON.parse(fs.readFileSync(dispatchFile, 'utf8'))
    } catch (err) {
      return `分发文件损坏：${err.message}`
    }
    if (!Array.isArray(tasks) || !tasks.length) return '分发文件是空的，请重新发送「分发 …」。'

    const entry = path.join(rootDir, 'scripts', 'send-tasks.js')
    const outFd = fs.openSync(sendLog, 'a')
    try {
      fs.writeSync(outFd, `\n===== ${new Date().toISOString()} 由 QQ 指令触发 =====\n`)
    } catch { /* ignore */ }
    const child = spawn(process.execPath, [entry, '--yes', '--file', dispatchFile], {
      cwd: rootDir,
      env: { ...process.env, MANAGED_SCRIPT_NAME: 'send-tasks' },
      stdio: ['ignore', outFd, outFd],
      windowsHide: true,
    })
    child.on('exit', (code) => logger('info', `指令触发的分发已结束 code=${code}`))
    fs.closeSync(outFd)

    return `已提交发送 ${tasks.length} 条，稍后可用「状态」查看，结果见 logs/send-tasks.log。`
  }

  // ---- 指令表（新增指令只需往这里加一项）----
  const COMMANDS = [
    {
      id: 'help',
      test: (t) => /^(帮助|命令|help|\/help|\?|？)$/i.test(t),
      run: () => HELP,
    },
    {
      id: 'tasks',
      test: (t) => detectTaskQuery(t) !== null,
      run: (_ev, t) => renderTasks(detectTaskQuery(t) || 'all'),
    },
    {
      id: 'last-result',
      test: (t) => /^(上次结果|上一条结果|刚才的结果|刚才那个|再看一次|重看|上次的日程|上次的整理)[？?]?$/.test(String(t).trim()),
      run: (ev) => {
        // 零 Token 复查：AI 产出已落盘，无需重新调用
        const r = lastResult(rootDir, ev.senderQq)
        if (!r) return '还没有存档的 AI 结果。'
        const when = new Date(r.time).toLocaleString('zh-CN')
        const body = String(r.output || '').trim()
        const cut = body.length > 1500 ? `…${body.slice(-1500)}` : body
        return `上次 AI 结果（${when}）\n原始请求：${r.prompt}\n\n${cut}`
      },
    },
    {
      id: 'archive-queue',
      test: (t) => /^(归档队列|补归档队列|待补归档|归档重试)[？?]?$/.test(String(t).trim()),
      run: () => {
        if (!ctx.archiveQueue) return '补归档功能未启用。'
        return ctx.archiveQueue.render()
      },
    },
    {
      id: 'archive-retry',
      test: (t) => /^(补归档|重试归档|重试补归档|催一下归档)[？?]?$/.test(String(t).trim()),
      run: async () => {
        if (!ctx.archiveQueue) return '补归档功能未启用。'
        if (!ctx.runMaintenance) return '补归档功能未启用。'
        ctx.archiveQueue.wakeAll()
        const n = ctx.archiveQueue.list().length
        if (!n) return '✅ 没有待补的归档，全部已落盘。'
        const m = await ctx.runMaintenance('QQ 手动触发')
        const left = ctx.archiveQueue.list().length
        return [
          `补归档已跑完：成功 ${m?.retry?.ok ?? 0}，仍失败 ${m?.retry?.fail ?? 0}`,
          `队列剩余 ${left} 个（原 ${n} 个）`,
          left ? '可发「归档队列」看明细' : '全部补上，任务已重新对账',
        ].join('\n')
      },
    },
    {
      id: 'collect-status',
      test: (t) => /^(收集|收集进度|收集状态|收集情况|进度)[？?]?$/.test(String(t).trim()),
      run: () => {
        if (!ctx.collector) return '收集功能未启用。'
        return ctx.collector.renderProgress()
      },
    },
    {
      id: 'collect-aggregate',
      test: (t) => /^汇总\s*\S/.test(String(t).trim()),
      run: async (_ev, t) => {
        if (!ctx.collector) return '收集功能未启用。'
        const name = String(t).replace(/^汇总\s*/, '').trim()
        const task = ctx.collector.store.getTask(name)
        if (!task) {
          const list = ctx.collector.store.listTasks({ activeOnly: true }).map((x) => x.name)
          return `找不到任务「${name}」。\n现有任务：${list.join('、') || '(无)'}`
        }
        const r = await ctx.collector.aggregate(task, { trigger: 'qq' })
        if (!r.ok) return `汇总失败：${r.reason || '未知'}`
        const okCount = (r.perFile || []).filter((f) => !f.error).length
        return `✓ 已汇总「${task.name}」\n${r.rowCount} 行数据，来自 ${okCount} 个学院\n文件：${r.outputPath}`
      },
    },
    {
      id: 'status',
      test: (t) => /^(状态|运行状态|status|\/status)$/i.test(t),
      run: () => renderStatus(),
    },
    {
      id: 'dispatch',
      test: (t) => /^分发\s*\S/.test(t),
      adminOnly: true,
      run: (_ev, t) => buildDispatch(t),
    },
    {
      id: 'confirm-dispatch',
      test: (t) => /^确认分发$/.test(t),
      adminOnly: true,
      run: () => confirmDispatch(),
    },
  ]

  return {
    name: 'commander',

    /**
     * @returns {Promise<string|null>} 命中则返回回复文本，否则 null
     */
    async handle(ev) {
      if (settings.commandEnabled === false) return null
      if (!ev.text) return null
      // 群聊里默认不响应指令，避免刷屏；需要就开 commandInGroups
      if (ev.chatType === 'group' && settings.commandInGroups !== true) return null

      const text = ev.text.trim()
      const cmd = COMMANDS.find((c) => c.test(text))
      if (!cmd) return null
      if (cmd.adminOnly && !isAdmin(ev.senderQq)) {
        logger('warn', `用户 ${ev.senderQq} 尝试执行需要权限的指令: ${cmd.id}`)
        return '这条指令需要管理员权限。'
      }

      logger('info', `执行指令 ${cmd.id} ← ${ev.senderName}(${ev.senderQq})`)
      try {
        const reply = await cmd.run(ev, text)
        return reply || null
      } catch (err) {
        logger('error', `指令 ${cmd.id} 执行失败: ${err.message}`)
        return `执行失败：${err.message}`
      }
    },

    /** 由监听器调用：把回复发回去 */
    async reply(ev, text) {
      if (!text) return
      try {
        if (ev.chatType === 'private') await napcat.sendPrivate(ev.senderQq, text)
        else await napcat.sendGroup(ev.groupId, text)
      } catch (err) {
        logger('warn', `指令回复失败: ${err.message}`)
      }
    },
  }
}

module.exports = { createCommander }
