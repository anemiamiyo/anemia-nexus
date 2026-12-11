<!-- 来源：《Anemia Nexus》技术设计与开发任务书 v1.24 · 第 11 章 CLI 命令设计；正文原文照录。11.1 的通道纪律与 11.3 的 mcp --project 为 Phase 07 实现裁定补充（2026-11-13）。v1.26 修订 init 默认值与全局 root 默认范围（2026-12-10，负责人特许）。 -->

# 11. CLI 命令设计

v1.24 对本章做了结构性重排（P2-01/P2-02），并修复 v1.23 中参数示例的重复与拼接错误（原文"缺省 activeRoot--root"一节为拼接残留，已删除并按表重列）。

## 11.1 命令分层（控制复杂度）

按"生命周期 / 查询 / 治理 / 审计 / 接入 / 测试"六类分组，同类命令的参数结构必须一致。命令总数从 v1.23 的 23 个收敛为 **21 个主命令 + 4 个兼容别名**（`query` 并入 `search`；`mcp-config` / `agents` / `skill` 合并为 `print <asset>` 并保留别名）。

| 分组 | 主命令 | 作用 | 是否有副作用 |
|---|---|---|---|
| 生命周期 | `nex init` | 探测根、生成配置与索引目录骨架 | 默认全部 root 并写入 `.nexus/`（需确认） |
| | `nex build` | 全量构建（按 root 分发） | 写 `.nexus/` |
| | `nex update` | 增量更新（按 root 失效） | 写 `.nexus/` |
| | `nex status` | 状态、覆盖、健康、能力声明；**永不报错** | 只读 |
| | `nex doctor` | 环境/配置/数据库/一致性诊断，`--repair` 修自身数据 | 只读 / 写 `.nexus/` |
| 查询 | `nex symbol` | 符号详情（含身份历史 `--history`） | 只读 |
| | `nex references` | 引用全集（按三分类计数） | 只读 |
| | `nex deps` | 依赖与架构模块（含样式反向） | 只读 |
| | `nex impact` | 变更影响与风险 | 只读 |
| | `nex search` | 按名称/类型/路径检索（原 `query` 并入） | 只读 |
| | `nex context` | 分层上下文供给（支持 `--cursor`） | 只读 |
| 治理 | `nex api-snapshot` | 生成/更新基线 | 写 `nexus.baseline.json` |
| | `nex api-diff` | 语义化差分 | 只读 |
| | `nex similar` | 相似 API 检索 | 只读 |
| | `nex audit-duplicates` | 重复实现巡检 | 只读 |
| 审计 | `nex preflight` | 变更前审计编排 | 只读（可写 `--output-file`） |
| | `nex postflight` | 变更后审计编排 | 只读（可写 `--output-file`） |
| | `nex verify` | 受授权白名单的检查命令编排 | 执行用户授权命令 |
| 接入 | `nex print <asset>` | 打印 mcp-config / agents / skill 片段 | 只读（**永不写文件**） |
| | `nex mcp` | 启动 MCP 服务（`--watch` / `--read-only` / `--auto-bootstrap`） | 写 `.nexus/`（非 read-only） |
| 测试 | `nex test`（1.0 未提供，固定返回 E24） | 运行夹具与一致性测试 | 尚未实现，不写任何文件 |

兼容别名（保留，不推荐新使用）：`nex query` → `nex search`；`nex mcp-config` → `nex print mcp-config`；`nex agents` → `nex print agents`；`nex skill` → `nex print skill`。别名在 `--help` 中不出现在主列表，仅在"兼容"附注中列出。

**通道纪律（Phase 07 实现裁定，详见 14.0）**：CLI 面向人类与 CI；AI Agent 只允许通过 MCP 的 8 个工具访问 Nexus，禁止执行 `nex` / `anex` / `anemia` / `npx nex`，禁止把 CLI 当作 MCP 的备用路径。因此 11.3 的查询类命令不构成 Agent 的调用面。

## 11.2 全局参数（所有命令通用）

| 参数 | 值域 | 默认 | 说明 |
|---|---|---|---|
| `--format <fmt>` | `pretty` \| `lines` \| `json` \| `markdown` | 见 11.4 | 输出格式；非法值报错退出 64，不回落 |
| `--color <mode>` | `auto` \| `always` \| `never` | `auto` | 仅影响 pretty |
| `--no-color` | flag | — | 等价 `--color never` |
| `--width <n>` | 正整数 | `min(COLUMNS, 120)` | 仅影响 pretty；显式传入会按宽度折行 |
| `--pager <mode>` | `auto` \| `off` | `auto` | 1.0.0 未实现分页器；仅 `--pager off` 是有效 no-op，其它值报 E00（见 11.3 说明） |
| `--compact` | flag | 关 | 与 `--format pretty` 同现时被忽略，stderr 提示一句，不报错 |
| `--verbose` | flag | 关 | 诊断信息写 stderr，不污染 stdout |
| `--quiet` | flag | 关 | 只输出结果，不输出进度与提示 |
| `--explain` | flag | 关 | 输出判定依据（`relationClass` / `confidence` / `evidence`） |
| `--no-truncate` | flag | 关 | 仅 `context` 支持；其它命令传入报 E00，避免"看似生效"的静默 flag |
| `--budget-hint <tokens>` | 正整数 | 无 | 1.0.0 未实现软预算通道；传入报 E00 |
| `--cursor <token>` | 字符串 | 无 | 续读游标 |
| `--output-file <path>` | 路径 | 无 | 显式落盘；默认不写任何文件 |
| `--root <rootId>` | 字符串 | 无（缺省查全部 root） | 单 root；与 `--roots` 互斥（同现报 64） |
| `--roots <sel>` | `all` 或逗号分隔 | `all` | 多 root 范围；与 `--root` 互斥 |
| `--yes` | flag | 关 | 非交互确认（等价于对所有确认回答 yes） |
| `--non-interactive` | flag | 自动检测 | 强制非交互；任何需要输入的场景改报错并给出所需参数 |
| `--version` | flag | — | 打印版本、包名、Node 版本、构建指纹（若在项目内） |
| `--help` | flag | — | 分组帮助；`nex <cmd> --help` 显示该命令参数与 2 个示例 |

**参数一致性规则**（P2-01）：

1. 同一语义只允许一个参数名。跨包的路径范围一律用 `--root` / `--roots`，不允许某些命令用 `--package`、另一些用 `--workspace`。
2. 布尔开关统一 `--flag` / `--no-flag` 形态，不使用 `--flag=true`。
3. 所有列表型输出共享 `--cursor` / `--no-truncate` / `--budget-hint` 三个参数，不允许某命令自造 `--page` / `--limit`。
4. 破坏性操作（`api-snapshot` 覆盖基线、`doctor --repair`、`init` 默认写配置）必须显式确认；非 TTY 下必须 `--yes`，否则退出 64 并打印所需参数。

## 11.3 命令专有参数（只列差异，避免重复）

| 命令 | 专有参数 |
|---|---|
| `init` | `--roots <sel>`（默认 `all`）、`--no-write-config`（只打印不落盘）、`--force`（覆盖已有配置，需 `--yes`）、`--no-typecheck`（跳过独立 tsc 校验，不推荐） |
| `build` | `--serial`、`--concurrency <1..32>`、`--rebuild`、`--budget-mb <n>`（单 root 上限） |
| `update` | `--rebuild-affected`、`--files <glob>`、`--serial`、`--concurrency <1..32>`、`--budget-mb <n>` |
| `status` | `--roots <sel>`、`--json-schema`（打印输出 Schema；0.1.1 起提供） |
| `doctor` | `--schema`、`--mcp`、`--dump-vue-map <file>`、`--repair`（需 `--yes`） |
| `symbol` | `--history`、`--expand` |
| `references` | `--no-template`、`--include-heuristic` |
| `deps` | `--reverse`、`--type <style\|module\|file\|call>` |
| `impact` | `--symbol <name>`、`--depth <n>`、`--no-template` |
| `search` | `--type <kind>`、`--path <prefix\|glob>`、`--public` / `--internal` |
| `context` | `--task <text>`、`--symbol <name>`、`--depth <n>`、`--context-lines <n>` |
| `api-diff` | `--base <ref\|file>`、`--fail-on <breaking\|additive\|ambiguous>` |
| `similar` | `--top <n>`、`--scope <public\|all>` |
| `audit-duplicates` | `--threshold <0..1>`、`--scope <public\|all>` |
| `preflight` | `--task <text>`、`--symbol <name>`、`--base <ref>`、`--fail-on <...>`、`--report <md\|json>`、`--depth <n>` |
| `postflight` | `--base <ref>`、`--fail-on <breaking\|additive\|ambiguous\|warning\|none>`、`--report <md\|json>`、`--only <ids>` |
| `verify` | `--only <ids>`、`--dry-run`、`--purpose <text>` |
| `print` | `<asset>`（必填，三选一）、`--client <dsh\|claude\|cursor>`（仅 mcp-config） |
| `mcp` | `--watch`、`--read-only`、`--auto-bootstrap`、`--project <path>`（MCP 客户端从任意 cwd 拉起时指定项目根） |

**1.0.0 实现口径（与上表差异）**：

- `--cursor` 只由 `context` 消费；其它命令传入报 E00，不再做二次切片（避免"看似翻页、实际丢数据"）。
- `--pager` / `--budget-hint` 未实现，显式报 E00；`--no-truncate` 只对 `context` 生效。
- `references --depth` 已移除（`queryReferences` 没有深度展开实现），继续传入报 E00；需要传递闭包时使用 `impact --depth`。
- 配置中的 `defaults.output.format/color/width` 会生效；`--format` 优先级最高。
- 裸 `nex` 与 `nex help <未知命令>` 打印帮助并退出 64；`--help` / `-v` 仍为 0。
| `test` | 未实现；设计参数为 `--fixtures <dir>`、`--project <name>`、`--scale <n>` |

`build` / `update` 在 stderr 明确打印本次执行模式（`process-parallel` / `process-fallback` / `serial`）、实际并发上限、root 数与降级原因；`--quiet` 时不打印。JSON/lines 输出同时提供 `execution` 对象（`mode`、`concurrency`、`processWorkers`、`inProcessRoots`、`fallbackReason`、`workerPids`），`resources` 提供 `parentPeakRssMB` 与 `estimatedTotalPeakMB`。

## 11.4 格式与优先级

- **CLI** 的 `--format` 优先级（自高到低）：`--format` → `NEXUS_FORMAT` 环境变量 → `output.format` 配置 → `stdout.isTTY ? pretty : lines`。
- **MCP** 通道值域仅 `lines` / `json`，默认 `lines`（14.1.5）。
- `--format` 非法值严格报错（列出合法枚举、退出码 64），不回落。
- 默认输出为适合 Agent 阅读的紧凑行格式；JSON 模式必须严格遵循版本化 Schema（`nex status --json-schema` 可打印）。
- 错误输出的机器层必须包含 `code`、`category`、`reason`、`file`、`suggestion`（16.3）；人读层按 16.4 的四行格式，不以错误码开头。

## 11.5 退出码（v1.24 修订，P2-02）

| 退出码 | 含义 | 典型场景 |
|---|---|---|
| 0 | 成功，无阻断项 | 查询正常返回；`api-diff` 无 breaking |
| 1 | 存在阻断项 | `--fail-on breaking` 命中；索引损坏；构建失败 |
| 2 | 仅有告警（不阻断） | 存在 heuristic/unresolved 影响面；样式依赖警告 |
| 64 | 用法错误 | 参数非法、互斥参数同现、非 TTY 缺必需参数 |
| 70 | 内部错误 | 未捕获异常、断言失败（必须附 `code=E23` 与复现信息） |

**变更说明**：v1.23 只定义 0/1/2 三档，且"参数错误"无专属码。v1.24 明确 64/70，属补充定义而非改写既有语义（0/1/2 含义不变）。CI 若依赖"非零即失败"，无需修改；若依赖"退出码 2 = 告警"，同样不受影响。**禁止**用自然语言错误信息判断失败类型，必须读 `code`。

## 11.6 非 TTY 与交互（v1.24 新增，跨章节冲突 5.2 的落地）

| 场景 | TTY 行为 | 非 TTY 行为 |
|---|---|---|
| `init` 根选择 | 候选表 + 默认全选 + 确认 | 默认 `all`；`--roots a,b` 可缩小；缺 `--yes` 时 E00（退出 64） |
| `init` 写配置 | 一次确认 | 默认写入，必须 `--yes`；`--no-write-config` 只打印 |
| `doctor --repair` | 确认后执行 | 必须 `--yes` |
| `api-snapshot` 覆盖 | 确认后覆盖 | 必须 `--yes` |
| 破坏性 `--force` | 二次确认 | 必须 `--yes` |
| 长任务进度 | stderr 刷新 | stderr 输出有限行数摘要（不刷屏） |
| 分页 | 按 `--pager` | 强制 off |

**硬规则**：任何命令在非 TTY 下都不得因等待输入而阻塞。检测到需要输入且没有 `--yes` / 必需参数时，立即以 64 退出并打印"缺失的参数名 + 可直接复制的完整命令"。这是 CI 与 Agent 场景的基本要求。

---

## 0.1.0 实现补充：检索参数、颜色与进度

**检索**：`search [term]` 的 `term` 可为符号片段、路径、文件名或 glob；`--path` 由“路径前缀”扩展为“前缀 / 路径段 / glob”。示例：

```bash
nex search useOver
nex search "useOver*"
nex search Button.vue
nex search "*.vue"
nex search "src/**/*.ts"
nex search trim --path "src/utils/**" --type fn
```

返回体在 `items`（符号）之外新增 `files`（文件条目）与 `query`（`term` / `mode` / `pathFilter` / `fuzzy`）；`counts.symbols`、`counts.files` 分别计数。匹配排序为精确 → 前缀 → 子串 → 子序列；子序列仅在长度 ≥ 3 时启用。

**颜色**：`--color auto` 在 TTY 且未设置 `NO_COLOR` 时启用；`--color always` **显式覆盖** `NO_COLOR`，用于终端或包装器全局设置 `NO_COLOR` 的场景；`--color never` / `--no-color` 关闭。`pretty` 使用语义色区分路径、位置、符号、关系等级、置信度、状态、风险与错误；颜色不承载唯一信息。

**进度**：`build` / `update` 在 `stderr` 为 TTY 时显示单行刷新进度条（stage 比例 + 已用时间 + 当前阶段信息），`root-done` / `root-failed` / `workspace-done` 收尾换行；`--quiet` 或非 TTY 时退化为有限阶段行，不刷屏。

## 0.1.1 实现补充：输出 Schema 与命令参数

- `nex status --json-schema` 自 0.1.1 起提供：输出带 `$id` 的版本化 JSON Schema（`status-v1.json`），描述 `status --format json` 的 envelope 与新增字段；不再返回 E24。
- `nex test` 仍未提供，固定返回 E24。
- 11.3 的参数表已按 0.1.1 的实际 `--help` 校正；新增参数（`init --no-typecheck`、`update --serial/--budget-mb`、`impact --no-template`、`context --symbol/--depth`、`audit-duplicates --scope`、`preflight --symbol/--depth`、`postflight --only`、`verify --purpose`）以实现为准。

## 0.1.2 实现补充：多 Root 并行与执行模式

- `build` / `update` 新增 `--concurrency <1..32>`：设置本次运行的并发上限（`1` 等价串行）。`--serial` 始终优先于自动并行与降级，`resources.concurrency` 缺省为 `"auto"`。
- stderr 打印 `Build execution mode: process-parallel | process-fallback | serial`、`Resource budget: N workers`、root 数与降级原因；`--quiet` 不打印。
- JSON / lines 输出的 `execution` 提供 `mode`、`concurrency`、`processWorkers`、`inProcessRoots`、`fallbackReason`、`workerPids`；`resources` 提供 `parentPeakRssMB` 与 `estimatedTotalPeakMB`。
- 内部 Worker 入口（`dist/worker.js`）不是公开命令，也不在包 `exports` 中；`nex --help` 不列出。
- 完整实施摘要与性能数据见 `24-implementation-status.md` §24.3 / §24.4。

## 实现补充：路径输入基准（1.0.0）

接受文件路径的命令（`deps`、`impact`、`preflight`、`postflight` 的目标路径）按固定顺序解释输入：

1. **项目根相对**（文档契约，也是脚本 / CI 的写法）；
2. **当前目录相对**（进入子包后直接执行时的直觉写法）；
3. **绝对路径**。

实现取第一个能被索引命中的候选，因此从仓库根执行 `nex deps packages/ui/src/x.ts` 与进入 `packages/ui` 执行 `nex deps src/x.ts` 等价。使用 cwd 候选时，输出 `notes` 会包含 `path-basis: resolved "..." relative to the current directory (...)`；两个候选都不命中时，错误 `evidence.candidates[]` 同时给出 `path` 与 `basis`。符号名（如 `nex impact --symbol Button`）不受该规则影响。

跨 root 消费方的说明：`nex references` 按名查询时，若同名符号在不同 root 是不同 `symbolId`，`counts.total` 是这些符号之和，不再被当作单一符号引用数——输出会附加 `matched N distinct Symbol identities` 的 note，可用 `symbolId` 或 `--root` 收窄。`nex impact` 会把"兄弟 root 导入了本包、但不计入跨 root 边"的文件作为 `multi-root / package-boundary-consumer` 盲区报告；其中无法解析的消费方按 `docs/10` §10.1 抬到 High。
