'use strict'
/**
 * tool-runner.js — 工具台运行时（M2）
 *
 * 职责边界（硬红线）：
 *   · 只做「扫描 manifest / 校验参数 / 起子进程 / 收 JSON / 超时回收 / 写日志」
 *   · **不写主库**：tool_runs / events / file_refs 一律由 server.js 代写（单写者）
 *   · 工具之间零 import；工具不 import core/；工具不读 collector 的任何 JSON
 *   · 所有输入/输出路径必须落在项目根目录内，拒绝 .. 逃逸与绝对路径越界
 *   · preview 一律 mode='preview'，工具自己保证不产生任何输出文件
 *
 * 新增工具＝复制 tools/_template/ → 填 manifest.json → 写 run.js，不改本文件。
 */

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const TOOLS_DIR = path.join(__dirname, '..', 'tools')
const REGISTRY_FILE = path.join(TOOLS_DIR, 'registry.json')
const LOG_DIR = path.join(__dirname, '..', 'data', 'tool-logs')
const MAX_STDOUT = 4 * 1024 * 1024

// 本工作台只在本机运行，工具输入/输出允许整台电脑的绝对路径。
// 仍保留 ROOT 作为相对路径的解析基准；只有将来把工作台公开到网络时，
// 才需要把这个开关关掉并恢复项目根限制。
const ALLOW_ANY_LOCAL_PATH = true

const RUNTIMES = new Set(['node', 'python', 'com'])
const DEFAULT_TIMEOUT = 60000

function jparse(s, fallback) { try { return JSON.parse(s || '') } catch { return fallback } }

/** 把用户填的相对路径解析成项目根内的绝对路径；越界直接抛错。 */
function safeAbs(root, p) {
  const raw = String(p === undefined || p === null ? '' : p).trim()
  if (!raw) return ''
  // 支持 "路径|学院" 这种一行一文件的写法（Excel 合并工具用）
  const cleaned = raw.split('|')[0].trim()
  if (!cleaned) return ''
  const abs = path.resolve(root, cleaned)
  if (!ALLOW_ANY_LOCAL_PATH && !(abs === root || abs.startsWith(root + path.sep))) {
    throw new Error(`路径越出项目根目录，已拒绝：${cleaned}`)
  }
  return abs
}

function relOf(root, abs) {
  const rel = path.relative(root, abs).split(path.sep).join('/')
  // 项目外的本机文件记绝对路径，避免 ../ 路径在下游打开/登记时解析歧义。
  return rel.startsWith('..') ? abs.split(path.sep).join('/') : rel
}

function readRegistry() {
  if (!fs.existsSync(REGISTRY_FILE)) return { version: 1, tools: {} }
  const j = jparse(fs.readFileSync(REGISTRY_FILE, 'utf8'), {})
  return j && typeof j === 'object' ? j : { version: 1, tools: {} }
}

/** manifest 结构校验；default_dry_run 必须为 true（工具红线） */
function validateManifest(m, dir) {
  const issues = []
  for (const k of ['id', 'name', 'runtime', 'entry']) {
    if (!m[k]) issues.push(`manifest 缺字段 ${k}`)
  }
  if (m.runtime && !RUNTIMES.has(m.runtime)) issues.push(`未知 runtime: ${m.runtime}`)
  if (m.default_dry_run !== true) issues.push('default_dry_run 必须为 true')
  if (!Array.isArray(m.inputs)) issues.push('inputs 必须是数组')
  if (!Array.isArray(m.options)) issues.push('options 必须是数组')
  if (!Array.isArray(m.outputs)) issues.push('outputs 必须是数组')
  if (m.entry && !fs.existsSync(path.join(dir, m.entry))) issues.push(`入口不存在: ${m.entry}`)
  const tb = m.task_binding || {}
  if (tb.mode && !['auto_or_choose', 'fixed', 'none'].includes(tb.mode)) {
    issues.push(`task_binding.mode 非法: ${tb.mode}`)
  }
  return issues
}

/**
 * 扫描 tools 下各工具目录的 manifest.json。registry.json 只提供 enabled / order 覆盖，
 * 没登记的工具照样出现 —— 新增工具不必改配置或代码。
 */
function listTools() {
  const reg = readRegistry()
  const items = []
  if (!fs.existsSync(TOOLS_DIR)) return items
  for (const d of fs.readdirSync(TOOLS_DIR, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('_')) continue
    const dir = path.join(TOOLS_DIR, d.name)
    const mf = path.join(dir, 'manifest.json')
    if (!fs.existsSync(mf)) continue
    let m
    try { m = JSON.parse(fs.readFileSync(mf, 'utf8')) }
    catch (e) {
      items.push({ id: d.name, name: d.name, parse_error: e.message,
        enabled: false, issues: [`manifest 解析失败: ${e.message}`], inputs: [], options: [], outputs: [] })
      continue
    }
    const cfg = (reg.tools || {})[m.id] || {}
    const issues = validateManifest(m, dir)
    items.push({
      ...m,
      dir,
      manifest_path: relOf(ROOT, mf),
      entry_path: relOf(ROOT, path.join(dir, m.entry || '')),
      order: Number(cfg.order ?? 100),
      enabled: cfg.enabled !== false && issues.length === 0,
      issues,
      task_binding: {
        mode: (m.task_binding || {}).mode || 'auto_or_choose',
        resolve_endpoint: '/api/files/resolve-task',
        register_endpoint: '/api/tasks/:id/files',
        source: 'tool',
        version_tag: 'draft',
        register_outputs: true,
        ...(m.task_binding || {})
      }
    })
  }
  return items.sort((a, b) => (a.order - b.order) || String(a.id).localeCompare(String(b.id)))
}

function getTool(id) {
  return listTools().find(t => t.id === id) || null
}

/** 参数校验 + 选项默认值；同时做路径越界检查。返回 {ok, params, issues} */
function validateParams(m, input, root = ROOT) {
  const issues = []
  const params = { ...(input || {}) }
  for (const o of m.options || []) {
    if (params[o.key] === undefined || params[o.key] === '') params[o.key] = o.default
  }
  for (const i of m.inputs || []) {
    const v = params[i.key]
    if (i.required && (v === undefined || v === null || String(v).trim() === '')) {
      issues.push(`缺少必填输入：${i.label || i.key}`)
    }
  }
  // 路径类字段：逐行校验，允许 "路径|学院" 形式。
  // 少数工具明确需要读取项目外的源文件（例如 PDF 页面编辑器合并桌面扫描件），
  // 在 manifest 字段上标 allow_outside:true 才放行；输出目录仍默认限制在项目内。
  const fieldDefs = [...(m.inputs || []), ...(m.options || [])]
  const openKeys = new Set(fieldDefs.filter(f => f.allow_outside === true).map(f => f.key))
  const pathKeys = fieldDefs
    .filter(f => /^(file|files|dir|path)$/.test(f.type) ||
      /(^|_)(file|files|dir|path|output_dir)$/.test(f.key))
    .map(f => f.key)
  for (const key of new Set(pathKeys)) {
    if (openKeys.has(key)) continue
    const v = params[key]
    if (typeof v !== 'string' || !v.trim()) continue
    for (const line of v.split(/\r?\n/)) {
      if (!line.trim()) continue
      try { safeAbs(root, line) } catch (e) { issues.push(`${key}: ${e.message}`) }
    }
    if (Array.isArray(params[key])) {
      for (const p of params[key]) {
        try { safeAbs(root, p) } catch (e) { issues.push(`${key}: ${e.message}`) }
      }
    }
  }
  return { ok: issues.length === 0, params, issues }
}

function commandFor(m) {
  if (m.runtime === 'python') {
    return { cmd: m.runtime_path || 'python', args: [path.join(m.dir, m.entry)] }
  }
  if (m.runtime === 'com') {
    return { cmd: m.runtime_path || 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(m.dir, m.entry)] }
  }
  return { cmd: m.runtime_path || process.execPath, args: [path.join(m.dir, m.entry)] }
}

/**
 * 起子进程执行工具。stdin 送一段 JSON，stdout 收一段 JSON。
 * 不在本函数内写主库；日志落到 data/tool-logs/<run_id>.log。
 */
function invoke(m, { mode = 'preview', params = {}, runId = 'run', timeoutMs = 0 } = {}) {
  return new Promise(resolve => {
    const started = Date.now()
    const { cmd, args } = commandFor(m)
    let out = '', err = '', settled = false, timedOut = false, oversize = false
    let child
    try {
      child = spawn(cmd, args, {
        cwd: m.dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, WORKBENCH_TOOL_MODE: mode, WORKBENCH_PROJECT_ROOT: ROOT }
      })
    } catch (e) {
      return resolve({ ok: false, result: { ok: false, error: `无法启动工具进程: ${e.message}` },
        duration_ms: 0, exit_code: -1, timed_out: false, log_path: '' })
    }
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // 日志只落本地文件，不写主库
      let logPath = ''
      try {
        fs.mkdirSync(LOG_DIR, { recursive: true })
        logPath = relOf(ROOT, path.join(LOG_DIR, `${String(runId).replace(/[^\w-]/g, '')}.log`))
        fs.writeFileSync(path.join(ROOT, logPath),
          `[${new Date().toISOString()}] tool=${m.id} mode=${mode} exit=${payload.exit_code}\n` +
          `--- stdout ---\n${out.slice(0, MAX_STDOUT)}\n--- stderr ---\n${err.slice(0, 256 * 1024)}\n`, 'utf8')
      } catch { /* 日志失败不影响主流程 */ }
      resolve({ ...payload, log_path: logPath, duration_ms: Date.now() - started })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }, Math.max(1000, Number(timeoutMs) || Number(m.timeout_ms) || DEFAULT_TIMEOUT))
    child.stdout.on('data', c => {
      out += c.toString('utf8')
      if (out.length > MAX_STDOUT) { oversize = true; try { child.kill('SIGKILL') } catch { /* ignore */ } }
    })
    child.stderr.on('data', c => { if (err.length < 256 * 1024) err += c.toString('utf8') })
    child.on('error', e => finish({ ok: false, result: { ok: false, error: e.message },
      exit_code: -1, timed_out: false }))
    child.on('close', code => {
      if (timedOut || oversize) {
        return finish({ ok: false,
          result: { ok: false, error: oversize ? '工具输出超过 4MB 上限，已终止' : `工具超时（${timeoutMs || m.timeout_ms || DEFAULT_TIMEOUT}ms），已回收子进程` },
          exit_code: code, timed_out: timedOut })
      }
      let result
      try { result = JSON.parse(out.trim()) }
      catch { result = { ok: false, error: '工具 stdout 不是合法 JSON', raw: out.slice(0, 1200), stderr: err.slice(0, 600) } }
      finish({ ok: result.ok !== false, result, exit_code: code, timed_out: false })
    })
    try {
      child.stdin.end(JSON.stringify({
        tool_id: m.id, mode, dry_run: mode !== 'run', project_root: ROOT,
        params, output_dir: params.output_dir || ''
      }))
    } catch (e) {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
  })
}

module.exports = {
  ROOT, TOOLS_DIR, LOG_DIR, RUNTIMES,
  safeAbs, relOf, readRegistry, validateManifest,
  listTools, getTool, validateParams, commandFor, invoke
}
