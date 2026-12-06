# Changelog

## 0.1.0 — 2026-12-06（预览版，不是正式发布）

> 4 个 workspace 包仍为 `private: true`；本版本未执行正式发布验证，接口与输出可能继续调整。

### 新增

- `nex search` 支持模糊检索：路径前缀/路径段/glob（`*`、`**`、`?`、`[...]`、`{a,b}`）、文件名（可带后缀/通配符）、不完整符号（精确 → 前缀 → 子串 → 子序列排序）。
- 搜索结果新增 `files` 文件条目与 `query` 解释字段；`counts.symbols` / `counts.files` 分别计数。MCP `search` 同步支持。
- `build` / `update` 在人工终端（stderr TTY）显示实时进度条，包含百分比、已用时间、当前阶段与心跳。

### 改变

- CLI `pretty` 输出采用语义高亮：路径青色、行号/列号黄色、符号 ID 灰色、关系/置信度/状态/风险分级着色，错误消息红色。
- `--color always` 现在显式覆盖 `NO_COLOR`，便于终端或包装器全局设置 `NO_COLOR` 时强制彩色。
- 版本号统一为 `0.1.0`（根 workspace 与 4 个子包、内部依赖、lockfile）。

### 修复

- 人工终端下 `pretty` 只有结论/标题着色、条目全白的问题。

### 文档

- 重写根目录 `README.md`，改为快速了解项目、安装、终端体验与能力边界的“给人读”版本。
- 同步更新 `docs/07-code-search.md`、`docs/11-cli.md`、`docs/14-agent-integration.md`、`docs/15-output-contract.md` 与 `docs/README.md` 的 0.1.0 实现补充。

## 0.0.0 — 2026-11-13

初始开发基线：Phase 00–07 的索引、Surface、关系图、影响分析、增量、MCP 与发布验证记录。详见 [`docs/release/0.0.0.md`](docs/release/0.0.0.md)。
