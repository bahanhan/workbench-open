# AGENTS.md

这是给 AI Agent / 人类接手者的短说明。先读 `README.md`，再按下面顺序操作。

## 0. 硬约束

- 使用 **Node 24+**。不要用 Node 22 的 `node:sqlite` 实验实现做验收。
- 仓库里所有数据都是虚构示例。**不要**把真实姓名、学号、手机号、QQ、账号、Token、机构名写进仓库。
- `npm run demo` 会重建示例数据库和收集器状态；如果用户已经换成真实数据，先问，不要直接跑。
- 不要删除 `sample-data/`、`collector/samples/`、`demo/seed.js`。
- 这是本地工具，默认只监听 `127.0.0.1`，不要改成 `0.0.0.0` 暴露到公网。

## 1. 生成示例数据

```powershell
npm run demo
```

预期生成：

```text
workbench/data/workbench.db
collector/tasks.json
collector/progress.json
sample-data/QQ_files/26.12.1示例：课程统计材料收集/示例A学院/示例A学院_课程统计.xlsx
sample-data/QQ_files/26.12.1示例：课程统计材料收集/示例B学院/示例B学院_课程统计.xlsx
sample-data/QQ_files/26.12.1示例：课程统计材料收集/示例C学院/示例C学院_课程统计.xlsx
config/contacts.xlsx
```

## 2. 静态检查

```powershell
npm run check
node --check demo/seed.js
node --check workbench/server.js
node --check scripts/collector-ui.js
```

`npm run check` 应返回 `ok: true`、`issues: []`。如果报配置缺失，先看 `workbench/config/app.json` 和 `workbench/config/*.json`。

## 3. 启动

```powershell
npm start
```

工作台：http://127.0.0.1:6920/ 。

另开一个终端：

```powershell
npm run collector
```

收集器：http://127.0.0.1:6910/ 。

验收至少检查：

- `GET http://127.0.0.1:6920/api/meta` 返回 200。
- `GET http://127.0.0.1:6920/api/tasks` 返回示例任务。
- `GET http://127.0.0.1:6910/api/state` 返回示例收集器任务；`tasks[0]` 的 `total` 应为 3，未收学院也出现。
- 工作台任务详情能看到 3 个学院、2 份文件；任务文件区有分页控件。
- 新建一个例程，在详情里设「周期口径=按周」和「第 1 周周一」，登记一个文件后点「运行并归档本次」，应生成 `长期任务/<例程名>/26.11.30-12.4（第14周）` 这样的周期子文件夹（日期按实际运行日算）。

## 4. 换真实数据时

先停服务，再改配置，不要直接把真实文件放进 `sample-data/` 后提交。

- `workbench/config/app.json`：端口、数据库路径、联系人路径。
- `workbench/config/files.json`：任务根目录、归档目录、QQ 下载、图片目录。
- `workbench/config/college-matrix.json`：默认参与学院。
- `workbench/config/fs-browser.json`：文件浏览快捷入口。
- `workbench/config/routine-rules.json`：例程默认根目录、校历第 1 周周一；换学期只改 `semesterStart`。
- `config/settings.json`：本机设置；不要把真实 Token 写进仓库。
- `collector/config.json`：收集器目录、默认学院、通知用户。

## 5. 工具

`qq-mcp`、`comm-publish` 不在主仓。把 release 附件解压到某个目录后运行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-tools.ps1 -SourceDir "C:\path\to\tools-release"
```

脚本只复制带 `manifest.json` 的工具目录到 `workbench/tools/<name>`。重启工作台后工具页才会出现。

## 6. 改代码后

1. `node --check` 改过的 JS。
2. `npm run check`。
3. 重启对应服务。
4. 用上面的 HTTP 端点回归。
5. 不要把 `workbench/data/`、`collector/output/`、`logs/`、`.env` 提交。

## 7. 出问题先看哪里

- 端口占用：改 `workbench/config/app.json` 的 `port` 或 `collector/config.json` 的 `uiPort`。
- 找不到 `node:sqlite`：Node 版本不够，换 24。
- `/api/meta` 报联系人读不到：先跑 `npm run demo` 生成 `config/contacts.xlsx`。
- `.xls` 读不了：确认 Windows 装了 Excel；或先把文件另存为 `.xlsx`。
- 工具页空白：`workbench/tools/` 下没有带 `manifest.json` 的工具，属于正常。
