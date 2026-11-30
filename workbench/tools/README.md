# workbench/tools

这个目录默认是空的。

- 工作台会自动扫描 `tools/*/manifest.json`，有 manifest 的工具会出现在工具页。
- `qq-mcp`、`comm-publish` 体积大、含第三方依赖，**不进主仓**，作为 release 附件或安装包分发。
- 安装方式见 `docs/工具安装.md`。
- 每个工具至少要有 `manifest.json`；具体字段参考你拿到的工具包。
