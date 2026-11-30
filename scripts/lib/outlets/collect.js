'use strict'
/**
 * 出口 4：收集识别
 *
 * 只做一件事：把**刚归档的表格文件**交给收集引擎去认领。
 *
 * ⚠️ 与需求文档的差异：
 *   原方案用 chokidar 监听 QQ_files 目录来发现新文件。
 *   但归档出口**本来就知道**文件何时落盘、落在哪个学院，
 *   再去监听文件系统属于绕远路（还有轮询延迟、重复触发、依赖 npm 的问题）。
 *   所以这里直接消费归档结果，零依赖、零延迟、不漏看。
 */

function createCollectOutlet(ctx) {
  const { settings, logger } = ctx

  return {
    name: 'collect',

    async handle(ev, archived) {
      if (settings.collectorEnabled === false) return null
      const engine = ctx.collector
      if (!engine) return null
      if (!Array.isArray(archived) || !archived.length) return null

      // ⚠️ 先 reload：GUI 是**另一个进程**，它可能刚改了任务/进度/忽略名单。
      // 监听器若拿陈旧内存副本判断，会做出错误决策
      //（例如把用户刚彻底忽略的文件又重新处理一遍）。
      try {
        engine.store.reload()
      } catch (err) {
        logger('warn', `收集：reload 失败，仍继续处理：${err.message}`)
      }

      const out = []
      for (const a of archived) {
        if (!a.filePath || a.preview) continue // 预览占位不是可用文件，等 Ori 替换后再识别
        try {
          const r = await engine.onArchivedFile({
            filePath: a.filePath,
            college: ev.college,
            fileName: a.fileName,
            senderName: ev.senderName,
          })
          if (r && r.handled) out.push(r)
        } catch (err) {
          // 收集识别失败绝不能影响归档/日志
          logger('warn', `收集识别异常 ${a.fileName}: ${err.message}`)
        }
      }
      return out.length ? out : null
    },
  }
}

module.exports = { createCollectOutlet }
