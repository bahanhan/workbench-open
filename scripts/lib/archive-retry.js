'use strict'
/**
 * archive-retry.js — 补归档执行器（跨天 / 跨重启续跑）
 *
 * 把「归档重试队列」里的待补条目真正跑一遍，并把补成功的文件
 * **接着喂给收集引擎** —— 否则跨天补回来的文件不会被任务认领，
 * 等于白补。
 *
 * 补成功后还会**回填日志**（清掉那条记录的 archive_error），
 * 否则 `archive-recover.js` 下次再跑会重复补同一批文件。
 *
 * 确定性逻辑，零 Token。
 */

const { patchArchiveResult } = require('./outlets/journal')

/**
 * 跑一轮补归档。
 *
 * @param {object} opts
 * @param {import('./archive-queue').ArchiveQueue} opts.queue
 * @param {object} opts.archiveOutlet  archive 出口（提供 retryEntry）
 * @param {object} [opts.collector]   收集引擎（补成功后喂给它）
 * @param {Function} [opts.logger]
 * @param {string} [opts.label]       日志里显示触发原因
 * @param {number} [opts.limit]       一轮最多处理几条（防止一次卡太久）
 * @param {string} [opts.logRoot]     日志根目录；给了就回填 archive_error 记账
 * @returns {Promise<{tried:number, ok:number, fail:number, skipped?:boolean}>}
 */
async function runRetryPass({ queue, archiveOutlet, collector, logger, label = '定时', limit = 50, logRoot = null } = {}) {
  const log = logger || (() => {})
  if (!queue || !archiveOutlet) return { tried: 0, ok: 0, fail: 0 }

  const due = queue.due().slice(0, limit)
  if (!due.length) {
    // 用 debug 级：队列为空是常态，5 分钟一轮刷屏没意义；
    // 需要看时把 settings.json 的 logLevel 调成 debug
    log('debug', `补归档（${label}）：没有到期的条目（队列 ${queue.list().length} 个）`)
    return { tried: 0, ok: 0, fail: 0, skipped: true }
  }

  log('info', `补归档（${label}）：${due.length} 个待补，队列共 ${queue.list().length} 个`)

  let ok = 0
  let fail = 0
  const completed = new Set() // 本轮补完的任务 id → 结束后统一汇总一次
  for (const entry of due) {
    let r
    try {
      r = await archiveOutlet.retryEntry(entry)
    } catch (err) {
      log('warn', `补归档异常 ${entry.fileName}: ${err.message}`)
      fail++
      continue
    }
    if (!r.ok) {
      fail++
      continue
    }
    ok++

    // 回填日志记账：清掉那条记录的 archive_error，
    // 否则 archive-recover 下次再跑会重复补同一批文件
    if (logRoot) {
      try {
        patchArchiveResult({
          logRoot,
          messageId: entry.messageId,
          date: entry.sourceAt || entry.at,
          filePath: r.filePath,
          fileSize: null,
        })
      } catch (err) {
        log('warn', `回填日志失败 msg=${entry.messageId}: ${err.message}`)
      }
    }

    // 补成功也要走一遍收集识别，否则跨天补上的文件不会被任务认领
    if (collector && r.filePath) {
      try {
        const c = await collector.onArchivedFile(
          {
            filePath: r.filePath,
            college: entry.college,
            fileName: entry.fileName,
            senderName: entry.senderName,
          },
          { deferAggregate: true }, // 批量补齐：等本轮结束再汇总，避免 N 个文件汇总 N 次
        )
        if (c?.complete && c.taskId) completed.add(c.taskId)
      } catch (err) {
        log('warn', `补归档后收集识别异常 ${entry.fileName}: ${err.message}`)
      }
    }
  }

  // 本轮补完且凑齐的任务，统一汇总一次
  let aggregated = 0
  for (const id of completed) {
    if (!collector) break
    const task = collector.store.getTask(id)
    if (!task || !collector.isComplete(task)) continue
    try {
      await collector.aggregate(task, { trigger: 'auto' })
      aggregated++
    } catch (err) {
      log('warn', `补归档后汇总失败「${task.name}」: ${err.message}`)
    }
  }

  log('info', `补归档（${label}）结束：成功 ${ok}，仍失败 ${fail}，汇总 ${aggregated} 个任务，剩余 ${queue.list().length} 个`)
  return { tried: due.length, ok, fail, aggregated }
}

/**
 * 对账一轮：把已落盘但未被认领的文件补喂收集引擎。
 * @returns {Promise<{claimed:number, details:Array}>}
 */
async function runReconcilePass({ collector, archiveRoot, logger, label = '启动' } = {}) {
  const log = logger || (() => {})
  if (!collector || !archiveRoot) return { claimed: 0, details: [] }
  let details = []
  try {
    details = await collector.reconcile({ archiveRoot })
  } catch (err) {
    log('warn', `收集对账失败: ${err.message}`)
    details = []
  }

  // 兜底补汇总：已收齐但没有汇总产物的任务。
  // 覆盖"最后一个学院到达时进程不在/当时汇总失败"——此后不再有任何事件
  // 会唤醒它，所以必须在这里捞回来（跨天收集场景的关键一环）。
  let missed = []
  try {
    missed = await collector.aggregatePending()
  } catch (err) {
    log('warn', `补汇总失败: ${err.message}`)
  }

  const fresh = details.filter((d) => d.file && !d.duplicate)
  if (fresh.length) {
    log('info', `收集对账（${label}）：补认领 ${fresh.length} 个文件`)
    for (const d of fresh) log('info', `  对账补认领：${d.college} → 任务「${d.task}」`)
  } else {
    log('info', `收集对账（${label}）：没有需要补认领的文件`)
  }
  if (missed.length) {
    for (const m of missed) log('info', `  补汇总（此前漏触发）：「${m.task}」${m.rowCount} 行 → ${m.outputPath}`)
  }
  return { claimed: fresh.length, details, aggregated: missed }
}

module.exports = { runRetryPass, runReconcilePass }
