# Workbench Open

研究生事务工作台 + 学院文件收集器的**脱敏示例仓库**。目标不是做成通用产品，而是让另一个人（或另一个 Agent）拿到仓库后，能直接生成示例数据、把服务跑起来、看懂结构，再换成自己的数据。

> 仓库内所有姓名、学院、课程、文件、任务都是虚构的示例数据；不含真实学号、账号、联系方式和机构名称。

## 能跑什么

- **工作台**：任务列表、环节、学院矩阵、文件登记、归档线索、主数据字段定义、工具页。
- **学院文件收集器**：接收各学院交回的表，按学院归集、汇总、生成多 sheet 工作簿；每个学院的 sheet 直接复制源文件原始内容。
- **示例数据**：一条进行中的任务、三个示例学院、两份已交文件、收集器任务与进度。

## 快速开始

要求 **Node 24+**（代码使用 `node:sqlite`，Node 22 只有实验支持，行为可能变化）。

```powershell
cd workbench-open
npm run demo
npm run check
npm start
```

打开 http://127.0.0.1:6920/ 。

收集器是可选的第二个服务：

```powershell
npm run collector
```

打开 http://127.0.0.1:6910/ 。

`npm run demo` 会重建 `workbench/data/workbench.db`，并覆盖 `collector/tasks.json`、`collector/progress.json`。只想看示例时随时可以重跑；如果已经换成自己的数据，不要再执行。

## 目录

```text
workbench/          工作台服务、core、adapters、ui、config
scripts/            收集器、脚本库、xls 转换
collector/          收集器配置、示例样表、任务/进度（demo 生成）
sample-data/        示例 QQ 文件、下载目录、图片
demo/seed.js        一键生成示例数据
docs/               工具安装、数据与隐私、仓库说明
config/             本机设置、示例联系人（demo 生成）
```

## 工具附件

`qq-mcp`、`comm-publish` 体积大、带第三方依赖，**不在主仓**。主仓只保留：

- `workbench/tools/registry.json`（空注册表）
- `workbench/tools/README.md`
- `scripts/install-tools.ps1`（从 release 附件目录复制）

安装方式见 [docs/工具安装.md](docs/工具安装.md)。

## 给 Agent 的启动方式

仓库根目录有 [AGENTS.md](AGENTS.md)。可以直接把这句话交给 Agent：

> 读这个仓库的 AGENTS.md 和 README.md，按里面的命令生成示例数据并启动工作台与收集器，确认 6920 和 6910 可访问；不要写入任何真实个人信息。

## 已知限制

- `.xls` 转换依赖 Windows + 本机 Excel COM；纯 `.xlsx` 不需要。
- 示例仓库默认只监听 `127.0.0.1`，没有登录、权限、公网防护；不要直接暴露到公网。
- 工具页默认是空的；`qq-mcp`、`comm-publish` 需要单独安装。
- 这是示例骨架，不是经过安全审计的生产系统。正式使用前请自己检查数据目录、权限和备份策略。

## License

MIT，见 [LICENSE](LICENSE)。
