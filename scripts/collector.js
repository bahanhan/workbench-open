#!/usr/bin/env node
'use strict'
/**
 * collector.js — 学院文件收集与汇总（命令行入口）
 *
 * 全部逻辑为确定性代码，**零 Token**。
 *
 * 用法：
 *   node scripts/collector.js --init
 *   node scripts/collector.js --add-task "国家奖学金信息收集" --sample <样表.xlsx> --colleges "计算机信息工程学院,机械工程学院"
 *   node scripts/collector.js --add-task "XX收集" --sample <样表.xlsx> --header-row 2   # 表头在第 2 行（第1行是标题）
 *   node scripts/collector.js --show-header "任务名"      # 预览样表前几行，看表头在第几行
 *   node scripts/collector.js --list-tasks
 *   node scripts/collector.js --status [任务名]
 *   node scripts/collector.js --scan                 # 把已归档的表格喂一遍（回填）
 *   node scripts/collector.js --aggregate "任务名"     # 手动汇总
 *   node scripts/collector.js --pending              # 待确认文件
 *   node scripts/collector.js --resolve 0 --task <id> --college "机械工程学院"
 */

const fs = require('node:fs')
const path = require('node:path')
const { loadConfig } = require('./lib/config')
const { Contacts } = require('./lib/contacts')
const { Store } = require('./lib/collector/store')
const { CollectorEngine, isTableFile, listTableFiles } = require('./lib/collector/engine')
const { readHeaderRow, previewHeaderRows, parseHeaderRowSpec } = require('./lib/collector/aggregate')
const { fingerprintOf } = require('./lib/collector/fingerprint')
const { NapCat } = require('./lib/napcat')

function parseArgs(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { o._.push(a); continue }
    const k = a.slice(2)
    if (k === 'init' || k === 'list-tasks' || k === 'scan' || k === 'pending' || k === 'help') o[k] = true
    else if (k === 'status' || k === 'aggregate' || k === 'show-header') {
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) { o[k] = next; i++ } else o[k] = true
    } else {
      const v = argv[++i]
      o[k] = v === undefined ? true : v
    }
  }
  return o
}

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19)

function build() {
  const cfg = loadConfig()
  const contacts = new Contacts(cfg.settings.contactsPath)
  const store = new Store(cfg.rootDir, cfg.settings.collectorDir || 'collector')
  const logger = (lvl, msg) => console.log(`[${stamp()}] ${String(lvl).toUpperCase().padEnd(5)} ${msg}`)
  const napcat = new NapCat({
    api: cfg.settings.napcatApi,
    token: cfg.settings.napcatToken,
    tokenEnv: cfg.settings.napcatTokenEnv,
    logger,
  })
  const users = (cfg.settings.ownerUsers || []).map(Number)
  const notifier = async (text) => {
    for (const u of users) await napcat.sendPrivate(u, text)
    logger('info', `已通知 ${users.length} 个主人账号`)
  }
  const engine = new CollectorEngine({ store, contacts, logger, notifier })
  return { cfg, contacts, store, engine, logger }
}

function walkTables(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkTables(p, out)
    else if (isTableFile(p)) out.push(p)
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { cfg, contacts, store, engine, logger } = build()

  if (args.help || process.argv.length <= 2) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].split('/**')[1].replace(/^\s*\* ?/gm, '').trim())
    return 0
  }

  if (args.init) {
    store.ensureScaffold()
    console.log(`✓ 已初始化收集目录：${store.dir}`)
    console.log(`  配置文件：${store.configPath}`)
    console.log(`  样表目录：${store.samplesDir}`)
    console.log(`  汇总输出：${store.absOutputDir}`)
    console.log(`  可用学院（来自联系人表，共 ${store.collegesFromContacts(contacts).length} 个）：`)
    for (const c of store.collegesFromContacts(contacts)) console.log(`    ${c}`)
    return 0
  }

  if (args['add-task']) {
    store.ensureScaffold()
    const name = String(args['add-task'])
    const sample = args.sample ? path.resolve(String(args.sample)) : ''
    if (!sample || !fs.existsSync(sample)) {
      console.error(`✗ 样表不存在：${sample || '(未提供 --sample)'}`)
      return 2
    }
    if (store.getTask(name)) {
      console.error(`✗ 同名任务已存在：${name}`)
      return 2
    }
    // 表头行：--header-row 2（1 基）或 auto；不传则自动探测
    const spec = parseHeaderRowSpec(args['header-row'])
    const header = readHeaderRow(sample, undefined, spec)
    if (!header || !header.length) {
      console.error('✗ 读不到样表表头，请确认是 .xlsx，或用 --header-row 指定表头在第几行')
      const pv = previewHeaderRows(sample, { limit: 6 })
      if (pv.rows.length) {
        console.error(`  样表前 ${pv.rows.length} 行预览（自动判断表头在第 ${pv.autoIndex + 1} 行）：`)
        pv.rows.forEach((r, i) => console.error(`    第${i + 1}行: ${r.join(' | ')}`))
      }
      return 2
    }
    // 样表复制到 samples/，避免原文件被移动/删除后任务失效
    const destName = `${Date.now()}-${path.basename(sample)}`
    const dest = path.join(store.samplesDir, destName)
    fs.copyFileSync(sample, dest)

    const colleges = String(args.colleges || '')
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter((s) => s && s !== '默认')
    // 没指定（或写了"默认"）时，用配置里的默认学院清单
    const targets = colleges.length ? colleges : [...(store.config.defaultColleges || [])]
    if (!targets.length) {
      console.error('✗ 未指定目标学院，且 config.json 里也没有 defaultColleges')
      return 2
    }
    const task = {
      id: `t-${Date.now().toString(36)}`,
      name,
      active: true,
      priority: Number(args.priority) || 0,
      samplePath: path.relative(cfg.rootDir, dest).replace(/\\/g, '/'),
      header,
      headerRow: args['header-row'] === undefined ? 'auto' : (typeof spec === 'number' ? spec + 1 : 'auto'),
      fingerprint: fingerprintOf(header),
      colleges: targets,
      createdAt: new Date().toISOString(),
    }
    store.addTask(task)
    store.getProgress(task) // 初始化进度
    console.log(`✓ 已创建任务「${name}」 id=${task.id}`)
    console.log(`  表头在第 ${typeof spec === 'number' ? spec + 1 : '?'} 行（${typeof spec === 'number' ? '手动指定' : '自动识别'}）`)
    console.log(`  表头(${header.length}列)：${header.join(' | ')}`)
    console.log(`  目标学院(${targets.length}个)：${targets.join('、')}`)
    return 0
  }

  if (args['show-header']) {
    const t = args['show-header'] === true ? null : store.getTask(String(args['show-header']))
    const file = t
      ? (path.isAbsolute(t.samplePath) ? t.samplePath : path.join(cfg.rootDir, t.samplePath))
      : String(args.sample || '')
    if (!file || !fs.existsSync(file)) {
      console.error(`✗ 找不到样表：${file || '(未提供 --sample)'}`)
      return 2
    }
    const pv = previewHeaderRows(file, { limit: Number(args.lines) || 8, spec: t ? parseHeaderRowSpec(t.headerRow) : 'auto' })
    console.log(`样表：${file}`)
    console.log(`自动判断表头在第 ${pv.autoIndex + 1} 行；当前生效：第 ${pv.resolvedIndex + 1} 行（${pv.source}）`)
    if (pv.warn) console.log(`⚠ ${pv.warn}`)
    console.log('')
    pv.rows.forEach((r, i) => {
      const mark = i === pv.resolvedIndex ? ' ← 表头' : ''
      console.log(`${String(i + 1).padStart(2)} | ${r.join(' | ')}${mark}`)
    })
    if (pv.truncatedRows) console.log(`…共 ${pv.totalRows} 行，只显示前 ${pv.rows.length} 行`)
    return 0
  }

  if (args['list-tasks']) {
    const active = store.listTasks({ scope: 'active' })
    const archived = store.listArchivedTasks()
    if (!active.length && !archived.length) { console.log('还没有任务。用 --add-task 创建。'); return 0 }
    if (active.length) {
      console.log(`在办任务 ${active.length} 个：`)
      for (const t of active) {
        const p = store.getProgress(t, { create: false })
        const done = (t.colleges || []).filter((c) => p?.colleges?.[c]?.status === 'submitted').length
        console.log(`  ${t.id}  ${t.name}  [${t.active === false ? '已停用' : '进行中'}]  ${done}/${(t.colleges || []).length}  ${t.samplePath}`)
      }
    } else {
      console.log('没有在办任务。')
    }
    if (archived.length) {
      console.log(`\n已归档 ${archived.length} 个（文件记录仍在，可下载）：`)
      for (const t of archived) {
        const p = store.getProgress(t, { create: false })
        const done = (t.colleges || []).filter((c) => p?.colleges?.[c]?.status === 'submitted').length
        console.log(`  ${t.id}  ${t.name}  归档于 ${t.archivedAt}  ${done}/${(t.colleges || []).length}`)
      }
    }
    return 0
  }

  if (args.status !== undefined) {
    const t = typeof args.status === 'string' ? store.getTask(args.status) : null
    console.log(engine.renderProgress(t ? [t] : null))
    return 0
  }

  if (args.scan) {
    const dir = cfg.settings.archiveRoot
    // ⚠️ 必须按**顶层目录 = 学院**来推导学院名，再递归找表。
    // 若改用 path.basename(path.dirname(file))，在 archiveGroupBy=college-contact
    // 的布局下会拿到「联系人名」当学院，认领必然失败。
    const colleges = fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
      : []
    let ok = 0
    let pending = 0
    let total = 0
    console.log(`扫描 ${dir}，共 ${colleges.length} 个学院目录`)
    for (const college of colleges) {
      const files = listTableFiles(path.join(dir, college), { limit: 500 })
      total += files.length
      // 必须逐个 await：engine 会写 progress.json，并发会互相覆盖
      for (const f of files) {
        const res = await engine.onArchivedFile({ filePath: f, college })
        if (res.handled) ok++
        else pending++
      }
    }
    console.log(`✓ 扫描完成：表格 ${total} 个，认领 ${ok} 个，待确认/跳过 ${pending} 个`)
    console.log(`  待确认队列：${store.listPending().length} 个`)
    return 0
  }

  if (args.aggregate !== undefined) {
    if (typeof args.aggregate !== 'string') { console.error('✗ 需要任务名：--aggregate "任务名"'); return 2 }
    const t = store.getTask(args.aggregate)
    if (!t) { console.error(`✗ 找不到任务：${args.aggregate}`); return 2 }
    const r = await engine.aggregate(t, { trigger: 'manual' })
    if (!r.ok) { console.error(`✗ 汇总失败：${r.reason || '未知'}`); return 1 }
    console.log(`✓ 汇总完成：${r.outputPath}`)
    console.log(`  ${r.rowCount} 行数据，来自 ${(r.perFile || []).filter((f) => !f.error).length} 个学院`)
    for (const f of r.perFile || []) {
      if (f.error) console.log(`  ⚠ ${f.college}: ${f.error}`)
      else console.log(`  ✓ ${f.college}: ${f.rowCount} 行`)
    }
    if (r.warnings?.length) r.warnings.forEach((w) => console.log(`  ⚠ ${w}`))
    return 0
  }

  if (args.pending) {
    const list = store.listPending()
    if (!list.length) { console.log('没有待确认文件。'); return 0 }
    console.log(`待确认 ${list.length} 个：`)
    list.forEach((x, i) => {
      console.log(`  [${i}] ${x.fileName}  学院=${x.college}`)
      console.log(`      原因：${x.reason}`)
      console.log(`      路径：${x.filePath}`)
    })
    console.log('\n指派归属： node scripts/collector.js --resolve <序号> --task <任务id> --college "学院名"')
    return 0
  }

  if (args.resolve !== undefined) {
    const idx = Number(args.resolve)
    const t = store.getTask(String(args.task || ''))
    if (!t) { console.error(`✗ 找不到任务：${args.task}`); return 2 }
    const ok = store.resolvePending(idx, t.id, String(args.college || ''))
    console.log(ok ? `✓ 已把 [${idx}] 指派给「${t.name}」/ ${args.college}` : `✗ 指派失败（序号越界？）`)
    return ok ? 0 : 1
  }

  console.log('未知参数，用 --help 查看用法。')
  return 2
}

main()
  .then((code) => process.exit(code || 0))
  .catch((err) => {
    console.error(`✗ ${err.stack || err.message}`)
    process.exit(1)
  })
