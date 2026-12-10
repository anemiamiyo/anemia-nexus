<!-- 性质：架构问题报告（docs/20-prohibitions.md 20.6）。过程材料，不是规范章节；不修改 v1.24 冻结正文。 -->
# 架构问题报告：文件级增量、多 root 并行与 Vue 调用图

- 日期：2026-12-10（Asia/Shanghai）
- 触发：`docs/24-implementation-status.md` §24.4 第 1、3、5 项；项目负责人同日询问"能否解决、是否有必要解决"。
- 结论（原始报告时点）：三项均**有条件可解**，但都不是可以在当前版本内直接打的补丁；三项分别触发 20.6 的"性能预算无法达到""需要改变持久化数据结构""关键分析能力/验收口径"条件。**本报告不实施任何一项，等待书面裁定。**
- **状态更新（2026-12-10，Phase 08 实施后）**：问题二（多 root 默认串行）**已实施并交付**——默认 `resources.concurrency: "auto"`，多 root 默认子进程优先并行，子进程不可创建时自动降级为进程内受限并发；证据见 `docs/phase-08-multi-root-parallel-build-report.md`。问题一（文件级增量）与问题三（Vue 调用图）维持原结论，未实施。§4 已追加实施结果与对照，其余章节保留原始分析并标注时点。
- **状态更新（2026-12-10，0.1.3 实施后）**：问题三按方案 B 实施——仅补 Vue `<script>` / `<script setup>` 调用边（`analysisEngine = vue-script`），模板调用不提取并新增 `out-of-scope` 盲区声明；问题一仍维持原结论。§5.5 追加实施结果与残余限制，原 §5 分析保留。
- 工作区状态（原始报告时点）：仅新增本报告；未修改代码、未修改 `docs/24-implementation-status.md`、未提交 git。
- 工作区状态（2026-12-10 更新）：问题二的代码、测试、夹具、CLI 与文档已落地并随 0.1.2 提交；问题三的代码、测试、夹具与文档已随 0.1.3 落地；问题一仍未改动。

---

## 1. 判定依据与方法

### 1.1 阅读范围

- 规范：`docs/05-data-model.md` 5.7/5.8/5.9/5.10/5.11/5.12、`docs/08-relations.md` 8.1/8.2/8.3/8.4、`docs/12-indexing.md` 12.1/12.2/12.3/12.4/12.6、`docs/16-nfr-and-errors.md` 16.2、`docs/19-delivery-phases.md`、`docs/20-prohibitions.md` 20.6、`docs/24-implementation-status.md`。
- 历史裁定：git 提交 `4367aa6` 中的 `docs/phase-06/03-implementation-report.md`（Phase 06 实施报告）。
- 代码：`packages/core/src/index/build.ts`、`packages/core/src/scheduler.ts`、`packages/core/src/store/commit.ts`、`packages/core/src/store/schema.ts`、`packages/core/src/graph/calls.ts`、`packages/core/src/graph/builder.ts`、`packages/core/src/vue/references.ts`、`packages/core/src/status.ts`、`packages/core/src/query/service.ts`、`packages/core/src/audit/impact.ts`。
- 性能证据：`docs/24-implementation-status.md` §24.3 与 Phase 06 报告的 P1–P8 表；**本报告没有重新跑性能**，原因见 §6.2。
- Phase 08 实施报告（问题二的结果证据）：`docs/phase-08-multi-root-parallel-build-report.md`（2026-12-10）。
- 注：本节的代码行号是原始报告时点（Phase 08 之前）的快照；问题二相关行号已被实现改动，结论以 §4.0/§4.5 与 Phase 08 报告为准。

### 1.2 20.6 的触发条件

`docs/20-prohibitions.md` 20.6 规定，出现下列任一情况不得自行做重大架构决定：现有技术路线无法满足核心需求、现有数据模型无法保证一致性、关键分析能力无法可靠实现、性能预算无法达到、不同章节约束无法同时满足、**需要改变公开接口或持久化数据结构**、需要删除或降级核心能力。

本报告把三项逐条对照该清单；只要有一项落入，就应提交报告而不是直接编码。结论是三项都至少落入一项。

### 1.3 判定口径

- "能解决"指在现有规范与数据模型内可验证地实现，并且不降低 12.2 的"增量=全量"十项等价门禁。
- "有必要"指不解决会违反已冻结的验收条件，或会造成对外承诺错误；仅仅"更快"或"更完整"不算必要。
- 既有性能数据来自另一台 Windows x64 / Node 22.16.0 的测量，只能作为量级证据，不外推到 50k/300k/1M 行档。

---

## 2. 结论摘要

| # | 问题 | 能否解决 | 是否有必要现在解决 | 20.6 触发点 | 建议 |
|---|---|---|---|---|---|
| 1 | 文件级增量未实现 | **有条件可解**，但不是局部优化；需要重设计分析链路与提交/查询模型 | **不必要**（正确性不受影响；P3 是已登记的 `target-miss`） | 性能预算、持久化结构、12.2 验收口径 | 暂缓；若要解决，先做独立设计评审 + 原型 + 等价性证明，不承诺 P3 |
| 2 | 多 root 默认串行 | ~~**可以解决**~~ → **已实现（0.1.2）**：默认 `concurrency: "auto"`，子进程优先并行 + 自动降级 | **已批准并完成**（原判断：可选，优先级中） | 进程/架构模型、内存预算与取消传播（已按批准方案落地） | **已完成**；证据见 `docs/phase-08-multi-root-parallel-build-report.md`，残余限制见 §4.5 |
| 3 | Vue 调用图未实现 | **部分可解**：`<script>` 调用可做；模板调用高风险，不建议做。**已按方案 B 实施（0.1.3）**：仅 `<script>` 调用；模板调用保持不承诺并补盲区 | **已批准并完成（原判断：不必要现在做）** | 关键分析能力、数据/验收口径、8.2 盲区 | **已完成**：`vue-script` 调用边 + `out-of-scope` 盲区；证据见 §5.5 |

**推荐（原始报告时点）**：0.1.1 不实施三项中的任何一项。若必须有下一步，按"多 root 子进程 → Vue `<script>` 调用 → 文件级增量设计评审"的顺序分别立项，不合并为一次发布；文件级增量不得在未完成 12.2 等价性证明前进入产品代码。

**实际走向（2026-12-10 更新）**：问题二经负责人批准，按 §4.3 方案 C 独立立项并已完成，进入 0.1.2；问题三按方案 B（仅 `<script>`）已完成，进入 0.1.3；问题一仍未立项。若继续，下一项按"文件级增量设计评审"考虑，仍不合并为一次发布；文件级增量的 12.2 等价性证明要求不变。

---

## 3. 问题一：文件级增量未实现

### 3.1 现状

当前 `update` 的增量单位是 **root**，不是文件：

- `buildWorkspace` 先对每个 root 做内容 Hash 变更分类，得到 `fresh` / `incremental` / `full`；`fresh` 的 root 直接跳过。
- 只要 root 不是 `fresh`，`buildRoot` 就调用 `analyzeRoot`，后者**无条件重建该 root 的完整分析**：扫描、TS Program、Vue 投影、SCIP、映射、调用/依赖图、Surface。`mode: 'incremental'` 只写进 manifest 与结果，不改变分析范围。
- 写入阶段是**按 build 的全量快照**：`symbols` / `references` / `calls` / `dependencies` / `files` 等表都以 `build_id` 为主键或前缀，`commitBuild` 写入本次 build 的完整行集，`pruneBuilds` 只保留最近 K 次 committed。查询读最近一次 committed build。
- 代码位置：`packages/core/src/index/build.ts:557`（`analyzeRoot`）、`:1057`（调用）、`:1092`（`commitBuild`）、`:1610`（root 循环）、`:1686`（mode 只影响 manifest）；`packages/core/src/store/schema.ts:21` 起（各表 `build_id`）；`packages/core/src/store/commit.ts:200`（保留策略）。
- 文档已明确登记：`docs/24-implementation-status.md` §24.2 第 4 条"root 级保守重建，不做文件级 AST 复用"；§24.4 第 1 条；Phase 06 报告"明确不做文件级局部 AST 复用"。

### 3.2 既有性能证据

`docs/24-implementation-status.md` §24.3 与 Phase 06 报告（10k 行、3 次中位）：

| 场景 | 实测 | 目标 | 结论 |
|---|---|---|---|
| P1 冷启动全量 | 约 4.08 s | ≤ 20 s（5 万行档参照） | pass |
| P3 单文件增量 | 约 5.25 s | ≤ 2 s | **target-miss** |
| P3 在 1k 行档 | 约 2.48 s | ≤ 2 s | **也超目标** |

P3 是 CLI 墙钟，包含 Node 启动、配置加载、扫描、SCIP 子进程与写入；见 `tools/perf/run.mjs:37`（`spawnSync` 调 CLI）与 `:182`（P3 追加一行后跑 `update`）。

**关键含义**：即使把单文件增量做到"只分析一个文件"，1k 行档的下限已经是约 2.4 s（P1 2.43 s / P3 2.48 s），仍高于 2 s。要满足 5 万行档 ≤2 s，必须显著降低 SCIP 子进程与 Node 冷启动的固定开销，或者改变 P3 的测量口径/目标；**仅做"文件级 AST 复用"不足以达标**。这是判断"不是局部优化"的直接证据。

### 3.3 为什么不能直接打补丁

1. **SCIP 是整程序输出**：`@sourcegraph/scip-typescript` 的 `index.scip` 以整个 TS Program 为单位生成；没有"只重跑一个文件"的接口。保留旧 document 再拼接，无法保证变更文件的跨文件引用、未变更文件指向变更符号的反向边仍然正确。
2. **12.1 要求反向边失效**：文件内容变化不仅要失效该文件出边，还要失效"指向它的反向边"。当前 `computeInvalidatedClosure` 会把闭包写进 manifest 的 `invalidatedFiles` 作为证据（`packages/core/src/index/invalidation.ts:528`），但**不用于缩小重建范围**；真正的重建仍然是整个 root。
3. **12.2 的十项等价门禁**：符号集合、身份、引用五元组、导出边、文件状态、Surface、依赖/调用边、构建指纹、覆盖率、manifest 必须与同源全量构建相同。任何文件级捷径都必须逐项证明；Phase 06 报告已写明"若需要文件级复用，必须另立设计评审与等价性证明"。
4. **存储是 build 快照**：要做真正的文件级复用，要么把未变文件的行"搬运"到新 `build_id`（仍然是 O(N) 写入，只是省分析），要么把查询模型改成按文件版本/增量版本读取（持久化结构与查询语义变更）。后者明确落入 20.6。
5. **符号身份与映射**：`symbolId` 由 rootId + kind + nameChain + structuralFingerprint 生成；文件级复用必须保证未变文件的 `symbolId`、`symbol_map`、`Surface` 引用不被错误重写；一旦签名/导出变化，下游失效范围可能跨文件。
6. **Vue 投影**：`.vue` 文件的影子 TS 与坐标转译是 per-file 的，但 SFC 之间的引用、模板边、组件符号仍依赖全局映射；不能简单按文件缓存。

### 3.4 可选方案

| 方案 | 内容 | 成本 | 风险 | 能否满足 P3 |
|---|---|---|---|---|
| A. 保持 root 级，明确接受 P3 target-miss | 不改代码；在 24.4/发布说明中继续登记；不宣称文件级增量 | 0 | 0 | 否 |
| B. 文件级增量重设计 | 用 ts-morph/tsserver 做 per-file 分析；SCIP 只用于全量；未变文件行搬运或按文件版本查询；新增反向闭包与 12.2 门禁 | 高（约 20–40 人日量级，需原型） | 高：漏边、身份漂移、等价性失败 | 不确定；仍受启动/写入下限约束 |
| C. 优化全量重建 | 复用 TS Program/SCIP 缓存、减少重复扫描与写入、缩短启动 | 中 | 中 | 可能改善 P1/P3，但 50k ≤2s 仍不确定 |
| D. 窄快路径 | 只对"函数体内部改动、签名/导出/依赖不变"的单文件变更走快速路径，其余回退 root 重建 | 中 | 中：需要严格判定"不影响跨文件语义"；覆盖面有限 | 部分场景可，但不构成通用文件级增量 |

方案 B 与 D 都需要先回答：快速路径的判定条件是什么、失败时如何回退、如何证明与全量等价。方案 A 是当前唯一无需架构评审的选项。

### 3.5 必要性判断

- **不影响正确性**：root 级重建是保守但正确的；12.2 门禁已通过，查询结果不因"文件级未实现"而错误。
- **P3 是已登记的目标未达**，不是隐藏缺陷；`docs/16` §16.2.2 明确目标是"待校准，不作为已证明能力"。0.1.x 可以在登记限制的前提下交付。
- 只有当下列任一条件成立时才有必要：P3 ≤2 s 被列为发布阻断项；产品要承诺 5 万行以上规模；或客户明确要求文件级增量。否则投入高成本去换取一个仍不确定的性能数字，不划算。

**建议**：暂缓。若批准，先做"设计评审 + 原型 + 12.2 等价性证明"，不直接改产品路径；在证明完成前继续按 root 级口径对外表述。

---

## 4. 问题二：多 root 默认串行（已由 Phase 08 解决）

> **状态：已实施（2026-12-10）。** 本节 §4.1–§4.4 是原始报告时点的分析与选项，保留作为决策依据；§4.0 与 §4.5 记录实际结果。

### 4.0 实施结果摘要

- 采用 §4.3 的**方案 C**：默认 `resources.concurrency: "auto"`，多 root 默认子进程并行；`--serial`、`--concurrency 1`、`concurrency: 1`、单 root 仍串行。
- §4.2 的七项要求全部落地：per-root Worker 入口与版本化 IPC（父子双向 Zod 校验）、父进程 Ready Queue 调度、结果按 discovery 顺序聚合、进度转发、取消/超时/崩溃处理、5.10 内存准入与 5.10.4 降级、失败隔离与旧索引保留。
- 子进程不可创建（`EPERM` / `EACCES` / `ENOENT`）、IPC 初始化失败、中途 spawn 失败时自动降级为同进程受限并发池；已派发/已提交 root 不重跑。
- 三模式（`serial` / `process-parallel` / `process-fallback`）通过 12.2 十项等价门禁，差异字段为空。
- 5.8.2 的"独立子进程、独立 SQLite、独立锁文件"在默认路径成立；受限环境的进程内降级已登记为 v1.25 执行边界，未引入第二套协调器。
- 残余限制见 §4.5；原始报告的风险判断（内存、取消、确定性）已被实现与测试覆盖，但没有被"宣称全部解决"。

### 4.1 现状（原始报告时点，已被 Phase 08 取代）

- 调度器**计算**了并发位：`computeResourceBudget` 按 `min(配置并发, 内存预算/单任务峰值, CPU-1, root 数)` 得出 `concurrency`；`GlobalResourceCoordinator.concurrency` 也返回该值（降级到第 4 级时强制为 1）。见 `packages/core/src/scheduler.ts:147`、`:300`。
- 但 `buildWorkspace` 的 root 循环是**串行 for**：每个 root 依次 `await withRootLock(... buildRoot(...))`；没有 `Promise.all`，也没有 `child_process`/worker。`coordinator.concurrency` 只出现在 `resourceSummary()` 的输出里，没有参与调度。见 `packages/core/src/index/build.ts:1610`、`:1676`；`packages/core/src/scheduler.ts:377`（summary）。
- 配置默认 `concurrency: 1`（`packages/core/src/config/schema.ts:37`），所以即使实现并行，默认也不会并行；`--serial` 只是把上限压回 1。
- 规范 5.8.2 写的是"每个 root 独立子进程、独立 SQLite 连接、独立锁文件，并发由 5.10 的全局调度器统一分配"（`docs/05-data-model.md:320`）。当前实现是**同进程串行**，与"独立子进程"不一致；`docs/24` §24.4 第 3 条把它登记为"调度器计算并发位但不启动并行子进程"。
- Phase 06 报告把"真并行多 root 子进程编排"列为 **不做**，留待后续。

> 以上是 Phase 08 之前的代码事实。当前实现已改为：`buildWorkspace` 先判定执行模式（`serial` / `process-parallel` / `process-fallback`），按依赖 Ready Queue 与内存准入派发，每个 root 由独立 Worker 子进程或进程内受限并发池执行 `executeRootBuildTask`；`coordinator.concurrency` 已参与实际派发，默认配置为 `"auto"`。见 `docs/phase-08-multi-root-parallel-build-report.md` §B。

### 4.2 可解性（原始评估）

可以在不改公开命令的前提下实现，但需要补一层"父进程调度 + 每 root 子进程 worker"：

1. **worker 入口**：给 CLI 增加内部（不文档化、不出现在 `--help` 主列表）的 per-root 构建入口，或在 core 暴露可被 `fork` 的 worker 脚本。子进程重新加载配置，按 rootId 构建，独占该 root 的 `withRootLock`、SQLite 连接与 `.nexus/tmp/<token>`。
2. **父进程调度**：父进程先完成 discovery、rootSetHash、change plan（refresh guard 必须在任何写入前判定），再按依赖拓扑顺序把 ready 的 root 交给有空闲并发位的 worker；被依赖 root 先完成。
3. **结果汇总**：子进程以 JSON 返回 `RootBuildResult`（已是可序列化结构）；父进程按 discovery 顺序汇总，保持 `byRoot` 分组与确定性排序。
4. **进度**：CLI 的 `onProgress` 目前是进程内回调；子进程通过 IPC 发 `root-start/scan/vue/scip/write/root-done`，父进程转发给现有 reporter。
5. **取消**：父进程 `AbortSignal` 触发时向所有子进程发送终止信号；子进程清理 tmp、释放锁；父进程汇总 `E20`，不写 workspace。
6. **内存预算**：当前 `memorySampler` 只采样本进程 RSS。并行后需要子进程上报峰值，父进程按 5.10.3 的全局预算做准入；实时 RSS 的跨进程读取在 Windows 上没有稳定 API，建议用"上次构建峰值 + 本 root 配额"做准入，子进程结束后回报实测峰值，超 85% 触发降级。这比当前串行实现更复杂，必须写测试。
7. **失败隔离**：某 root 失败不终止其他 root；父进程记 `failedRoots`，子进程保留上一次 committed 索引并写 `stale`。

**实施对照（2026-12-10）**：

| 原要求 | 实施结果 | 证据 |
|---|---|---|
| 1. worker 入口 | `packages/core/src/worker/entry.ts`，构建为 `dist/worker.js` 内部入口；不在公开命令或 `exports` 中 | Phase 08 §B.3、§C |
| 2. 父进程调度 | 依赖图 + Ready Queue + 状态机；完成结果按 discovery 顺序聚合 | §B.5 |
| 3. 结果汇总 | 子进程 JSON `RootBuildResult`；父进程统一写 `workspace.json`，`byRoot` 确定性排序 | §B.1、§B.5 |
| 4. 进度 | `root-progress` 转发既有 `onProgress`；spawn 失败不产生幽灵 `root-start` | §B.3 |
| 5. 取消 | `AbortSignal` → 广播 `cancel`，15s 后 `SIGKILL`；运行中 root 以 E20 收敛并清理锁 | §B.6、§E.2 |
| 6. 内存预算 | 历史峰值 + worker 每 250ms 上报 + 完成后校准；Windows 不依赖跨进程实时 RSS，采用保守准入 | §B.4、§H |
| 7. 失败隔离 | 失败 root 保留上次 committed 索引、写 `stale`；不重试已开始 root | §B.6、§E.2 |

### 4.3 可选方案

| 方案 | 内容 | 成本 | 风险 | 说明 |
|---|---|---|---|---|
| A. 保持串行，修订 5.8.2 措辞 | 把"独立子进程"改为"进程内串行/可配置子进程" | 低 | 规范变更，需评审 | 不推荐：等于降级原设计 |
| B. 子进程编排，默认仍为 1 | 实现能力；默认不改变行为；用户显式设 `resources.concurrency > 1` 才并行 | 中（约 8–15 人日量级） | 中 | 最保守；但 P5 默认仍串行 |
| C. 子进程编排 + 默认自动 | 默认值改为按 5.10.3 公式计算（受内存/CPU 约束），不再固定 1 | 中 | 中高：默认行为变化、内存峰值、CI 稳定性 | **已采用并实施**（0.1.2）；默认值与降级策略已批准 |
| D. 进程内 `Promise.all` | 不建子进程，直接并发 `buildRoot` | 低 | 高：TS Program/SCIP 峰值叠加，违反 5.10 内存预算与"独立子进程" | 不推荐 |

方案 B 是"先补能力、不动默认"的折中；方案 C 才能让 P5 默认受益，但必须同时决定默认并发值、内存上限与降级策略。方案 A 需要改规范，不建议在没有评审的情况下做。

**实际选择（2026-12-10）**：采用方案 C 并同时落地自动降级（避免"默认并行"在禁止 spawn 的 CI 上直接失败），没有选 D 的裸 `Promise.all`，也没有改 5.8.2 的"独立子进程"要求。方案 A 未采用。

### 4.4 必要性判断

- **不影响正确性**：串行多 root 构建的结果与并行应一致；当前失败隔离、锁、恢复均已实现。
- **P5 没有 16.2.2 的硬数值**，只有"全部 root 同时构建（受 5.10 调度）"的场景定义；因此不是发布阻断项。
- **有规范一致性价值**：5.8.2 明确写"独立子进程"，原始实现是偏差。如果项目要宣称"按 5.8.2 实现"，这一项应优先于文件级增量。（已解决：默认路径现为独立子进程。）
- **有实际价值**：多 root monorepo 的墙钟时间；原始默认 1 意味着用户必须改配置才受益，收益不是自动的。（已解决：默认 `"auto"`。）

**建议**：如果 0.1.1 之后要动三项中的一项，优先做这一项，并先做"默认值"决策：方案 B（默认 1）只补能力，方案 C（默认自动）才影响 P5。无论哪种，都需要新增子进程/取消/内存预算测试，并在 CI 允许 spawn 的环境跑。

**结果（2026-12-10 更新）**：已按方案 C 实施，`resources.concurrency` 默认 `"auto"`。5.8.2 的"独立子进程"偏差在默认路径消除；受限环境的进程内降级作为 v1.25 执行边界登记，不改变默认要求。P5 仍无 16.2.2 的硬数值，Phase 08 只记录 2/4/8 个合成 root 的真实数据，**不宣称 P5 达标**，也不外推到 50k+ 行或真实 monorepo。

### 4.5 实施后的残余限制（2026-12-10）

以下限制均已在 `docs/24-implementation-status.md` §24.4 与 Phase 08 §H 登记：

1. **小规模收益有限**：2–4 个极小 root 时，worker 启动与每 worker 独立 SCIP 子进程的固定开销可能抵消并行收益（实测 2 root 3201 ms → 5602 ms）；默认仍优先子进程，可用 `--serial` / `--concurrency 1` 退出。
2. **进程内降级峰值不可按 root 归属**：多个 root 共享同一 V8 堆，峰值是进程级读数；该模式只做进程级保守准入。
3. **Windows 跨进程实时 RSS 不假设可用**：准入依赖历史峰值、worker 上报与完成后校准，估算可能保守或滞后。
4. **规模未验证**：只测到 2/4/8 个合成 root；50k+ 行与真实大型 monorepo 的并行性能未验证。
5. **超时只验证缩短阈值路径**：默认 30 分钟超时没有真实等待，测试用 100ms 阈值覆盖 timeout → cancel → 5s grace → kill。
6. **Worker 崩溃恢复依赖既有 12.3.3**：父进程只做失败标记、死锁清理与旧索引保留，没有新增跨进程事务协调。

---

## 5. 问题三：Vue 调用图未实现

### 5.1 现状

- 调用边提取只走 TS/TSX AST：`extractCalls` 的输入是 `ts.Program`/`TypeChecker`，只遍历 `isInside(rootAbs, sourceFile.fileName)` 的源文件；Vue 影子文件在 `.nexus/tmp` 下，不在 root 内，因此不会被遍历。见 `packages/core/src/graph/calls.ts:178`、`:193`。
- `buildGraph` 传入的是 `semanticProgram`（TS/TSX），不是 Vue 的 `shadowProgram`；`shadowProgram` 在 `analyzeRoot` 内部创建，`collectVueSymbols` 之后即丢弃/清理。见 `packages/core/src/graph/builder.ts:114`、`packages/core/src/index/build.ts:679`、`:714`。
- 能力声明已明确：`status.capabilities.callGraph = 'static-ts'`；`deps` 输出带 note "call edges are static TS/TSX calls; Vue script calls are not claimed"；`docs/24` §24.4 第 5 条也登记了。见 `packages/core/src/status.ts:28`、`packages/core/src/query/service.ts:1023`。
- Vue 的 **references** 已经覆盖 `<script>` 与模板表达式：`mapVueSymbolsAndReferences` 会把影子文档的 SCIP occurrence 翻译回 `.vue` 坐标，非定义 occurrence 都成为 reference。因此 `impact` 通过 references 仍可能看到 Vue 调用点；缺的是 **CallRelation**（`deps --type call`、caller/callee 专门查询、call 计数）。见 `packages/core/src/vue/references.ts:420`、`packages/core/src/audit/impact.ts:531`、`:659`。
- 当前盲区清单没有"Vue 调用未分析"这一条：`buildBlindSpots` 覆盖 dynamic-import / unresolved-dependency / unresolved-call / style / multi-root / coverage，但没有 Vue call 的专门条目。见 `packages/core/src/graph/blindspots.ts:51`。这与 8.2 "框架约定"类盲区应显式列出的要求存在披露缺口。

### 5.2 可解性

分两层：

**A. `<script>` / `<script setup>` 调用（可做）**

- 把 `shadowProgram`（或等价的 shadow AST + checker）传给 `buildGraph`/`extractCalls` 的新路径。
- 遍历 shadow 文件中的 `CallExpression`/`NewExpression`，用 `generatedToSource` 把生成位置翻回 `.vue` 源坐标。
- 被调用方：先走 `checker.getSymbolAtLocation`；若目标声明在 shadow 文件内，用 `VueDeclaration.generatedAnchor` 找到对应 `symbolId`；若目标是 TS/导入符号，用现有 `scipSymbolToSymbolId` / `tsScipSymbolToSymbolId` 映射。
- 输出 `analysisEngine = 'vue-script'`、`relationClass`/`confidence` 按 8.1.2 判定；无法解析的调用记 `unresolved` 或跳过，不伪造。
- 现有 `VueProjection` 已有 `generatedToSource`、`isInsideTemplate`、`templateRangeAt` 等能力（`packages/core/src/vue/project.ts`），references 映射已证明坐标转译可行；因此这是"接线 + 映射"工作，不是重新发明投影。

**B. 模板表达式调用（高风险，不建议做）**

- 模板编译成 render 函数后，调用表达式里混有 `_ctx.xxx`、`_createVNode`、`_toDisplayString` 等编译器生成的调用；事件处理器 `@click="save"` 通常编译成属性引用而非 `CallExpression`，`@click="save()"` 才可能形成调用。
- 把生成调用映射回模板表达式在技术上可行，但容易把编译器内部调用或 `_ctx` 间接调用误记为项目调用边，违反 8.1 "宁可少给，也不能错给"与 20.2 第 12 条（不得把 heuristic/dynamic 当确定性）。
- 若要做，只能标 `heuristic` 或 `dynamic-unresolved`，并且必须在盲区清单中声明；这会降低调用图的确定性比例，收益有限。

### 5.3 可选方案

| 方案 | 内容 | 成本 | 风险 | 评价 |
|---|---|---|---|---|
| A. 只补盲区/声明 | 在 `blindSpots` 增加"Vue calls not analyzed"条目，或增强 status 文案；不改调用边 | 低（约 0.5–1 人日） | 低 | 最诚实、最保守；不增加能力 |
| B. 仅 `<script>` 调用 | 新 `vue-script` 调用路径；模板调用仍不承诺，补盲区 | 中（约 6–10 人日量级） | 中：映射/去重/导入别名 | 推荐作为"要做"的最小范围 |
| C. 模板 + script 全做 | 把模板调用也纳入 | 高 | 高：伪边、确定性下降 | 不建议；与"宁可少给"冲突 |

方案 A 也可以作为 B 的前置：先让用户看见边界，再决定是否投资 B。方案 C 只有在有独立 Oracle（vue-tsc/tsserver）对照与 0 漏报证据时才值得考虑，当前不具备。

### 5.4 必要性判断

- **不影响 impact 的引用路径**：Vue 调用点作为 reference 已存在；缺的是 call 专用查询与 call 计数。对"改函数找调用方"的场景，`references` 仍能给出调用点；`deps --type call` 会少。
- **调用图是 Phase 04 的核心交付之一**（`docs/19` 第 04 行），但 Phase 02 的验收 V1–V4/V6 并未要求 Vue 调用边；当前 `callGraph = static-ts` 是已声明的能力边界。因此不是"未声明就缺失"，而是"已声明但不够完整"。
- **真正的披露缺口**是盲区清单没有 Vue call 条目；这可以在不改调用图的情况下修复，成本低、风险低。
- 若产品目标包含 Vue monorepo 的调用方分析，B 有价值；否则优先级低于多 root 并行（后者已于 0.1.2 完成），可作为下一候选。

**建议**：若只做一件事，先做方案 A（盲区声明）；若要做能力，做方案 B（仅 `<script>`），模板调用继续不承诺。不要在 0.1.2 做方案 C。

### 5.5 实施状态（2026-12-10，0.1.3 方案 B）

- **范围**：只提取 Vue `<script>` / `<script setup>` 内的 `CallExpression` / `NewExpression`；模板表达式、事件绑定、组件标签与 `v-*` 指令一律不产调用边。
- **接线**：`analyzeRoot` 在 shadow program 存活期间调用 `collectVueScriptCalls`，把已映射回 `.vue` 源坐标的候选交给 `buildGraph` → `extractCalls`；shadow 目录按原逻辑在 `finally` 中清理，不延长内存驻留。`analysisEngine = vue-script`。
- **坐标与符号**：`generatedToSource` 回源后由 `isInsideTemplate` 拦截模板候选；callee 先 `checker.getSymbolAtLocation`，shadow 内声明经投影映射为 `.vue` 锚点，TS/导入声明走 `IdentityAssignment` 锚点，跨 `.vue` 命名导出经另一投影映射；无法映射时按既有 `unresolved` 机制处理或跳过。
- **披露**：`blindSpots` 新增 `code / out-of-scope`「Vue template calls not analyzed」；`status.capabilities.callGraph = "static-ts+vue-script"`、`callGraphTemplate = "not-analyzed"`；`deps` note 明确模板调用未分析。
- **验证**：新增 `fixtures/F20-vue-script-calls` 与 `packages/core/test/vue-calls.test.ts`（7 个场景 + references/calls 分离 + 构建确定性 + 12.2 增量/全量等价）；现有 calls/deps/integration 测试无回归。
- **残余限制**：函数内局部声明不会进入身份索引，故其调用不出边；跨 `.vue` 命名导出的调用边可由 checker 解析，但 references 侧映射仍可能缺失（Vue SCIP 映射限制）；这些均不伪造，已在 `docs/24` §24.4 第 7 条登记。

---

## 6. 为什么原始报告时点停止，而不是先做一个

### 6.1 三项都触发 20.6

- 文件级增量：性能预算 + 持久化结构 + 12.2 验收口径；Phase 06 报告明确要求"另立设计评审与等价性证明"。
- 多 root 并行：进程/架构模型 + 5.8.2 的"独立子进程"要求 + 5.10 的内存/取消/降级约束；默认并发值是产品行为决策。**（已按 §4 批准并实施，本条仅保留 20.6 触发点的登记意义。）**
- Vue 调用图：关键分析能力 + 数据/验收口径 + 8.2 盲区；模板调用涉及"certain 0 漏报"的承诺边界。

按 20.6，发现这些情况时"不得自行做出重大架构决定"，必须提交报告并等待书面确认；"在等待期间不得继续推进相关实现"。因此本报告不写代码，也不先做"看起来简单"的那一项。

### 6.2 当前环境无法完成应有的验证

本次会话的 DSH 沙箱为 `workspace-write`，Node 子进程被拒绝：

```text
Error: spawnSync D:\nodejs\node.exe EPERM
```

这会影响所有需要 `child_process` 的验证：SCIP 子进程、CLI 端到端、`npm test` 的集成用例、P3/P5 性能采集。若在未验证的情况下实现文件级增量或多 root 并行，就无法执行 12.2 的十项等价门禁与 5.10 的取消/内存测试，违反 20.2 第 22 条"禁止在没有真实运行的情况下声称构建、测试或性能验证成功"。任何后续实施都应在允许 spawn 的环境（或经批准的 `danger-full-access`）中重新建立基线。

> **后续（2026-12-10，Phase 08）**：问题二已在允许创建子进程的环境中实施并验证：真实 4 个不同 worker PID、三模式 12.2 等价、`npm test` 22 files / 196 tests、`npm run lint`、`npm run build` 均通过。本节的"无法验证"只描述原始报告时点，不适用于问题二的实施结果。

### 6.3 不做"半项"的理由

先实现多 root 并行、或先做 Vue `<script>` 调用，虽然可以独立成立，但会改变 `status` 能力、manifest 计数、测试快照与文档口径；在负责人尚未决定"是否要这三项、优先级如何"之前做其中一项，会把后续决策绑死。尤其是：

- 多 root 并行若默认仍为 1，用户看不到收益；若改默认，属于行为变更，需要单独评审。**（后续：负责人批准了方案 C 与默认 `auto`，该项作为独立立项实施，未波及其余两项。）**
- Vue `<script>` 调用一旦写入 `calls` 表，`graph.calls`、`coverage.calls`、`staticCallEdgeCount`、impact 的 caller 遍历都会变化；需要新的夹具与快照。
- 文件级增量一旦改提交/查询模型，`schemaVersion` 与迁移策略都要动；这是最不应该"顺手做"的一项。

---

## 7. 执行计划（原为草案；问题二已完成）

以下计划用于负责人裁定优先级，三项分别立项，**不合并为一次发布**。问题二已按 §7.1 执行完毕；§7.2 与 §7.3 仍是未执行的草案。

### 7.1 多 root 子进程（建议优先）**— 已完成（2026-12-10）**

| 阶段 | 产出 | 门禁 | 状态 |
|---|---|---|---|
| M1 设计 | per-root worker 协议、锁归属、IPC 进度、取消、内存准入、结果排序 | 评审通过；明确默认并发值（1 / auto） | **完成**：默认 `auto`（方案 C） |
| M2 实现 | worker 入口 + 父调度器；默认 1 不改变行为 | F18 扩展：并行成功、失败隔离、取消、锁冲突、旧索引保留 | **完成**：`parallel.test.ts` 15 项 |
| M3 默认值与性能 | 若批准 auto，改默认并测 P5；记录峰值 RSS | P5 记录；内存不超 5.10 预算；确定性输出 | **完成**：2/4/8 root 实测，见 Phase 08 §F |
| M4 文档 | `docs/24`、CHANGELOG、status 能力文案 | 不把"并行"写成"已默认开启"（除非确实改默认） | **完成**：确实改默认为 auto，文档按实际写 |

### 7.2 Vue `<script>` 调用（建议第二）

| 阶段 | 产出 | 门禁 |
|---|---|---|
| V1 映射验证 | 用 fixture 验证 shadow 调用点 → `.vue` 坐标 → `symbolId` | 与 references 去重；不产生伪边 |
| V2 实现 | `vue-script` call edges；模板调用仍不承诺 | 单测：script setup、import、composable、unresolved；impact/deps 快照 |
| V3 盲区 | 增加"Vue template calls not analyzed"盲区条目 | 8.2 三字段齐全；`status` 不误报完整 |
| V4 文档 | 24.4 第 5 条更新、CHANGELOG | 明确"仅 script，不含模板" |

### 7.3 文件级增量（建议最后，且先设计）

| 阶段 | 产出 | 门禁 |
|---|---|---|
| I1 设计评审 | 失效闭包、快速路径判定、未变行搬运 vs 按文件版本、回退条件 | 20.6 书面批准；明确不改 P3 口径 |
| I2 原型 | 单文件 body-only 改动的快速路径（flag 控制） | 12.2 十项等价；失败自动回退 root 重建 |
| I3 性能 | 1k/5k/10k 实测；与全量对比 | 不达标就登记，不调整口径 |
| I4 决策 | 是否产品化；是否改 schema/查询模型 | 若改持久化结构，再次按 20.6 报批 |

---

## 8. 需要负责人裁定的事项

1. **P3 ≤2 s 是否是 0.1.x 的发布阻断项？** 若是，文件级增量不是充分条件（见 §3.2），还需要同时决定是否移除 SCIP/冷启动；若否，建议接受 `target-miss` 并在发布说明中保留。
2. **多 root 默认并发是否改变？** 保持 1（只补能力）还是改为 auto（默认受益，但行为/内存变化）。这决定方案 B 还是 C。**（已裁定并实施：改为 `"auto"`，即方案 C，见 §4.0/§4.5。）**
3. **Vue 调用图的范围**：只补盲区、只做 `<script>`、还是模板也做？建议前两者之一，模板不做。
4. **是否批准任何一项进入实施？** 若批准，请指定优先级与版本；建议 0.1.1 不夹带这三项。**（后续：问题二已批准并完成，进入 0.1.2；问题三按方案 B 完成，进入 0.1.3；问题一仍未批准。）**
5. **验证环境**：是否允许后续在 `danger-full-access` 下运行 SCIP/CLI/测试，以完成 12.2 与 5.10 的验证。

---

## 9. 证据索引

| 证据 | 位置 |
|---|---|
| 已知限制原文 | `docs/24-implementation-status.md` §24.3、§24.4 第 1/3/5 条 |
| 实现裁定：root 级重建 | `docs/24-implementation-status.md` §24.2 第 4 条 |
| 增量失效表 | `docs/12-indexing.md` §12.1 |
| 增量=全量十项门禁 | `docs/12-indexing.md` §12.2 |
| 提交协议/并发 | `docs/12-indexing.md` §12.3 |
| 多 root 独立子进程 | `docs/05-data-model.md` §5.8.2（约第 320 行） |
| 全局资源协调器 | `docs/05-data-model.md` §5.10 |
| 调用关系与盲区 | `docs/08-relations.md` §8.1、§8.2 |
| P3 目标 | `docs/16-nfr-and-errors.md` §16.2.2 |
| Phase 06 的"不做"与"另立评审" | git `4367aa6:docs/phase-06/03-implementation-report.md` 第 1、5 节 |
| 20.6 架构问题报告要求 | `docs/20-prohibitions.md` §20.6 |
| 当前分析始终全量 | `packages/core/src/index/build.ts:557`、`:1057`、`:1092`（原始报告时点行号） |
| root 循环串行 | `packages/core/src/index/build.ts:1610`、`:1676`（原始报告时点；现已改为 Ready Queue 调度） |
| 并发位计算但未调度 | `packages/core/src/scheduler.ts:147`、`:300`、`:377`（原始报告时点；现已参与派发） |
| 默认并发 1 | `packages/core/src/config/schema.ts:37`（原始报告时点；现默认 `"auto"`） |
| build 快照表 | `packages/core/src/store/schema.ts:21` 起；`commit.ts:200` |
| 调用只走 TS/TSX | `packages/core/src/graph/calls.ts:178`、`:193` |
| graph 用 semanticProgram | `packages/core/src/graph/builder.ts:114` |
| shadowProgram 未传给 graph | `packages/core/src/index/build.ts:679`、`:714` |
| Vue references 已映射 | `packages/core/src/vue/references.ts:420` |
| impact 使用 calls | `packages/core/src/audit/impact.ts:531`、`:659` |
| 能力声明 | `packages/core/src/status.ts:28`、`:34` |
| deps 的 Vue call note | `packages/core/src/query/service.ts:1023` |
| 盲区清单无 Vue call 条目 | `packages/core/src/graph/blindspots.ts:51` |
| P3 测量方式 | `tools/perf/run.mjs:37`、`:182` |
| 多 Root 并行实施结果（问题二） | `docs/phase-08-multi-root-parallel-build-report.md` §B/§E/§F/§G/§H |
| 并行调度与准入实现 | `packages/core/src/index/build.ts`、`packages/core/src/scheduler.ts`、`packages/core/src/worker/` |
| 默认并发 `"auto"` | `packages/core/src/config/schema.ts`；`docs/05-data-model.md` §5.8.2 / §5.10.3 |
| 子进程被沙箱拒绝（原始报告时点） | 本会话 `node -e "execFileSync(process.execPath,['-v'])"` → `EPERM`；Phase 08 在允许 spawn 的环境完成验证 |

---

## 10. 本报告没有做的事

以下为**原始报告时点**的声明：

- 没有修改 `packages/` 下任何源码。
- 没有修改 `docs/24-implementation-status.md`、`docs/16`、`docs/05` 或任何规范正文。
- 没有创建 git commit、没有推送。
- 没有运行 `npm test` / `npm run perf`：当前沙箱禁止 Node 子进程，运行结果不可信；本报告只引用既有 Phase 06 数据，并明确标注。
- 没有替负责人选择"是否要做"；只给出可解性、必要性、选项、成本与风险。

**后续（2026-12-10，Phase 08 / 0.1.3）**：问题二经批准后独立实施，其代码、测试、夹具与文档随 0.1.2 提交；问题三按方案 B（仅 `<script>`）实施，代码、测试、夹具与文档随 0.1.3 提交。本报告的原始分析只追加了时点标注与实施对照，没有回改 §3（文件级增量）的结论；§5 追加 §5.5 实施状态，原分析保留。问题一仍等待书面裁定。

**问题一仍等待负责人书面裁定后再进入实施；问题三已按方案 B 交付，模板调用明确不在范围内。**
