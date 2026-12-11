# Changelog

## 1.0.0 — 2026-12-11（正式版；审计阻断项修复）

### 正式版（1.0.0）

> 本轮完成 1.0.0 版本化、打包与发布门禁验证；真实 `npm publish` 未执行。

- 4 个包移除 `private`，版本统一为 `1.0.0`：`anemia-core`、`anemia-cli`、`anemia-mcp`、`anemia-adapter-vue`。
- tarball 包含 `LICENSE`、`NOTICE`、`README.md` 与 repository/homepage/bugs 元数据；`anemia-cli` 的 `exports` 拆出无副作用的库入口（`dist/index.js`），`bin` 仍指向 `dist/main.js`，`import('anemia-cli')` 不再执行 CLI。
- changeset `baseBranch` 改为 `main`；release verify 覆盖 `anemia-cli`；CI 新增 release smoke 与 changeset 配置检查；包级 `typecheck` 不再依赖根 tsconfig。

### 身份与确定性（审计 A03/A04）

- `symbolId` 改为纯确定性计算（`rootId + kind + nameChain + structuralFingerprint`），不再从上一构建 locator 继承；增量与从零全量对同一源码产生相同 ID（12.2）。
- 实现证据制 `identityConfidence`：E2/E3/E4/E5 采集、`low`/歧义输出 `identityLowConfidence`/`identityAmbiguous`、置信度粘性；`SymbolIdHistory` 在文件移动时关闭旧 locator 区间并以新 locator 开启 active 区间。
- 枚举成员建模为枚举的非导出成员声明，`Color.Red` 引用从 `dynamic-unresolved` 变为 `certain`。
- `verifyIncrementalEquivalence` 新增 `compareIdentityMetadata`：同历史严格比较，无历史从零孪生只排除历史相关元数据；新增真实"就地签名修改"回归。
- 构建指纹新增 `packageHash`/`ignoreHash`/`projectorVersion`/`compilerSfcVersion`，`ANALYZER_VERSION` 扩展 Vue 投影器与 SFC 编译器版本；`rootSetHash` 不再进入 per-root 指纹。

### API 差分（审计 D03）

- `api-diff` 改为结构化签名比较：参数重排、参数删除、必填参数新增、参数类型收窄、返回类型收窄、泛型约束收紧 → `breaking`；可选参数/重载/类型放宽 → `additive`；只有无法证明方向时才 `ambiguous`。新增 10 项分级回归。

### 安全（审计 F02）

- MCP `content` 文本统一消毒：移除 ANSI/ESC 与 C0/C1 控制符，单行字段转义换行，context excerpt 逐行消毒并加前缀；`status` 的 root 对照 `status.roots` 校验（未知 root → E16 warning，不回显为 activeRoot）。
- MCP 输出契约补齐：`format` wire enum、`mode` 首行、`refresh roots`、`watchError`、`coverage.fileCoverage/unresolvedRate`、required 字段、content budget；`--watch` stdin EOF 退出；noop refresh 不重写 workspace；read-only WAL 限制显式披露。

### CLI / 查询 / 审计

- CLI：早期错误遵守 `--format json`；EPIPE 静默退出；`--cursor` 仅 `context` 消费；`status --root/--roots` 校验 E16；strict 数值解析；`--output-file` 错误码与相对路径；`--width` 折行；子目录 `-v` 保留指纹；`status.buildFingerprint` 真实；dist 入口不再打印 SQLite ExperimentalWarning。
- 查询/审计：context/similar 真实分页与 `nextCursor`；E05 区分 `not-found`/`not-covered`/`analysis-failed`/`stale`；Surface 差分输出 `staleness`/`staleReason`；postflight 合并未跟踪文件；依赖读取显式截断；多 root 文档合并；search 命中带 `match`/`score`。
- 存储/恢复：corrupt/invalid/retryable 分类并由 build 消费（E07/E19/E08/E22/E10）；锁 owner 原子写与无 owner 回收；同 pid 活标记与活构建标记不被误删；`.nexus/tmp` 只清过期 token；原子写 `.tmp` 残留清理；历史回退用 upsert 补齐 active 行；关系闭包断言扩展到依赖源、symbol_map 与 components；schema 不匹配返回 E06。
- 配置：`style.html: true`、`vue.typeResolver` 非空、`references --depth` 等未实现字段/参数显式拒绝；`roots.<id>.include` 按文档生效；嵌套 root 的 ignore/include 统一 root 相对基准；指纹/`ANALYZER_VERSION` 升级触发全局重建。
- Vue/图谱：Vue 投影版本进入指纹；运行时对象语法与 Options API props/emits/slots 显式解析或降级；`__VLS_` 双判；`.vue` 脚本跨 root 解析与 ts-ast 对齐；样式多扩展名两阶段解析；shadow engine ref 去随机 token；盲区 reason 注册表补齐 docs/08 §8.2 条目。

### 文档与门禁

- 规范同步：`docs/05`（5.2.2/5.2.4/5.2.5/5.2.6/5.11）、`docs/06` §6.4、`docs/11`、`docs/12` §12.2.1、`docs/14` §14.4、`docs/24` §24.2/§24.4/§24.6、`docs/runtime-api.md`。
- 新增 `docs/release/1.0.0.md` 与 `docs/release/publishing.md`；发布前审计的过程材料已从工作区移除，结论保留在本文件与 1.0.0 验证记录中。
- dogfood 门禁在干净 clone 缺失本地夹具时自动生成等价合成夹具（`--synthetic` 可强制）；release verify 增加 `anemia-cli` 库入口检查。


## 1.0.0 候选期 — 2026-12-10（窄快路径实验开关、默认全 root、文档清理）

### 新增

- **窄快路径（方案 D）**：配置 `experimental.fileFastPath: true`（或内部 `NEXUS_FILE_FASTPATH=1`）时，单文件 `.ts` / `.tsx` 且"仅函数体内部改动、导出/签名/import/依赖不变"的 `update` 可跳过整 root SCIP：复用上一次 committed build 的派生 SCIP document，只对变更文件运行单文件 SCIP（`--cwd` 与 compilerOptions 与全量一致），TS Program、映射、调用/依赖图、Surface 与全量快照写入仍与全量构建同源。10k 行档实测墙钟约 −17%（4928 ms vs 5928 ms）。配置切换后的第一次 `update` 仍做一次全量重建。
- **自动回退与结构化日志**：任何条件不满足（多文件、新增/删除/重命名、`.d.ts`/`.json`/配置、签名或导出变化、函数体之外变化、旧内容不可得、快照不匹配、单文件 SCIP 失败、12.2 不确定等）都回退现有 root 级全量重建，并输出 `fastpath-applied`/`fastpath-fallback reason=<code>`/`fastpath-disabled` 之一；不新增 manifest 字段。

### 改变

- **`nex init` 默认全部 root 并写入配置**：默认 `--roots all`、默认写 `.nexus/`（`--no-write-config` 只打印，非 TTY 仍需 `--yes`）；`--write-config` 保留为隐藏兼容别名。
- **查询默认全部 root**：CLI 查询与 MCP 8 工具在未指定 `root` / `roots` 时查询全部已建索引 root，结果按 root 分组（`scope=all`）；`--root` / `--roots` 可收窄。E16 仅用于显式指定的未知 root。该变更按负责人要求同步修订 `docs/05` §5.8.2 / §5.9、`docs/11`、`docs/14`、`docs/16`、`docs/17`、`docs/19`、`docs/20`。

### 说明

- **不是文件级增量**：快路径默认关闭（不配置且不设置环境变量时行为与 0.1.3 完全一致），不承诺 P3 ≤ 2 s，P3 口径未改。
- **覆盖面有限**：不含 `.vue`（含 `.vue` 的 root 也整体回退，原因是 SFC 影子 SCIP 的符号字符串绑定每次构建的临时目录）、不含 `.d.ts` / `.json` / 配置 / 样式，不含多文件与增删改名。
- **模板调用仍为 `out-of-scope`**：`status.capabilities` 与 `deps` note 不因本次改动而变化。
- 派生缓存位于 `.nexus/cache/fastpath/`（可随时删除，删除后只影响速度）。

### 测试与文档

- 新增 `fixtures/F21-file-fastpath`、`fixtures/F22-vue-script-fastpath` 与 `packages/core/test/fastpath.test.ts`（判定器 44 项）、`fastpath-cache.test.ts`（8 项）、`fastpath-integration.test.ts`（15 项，含 12.2 十项等价、配置开关、取消、多 root、默认关闭对照）。
- 新增 `tools/perf/fastpath.mjs`；`docs/24-implementation-status.md` §24.4 第 16 条与 §24.5 登记。实施报告属于过程材料，不再保留在工作区，需要时从 git 历史取回。
- 删除不再保留的验证产物与过时文档：`phase00/`、`.nexus/debug/`、`.nexus/test-tmp/`、`docs/perf/`、`docs/phase-08-multi-root-parallel-build-report.md`、`docs/architecture-issue-report-2026-12-10.md`、`docs/release/0.1.0-preview.md`；结论保留在 `docs/24` 与 git 历史。

### 修复（发版前，2026-12-10）

- **嵌套 root 下 Vue `<script>` 依赖全部 `not-found`**：`extractVueScriptDependencies` 用 `path.join(rootAbs, file.path)` 拼绝对路径，而 `ScannedFile.path` 是项目相对路径，`rootPath !== '.'` 时前缀被拼两次。改用 `file.absolutePath` 后 dogfood 仓库 `vue-script` 边由 119 条全部 unresolved 变为 119 条 `certain/typed`。新增 `F23-vue-script-subroot` 回归夹具（F20 的 root 就是项目根，掩盖了该缺陷）。
- **跨 root 消费方不计入风险**：`impact` 现在扫描兄弟 root 中导入本包名（`splitSpecifier`）的依赖，输出 `multi-root / package-boundary-consumer` 盲区；存在无法解析的消费方时按 `docs/10` §10.1 抬到 High，全部可解析时抬到 Medium。这些文件仍不并入影响面（`docs/05` §5.7）。
- **`.vue` `<script>` 对 workspace 包的裸导入被静默丢弃**：此前只处理相对 specifier，`isRelative === false` 直接 `continue`。现在走 `CrossRootResolver`（仅当包名对应已索引 root），产出 `package-boundary` 行并计入 `crossRootEdges`；不把普通外部依赖（`vue` 等）变成噪声。
- **`references` 跨 root 同名符号计数口径**：命中多个 `symbolId` 时输出 `matched N distinct Symbol identities` note，明确 `counts.total` 是求和而非单一符号引用数。
- **`deps` / `impact` 的 cwd 相对目标失效**：新增 `targetPathCandidates`（项目根优先 → cwd 兜底 → 绝对路径），取第一个被索引命中的候选；使用 cwd 时输出 `path-basis` note，错误证据给出全部候选。
- **`exports` 指向 `dist/` 时 Surface 为 0 条**：0 条且由构建产物导致时，`surface.warnings` 直接给出可复制的 `roots["<rootId>"].surface.entries` 配置；通配子路径零匹配也告警。不改变证据来源与 `surfaceHash` 语义（自动回退留待评审）。

### 测试与文档（发版前）

- 新增夹具 `F23-vue-script-subroot`、`F24-dist-exports`、`F25-same-name` 及对应测试（嵌套 root 的 `.vue` 依赖与 cwd 目标、dist exports 诊断与配置恢复、跨 root 消费方风险与同名符号计数）。
- 新增 `npm run gate:dogfood`（`tools/dogfood/verify.mjs`）：在真实 dogfood 仓库副本上断言 Surface 恢复、`.vue` `<script>` 依赖零 not-found、跨 root 消费风险、同名身份计数，共 8 项。
- 更新 `docs/06` §6.1.2（构建产物布局与 Surface 入口）、`docs/11` §0.1.3（路径基准与跨 root 消费方）、`README.md`、`docs/24` §24.2 第 12 条与 §24.5。

## 0.1.3 — 2026-12-10（Vue `<script>` 调用图）

### 新增

- **Vue `<script>` / `<script setup>` 静态调用边**：从 Vue 影子程序提取同源脚本内的 `CallExpression` / `NewExpression`，经 Volar 映射回 `.vue` 源坐标后写入 `calls`（`analysisEngine = vue-script`）。覆盖同文件定义调用、导入 TS/JS 函数、导入别名、composable 调用、跨 `.vue` 命名导出；无法解析的 callee 按既有 `unresolved` 机制处理，不伪造。
- **模板调用盲区声明**：`blindSpots` 新增 `code / out-of-scope` 条目「Vue template calls not analyzed」，给出 `affectedFiles`、`affectedSymbols` 估算方式与人工核查命令；`status.capabilities` 增加 `callGraphTemplate: "not-analyzed"`。

### 改变

- `status.capabilities.callGraph` 由 `static-ts` 改为 `static-ts+vue-script`，明确模板调用不在承诺范围内。
- `deps --type call` 的 note 改为「覆盖 TS/TSX 与 Vue `<script>`，模板调用未分析」。
- 版本号统一为 0.1.3（根 workspace 与 4 个子包、内部依赖、lockfile）。

### 测试与文档

- 新增 `F20-vue-script-calls` 夹具与 `vue-calls.test.ts`：script setup、普通 `<script>`、composable、导入别名、跨 `.vue` 调用、模板调用拦截、unresolved callee、references/calls 分离、构建确定性与 12.2 增量/全量等价门禁。
- 更新 `docs/24-implementation-status.md` §24.4 第 7 条、`README.md`、`docs/README.md`；模板调用仍不实现，作为盲区显式声明。

## 0.1.2 — 2026-12-10（多 Root 资源感知并行）

### 新增

- **多 Root 资源感知并行构建**：`resources.concurrency` 默认为 `"auto"`，按可用内存、CPU、用户上限与 root 数计算并发，并按依赖 Ready Queue 派发；每个 root 默认由独立子进程执行，使用独立 SQLite 连接与 per-root 锁。`nex build/update` 新增 `--concurrency <1..32>`，`--serial` 始终强制串行。
- **自动降级**：子进程无法创建（`EPERM` / `EACCES` / `ENOENT`、IPC 初始化失败、Worker 入口不可用）时，无需重启 CLI 或改配置，自动切换为同一进程内的受限并发池；已派发/已提交的 root 不重复执行。stderr 打印 `process-parallel` / `process-fallback` / `serial`、并发上限与降级原因。
- **可观测性**：构建结果的 `execution` 与 `resources` 提供父/子峰值 RSS、`estimatedTotalPeakMB`、worker PID、准入拒绝与降级次数；内部 Worker 入口不进入公开命令列表。

### 改变

- `resources.concurrency` 默认值由 `1` 改为 `"auto"`：新项目与未显式设置该项的配置默认启用自动并行。数字形式继续兼容（`concurrency: 1` 仍表示串行，不会被静默改写）；如需完全串行使用 `--serial`。
- 单 root 或 `--concurrency 1` 时仍走串行路径；默认并行只对多 root 生效。
- 版本号统一为 0.1.2（根 workspace 与 4 个子包、内部依赖、lockfile）。

### 文档

- `docs/05-data-model.md` 5.8.2 增加受限环境的执行降级（v1.25 裁定）；5.10.3 增加准入实现补充。
- `docs/11-cli.md` 增加 `--concurrency`、执行模式/资源日志与 `execution` 字段。
- `docs/16-nfr-and-errors.md` 测量字段增加执行模式、父子 RSS、降级与 spawn 失败。
- `docs/24-implementation-status.md` 增加 Phase 08 实现裁定、2/4/8 root 实测与并行限制；`docs/00-revision-notes.md` v1.25 追记并行裁定。
- 新增 `docs/phase-08-multi-root-parallel-build-report.md`；更新 `docs/architecture-issue-report-2026-12-10.md` 的问题二状态（已实施）与残余限制。

## 0.1.1 — 2026-12-10（基于真实 Vue monorepo 测试报告）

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

初始开发基线：Phase 00–07 的索引、Surface、关系图、影响分析、增量、MCP 与发布验证记录（详细过程记录见 git 历史）。
