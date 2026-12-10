<!-- 性质：实现状态与已知限制记录。不是架构规范，不改写 v1.24 冻结正文；与规范冲突时以对应章节为准。 -->

# 24. 实现状态与已知限制

本文件接替原先按阶段拆分的 `phase-00/` … `phase-07/` 材料，集中记录：阶段结论、落地时作出的实现裁定、当前已知限制与验证证据。技术契约仍以第 1–23 章与附录为准。

> **历史材料去向**：各阶段的范围裁定、任务清单、编码前门槛与逐项实施报告已从工作区移除；完整原文保留在 git 提交 `4367aa6` 及更早版本中，可用 `git show 4367aa6:docs/phase-06/03-implementation-report.md` 取回。阶段文档属于过程证据，不属于产品规范。

## 24.1 阶段结论

Phase 00–07 已完成；Phase 08（多 Root 资源感知并行）已作为 0.1.2 的功能任务交付；0.1.3 交付 Vue `<script>` / `<script setup>` 调用边（模板调用仍不实现，见 §24.4 第 7 条）与实验性窄快路径（默认关闭，见 §24.4 第 16 条）。产品以 **0.1.3 预览版**交付（4 个 workspace 包仍为 `private`）。0.1.1–0.1.3 变更见 `CHANGELOG.md`。

| 阶段 | 范围 | 结论 | 关键证据 |
|---|---|---|---|
| 00 | 可行性验证与定位校验 | **pass-with-limits** | G1–G10 + MCP 探针 11/11 退出 0；SCIP↔TS 声明映射 43/43 exact、`falseMatchCount = 0`；G2/G5/G7/G8/G9/G10 带限制 |
| 01 | CLI 骨架与 TS 索引 | **pass-with-limits（已接受）** | 52 项测试；F01/F10 与 tsserver 全量对照 0 差异；F17 安全用例；多 root 查询、`status --json-schema`、SCIP 峰值 RSS 延后 |
| 02 | Vue 语义与引用查询 | **pass** | V1–V4/V6 全过；F05 用户符号集合一致；四类模板边；`propsCoverage` 正常输出 |
| 03 | API Surface 与基线 | **pass** | F07 33 条 public 均带 `primaryEvidenceSource` + `exportKind`；四级差分与 golden 一致；schema 升 v2/v3 前完成边算边写 |
| 04 | 关系图与架构分析 | **pass** | 79 项测试；文件/模块依赖、静态调用、S1 样式链、跨 root 边界与盲区清单 |
| 05 | 影响分析与审计 | **pass** | 94 项测试；impact / preflight / postflight / verify、5.9 根路由、0/1/2/64/70 退出码 |
| 06 | 增量、性能与一致性 | **pass-with-limits（已接受）** | 增量=全量十项等价；F16 七注入点恢复；五态状态机；P3/P6 性能 `target-miss` |
| 07 | 复用性、MCP 与交付 | **pass-with-limits** | similar / audit-duplicates / context、MCP 8 工具、`print`、`doctor --repair`、动态内存预算；`docs/release/0.0.0.md` 12 项发布验证通过 |

## 24.2 落地时确定的实现裁定

以下裁定已在实现中生效；跨章节口径以 `00-revision-notes.md` 的 v1.25 / v1.26 行为准。

1. **运行环境**：最低 Node.js `22.16.0`，开发机验证过 22.16.0 与 24.22.x；`engines` 不因开发机升级而提高。
2. **分析器版本**：固定 `@sourcegraph/scip-typescript@0.4.0`。升级 0.6.x 需单独评审 TS 6 / Node ≥22.23.4 兼容性。
3. **存储**：只用内置 `node:sqlite`，当前 `SCHEMA_VERSION = 4`；旧版本库由 `ensureSchema` 报 E06，不自动迁移。
4. **增量粒度**：root 级保守重建，不做文件级 AST 复用；`update` 只重建受影响 root。实验性窄快路径只跳过整 root SCIP，仍属 root 级重建，不改变此裁定。
5. **内存预算**：由 `process.availableMemory()` / `constrainedMemory()` 动态计算（缺省取可用内存一半，下限 128 MB）；显式 `resources.maxMemoryMB` 仍生效，旧配置的 900 不被强制改写。
6. **架构模块**：仅由配置 `architecture.modules[]` 的显式 `include` 模式声明，附 `allow` 规则；不从目录名推断。
7. **Surface 路径**：符号路径与导出声明的声明路径统一按 root-relative 匹配；嵌套 root 不再恒为空。
8. **`.vue` 导入**：进入依赖图（`analysisEngine = vue-script`，`certain`）；模板 `component-use` 指向组件符号；导入绑定按 `module + imported` 归并（8.4）。
9. **Agent 通道**：Agent 只走 MCP 8 工具；CLI 只服务人类与 CI（14.0）。MCP 错误返回 `isError: true` 不 throw，format 仅 `lines` / `json`。
10. **错误结构**：机器层错误字段位于顶层（`code` / `category` / `reason` / `file` / `suggestion` / `evidence` / `coverage`）；不再使用旧 `{ error: { ... } }` 包装。
11. **多 Root 并行（Phase 08 任务）**：`resources.concurrency` 默认 `"auto"`（向后兼容仍接受数字，`1` 表示串行上限）；默认优先为每个 root 启动独立子进程，子进程无法创建（EPERM/EACCES/ENOENT、IPC 初始化失败、入口不可用）时自动降级为进程内受限并发。两种模式共用 `executeRootBuildTask`、per-root 锁、独立 SQLite 连接与同一 Commit 协议；调度器按依赖 Ready Queue + 内存准入派发，父子 RSS 分开记录，子进程完成后校准估算。`--serial` 始终优先；显式 `--concurrency N` 只设上限。

12. **跨 root 消费方与路径基准（发版前修复，2026-12-10）**：`impact` 不再把"兄弟 root 导入了本包"当作 Low——存在 `multi-root / package-boundary-consumer` 盲区时按 `docs/10` §10.1 抬到 High，无解析失败的已声明消费方抬到 Medium；这些文件仍不并入影响面（`docs/05` §5.7 禁止用 paths 推断跨包依赖）。`.vue` `<script>` 中对 workspace 包的裸导入现在走同一 `package-boundary` 判定（此前被静默丢弃），`crossRootEdges` 同时计入 `vue-script` 与 `ts-ast`。`references` 按名查询命中多个 `symbolId` 时输出"多个身份、计数为求和"的 note。`deps` / `impact` 的目标路径先按项目根、再按 cwd 解析，使用 cwd 时输出 `path-basis`。Vue `<script>` 依赖解析改用 `ScannedFile.absolutePath`，修复嵌套 root 下 `.vue` 导入全部 `not-found` 的缺陷。
## 24.3 性能实测摘要

`tools/perf/run.mjs`，1k / 5k / 10k 行生成项目，3 次取中位；峰值 RSS 为构建 CLI 进程采样（不含 SCIP 子进程）。完整数据见 `docs/release/0.0.0.md` 与 git 历史中的 Phase 06/07 报告。

| 场景 | 10k 行 | 目标 | 结论 |
|---|---|---|---|
| P1 冷启动全量 | 约 4.08 s | ≤ 20 s（5 万行档参照） | pass |
| P3 单文件增量 | 约 5.25 s | ≤ 2 s | **target-miss**（root 级重建） |
| P4 20 文件增量 | 约 5.29 s | ≤ 8 s | pass |
| P6 查询 p95 | 约 48 ms | ≤ 30 ms | **target-miss** |
| P7 MCP p95 | 约 91.9 ms | 无 16.2.2 目标值 | 仅记录 |
| P8 崩溃恢复 | 约 11 ms | ≤ 5 s | pass |

10k 行峰值 RSS 约 228 MB，SQLite 约 12 MB；50k / 300k / 1M 行档未验证，不外推。

**Phase 08 多 Root 并行（2026-12-10 实测）**：`tools/perf/parallel.mjs --roots 2,4,8 --repetitions 2`，生成 2/4/8 个独立 root 的全量构建；`process-fallback` 以 `executionMode: in-process` 模拟子进程不可用。三次取中位；`parentPeakRssMB` 与 `rootPeakRssMB` 分开采样。

| Roots | serial | process-parallel | process-fallback | 实际 workers（process / in-process） |
|---|---|---|---|---|
| 2 | 3201 ms | 5602 ms | 3057 ms | 1 / 1 |
| 4 | 5828 ms | 6162 ms | 3245 ms | 3 / 3 |
| 8 | 11535 ms | 7291 ms | 5164 ms | 7 / 6 |

结论：8 root 时子进程并行把墙钟从 11.5 s 降到 7.3 s；2–4 个小 root 时 worker 启动与独立 SCIP 子进程的固定开销抵消收益，子进程模式反而慢于串行/进程内模式。这是如实记录，不据此关闭默认子进程优先策略。8 root 进程内模式父进程峰值约 1.5 GB，子进程模式各 worker 峰值约 188 MB、父进程约 552 MB；进程内峰值是共享 V8 堆的进程级读数，不能当作单 root 峰值。

## 24.4 当前已知限制

1. **文件级增量未实现**：单文件改动会重建整个 root，P3 因此超 2 s；不得把 root 级重建表述为文件级增量。
2. **10k 档查询 p95 超 30 ms 目标**：查询期需要读取状态与覆盖信息，未做跨调用缓存。
3. **小规模并行收益有限**：2–4 个极小 root 时，worker 启动与每 worker 独立 SCIP 子进程的固定开销可能抵消并行收益（实测 2 root 3201 ms → 5602 ms）。默认仍优先子进程；对极小工作区可用 `--serial` 或 `--concurrency 1`。
4. **进程内降级峰值不可按 root 归属**：多个 root 共享同一 V8 堆，`manifest.memory.peakRssMB` 与 `resources.peakRssMBGlobal` 是进程级读数；该模式只做进程级保守准入，不据此触发 per-root 降级阶梯。子进程模式按 worker 自身 RSS 归属。
5. **Windows 跨进程实时 RSS 不假设可用**：使用历史峰值、worker 上报与完成后校准，不轮询任意子进程的实时 RSS；估算可能保守或滞后。
6. **大仓库未验证**：只测到 10k 行；50k / 300k / 1M 行档没有实测记录，不能外推；Phase 08 并行只测到 8 个 root 的合成项目。
7. **Vue 调用图仅覆盖 `<script>`**（0.1.3 更新）：静态调用边覆盖 TS/TSX 与 Vue `<script>` / `<script setup>`（`analysisEngine = vue-script`）；模板表达式（`@click`、`{{ foo() }}`、`v-*` 中的调用）仍不产调用边，并作为 `out-of-scope` 盲区显式声明。函数内局部声明与跨 `.vue` 命名导出在 references 侧的映射仍可能缺失；调用边只在 checker 能解析到项目内声明时输出，无法映射时按 `unresolved` 或跳过处理，不伪造。
8. **样式能力是文件级**：只做 CSS/SCSS/Less 文件依赖与字面量路径解析，不做选择器、类名消费方或完整 Sass 语义；实现使用有限扫描器，未引入 postcss-scss / postcss-less。
9. **查询期新鲜度有 stat 快路径**：path/size/mtime 未变时跳过内容哈希；若外部工具保留 size 与 mtime 改写内容，可能暂时误判 `fresh`，直到下一次 `update` / `build`。
10. **MCP 边界**：`refresh` 只增量，超过 200 文件、全局重建或持锁时拒绝并提示走 CLI；`--read-only` 只注册 7 个工具；watch 依赖平台递归监听，事件只作信号，不承诺零丢事件。
11. **`nex test` 未提供**：固定返回 E24；`status --json-schema` 自 0.1.1 起可用。
12. **发布状态**：4 个包仍为 `private: true`，没有 changesets 正式发布；`npm pack` 验证只证明可安装性，第 5 项为首次发布自洽检查，不是跨版本比较。
13. **Surface 首次基线**：仓库没有已发布旧版本时，`api-snapshot` 只能建立自洽基线，不构成跨版本兼容结论。
14. **`doctor --repair` 的保守性**：只修 `.nexus/` 派生数据；损坏的 committed DB 保留供检查，需人工删除后重建。
15. **第三方分析器复用少于设计表**：未引入 dependency-cruiser、Knip、API Extractor；依赖/调用图、Surface 与重复检测均为自研索引与规则实现（第 3 章「实现注记」）。
16. **窄快路径（实验性，默认关闭）**：`experimental.fileFastPath`（配置，默认 `false`）或内部 `NEXUS_FILE_FASTPATH=1`（探针/测试）任一开启后，单文件 `.ts` / `.tsx` 且"仅函数体内部改动、导出/签名/import/依赖不变"的 `update` 可跳过整 root SCIP，改为重放上一次 committed build 的派生 SCIP document + 只对变更文件跑单文件 SCIP；其余阶段（TS Program、映射、调用/依赖图、Surface、全量快照写入）与全量构建同源。配置开关会改变 `configHash`，切换后的第一次 `update` 仍做一次全量重建。**不含** `.vue`（脚本/模板/样式/自定义块一律回退）、`.d.ts`、`.json`、配置、样式文件，不含新增/删除/重命名与多文件变更；含 `.vue` 的 root 也整体回退。任何条件不满足即自动回退现有 root 级全量重建，日志为 `fastpath-applied` / `fastpath-fallback reason=...` / `fastpath-disabled`。10k 行档实测墙钟约 −17%，P3 ≤ 2 s 仍未达标，**不构成文件级增量**，也不得对外宣称文件级增量已实现；模板调用仍不产调用边。详见 `docs/phase-09-file-fastpath-report.md`。

## 24.5 可复核入口

| 内容 | 位置 |
|---|---|
| 变更摘要 | `CHANGELOG.md` |
| Vue `<script>` 调用图夹具与门禁 | `fixtures/F20-vue-script-calls`、`packages/core/test/vue-calls.test.ts` |
| Dogfood 发布门禁（Surface 恢复、`.vue` 依赖、跨 root 消费风险、同名计数） | `npm run gate:dogfood`；`tools/dogfood/verify.mjs` |
| 发版前修复夹具（嵌套 root / dist exports / 跨 root 同名） | `fixtures/F23-vue-script-subroot`、`fixtures/F24-dist-exports`、`fixtures/F25-same-name`；`packages/core/test/vue-calls.test.ts`、`surface.test.ts`、`regressions.test.ts` |
| 窄快路径（实验性）实施报告与夹具 | `docs/phase-09-file-fastpath-report.md`、`fixtures/F21-file-fastpath`、`fixtures/F22-vue-script-fastpath`、`packages/core/test/fastpath*.test.ts`、`tools/perf/fastpath.mjs` |
| 发布验证（12 项） | `docs/release/0.0.0.md` |
| 架构与契约 | `docs/01`–`docs/23`、`appendix-a-d.md` |
| Node API 最低版本 | `docs/runtime-api.md` |
| 测试与性能命令 | `npm test`、`npm run typecheck`、`npm run gate:incremental`、`npm run perf`、`node tools/perf/parallel.mjs --roots 2,4,8` |
| 历史阶段原文 | git 提交 `4367aa6` 及更早版本中的 `docs/phase-00/` … `docs/phase-07/` |
| 已清理的验证产物 | `phase00/`、`.nexus/debug/`、`.nexus/test-tmp/`、`docs/perf/`、`docs/phase-08-multi-root-parallel-build-report.md`、`docs/architecture-issue-report-2026-12-10.md`、`docs/release/0.1.0-preview.md`；原文与运行证据保留在 git 历史（提交 `c266fee` 及更早） |

维护规则：行为变化先更新 `CHANGELOG.md`；已知限制变化同步更新本文件；涉及架构、数据模型、公开接口或验收口径的变更仍须按 `20-prohibitions.md` 20.6 走规范评审，不能只改本文件。
