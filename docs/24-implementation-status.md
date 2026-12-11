<!-- 性质：实现状态与已知限制记录。不是架构规范，不改写 v1.24 冻结正文；与规范冲突时以对应章节为准。 -->

# 24. 实现状态与已知限制

本文件集中记录：当前状态、落地时作出的实现裁定、性能摘要、已知限制与可复核入口。技术契约仍以第 1–23 章与附录为准。

> **过程材料去向**：各阶段的范围裁定、任务清单与实施报告，以及发布前审计的逐项证据，已从工作区移除；完整原文保留在 git 历史中。过程材料不是产品规范。

## 24.1 当前状态

**1.0.0（2026-12-11）是首个正式版。** Phase 00–08 已完成：Phase 02–05 为 `pass`，Phase 00/01/06/07 以 `pass-with-limits` 关闭；Phase 08 交付多 root 资源感知并行，0.1.3 补全 Vue `<script>` / `<script setup>` 调用图，1.0.0 完成发布前全仓审计的阻断项修复、4 个包版本化与发布门禁验证。

发布产物已按 1.0.0 打包并验证；真实 `npm publish` 尚未执行，操作与上线前检查见 [`release/publishing.md`](release/publishing.md)。仍未提供文件级增量、Vue 模板调用边、`nex test` 与 50k 以上规模实测，详见 §24.4。

## 24.2 落地时确定的实现裁定

以下裁定已在实现中生效；跨章节口径以 `00-revision-notes.md` 的 v1.25–v1.27 行为准。

1. **运行环境**：最低 Node.js `22.16.0`；`engines` 不因开发机升级而提高。
2. **分析器版本**：固定 `@sourcegraph/scip-typescript@0.4.0`。升级 0.6.x 需单独评审 TS 6 / Node ≥22.23.4 兼容性。
3. **存储**：只用内置 `node:sqlite`，当前 `SCHEMA_VERSION = 4`；旧版本库由 `ensureSchema` 报 E06，不自动迁移。
4. **增量粒度**：root 级保守重建，不做文件级 AST 复用；`update` 只重建受影响 root。实验性窄快路径只跳过整 root SCIP，仍属 root 级重建，不改变此裁定。
5. **内存预算**：由 `process.availableMemory()` / `constrainedMemory()` 动态计算（缺省取可用内存一半，下限 128 MB）；显式 `resources.maxMemoryMB` 仍生效。
6. **架构模块**：仅由配置 `architecture.modules[]` 的显式 `include` 模式声明，附 `allow` 规则；不从目录名推断。
7. **Surface 路径**：符号路径与导出声明的声明路径统一按 root-relative 匹配；嵌套 root 不再恒为空。
8. **`.vue` 导入**：进入依赖图（`analysisEngine = vue-script`，`certain`）；模板 `component-use` 指向组件符号；导入绑定按 `module + imported` 归并（8.4）。
9. **Agent 通道**：Agent 只走 MCP 8 工具；CLI 只服务人类与 CI（14.0）。MCP 错误返回 `isError: true` 不 throw，format 仅 `lines` / `json`。
10. **错误结构**：机器层错误字段位于顶层（`code` / `category` / `reason` / `file` / `suggestion` / `evidence` / `coverage`）；不再使用旧 `{ error: { ... } }` 包装。
11. **多 Root 并行**：`resources.concurrency` 默认 `"auto"`（仍接受数字，`1` 表示串行）；默认优先为每个 root 启动独立子进程，无法创建子进程时自动降级为进程内受限并发。两种模式共用同一 Root Build、per-root 锁、独立 SQLite 连接与 Commit 协议；调度器按依赖 Ready Queue + 内存准入派发，父子 RSS 分开记录。`--serial` 始终优先；显式 `--concurrency N` 只设上限。
12. **跨 root 消费方与路径基准（2026-12-10）**：`impact` 不再把“兄弟 root 导入了本包”当作 Low——存在 `multi-root / package-boundary-consumer` 盲区时按 `docs/10` §10.1 抬到 High，无解析失败的已声明消费方抬到 Medium；这些文件仍不并入影响面（`docs/05` §5.7）。`.vue` `<script>` 中对 workspace 包的裸导入走同一判定，`crossRootEdges` 同时计入 `vue-script` 与 `ts-ast`。`references` 按名查询命中多个 `symbolId` 时输出“多个身份、计数为求和”的 note。`deps` / `impact` 的目标路径先按项目根、再按 cwd 解析，使用 cwd 时输出 `path-basis`。
13. **身份语义 D-1（1.0.0）**：`symbolId` 只由 `rootId+kind+nameChain+structuralFingerprint` 决定，不再从上一构建 locator/历史继承。由此增量与从零全量得到相同 ID；文件移动/重命名天然保持身份，结构变化产生新 ID 并写迁移历史/证据。`identityConfidence` 由上一 committed 构建对齐得到（E2/E3/E4/E5），`E1`（git rename）未采集，因此纯重命名最高 `medium`；`low`/歧义以 `identityLowConfidence`/`identityAmbiguous` 暴露且置信度粘性。规范同步：`docs/05` §5.2.2/§5.2.4/§5.2.5.10/§5.2.6、`docs/12` §12.2.1。
14. **12.2 身份元数据口径 D-2（1.0.0）**：`identityConfidence`/`identityEvidence` 是历史相关字段。同历史全量重建必须比较它们；对无历史的从零孪生项目，`verifyIncrementalEquivalence({ compareIdentityMetadata: false })` 只排除该历史相关列，`symbolId` 集合与其它九项仍严格比较。
15. **构建指纹（1.0.0）**：新增 `packageHash`、`ignoreHash`、`projectorVersion`、`compilerSfcVersion`，`ANALYZER_VERSION` 扩展为 `{scip, typescript, vueLanguageCore, vueTsc, tsMorph, vueProjector, vueCompilerSfc}`；`rootSetHash` 不再进入 per-root 指纹 canonical（根集合变化按 12.1 只失效受影响 root），仍保留在 workspace manifest。
16. **配置拒绝未实现字段（1.0.0）**：`style.html: true` 与 `vue.typeResolver` 非空值在 `loadConfig` 直接报 E17。`references --depth` 移除（无深度展开实现），需要闭包时用 `impact --depth`。
17. **MCP/CLI 契约（1.0.0）**：MCP 文本统一消毒（ANSI/控制符/换行伪造）；`status` root 校验 E16；`format` wire enum；`refresh roots`、`watchError`、`coverage.fileCoverage/unresolvedRate`、content budget；CLI 早错误 JSON、EPIPE、strict 数值、`--output-file` 错误码、子目录 `-v` 指纹、真实 buildFingerprint、SQLite 警告过滤（dist 通过拆分 chunk 保序）。详见 `docs/11`、`docs/14` §14.4。
18. **临时文件与恢复（1.0.0）**：build 启动只清理超过 1 小时的 `.nexus/tmp` token 与原子写 `.tmp` 残留，结束只由各 root 清理自己的 token（并发安全）；recovery 区分 corrupt/invalid/retryable，build 遇到 corrupt→E07、invalid→E19、retryable→E08/E22/E10，不再带着损坏库继续构建。
19. **Surface 构建产物镜像**：`package.json` 的 `exports` 指向 `dist/`（含通配子路径）而 `dist/` 不入索引时，按同一相对路径镜像回 `src/`（`.js` / `.d.ts` → `.ts` / `.tsx`）；仅当镜像文件已索引时采用，证据来源仍为 `package-exports`，并在 `surface.warnings` 记录镜像说明。详见 `docs/06` §6.1.2。
20. **Vue 阴影项目确定性**：阴影 tsconfig 显式包含 `@vue/language-core` 的 `template-helpers.d.ts` / `props-fallback.d.ts`。Volar 生成的相对 `/// <reference types>` 在阴影目录下并非所有平台都能解析；缺失时 `__VLS_ctx` 退化为 `any`，模板属性引用会从 SCIP 中消失并降级为 `heuristic` 边。

## 24.3 性能实测摘要

`tools/perf/run.mjs`，1k / 5k / 10k 行生成项目，3 次取中位；峰值 RSS 为构建 CLI 进程采样（不含 SCIP 子进程）。完整原始数据保留在 git 历史。

| 场景 | 10k 行 | 目标 | 结论 |
|---|---|---|---|
| P1 冷启动全量 | 约 4.08 s | ≤ 20 s（5 万行档参照） | pass |
| P3 单文件增量 | 约 5.25 s | ≤ 2 s | **target-miss**（root 级重建） |
| P4 20 文件增量 | 约 5.29 s | ≤ 8 s | pass |
| P6 查询 p95 | 约 48 ms | ≤ 30 ms | **target-miss** |
| P7 MCP p95 | 约 91.9 ms | 无 16.2.2 目标值 | 仅记录 |
| P8 崩溃恢复 | 约 11 ms | ≤ 5 s | pass |

10k 行峰值 RSS 约 228 MB，SQLite 约 12 MB；50k / 300k / 1M 行档未验证，不外推。

**多 Root 并行（2026-12-10）**：`tools/perf/parallel.mjs --roots 2,4,8 --repetitions 2`，生成 2/4/8 个独立 root 的全量构建；`process-fallback` 以 `executionMode: in-process` 模拟子进程不可用。三次取中位；`parentPeakRssMB` 与 `rootPeakRssMB` 分开采样。

| Roots | serial | process-parallel | process-fallback | 实际 workers（process / in-process） |
|---|---|---|---|---|
| 2 | 3201 ms | 5602 ms | 3057 ms | 1 / 1 |
| 4 | 5828 ms | 6162 ms | 3245 ms | 3 / 3 |
| 8 | 11535 ms | 7291 ms | 5164 ms | 7 / 6 |

结论：8 root 时子进程并行把墙钟从 11.5 s 降到 7.3 s；2–4 个小 root 时 worker 启动与独立 SCIP 子进程的固定开销抵消收益，子进程模式反而慢于串行/进程内模式。8 root 进程内模式父进程峰值约 1.5 GB，子进程模式各 worker 峰值约 188 MB、父进程约 552 MB；进程内峰值是共享 V8 堆的进程级读数，不能当作单 root 峰值。

## 24.4 当前已知限制

1. **文件级增量未实现**：单文件改动会重建整个 root，P3 因此超 2 s；不得把 root 级重建表述为文件级增量。
2. **10k 档查询 p95 超 30 ms 目标**：查询期需要读取状态与覆盖信息，未做跨调用缓存。
3. **小规模并行收益有限**：2–4 个极小 root 时，worker 启动与每 worker 独立 SCIP 子进程的固定开销可能抵消并行收益（实测 2 root 3201 ms → 5602 ms）。默认仍优先子进程；对极小工作区可用 `--serial` 或 `--concurrency 1`。
4. **进程内降级峰值不可按 root 归属**：多个 root 共享同一 V8 堆，`manifest.memory.peakRssMB` 与 `resources.peakRssMBGlobal` 是进程级读数；该模式只做进程级保守准入，不据此触发 per-root 降级阶梯。子进程模式按 worker 自身 RSS 归属。
5. **Windows 跨进程实时 RSS 不假设可用**：使用历史峰值、worker 上报与完成后校准，不轮询任意子进程的实时 RSS；估算可能保守或滞后。
6. **大仓库未验证**：只测到 10k 行；50k / 300k / 1M 行档没有实测记录，不能外推；并行只测到 8 个 root 的合成项目。
7. **Vue 调用图仅覆盖 `<script>`**：静态调用边覆盖 TS/TSX 与 Vue `<script>` / `<script setup>`（`analysisEngine = vue-script`）；模板表达式（`@click`、`{{ foo() }}`、`v-*` 中的调用）仍不产调用边，并作为 `out-of-scope` 盲区显式声明。函数内局部声明与跨 `.vue` 命名导出在 references 侧的映射仍可能缺失；调用边只在 checker 能解析到项目内声明时输出，无法映射时按 `unresolved` 或跳过处理，不伪造。
8. **样式能力是文件级**：只做 CSS/SCSS/Less 文件依赖与字面量路径解析，不做选择器、类名消费方或完整 Sass 语义；实现使用有限扫描器，未引入 postcss-scss / postcss-less。
9. **查询期新鲜度有 stat 快路径**：path/size/mtime 未变时跳过内容哈希；若外部工具保留 size 与 mtime 改写内容，可能暂时误判 `fresh`，直到下一次 `update` / `build`。
10. **MCP 边界**：`refresh` 只增量，超过 200 文件、全局重建或持锁时拒绝并提示走 CLI；`--read-only` 只注册 7 个工具；watch 依赖平台递归监听，事件只作信号，不承诺零丢事件。
11. **`nex test` 未提供**：固定返回 E24；`status --json-schema` 自 0.1.1 起可用。
12. **发布状态**：4 个包已移除 `private` 并统一为 `1.0.0`，tarball 包含 `LICENSE`/`NOTICE`/`README.md` 与 repository/homepage 元数据；`anemia-cli` 的 `exports` 已拆出无副作用的库入口（`dist/index.js`），`bin` 仍指向 `dist/main.js`。真实 `npm publish` 尚未执行，见 [`release/publishing.md`](release/publishing.md)。首次发布仍是自洽基线（无历史已发布版本可比较）。
13. **Surface 首次基线**：仓库没有已发布旧版本时，`api-snapshot` 只能建立自洽基线，不构成跨版本兼容结论。
14. **`doctor --repair` 的保守性**：只修 `.nexus/` 派生数据；损坏的 committed DB 保留供检查，需人工删除后重建。
15. **第三方分析器复用少于设计表**：未引入 dependency-cruiser、Knip、API Extractor；依赖/调用图、Surface 与重复检测均为自研索引与规则实现（第 3 章「实现注记」）。
16. **窄快路径（实验性，默认关闭）**：`experimental.fileFastPath`（配置，默认 `false`）或内部 `NEXUS_FILE_FASTPATH=1`（探针/测试）任一开启后，单文件 `.ts` / `.tsx` 且“仅函数体内部改动、导出/签名/import/依赖不变”的 `update` 可跳过整 root SCIP，改为重放上一次 committed build 的派生 SCIP document + 只对变更文件跑单文件 SCIP；其余阶段（TS Program、映射、调用/依赖图、Surface、全量快照写入）与全量构建同源。配置开关会改变 `configHash`，切换后的第一次 `update` 仍做一次全量重建。**不含** `.vue`（脚本/模板/样式/自定义块一律回退）、`.d.ts`、`.json`、配置、样式文件，不含新增/删除/重命名与多文件变更；含 `.vue` 的 root 也整体回退。任何条件不满足即自动回退现有 root 级全量重建，日志为 `fastpath-applied` / `fastpath-fallback reason=...` / `fastpath-disabled`。10k 行档实测墙钟约 −17%，P3 ≤ 2 s 仍未达标，**不构成文件级增量**；模板调用仍不产调用边。夹具与测试见 §24.5。
17. **身份证据的边界（1.0.0）**：`E1`（git rename）与 `E6`（引用邻域）未采集；因此纯重命名/移动最多 `medium`，不会出现 `high`。`successor_id` 仅在同一次构建能唯一判定跨 root 延续时写入，当前实现保持 `null`（不猜测）。
18. **import 绑定身份（1.0.0）**：Vue/TS 的 import 绑定不是声明，采用位置锚定 ID（`volatile`、`medium`）以避免同一外部符号的多处 import 合并成一个带多个 locator 的非法记录；文件移动会改变这些别名的 ID，但不影响真实声明的身份。这是有意的边界，已在 `docs/05` §5.2.2 第 3 条范围内。
19. **重载/声明合并的引用归属（1.0.0）**：同一 SCIP symbol 的多个重载 identity 中，引用边归属排位第一的 identity，其余 identity 的 `references` 计数为 0；查询按 `symbolId` 时需注意该口径（按名查询会聚合提示多个身份）。这是已知的 1:N 映射限制。
20. **`search` 分页游标（1.0.0）**：命中超过 200 符号/100 文件时 `truncated=true` 且 `counts.total` 为截断前总数，但不提供 `nextCursor`（分页游标目前只有 `context`/`similar` 实现）；不得把截断结果当全集。
21. **Dogfood 门禁（1.0.0）**：`fixtures/local/anemia-ui` 仍是本地真实项目（gitignored）；缺失时 `gate:dogfood` 自动生成等价合成夹具并跑同一 8 项断言（`--synthetic` 可强制），因此干净 clone 不再失败。该合成夹具不替代真实项目回归，本机仍应定期用真实夹具复跑。

## 24.5 可复核入口

| 内容 | 位置 |
|---|---|
| 变更摘要 | `CHANGELOG.md` |
| Vue `<script>` 调用图夹具与门禁 | `fixtures/F20-vue-script-calls`、`packages/core/test/vue-calls.test.ts` |
| Dogfood 发布门禁（Surface 恢复、`.vue` 依赖、跨 root 消费风险、同名计数） | `npm run gate:dogfood`；`tools/dogfood/verify.mjs` |
| 发版前修复夹具（嵌套 root / dist exports / 跨 root 同名） | `fixtures/F23-vue-script-subroot`、`fixtures/F24-dist-exports`、`fixtures/F25-same-name`；`packages/core/test/vue-calls.test.ts`、`surface.test.ts`、`regressions.test.ts` |
| 窄快路径（实验性）夹具与测试 | `fixtures/F21-file-fastpath`、`fixtures/F22-vue-script-fastpath`、`packages/core/test/fastpath*.test.ts`、`tools/perf/fastpath.mjs` |
| 1.0.0 发布验证 | [`release/1.0.0.md`](release/1.0.0.md) |
| npm 发布操作 | [`release/publishing.md`](release/publishing.md) |
| 架构与契约 | `docs/01`–`docs/23`、`appendix-a-d.md` |
| Node API 最低版本 | `docs/runtime-api.md` |
| 测试与性能命令 | `npm test`、`npm run typecheck`、`npm run gate:incremental`、`npm run perf`、`node tools/perf/parallel.mjs --roots 2,4,8` |
| 历史阶段原文 | git 提交 `4367aa6` 及更早版本中的 `docs/phase-00/` … `docs/phase-07/` |
| 已清理的过程材料 | `docs/release-audit/`、`docs/phase-09-file-fastpath-report.md`、`docs/release/0.0.0.md`、`docs/perf/` 等；原文与运行证据保留在 git 历史 |

维护规则：行为变化先更新 `CHANGELOG.md`；已知限制变化同步更新本文件；涉及架构、数据模型、公开接口或验收口径的变更仍须按 `20-prohibitions.md` 20.6 走规范评审，不能只改本文件。

## 24.6 1.0.0 修复摘要

发布前全仓审计（基线 `9ae1f7a`）确认的 4 个 P1（A03 身份、A04 确定性与等价、D03 API 差分、F02 MCP 文本安全）与发布阻断项 G01/G03 已全部关闭；P2/P3 可安全修复项已处理，其余登记为 §24.4 的明确限制。逐项修复与回归测试见 `CHANGELOG.md` 的 1.0.0 条目；验证结果见 [`release/1.0.0.md`](release/1.0.0.md)。审计归档与逐条证据已从工作区移除，保留在 git 历史。
