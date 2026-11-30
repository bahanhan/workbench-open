'use strict'
/**
 * ws-client.js — 为测试提供 `ws` 包（WebSocket 客户端）
 *
 * 生产代码不用它（我们的服务端是自研零依赖实现）。
 * 只有端到端测试需要一个**客户端**来连自家服务端，这里负责找到它。
 *
 * 为什么要这么绕：`ws` 不是本项目的依赖，而是 DSH profile 里自带的。
 * 硬编码路径在换机器/换 profile（web ↔ desktop）后必然失效，
 * 所以按优先级逐个探测。
 */

const fs = require('node:fs')
const path = require('node:path')

const CANDIDATES = [
  // 环境变量优先（特殊情况可手动指定）
  process.env.WS_MODULE_PATH,
  // 本机 DSH_HOME 下的各 profile
  process.env.DSH_HOME && path.join(process.env.DSH_HOME, 'profiles', 'desktop', 'node_modules', 'ws'),
  process.env.DSH_HOME && path.join(process.env.DSH_HOME, 'profiles', 'web', 'node_modules', 'ws'),
  process.env.DSH_HOME && path.join(process.env.DSH_HOME, 'profiles', 'node_modules', 'ws'),
  // 示例仓库不内置 DSH 路径；需要时设置 DSH_HOME 或 WS_MODULE_PATH
].filter(Boolean)

/** @returns {any} ws 模块 */
function loadWs() {
  for (const p of CANDIDATES) {
    try {
      if (fs.existsSync(p)) return require(p)
    } catch { /* 试下一个 */ }
  }
  throw new Error(
    '找不到 ws 模块（端到端测试需要它作为 WebSocket 客户端）。\n' +
      '可设置环境变量 WS_MODULE_PATH 指向 ws 包目录，例如：\n' +
      '  $env:WS_MODULE_PATH = "C:\\path\\to\\node_modules\\ws"\n' +
      '已尝试：\n  ' +
      CANDIDATES.join('\n  '),
  )
}

module.exports = { loadWs, CANDIDATES }

