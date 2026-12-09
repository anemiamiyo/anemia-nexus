# Changelog

## 0.1.1 — 修订中（基于真实 Vue monorepo 测试报告）

### 修复

- **Surface 嵌套 root 永久为空**：符号路径（project-relative）与导出声明的声明路径（root-relative）在 `rootPath != "."` 时永不匹配，导致 `entries=[]`，且嵌套 root 的 breaking 变更被归为 `internal`、CI 假绿。现在统一按 root-relative 匹配，并新增 `rootPath=packages/x` 的回归测试与 `api-diff` breaking 断言。
- **Vue 组件的 references / impact 系统性漏报**：`.vue` 导入（TS→Vue 与 SFC→SFC）现在进入依赖图（`analysisEngine = vue-script`，`certain`）；模板 `component-use` 指向组件的 `symbolId` 而非 per-file import binding；`references <Component>` 不再为空。
- **消费端组件名歧义**：导入绑定按 `module + imported` 归并，名称查询优先真实声明；`symbol MAlert` / `references MAlert` 不再 E04，`search` 不再返回 `#hash` 变体。
- **`impact --roots all` 重复分析**：路径目标只在拥有它的 root 中分析，其余 root 输出 `target is not present`；单 root 模式对不在索引内的路径报 E05。
- **Surface 降级被掩盖**：`status` / `doctor` 输出 `surfaceWarnings` 与 opaque 原因；`api-snapshot` 在 `entries=0` 且有 warnings/opaque 时拒绝写空基线（E19）。
- **`doctor --repair` 破坏 `workspace.json`**：根集合无法解析时零副作用，不再把 `roots` 写成 `[]`，并返回非零退出码。
- **子目录运行"丢失工程"**：CLI 从 cwd 向上发现 `.nexus/`，`activeRoot` 在 monorepo 子目录内可用；`init` 仍以当前目录为目标。
- **退出码与错误映射**：`init` 非 TTY 缺 `--roots` → E00/64；子命令参数缺失统一 E00/64；`status --json-schema` 提供版本化 JSON Schema；构建/更新不再重复打印 `symbols, references`；MCP 错误文案改为提示人类/CI 执行 CLI；`spawn EPERM` 映射为 E22 并附环境建议，`postflight` 不再把 spawn 失败误报为"非 Git 仓库"。

### 文档

- `docs/08-relations.md` 新增 8.4：导入绑定与 `.vue` 导入的裁定。
- `docs/11-cli.md`、`docs/17-testing.md` 标注 `nex test` 在 0.1.x 未提供（E24）。
- 清理阶段过程文档：`docs/phase-00/` … `docs/phase-07/`（31 份计划与报告）合并为 `docs/24-implementation-status.md`，保留阶段结论、实现裁定、性能摘要与已知限制；过程原文见 git 提交 `4367aa6` 及更早版本。
- 同步 `docs/README.md`、根 `README.md`、`.dsh/AGENTS.md` 的实现状态与文档索引；删除对已移除阶段目录的引用。
- `docs/11-cli.md` 的 11.3 参数表按实际 `--help` 校正，并补充 `status --json-schema` 自 0.1.1 起可用、`nex test` 仍为 E24。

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
