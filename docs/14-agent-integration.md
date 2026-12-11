<!-- 来源：《Anemia Nexus》技术设计与开发任务书 v1.24 · 第 14 章 Agent 接入协议；正文原文照录。14.0（通道纪律）、14.2 模板与 14.3 物料说明中的 MCP-only 与 --project 为 Phase 07 实现裁定补充（2026-11-13）。 -->

# 14. Agent 接入协议

必须提供统一的 CLI 与 MCP 接口，MCP 为可选组件。两层共用同一套业务逻辑，禁止分别实现两套查询规则。

## 14.0 通道纪律（Phase 07 实现裁定，优先于 14.2/14.3 的模板示例）

> 本节澄清「CLI 与 MCP 是两类消费者，不是同一个 Agent 的两条备用路径」。14.2/14.3 中的 CLI 命令只服务于人类与 CI。

1. **Agent 只走 MCP。** AI Agent 访问 Nexus 的唯一通道是 MCP 的 8 个工具；禁止执行 `nex` / `anex` / `anemia` / `npx nex`，禁止用 shell、`grep`、文件搜索或其他命令代替 MCP 查询，也禁止「先用 CLI 建索引、再回 MCP 查询」的混用。
2. **CLI 只属于人类与 CI。** `init` / `build` / `update`（含全量重建）、`api-diff` / `postflight` / `verify` / `doctor` 由人类或 CI 在终端执行；Agent 不得代跑，只能提示用户执行。
3. **不允许降级。** MCP 不可用、未接入或调用失败时，Agent 必须停止并声明「本次未使用 Nexus，结论未经索引校验」；不得静默改用文本搜索后把结论说成完整。
4. **MCP-only 的能力缺口由人类补齐。** `api-diff` / `postflight` 没有 MCP 工具；Agent 在动公共 API 前用 MCP `impact`，并提示人类/CI 执行基线差分与提交门禁。
5. **启动参数显式。** MCP 客户端可能从任意工作目录拉起服务，配置必须带 `--project <项目根>`（由 `nex print mcp-config` 生成），不得依赖客户端 cwd 猜项目根。

**接入验收必须以 MCP 完成**：`status` 返回 `state: ready` 且 `staleness: fresh`；`search` / `symbol` / `references` 能看到真实符号与三分类引用；索引为 `uninitialized` 时由人类补 `init` / `build`，Agent 不得自己建库。

## 14.1 MCP 工具集（8 个工具，仅 refresh 可写索引）

| 工具 | 职责 |
|---|---|
| `status` | 项目概览、索引状态、staleness、覆盖范围、引导态、二进制自检、能力声明 |
| `search` | 模糊检索符号、路径与文件名；支持 glob 与不完整符号，返回 `items` + `files` |
| `symbol` | 符号详情：签名、可见性、Surface 归属、身份置信度、组件 Props/Emits/Slots |
| `references` | 引用全集（按 certain / heuristic / dynamicUnresolved 三分类计数） |
| `deps` | 依赖与架构模块信息 |
| `impact` | 变更影响、风险等级、关联测试 |
| `context` | 按任务生成分层上下文（支持 cursor 续读） |
| `refresh` | 增量刷新索引（唯一可写工具，仅写 `.nexus/`） |

设计原则：参数最少、幂等、可裁剪、返回必带 `coverage` 与 `staleness`。工具数量固定为 8；多根仓库不新增工具，8 个工具统一加可选 `root` / `roots` 参数；未指定时查询全部已建索引 root，按 root 分组返回（v1.26 起，与 CLI 一致）。样式能力不新增工具，只在 `deps` / `impact` 的返回体增加 `styleDependents` 与 `styleCoverage`，`status` 增加 `capabilities.styleDependency`。

**（v1.24 新增）`status` 必含字段**：

```text
state: uninitialized | ready
staleness: fresh | dirty | indexing | stale | failed     （12.4）
buildFingerprint: "bf_xxx…"（前 12 位）
rootId / activeRoot / roots[]
coverage: { fileCoverage, semanticCoverage, filesIgnored, filesFailed, unresolvedRate }
capabilities: {
  styleDependency: "file-level",
  styleSelector: "none",
  htmlFileRef: "experimental-off",
  mcpFormats: ["lines","json"],
  relationClasses: ["certain","heuristic","dynamic-unresolved"]
}
self: { serverVersion, packageName, binaryPath, projectRoot, nodeVersion }
lastIntegrityCheck: { result, at }
degraded: string[]
```

**工具名与返回字段是稳定契约**：改名或删改字段视为破坏性变更，须走 6.x 的 Surface 变更流程。新增字段允许（向后兼容），但必须在 `status.capabilities` 中提前一个版本声明。

### 14.1.1 refresh 的边界与护栏

签名：`refresh({ mode?: "incremental", timeoutMs?: 10000, root?: string })`。返回必带 `indexMutation: true`、`filesUpdated`、`buildFingerprint`、`staleness`。

1. **只增量，禁止全量**：遇到 12.1 表中需要全局重建的变更（tsconfig、路径别名、分析器或 Schema 版本、`symbolId` 算法），refresh 直接拒绝并返回「请在终端执行 nex update」；package.json 与锁文件变化只触发依赖图与外部符号解析重建，也一并拒绝，交由 CLI 统一处理。
2. **规模上限**：默认 200 个改动文件（样式文件计入同一上限），超限拒绝并建议走 CLI。
3. **与 CLI 共用锁**：同一把 `proper-lockfile`；持锁时返回 E08，不并发写。
4. **幂等**：`buildFingerprint` 未变化时返回 `changed: 0, noop: true`，不产生任何写入。
5. **只写 `.nexus/`**：不碰源码与配置、不新建目录；执行后 `git status --porcelain` 必须仍为空。
6. **（v1.24 新增）** 返回体必须带 `degraded`，让调用方知道本次刷新是否降级（例如关闭了 calls 索引）。

### 14.1.2 运行模式

| 模式 | 启动方式 | 行为 | 适用 |
|---|---|---|---|
| watch | `nex mcp --watch [--project <root>]` | 进程内监听文件，500ms 去抖后自动增量；查询返回 `fresh`，或短暂 `indexing` | 日常开发，默认推荐 |
| 手动 | `nex mcp [--project <root>]` | 不监听，只提供 refresh 供 Agent 显式调用 | 客户端收不到文件事件 |
| 严格只读 | `nex mcp --read-only [--project <root>]` | 不监听、不提供 refresh，永不写索引 | 合规、审计、共享环境 |

MCP 客户端可能从任意工作目录拉起服务；配置必须显式传 `--project <项目根>`，不得依赖客户端 cwd。`nex print mcp-config` 生成的就是带 `--project` 的本地入口配置（Phase 07 实现裁定）。

watch 模式下查询遇到更新尚未完成，返回 `state: indexing` 与进度，**禁止返回旧数据冒充 fresh**（12.4.3 第 4 条）。若客户端明确要求"允许旧数据"，必须显式传 `acceptStale: true`，且响应中 `staleness: "stale"` 与 `staleReason` 同时出现。

### 14.1.3 MCP 封装实现（官方 SDK v2 拆分包）

MCP 层使用官方 TypeScript SDK 的 **v2 拆分包**，不使用 v1 单体包，也不手写 JSON-RPC。

| 项 | 选择 | 说明 |
|---|---|---|
| 服务端包 | `@modelcontextprotocol/server` | v2 稳定线，独立包 |
| 传输 | `@modelcontextprotocol/server/stdio` | 平台以子进程拉起，不开端口、不做 HTTP |
| 客户端 | `@modelcontextprotocol/client` | 仅 devDependency，供内存传输单测使用 |
| Schema | Standard Schema（Zod v4） | 输入与输出同时声明 |
| API 层 | 高层 `registerTool` | 低层 `Server` 仅在需接管协议行为时使用 |

五条实现约束：

1. 输入与输出都要声明 schema；`outputSchema` 支撑 `structuredContent` 与夹具断言。
2. 双轨输出：`content` 返回紧凑文本给模型直读，`structuredContent` 返回结构化数据给程序消费；客户端不支持结构化时自动退回文本，不得因缺字段崩溃。
3. 工具错误用 `isError: true` 返回，不 throw；抛出会变成协议层错误，E01–E23 的语义与修复命令无法到达模型。
4. 按握手协商到的 `protocolVersion` 降级，禁止硬编码最新版。
5. 锁定 SDK 精确版本；v2 与 v1 的 API 不同（`registerTool` 传 config 对象），禁止混用两代写法。

### 14.1.4 MCP 冒烟（分两级）

| 级别 | 阶段 | 内容 | 目的 |
|---|---|---|---|
| 协议探针 | Phase 00 | 用官方 SDK v2 起一个最小 stdio server（仅一个 echo 工具），client 直连，完成 initialize → tools/list → 一次调用 | 排除致命前置风险：平台是否支持 stdio MCP、协商出版本、拉起方式与超时行为 |
| 完整冒烟 | Phase 07 | 真实 `nex mcp`：握手、8 个工具、status 全字段、无索引引导态、错误不 throw | 交付前验收，与 19 章阶段 07 对齐 |

Phase 00 的探针**不依赖任何业务功能**：不建索引、不读项目、不使用夹具，产物只是"握手成功 / 协商出版本 X / 拉起耗时 T"，写入 21.1 的项目描述文档。它验证的是环境，不是产品。

完整冒烟的执行约束（Phase 07 适用）：

- **不进全局配置**：不修改任何平台的 MCP 配置文件、不注册全局服务；只由测试进程内的 client 直连一次性 stdio 子进程。
- **隔离目录**：在系统临时目录建 F05 夹具作为 projectRoot，不触碰当前工作区与现有 `.nexus/`。
- **短时退出**：全流程 ≤ 30s，超时强制终止子进程并判失败。
- **只读**：只做 initialize、tools/list 与一次 status，不建索引、不刷新、不写文件。
- **默认跳过**：普通 `npm test` 中标记 skip，仅在 CI 与显式 `nex doctor --mcp` 时运行。
- **无残留**：结束清理临时目录，`git status --porcelain` 必须仍为空。

### 14.1.5 格式约束（MCP 通道恒紧凑）

7 个查询工具与 refresh 的返回体统一受本节约束。

1. **值域**：`format` 参数为 `z.enum(["lines","json"]).default("lines")`；缺省即 lines。
2. **服务端兜底**：客户端绕过 schema 传入 pretty / markdown / 垃圾值时，服务端仍按 lines 处理，不报错、不 `isError`、不 throw。
3. **回落可见**：`structuredContent` 增 `formatApplied: "lines"`、`formatFallback: true`（仅当入参非法或缺省时）与 `formatReason`（如 `"unknown-format: pretty"`）。
4. **无装饰**：content 轨道为紧凑行文本或 JSON 文本；两者均不含 ANSI，以 `/\x1b\[/` 断言为空。
5. **描述洁净**：8 个工具的 description 与 format 参数描述中不出现 pretty / markdown 字样，format 描述为"compact text (lines) or structured JSON text"。
6. **能力声明**：`status.capabilities.mcpFormats: ["lines","json"]`。

结论：AI 无论传什么、忘传什么，拿到的都是紧凑格式；pretty 在 MCP 协议层不可达。

## 14.2 接入模板（AGENTS.md 与 Skill）

提供一份可复制的 AGENTS.md 模板，以及一个可选的 Agent Skill 示例。**工具只负责打印，绝不写文件**：不修改宿主项目的 AGENTS.md，不创建 Skill 目录，不改动任何 Agent 平台的配置文件。

模板必须写死以下七条纪律，缺一条即视为模板不合格（第六条为 v1.24 新增，其余为原文六条并按新状态名修订）：

1. **起步纪律**：每个任务的第一条工具调用必须是 `status`；未取得可用状态前，不得直接回答代码结构类问题。
2. **阻断纪律**：状态为 `uninitialized`、`failed` 或 `indexing` 时禁止继续产出结论，必须原样输出工具返回的引导块（含可复制命令）。`dirty` / `stale` 时允许继续，但回答开头必须声明索引状态与影响。
3. **声明纪律**：一旦未使用 Nexus（例如改用文件搜索），必须在回答开头声明「本次未使用 Nexus，结论未经索引校验」，且不得据此变更公共 API。
4. **证据纪律**：引用数、影响范围、Surface 变更一律引用工具输出，不得自行推断；遇到 `heuristic` / `dynamic-unresolved` 必须提示人工确认，不得当作事实；不得把静态引用数说成调用频率。
5. **变更纪律**：动公共 API 前先看 MCP `impact`；`api-diff` 与 `postflight` 属于人类/CI 的终端步骤，Agent 不得调用 CLI。
6. **配置纪律（新增）**：不得擅自把 `.nexus/nexus.config.json` 改成 `.ts`；不得在未获用户授权时让工具执行任何配置代码或项目脚本。
7. **格式纪律**：走 MCP 时恒为紧凑格式，无需指定 format；Agent 不通过 CLI 查询，因此不涉及 CLI 的 `--format` 选择。

模板骨架（由 `nex print agents` 打印到终端，复制即用；MCP-only 版本）：

```markdown
# AGENTS.md（Anemia Nexus 接入约定）

## 调用通道（硬约束）
- AI Agent 只允许通过 MCP 调用 8 个工具：status / search / symbol / references / deps / impact / context / refresh
- 禁止调用 nex / anex / anemia / npx nex；禁止用 shell、grep 或文件搜索代替 MCP 查询；已接入 MCP 时不得混用 CLI
- CLI 只属于人类与 CI（init / build / update / api-diff / postflight / verify），Agent 不得代跑
- MCP 不可用时停止并声明「本次未使用 Nexus，结论未经索引校验」

## 每次任务开始
- 第一条工具调用必须是 MCP status
- 状态为 fresh：直接查询
- 状态为 dirty / stale：回答开头声明索引状态与影响；用户允许且改动范围小时用 refresh
- 状态为 uninitialized / failed / indexing：停止，原样输出引导信息，不产出结论

## 定位与判定
- 符号用 search / symbol；引用全集用 references；依赖与调用用 deps；影响面用 impact；源码上下文用 context
- 不自行用文件搜索推断引用全集
- heuristic 与 dynamic-unresolved 必须提示人工确认；静态引用数不代表调用频率；未发现引用不等于不存在引用

## 变更
- 动公共 API 前先 impact
- api-diff 与 postflight 没有 MCP 工具，由人类/CI 在终端执行；Agent 不调用 CLI

## 索引
- refresh 是唯一写工具，只做增量、只写 .nexus/
- 被拒绝时停止并请人类在终端维护索引；不重试、不绕道
- 不改配置格式，不授权执行未确认的配置代码

## 声明
- 未使用 Nexus 时，回答开头声明「本次未使用 Nexus，结论未经索引校验」
```

Skill 侧只保留流程：起步检查、查询选择、变更前审计、失败时的引导输出。Skill 不得复述错误码表、不得复制索引内容、不得要求用户先完成额外配置才能使用。Skill 必须写死「MCP only、禁止 CLI、禁止混用」，并列出 8 个工具与各自参数；仓库内的权威副本是 `skills/nexus/SKILL.md`，`nex print skill` 读取同一文件（仅在只安装 dist、没有仓库副本时退回内置最小版本）。

## 14.3 接入物料的分发方式（只打印、不落盘）

三类物料一律由 CLI 打印到 stdout，由用户决定去留；不存在任何 `--write-*` / `--install` / `--apply` 参数。

| 物料 | 获取命令 | 用户动作 |
|---|---|---|
| MCP 服务配置 | `nex print mcp-config [--client dsh\|claude\|cursor]`（兼容：`nex mcp-config`） | 复制并合并到平台的 MCP 配置文件；配置含本地 node 入口与 `--project <项目根>`，不依赖客户端 cwd |
| AGENTS.md 片段 | `nex print agents`（兼容：`nex agents`） | 粘贴到仓库根目录 AGENTS.md，或交给自己的 AI 写入；内容为 MCP-only 纪律 |
| Skill | `nex print skill`（兼容：`nex skill`）；仓库权威文件为 `skills/nexus/SKILL.md` | 复制 `skills/nexus` 到平台的 skills 目录；`nex print skill` 打印同一内容 |

```bash
# 1. MCP：把打印出的 JSON 合并到平台的 MCP 配置（不要使用 npx：本包为私有包）
nex print mcp-config --client dsh

# 2. AGENTS.md：在仓库根目录创建或追加（MCP-only 模板）
nex print agents

# 3. Skill：仓库自带 skills/nexus；复制到平台 skills 目录
cp -r skills/nexus ~/.dsh/skills/nexus
nex print skill   # 核对打印内容与仓库文件一致
```

禁止事项：不得自动创建或修改 AGENTS.md、`.mcp.json`、平台配置文件与 skills 目录；不得在用户未显式指示时执行任何写入类命令；用户说「帮我装上」时，应输出具体命令与目标路径，待用户确认后再执行。

验收：执行任一打印命令后，工作区不得出现新增未跟踪文件（`git status --porcelain` 为空）。

---

## 0.1.0 实现补充：MCP `search` 的模糊检索

`search` 工具的参数 `term` 描述扩展为“符号片段、路径或 glob”，`path` 描述扩展为“前缀或 glob”。返回体在原有信封字段外新增：

- `files`：匹配的文件条目（`path`、`language`、`match`、`score`），与 `items` 分开，不混入符号数组；
- `query`：`{ term, mode, pathFilter, fuzzy }`，让 Agent 知道这次按符号、路径、文件名还是 glob 解释；
- `counts.symbols` / `counts.files`：分别计数。

约束不变：模糊匹配只用于找候选，不能替代 `references` / `impact` 的确定性证据；`lines` 通道仍无 ANSI；8 个工具数量不变，不新增文件搜索工具。


---

## 1.0.0 安全与输出契约补充（2026-12-11）

### 14.4.1 文本通道消毒（ANX-F02）

MCP `content[].text` 是不可信内容的唯一出口，必须统一消毒后再渲染：

1. 移除 ANSI/ESC 控制序列（CSI、OSC 及其它 `ESC` 引导序列）与 C0/C1 控制字符；`\r\n`/`\r` 归一化为 `\n`。
2. 单行字段（`rootId`、`reason`、`message`、`suggestion`、错误四行层、`degraded`、`notes`）把换行转义为字面量 `\n`，不允许伪造 `counts`/`staleness` 等证据行。
3. `context` 的源码 excerpt 逐行消毒并统一加 `    | ` 前缀；`JSON.stringify` 的 JSON 轨天然转义，但仍走同一消毒器。
4. `status` 的 `root`/`roots` 先对照 `status.roots` 校验：未知 root 返回 `warnings[{code:'E16'}]` 与 guidance，绝不写成 `activeRoot`；`root` 与 `roots` 同传返回 E00 warning。
5. 回归断言：所有工具、所有格式的 `content` 中 `/\x1b\[/` 为空，且外部传入的换行不能增加 envelope 行数。

### 14.4.2 输出契约（ANX-F08–F14、F16）

- `format` 的 wire schema 为 `enum: ["lines", "json"]`；运行时未知值回落 `lines` 并带 `formatFallback`/`formatReason`，不抛协议异常。
- `lines` 首行为 `mode <normal|syntax-only|scoped> degraded=[...]`；`notReady` 同样补齐 `counts`/`coverage`/`truncated`/`nextCursor`/`buildFingerprint`/`identityAmbiguous`/`degraded`/`mode`。
- `status.coverage` 新增 `fileCoverage{covered,considered,ratio}`、`unresolvedRate{unresolved,denominator,ratio}`、`semanticCoverage`；分子分母显式，无分母时比率为 `null`。
- `status.watch = { enabled, error }`；watcher 失败进入 `degraded: watch-unavailable:<msg>` 与 `warnings[WATCH-UNAVAILABLE]`。
- `refresh` 支持 `roots`；`roots: []` 或空串返回 E00，不再默认为全部 root。
- 入参统一长度上限（`term`/`identifier`/`target`/`path` 4096、`task` 8192、`cursor` 16384、`root` 256、`roots` ≤ 64 项）；compact text 超过 256 KiB 时按行截断并附 `contentBudget`/`contentTruncated`，`structuredContent` 保持完整。
- `--read-only` 仍会由 SQLite 创建/触碰 `-shm`/`-wal`（`node:sqlite` 打开 WAL 库的固有行为）；服务启动时通过 `status.readOnly.sqliteSideFiles` 与 `warnings[READONLY-WAL]` 显式披露，不声称"零写"。
- 输入 EOF（`--watch` 下 stdin 关闭）即关闭 watcher 并退出，避免遗留进程。
