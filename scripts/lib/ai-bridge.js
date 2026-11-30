'use strict'
/**
 * ai-bridge.js — 「记录类」与「AI 类」消息的分流 + 零 Token 回执
 *
 * 设计目标（用户的核心诉求）：
 *   我发的每条消息，要么**不产生新内容**（只是记录），要么**需要产生新内容**。
 *   · 不产生新内容 → 脚本立刻回一句回执，**零 Token**
 *   · 要产生新内容 → 交给 AI（消耗 Token），把结果发回来
 *
 * AI 调用方式：`dsh --profile headless "<prompt>"`（一次性问答，跑完即退）。
 * 该 profile 若不存在，则降级为**写入队列**，由 DSH 会话稍后处理——
 * 绝不让消息无声无息丢掉。
 *
 * 本模块只负责「分类 / 回执 / 投递」，不直接发 QQ 消息（由调用方发）。
 */

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

/** 默认 AI 触发词：出现任意一个就认为「需要产生新内容」 */
const DEFAULT_AI_TRIGGERS = [
  '【AI】', '【ai】', '[AI]', '用ai', '用 AI', 'AI模式',
  '【搜索】', '搜索一下', '帮我搜', '查一下', '查查',
  '帮我整理', '帮我生成', '帮我写', '帮我分析', '帮我总结',
  '整理一下', '生成一份', '写一份', '总结一下', '分析一下',
  '简析', '解读',
]

/** 记录类前缀：明确表示「只是记录」 */
const DEFAULT_RECORD_PREFIXES = ['记录', '记一下', '完成', '已完成', '备忘', '提醒我']

function matchAny(text, list) {
  for (const p of list) {
    if (!p) continue
    if (text.includes(p)) return p
  }
  return null
}

/**
 * 分类。
 * @returns {{kind:'ai'|'record', trigger:string|null}}
 */
function classify(text, settings = {}) {
  const t = String(text || '').trim()
  const aiTriggers = Array.isArray(settings.aiTriggers) && settings.aiTriggers.length
    ? settings.aiTriggers
    : DEFAULT_AI_TRIGGERS

  // AI 触发词优先（明确要求产生新内容）
  const aiHit = matchAny(t, aiTriggers)
  if (aiHit) return { kind: 'ai', trigger: aiHit }

  // 其余一律按「记录」处理：只回执，不花钱
  const recHit = matchAny(t, DEFAULT_RECORD_PREFIXES)
  return { kind: 'record', trigger: recHit }
}

/**
 * 是否「主人」账号。
 *
 * 只有主人的消息才会得到任何回复（指令 / 回执 / AI）。
 * 其他白名单联系人（学院老师等）只归档、只记录，**绝不回复**：
 *   1) 不该打扰对方（人家只是正常工作往来）
 *   2) 不该把主人的待办清单泄露给对方（「日程」会读出全部任务）
 *   3) 不该让别人无意间触发 AI 消耗 Token
 */
function isOwnerUser(qq, settings = {}) {
  const owners = Array.isArray(settings.ownerUsers) ? settings.ownerUsers.map(String) : []
  if (!owners.length) return false // 没配置 = 谁都不回复（安全默认）
  return owners.includes(String(qq))
}

/** 生成回执文本（零 Token） */
function receipt(kind, text, settings = {}) {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`

  if (kind === 'ai') {
    return `⏳ 已收到（${stamp}），这条需要 AI 处理，稍后把结果发给你。`
  }
  const preview = String(text || '').replace(/\s+/g, ' ').slice(0, 30)
  return `✓ 已记录（${stamp}）${preview ? `：${preview}` : ''}`
}

function readTail(file, maxChars = 4000) {
  try {
    const t = fs.readFileSync(file, 'utf8')
    return t.length > maxChars ? t.slice(-maxChars) : t
  } catch {
    return ''
  }
}

/**
 * 调用 dsh headless 跑一次问答。
 * 输出重定向到文件（不用管道，避免受限沙箱 EPERM），跑完再读回来。
 */
function invokeHeadless(prompt, { settings, logger, logFile, timeoutMs, cwd }) {
  const log = logger || (() => {})
  const bin = settings.dshBin
  if (!bin || !fs.existsSync(bin)) {
    return Promise.resolve({ ok: false, reason: `找不到 dsh 入口: ${bin || '(未配置 dshBin)'}` })
  }
  const profile = settings.aiProfile || 'headless'
  const node = settings.dshNode || process.execPath
  const out = logFile || path.join(settings.logRoot, 'ai-invoke.log')

  return new Promise((resolve) => {
    let fd
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fd = fs.openSync(out, 'a')
      fs.writeSync(fd, `\n===== ${new Date().toISOString()} prompt=${JSON.stringify(prompt).slice(0, 200)} =====\n`)
    } catch (err) {
      return resolve({ ok: false, reason: `无法写日志: ${err.message}` })
    }

    let child
    try {
      child = spawn(node, [bin, '--profile', profile, prompt], {
        cwd: cwd || process.cwd(),
        env: { ...process.env },
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      })
    } catch (err) {
      fs.closeSync(fd)
      return resolve({ ok: false, reason: `spawn 失败: ${err.message}` })
    } finally {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
    }, timeoutMs || settings.aiTimeoutMs || 300000)

    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ok: false, reason: err.message })
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      const output = readTail(out)
      if (code !== 0) {
        log('warn', `headless 退出码 ${code}`)
        return resolve({ ok: false, reason: `headless 退出码 ${code}`, output })
      }
      resolve({ ok: true, output })
    })
  })
}

/** 降级：写入 AI 请求队列，交给 DSH 会话稍后处理 */
function enqueue({ rootDir, text, senderName, senderQq, time }) {
  const dir = path.join(rootDir, 'runtime')
  const file = path.join(dir, 'ai-queue.jsonl')
  fs.mkdirSync(dir, { recursive: true })
  const rec = { time: time || new Date().toISOString(), sender_qq: senderQq, sender_name: senderName, text, status: 'pending' }
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`, 'utf8')
  return file
}

/**
 * 存档 AI 产出。
 *
 * 为什么必须存：AI 调用是**花了 Token** 的。如果结果只发到 QQ 就丢了，
 * 用户下次再问「把日程发我」就得再花一次钱——这正是之前踩过的坑。
 * 存下来之后，同样的内容可以零 Token 反复取用。
 */
function saveResult({ rootDir, prompt, output, senderQq, senderName }) {
  const dir = path.join(rootDir, 'runtime', 'ai-results')
  fs.mkdirSync(dir, { recursive: true })
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const rec = {
    time: d.toISOString(),
    sender_qq: senderQq,
    sender_name: senderName,
    prompt,
    output,
  }
  const file = path.join(dir, `${date}.jsonl`)
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`, 'utf8')
  return file
}

/** 读取最近一条 AI 产出（零 Token 复查用） */
function lastResult(rootDir, senderQq) {
  const dir = path.join(rootDir, 'runtime', 'ai-results')
  if (!fs.existsSync(dir)) return null
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()
  for (let i = files.length - 1; i >= 0; i--) {
    let lines
    try {
      lines = fs.readFileSync(path.join(dir, files[i]), 'utf8').trim().split(/\r?\n/)
    } catch {
      continue
    }
    for (let j = lines.length - 1; j >= 0; j--) {
      if (!lines[j]) continue
      try {
        const r = JSON.parse(lines[j])
        if (!senderQq || String(r.sender_qq) === String(senderQq)) return r
      } catch { /* 跳过坏行 */ }
    }
  }
  return null
}

module.exports = {
  classify,
  receipt,
  invokeHeadless,
  enqueue,
  saveResult,
  lastResult,
  isOwnerUser,
  DEFAULT_AI_TRIGGERS,
  DEFAULT_RECORD_PREFIXES,
}
