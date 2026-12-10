<!-- 性质：实施报告（方案 D 窄快路径）。过程材料，不是规范章节；不修改 v1.24 冻结正文。 -->
# Phase 09 实施报告：窄快路径（实验性，默认关闭）

- 日期：2026-12-10（Asia/Shanghai）
- 依据：原《架构问题报告：文件级增量、多 root 并行与 Vue 调用图》§3.4 方案 D（成本中等、风险中等、覆盖面有限；该报告已在 v1.26 文档清理中移除，结论保留在 `docs/24-implementation-status.md`），以及 `docs/24-implementation-status.md` §24.4 第 1 条（文件级增量未实现）。
- 结论：**部分完成并默认关闭**。第一版只覆盖 `.ts` / `.tsx` 单文件的函数体内部改动；`.vue` 与含 `.vue` 的 root 都不进入快路径，按 20.6 口径登记为"需要整 SFC 影子 SCIP"，自动回退 root 级全量重建。未实现通用文件级增量，**不得**对外宣称文件级增量已实现，也不承诺 P3 ≤ 2 s。
- 开关：配置 `experimental.fileFastPath: true`（默认 `false`）或内部 `NEXUS_FILE_FASTPATH=1`；不出现在 `--help`，只作为实验性配置字段登记。关闭时不写派生缓存、不输出任何 `fastpath-*` 日志，索引与 manifest 与 0.1.3 一致。配置切换会改变 `configHash`，第一次 `update` 仍做一次全量重建。

---

## 1. P0 调研结论（阻塞问题）

### P0.1 旧文件内容从哪里来？

**结论：现有持久化里没有。** 逐项核对：

| 来源 | 事实 | 可用性 |
|---|---|---|
| `index.db` / `files` 表 | 只存 `path` / `source_hash` / `status` / `size`，不存内容（`packages/core/src/store/schema.ts:41-53`） | 否 |
| `symbols` 表 | 存位置、`signature`（truncated 结构文本）、`structural_fingerprint` 未存 | 不足以重建 AST |
| SCIP 索引 | 每次构建临时写入 `.nexus/tmp`，构建结束删除（`index/build.ts` 的 `finally` 清理） | 否（此前未缓存） |
| `.nexus/cache/` | 规范 12.3.4 定义为"可随时删除、删除后不影响正确性、只影响速度"的派生数据；实现此前完全没有使用 | 机制上允许 |
| git | 只能覆盖已提交内容；"未提交但已构建"的旧状态会读错 | 否（不作为来源） |

因此方案 D 若不引入"旧内容存储"就无法用严格 AST 比较做判定。新增表/列会触发 20.6 与约束 3（不得改变持久化数据结构 / schemaVersion / 查询模型），**本实施没有这样做**。

采用的做法：**内容可寻址的派生快照缓存**，位于 `.nexus/cache/fastpath/<rootId>/snapshot.json`（`packages/core/src/index/fastpath-runtime.ts`）。约束：

1. 只在配置 `experimental.fileFastPath` 或 `NEXUS_FILE_FASTPATH` 打开时写入；关闭时不产生该目录（默认行为零改动的直接证据）。
2. 只缓存 `.ts` / `.tsx` 源码（不缓存 `.vue`；`.d.ts` 不作为候选），文档与源码同源。
3. 读取时必须同时满足 `rootId` / `buildId` / `filesHash` 与旧 manifest 一致，且缓存源码重新哈希后等于旧 build 记录的 `source_hash`，否则回退 `source-cache-mismatch` / `old-content-unavailable`。**不是** mtime、大小或启发式。
4. 完全可删除：缺缓存、缓存过大（> 64 MB）、写入失败都只导致 `fastpath-fallback reason=old-content-unavailable`，随后由回退的全量构建重新写入。
5. 不是权威数据：查询路径完全不读它；`docs/12-indexing.md` 12.3.4 的缓存语义成立。

对 `.vue`：旧 `<script>` 源码理论上同样可从该缓存恢复（SFC 源码即可），但即使拿到旧 script 文本也无法得到等价的旧/新影子程序与坐标映射（见 P0.4），所以 v1 不缓存 `.vue`。

### P0.2 现有增量链路是否允许"只分析一个文件"？

- `analyzeRoot` 无条件重建整个 root 的分析（扫描、TS Program、Vue 投影、SCIP、映射、调用/依赖图、Surface），`mode: 'incremental'` 只影响 manifest（`packages/core/src/index/build.ts:639-1175`）。
- `@sourcegraph/scip-typescript` 是整程序输出，没有"只重跑一个文件"的接口；但 **ProjectIndexer 只索引 tsconfig 的 `files` 列表**，因此"单文件 tsconfig + `--cwd <root>`"能把索引范围收窄到一个文件。实测（`.nexus/test-tmp` 一次性探针，非产品代码）：同一文件在"全量运行"与"单文件运行"下产出的 SCIP document **逐 occurrence 相同**（141/141，符号字符串一致）；包前缀来自最近的 `package.json`（与文件列表无关），文件描述符来自相对 `--cwd` 的路径，故符号字符串稳定。
- 结论：可以只重算变更文件的 SCIP document；其余文件复用上一次构建的 document。`commitBuild` 仍必须写全量行集（按 `build_id` 的快照模型不变），因此本方案**只省分析、不省写入**（写入占比见 §6）。

### P0.3 12.2 十项等价门禁如何验证？

复用现有设施，不另建一套：

- 实现：`packages/core/src/index/equivalence.ts`（`verifyIncrementalEquivalence`，字段 `symbols / identity / references / exports / files / surfaceHash / edges / buildFingerprint / coverage / manifest`）。
- 现有门禁位置：`packages/core/test/incremental.test.ts`（更新 vs 全量）、`packages/core/test/graph.test.ts`、`packages/core/test/vue-calls.test.ts`（12.2 增量/全量等价）、`packages/core/test/recovery.test.ts`、`packages/core/test/parallel.test.ts`、`npm run gate:incremental`。
- 本次新增：`packages/core/test/fastpath-integration.test.ts` 对"快路径命中"与"回退"两类场景都调用同一个 `verifyIncrementalEquivalence`。

### P0.4 Vue 快路径是否必须运行 SCIP 全程序？

**结论：是（对 `.vue` 与含 `.vue` 的 root），因此 v1 不纳入 Vue。** 证据：

1. `.vue` 的 references 只能由 SCIP occurrence 派生（`packages/core/src/vue/references.ts:420-546`），模板/脚本的行都由同一份影子 document 经 `generatedToSource` 回源得到（`references.ts:433-436`、`484`、`512-513`）。
2. 影子 SCIP 的符号字符串**包含每次构建的临时目录 token**：`.nexus/tmp/vue/<token>/...`（`packages/core/src/vue/shadow.ts:140-160` 决定路径；`@sourcegraph/scip-typescript` 的 `Packages` 以文件绝对路径推导包/命名空间）。实测同一 `.vue` 在不同 token 下符号字符串不同，所以**不能**跨构建复用影子 document，也无法用"单文件影子 SCIP + 旧 document"证明等价。
3. 组件 props/emits/slots 来自 checker（`vue/declarations.ts:274-407`、`589-593`）；跨 SFC 引用需要被导入 SFC 的投影与 `shadowAbsoluteByProjectPath`（`declarations.ts:526-566`），否则 `importAlias` 退化为 `.nexus/tmp/...` 路径、`aliasRedirect` 失配，边会静默降级为 external/localOrUnmapped（`references.ts:472-483`）。
4. 因此"只重算 script 区域 + 搬运模板旧行"无法保证 12.2 等价：模板 occurrences、跨 SFC 组件边、props 覆盖率都会随投影集合变化。

**结论落地**：`.vue` 变更 → `vue-scip-full-required`；含 `.vue` 的 root 中的 `.ts`/`.tsx` 变更 → `vue-root-requires-shadow-program`（同一根因：该 root 的分析包含 per-build 影子 SCIP）。两条都自动回退现有 root 全量重建。Vue 的逐条件规则（template/style/custom block/macro/script 顶层）仍实现为**纯判定器**并单测覆盖，用于给回退原因编码；但它不改变"v1 不跑 Vue 快路径"的结论。

### P0 汇总

| 问题 | 结论 |
|---|---|
| 是否可继续 | 可以（限定 `.ts`/`.tsx` 函数体内部改动） |
| 旧内容来源 | `.nexus/cache/fastpath/<rootId>/snapshot.json`（派生、可删除、哈希校验；不改 schema） |
| 可跳过阶段 | 整 root SCIP 子进程 → 仅变更文件单文件 SCIP |
| 必须保留的写入 | `commitBuild` 全量快照（files/symbols/references/deps/calls/mapping/components/vue_file_meta）+ 12.3 提交协议 |
| Vue 可行性 | 否（整 SFC 影子 SCIP 不可绕过） |
| 收益上限 | 省掉"全量 SCIP − 单文件 SCIP"，实测 10k 行档内部总耗时约 −26%、CLI 墙钟约 −17% |
| 是否触发 20.6 | 否（不改 schema / 查询模型 / 公开接口 / 验收口径 / P3 目标）；缓存目录为 12.3.4 允许的派生数据，但作为需负责人复核的灰区决策登记 |
| 下一步 | P1 判定器 → P2 快路径分析 → P3 提交/回退 → P4 12.2 等价 → P5 性能 → P6 文档 |

---

## 2. 实现范围与判定条件

### 2.1 走快路径必须全部满足

1. 一次 `update` 中变更文件恰好 1 个，且 `kind = modified`（非新增/删除/重命名）。
2. 变更文件是 `.ts` / `.tsx`（`.d.ts`、`.json`、配置、样式、夹具生成物一律不支持）。
3. 该 root **不含 `.vue`**（v1 限制，见 P0.4）。
4. 旧 build 存在且 committed：`manifest.buildId` 与 `index.db` 最新 committed 一致；`rootSetHash` / `configHash` / `tsconfigHash` 与当前一致；旧 build 无 `hashCollisions`。
5. 旧源码可从派生快照恢复，且重新哈希 = 旧 build 的 `source_hash`。
6. 新旧源码都可被 TypeScript 解析（`.tsx` 用 TSX ScriptKind）。
7. 判定器的三条硬条件（见 §2.2）全部通过。
8. 变更文件的单文件 SCIP document 通过"项目定义符号集合不变"守卫。

### 2.2 判定器（纯函数）

`packages/core/src/index/fastpath.ts` 的 `detectFileFastPath`：输入只有 `path` / `rootId` / 旧源码 / 新源码 / 旧 build 的 locator→symbolId 映射 / 旧 `sourceHash`。不读文件系统、不读数据库、不读全局状态。

三条硬条件：

1. **声明结构不变**：按文件顺序比较 `(kind, nameChain, overloadOrdinal)`、`isExported` / `exportKind` / `visibility` / `isTypeOnly`、结构签名文本（`declarationSignatureText`：函数/方法/构造/访问器取 body 之前；类/接口取 header + 成员签名；变量取 `name: type`，**不含初始化器**）、以及新计算的 `symbolId`（与 `assignIdentities` 相同规则：`importAlias` → 旧 locator 命中 → 匿名位置锚定 → 结构指纹）。
2. **import/export 声明不变**：顶层 `ImportDeclaration` / `ExportDeclaration` 的 token 文本逐个比较（`export default <expr>` / `export =` 由 token 骨架统一覆盖）。
3. **函数体之外无 token 变化**：`tokenSkeleton` 用 `node.getChildren()`（天然跳过 trivia）遍历 AST，把每个 function-like 的 body 替换为占位符后比较。骨架相同 ⇒ 签名、装饰器、顶层语句、类型声明、模块级初始化都未变；注释/空白天然忽略（AST 未变）。函数体内的任意改动（含新增局部变量、嵌套函数体）不影响骨架。

保守性：`node.getChildren()` 递归深度超过 800 直接 `unsupported-syntax` 回退；任何判定不确定都返回 `eligible:false`。

`.vue` 判定器（`detectVueEligibility`）逐条检查 `<template>` / `<style>` / 自定义块逐字节、script 块属性、宏调用（`defineProps` / `defineEmits` / `defineExpose` / `defineModel` / `defineOptions` / `defineSlots` / `withDefaults`，含类型实参）、script 顶层声明与 import/export、script token 骨架，最后返回 `vue-scip-full-required`。

> 说明：Vue 规则作用在 **SFC 源码里的 `<script>` 文本 AST** 上，而不是任务书 §5.1 提到的"shadow program AST"。原因是得到影子 AST 本身就需要 `projectVueFile` + Volar 投影（含模板 codegen 与 `generatedToSource`），而这正是 P0.4 判定为不可绕过的那一步；在"先证明能否跳过整 SFC SCIP"的阶段用它做判定会自相矛盾。Vue 一旦纳入，判定器应改为以影子 AST 为主、源码 AST 校验顶层结构。

### 2.3 Reason code 表

| reason code | 触发条件 | 作用域 |
|---|---|---|
| `not-a-single-file` | 变更文件数 ≠ 1，或 change plan 不是 incremental，或构建不是 update | 通用 |
| `file-added` / `file-deleted` / `file-renamed` | 变更类型为新增/删除/重命名 | 通用 |
| `unsupported-file-type` | 非 `.ts`/`.tsx`（`.d.ts`、`.json`、配置、样式等） | 通用 |
| `old-content-unavailable` | 无旧内容快照 | 通用 |
| `old-build-not-committed` | manifest 无 committed build，或 DB 最新 committed 与 manifest 不一致 | 通用 |
| `old-build-mismatch` | `rootSetHash` / `configHash` / `tsconfigHash` 变化，或 tsconfig 不可用（syntax-only） | 通用 |
| `source-cache-mismatch` | 快照 buildId / filesHash 不匹配，或旧源码重新哈希 ≠ 旧 `sourceHash` | 通用 |
| `identity-collisions` | 旧 build `hashCollisions > 0`（碰撞后缀依赖 root 级顺序，不可重算） | 通用 |
| `old-source-parse-error` / `new-source-parse-error` | 旧 / 新源码解析失败 | 通用 |
| `top-level-structure-changed` | 顶层声明序列（名称/kind/ordinal/数量）变化 | TS |
| `export-set-changed` | 导出声明的导出形态（导出与否、named/default、可见性、type-only）变化 | TS |
| `signature-changed` | 声明签名文本变化（参数/返回类型/成员签名/变量类型注解/装饰器/枚举成员） | TS |
| `symbol-id-changed` | 声明签名文本不变但 `symbolId` 变化（典型：匿名默认导出因行号位移） | TS |
| `import-export-changed` | 顶层 import / re-export 声明变化 | TS |
| `change-outside-function-body` | 函数体之外的 token 变化（顶层语句、模块级初始化、类成员初始化器等） | TS |
| `unsupported-syntax` | AST 嵌套过深等无法安全判定的语法 | 通用 |
| `vue-template-changed` | `<template>` 内容变化 | Vue |
| `vue-style-changed` | `<style>` 内容 / attrs 变化 | Vue |
| `vue-custom-block-changed` | 自定义块内容 / attrs 变化 | Vue |
| `vue-macro-changed` | 编译器宏调用（含类型实参）变化 | Vue |
| `vue-script-top-level-changed` | script 块数量/属性、顶层声明、import/export、函数体之外的 script token 变化 | Vue |
| `vue-shadow-ast-unavailable` | script 块无法解析（无法得到影子 AST） | Vue |
| `vue-source-map-failed` | SFC 描述符/块区间无法派生（解析出错） | Vue |
| `vue-scip-full-required` | 其余 Vue 条件都满足，但 `.vue` 必须整 SFC 影子 SCIP | Vue |
| `vue-root-requires-shadow-program` | 变更文件是 `.ts`/`.tsx`，但 root 含 `.vue` | Vue 根 |
| `scip-document-mismatch` | 缓存中缺该文件 document，或单文件 SCIP 的项目定义符号集合变化 | 运行时 |
| `scip-single-file-failed` | 单文件 SCIP 启动/执行失败、超时等 | 运行时 |
| `fastpath-error` | 判定器/运行时抛出未预期错误 | 运行时 |

---

## 3. 快路径处理流程

### 3.1 `.ts` / `.tsx`（唯一会命中的路径）

1. `buildRoot` 判定配置 `experimental.fileFastPath`（或 `NEXUS_FILE_FASTPATH`）与 `mode === 'incremental'`，构造 `FastPathRequest { rootSetHash, tsconfigHash, changePlan, mode }`；`mode !== 'incremental'` 时只打印 `fastpath-disabled reason=not-an-incremental-update` 并走原路径。
2. `analyzeRoot` 在**扫描之后、Vue 投影之前**调用 `evaluateFastPath`：校验 change plan、文件类型、root 是否含 `.vue`、旧 build 状态、派生快照、`sourceHash` 校验、再调用纯判定器。任一不满足 → 记录 `fastpath-fallback reason=<code>`，继续执行原有全量分析（**不跳过任何既有阶段**）。
3. 判定通过后，进入原 SCIP 阶段时改为：`runSingleFileScip`（`.nexus/tmp/<token>/fastpath/` 下写临时 tsconfig，`--cwd <root>`，与全量相同的 compilerOptions，路径型选项绝对化）→ 读取 document → 与缓存中该文件的旧 document 做**项目定义符号集合守卫**（忽略 `local N` / `typeLiteralN`）→ 用新 document 替换缓存 document 集合中的那一个 → 交给原有 `mapSymbolsAndReferences` / `buildGraph` / `buildSurface` / `commitBuild`。
4. 因此除"SCIP 索引从哪来"之外，**所有下游代码与全量构建完全同源**：mapping stats、references、calls、dependencies、Surface、coverage、monotonic counts 都由同一批函数从同一份（document 集合 + 当前源码的 TS Program）重新计算，不需要"搬运行"，也不存在"部分写入"。
5. commit 成功后写新的派生快照（document 集合 + 源码 + 每个文件的 hash），供下一次使用。

### 3.1.1 与任务书 §5.2 的差异（如实记录）

任务书 §5.2 描述的是"未变文件的行从旧 committed build 搬运到新 `build_id`"。本实施**没有**做逐行搬运，而是重放上一次构建的 SCIP document 并用同一套下游代码重新计算全部行：

- 逐行搬运需要为 `references`（全量）、`symbol_map`、`components` 新增 DB 读取器（现有 `store/read.ts` 只按目标/文件名读取，没有全量读取），还要自行重建 `mapping.stats`（`exact/structural/conflict/unmapped`）、`externalReferences` / `localOrUnmappedReferences` 这类跨全部 document 的计数、以及 Surface 快照；任何一处偏差都会让 12.2 的 manifest / coverage 门禁失败。
- 重放 document 后，`mapSymbolsAndReferences` / `buildGraph` / `buildSurface` / `coverageOf` 全部与全量构建同源，12.2 等价性由构造保证，而不是靠"搬运正确"来保证。
- 代价是：TS Program、声明收集、映射、调用/依赖图、Surface 仍然完整重算，**只有 SCIP 全量运行被跳过**。因此收益上限比任务书设想的"~40%"低（实测 ≈ −17% 墙钟）：SCIP 之外的下限（程序构建 + 全量写入 + Node 启动）才是 P3 的主导项。

### 3.2 `.vue` / 含 `.vue` 的 root

`.vue` 变更 → `evaluateFastPath` 直接返回 `vue-scip-full-required`；含 `.vue` 的 root 中 `.ts` 变更 → `vue-root-requires-shadow-program`。两者都不执行单文件 SCIP、不读快照，直接走原有 root 全量重建（含 Vue 投影 + 影子 SCIP + 映射）。Vue 的逐条件判定只在单测中验证，用于证明"回退原因是具体条件而不是笼统拒绝"。

---

## 4. 回退机制

- 回退 = 完全走原有 `analyzeRoot`（不做任何部分写入）。触发点：change plan 不符、文件类型不符、root 含 `.vue`、旧 build 状态不符、快照缺失/损坏/超限、判定器任一条件不满足、单文件 SCIP 失败/超时、document 守卫失败、12.2 无关的取消。
- 失败清理：单文件 SCIP 的临时目录位于 `.nexus/tmp/<tmpToken>/fastpath/`，与既有临时目录一起在成功/失败/取消路径删除（`buildRoot` 的 `catch` + `finally`）；派生快照只在 commit 之后原子写入（tmp + rename），中断不会留下半成品。
- 失败隔离：快路径任何失败不改变 root 的失败语义；真正失败（如 E20 取消）仍保留上一次 committed 索引并写 `stale`（复用既有机制）。
- 日志：仅在开关打开时输出结构化进度行：
  - `fastpath-applied file=<path> singleScipMs=<n> detail=...`
  - `fastpath-fallback reason=<code> file=<path> detail=...`
  - `fastpath-disabled reason=not-an-incremental-update mode=<full|incremental>`
  - `fastpath-cache-skipped reason=<...>`
  **不新增任何 manifest 字段**；开关关闭时这些行一条都不会出现。

---

## 5. 测试与 12.2 十项等价结果

新增测试（全部真实运行）：

| 文件 | 内容 | 结果 |
|---|---|---|
| `packages/core/test/fastpath.test.ts` | 判定器单测 44 项：TS 正例（函数体/方法体/箭头体/构造体/getter/局部变量/嵌套函数体/TSX/注释）、TS 反例（签名、返回类型、变量类型、增删导出、导入、re-export、顶层语句、模块级初始化、类型别名、接口成员、枚举成员、装饰器、匿名默认导出位移、`.d.ts`/`.json`/`.css`、旧内容缺失、hash 不匹配、旧/新解析失败）、Vue 全 reason code、change plan 与开关解析 | 44 passed |
| `packages/core/test/fastpath-cache.test.ts` | 派生快照 round-trip、篡改/损坏拒绝、`.vue` 不写入缓存、不可读文件拒绝、SCIP document 守卫、单文件 tsconfig 选项绝对化 | 8 passed |
| `packages/core/test/fastpath-integration.test.ts` | 14 项集成：默认关闭无缓存/无日志、`fastpath-disabled`、命中（函数体 + 方法体，两次连续命中）、回退（新增导出、签名变化、无快照后自愈、document 篡改、源码篡改、多文件）、取消后保留旧 committed 索引且 tmp 清空、多 root 仅变更 root 命中（另一 root `fresh`）、Vue root 与 `.vue` 拒绝、12.2 等价 | 14 passed |

12.2 十项等价（`verifyIncrementalEquivalence`，字段为零差异）：

- 快路径命中（`.ts` 函数体改动 + 方法体改动）：symbols / identity / references / exports / files / surfaceHash / edges / buildFingerprint / coverage / manifest 全部 `equal`，`pass = true`，与"同源码从零全量构建"一致。
- 快路径回退（新增导出、多文件、快照缺失、document 篡改、源码篡改、多 root）：同样通过 12.2。
- 签名变化与 `.vue` script 体变化的回退：与"关闭开关的普通增量更新"（同一身份历史的 twin）逐项一致。**注意**：这两类场景与"从零全量构建"本身不一致，原因是既有行为而非本方案（见 §7 第 1 条）。
- 快路径本身不改 `status.capabilities`（`callGraph = "static-ts+vue-script"`、`callGraphTemplate = "not-analyzed"`）、不改 `deps` note、不改模板调用盲区；集成测试断言 `manifest.vue` / `blindSpots` / `surfaceHash` / `surfaceEntries` 在命中后与命中前一致（方法体场景）。

仓库级命令（真实运行）：

| 命令 | 结果 |
|---|---|
| `npm test` | 25 files / 258 tests passed（含本次 66 项新测试） |
| `npm run lint` | 通过（0 error） |
| `npm run build` | 4 个 workspace 包构建成功 |
| `npm run typecheck` | 通过 |
| `npm run gate:incremental` | 通过（`incremental.test.ts` + `recovery.test.ts`） |

另：`npm run perf`（P1–P8，开关关闭）也真实运行，见 §6.1；环境允许 spawn，故 SCIP/CLI/集成测试均真实执行。

---

## 6. 性能记录

采集脚本：`tools/perf/fastpath.mjs`（新增）；原始 JSON 记录已随 v1.26 文档清理移除，数据保留在本节表格。
环境：Windows 10 Pro / Intel i7-10700KF (16 核) / Node 22.16.0 / 可用内存约 15 GB；每档 3 次 `update` 取中位；墙钟为 `spawnSync(CLI)` 端到端，含 Node 冷启动。

| 行数档 | 文件数 | 快路径 update 墙钟 | root 全量 update 墙钟 | 墙钟降幅 | 内部 totalMs（快/全） | SCIP（快/全） | 写入（快/全） | 命中率 |
|---|---|---|---|---|---|---|---|---|
| 1k | 10 | 2693 ms | 2806 ms | 4.0% | 1750 / 1871 | 840 / 989 | 60 / 62 | 3/3 (100%) |
| 5k | 50 | 3338 ms | 3920 ms | 14.8% | 2271 / 2810 | 870 / 1460 | 308 / 290 | 3/3 (100%) |
| 10k | 100 | 4928 ms | 5928 ms | 16.9% | 2969 / 3999 | 864 / 1883 | 676 / 650 | 3/3 (100%) |
| Vue root（F22） | 3 | 3558 ms | 3485 ms | −2.1%（噪声） | — | — | — | 0/2（0%，`vue-root-requires-shadow-program` + `vue-scip-full-required`） |

解读（如实记录）：

1. 收益全部来自"整 root SCIP → 单文件 SCIP"：10k 档 SCIP 1883 → 864 ms；单文件 SCIP 的固定成本约 0.8 s（Node 启动 + TS Program + lib.d.ts），所以 1k 档几乎没有收益（全量 SCIP 本身只有约 1 s）。
2. **写入不可省**：10k 档 `writeMs` 676 ms，占内部总耗时 22.8%、占墙钟 13.7%；`commitBuild` 仍写完整快照。这是本方案收益上限的主要来源之一。
3. **P3 ≤ 2 s 仍未达标**：10k 档墙钟 4.93 s。本方案不改变 P3 口径，也不声明 P3 达标；`tools/perf/run.mjs` 的目标值未修改。
4. Vue 场景命中率为 0（设计如此）；墙钟差异在噪声范围内，说明"拒绝 + 回退"没有引入可测开销。
5. 5k/10k 档的 analyze 阶段（含单文件 SCIP）反而略低：因为跳过了全量 SCIP 的 document 解析与索引驻留；mapping / graph / Surface 仍与全量同源。

---

### 6.1 `npm run perf`（P1–P8，开关关闭）

命令：`node tools/perf/run.mjs --loc 10000 --repetitions 3`（即 `npm run perf` 的等价调用），原始输出已随文档清理移除，数据保留在本表。开关关闭时 P1–P8 与本改动前同源（本方案默认不介入），用于确认没有把基线拖慢：

| 场景 | 本次 10k 行档 | 目标 | 结论 |
|---|---|---|---|
| P1 冷启动全量 | 5047 ms | ≤ 20 s（5 万行档参照） | pass |
| P2 热启动全量 | 5050 ms | — | 记录 |
| P3 单文件增量（root 级重建） | 6395 ms | ≤ 2 s | **target-miss（未改变）** |
| P4 20 文件增量 | 6544 ms | ≤ 8 s | pass |
| P5 多 root | 9680 ms | — | 记录 |
| P6 查询 p95 | 68.4 ms | ≤ 30 ms | **target-miss（未改变）** |
| P7 MCP p95 | 207.5 ms | 无目标值 | 记录 |
| P8 崩溃恢复 | 11 ms | ≤ 5 s | pass |

P3 仍超 2 s：本次改动不改变该口径，也不承诺达标；快路径（开启时）在 10k 行档把 P3 场景的墙钟降到 4928 ms，仍远高于 2 s。

## 7. 残余风险与覆盖面

1. **既有增量身份行为（本次发现，非本方案引入）**：就地修改导出签名（行/列不变）时，`assignIdentities` 按 locator 复用旧 `symbolId`，而"从零全量构建"会按新结构指纹生成新 `symbolId`，因此该场景下"增量 vs 全量"本来就不等价（关闭开关也能复现，见 `fastpath-integration.test.ts` 的 twin 对照）。本方案不修改身份语义（会触发 20.6），仅登记为既有缺陷；建议单独立项评审。
2. **快路径与全量构建的等价性依赖单文件 SCIP 的解析等价**：已用"项目定义符号集合不变"守卫拦截解析差异，并用 12.2 门禁在夹具上验证；但"全局环境声明来自未被 import 的 tsconfig 文件"这类项目若解析出现差异，理论上仍可能落在未被守卫覆盖的引用目标上。建议后续用真实仓库样本做对照。
3. **覆盖面有限**：只支持 `.ts` / `.tsx`；不含 `.vue`（脚本/模板/样式/自定义块均回退）；不含 `.d.ts` / `.json` / 配置 / 样式；不含新增、删除、重命名；不含多文件变更；不含含 `.vue` 的 root。命中率在 syntheic 夹具上是 100%，在真实 Vue 仓库上是 0%。
4. **派生缓存**：`.nexus/cache/fastpath/` 会占用约等于 root 源码 + SCIP document 的空间（上限 64 MB，超出即停用）；删除该目录只影响速度。它是本次唯一的"新增落盘物"，属于 12.3.4 允许的缓存语义，但仍建议负责人复核。
5. **单文件 SCIP 的固定成本**：约 0.8 s，使小项目收益接近 0；若将来要真正改善 P3，需要减少 SCIP 固定成本或改变 P3 口径，均超出本方案。
6. **模板调用仍不产调用边**：本方案不改变 `vue-script` 能力声明与 `out-of-scope` 盲区；`.vue` 不进入快路径，故不会新增模板调用边。

---

## 7.1 本次明确没有做的事

- 没有实现通用文件级增量 / baseline+overlay；没有按文件版本查询；没有改 `schemaVersion` / 表 / 列 / 查询模型。
- 没有跳过 TS Program、声明收集、映射、调用/依赖图或 Surface 的全量重算（只跳过整 root SCIP）。
- 没有把 `.vue`、`.d.ts`、`.json`、配置、样式纳入；没有处理新增/删除/重命名与多文件变更。
- 没有改 P3 口径、没有改 `tools/perf/run.mjs`、没有改 12.2 比较口径、没有改默认值。
- 没有修复 §7 第 1 条的既有身份行为（会改变 5.2 身份语义，属 20.6 范畴）。

## 8. 是否建议默认开启

**否。** 建议保持 `experimental.fileFastPath`（及内部环境变量）默认关闭，理由：

1. 收益有限（10k 行档约 −17% 墙钟，且主要来自一个固定成本很高的子进程），而正确性论证依赖"单文件 SCIP 解析等价"这一必须持续守护的前提；
2. 覆盖面窄（Vue 仓库命中率 0%）；
3. P3 目标仍未达标，开启与否不改变对外性能口径；
4. 存在第 7 节第 1 条这类既有身份行为问题，先把身份语义评审清楚更稳妥。

是否默认开启、是否扩大覆盖面（例如为 `.vue` 设计可复用的影子 SCIP 缓存）应由负责人书面裁定；本任务未改默认值。

---

## 9. 是否触发 20.6

**未触发**，但有三点需负责人知情：

1. 未改 `schemaVersion` / 表 / 列 / 查询模型；未原地修改旧 build；`pruneBuilds` 策略不变；公开 CLI 与公开 API 未变；未改 P3 口径；未改 12.2 验收口径。
2. 新增 `.nexus/cache/fastpath/` 派生缓存（可删除、查询面不读、缺失即回退）。按 12.3.4 的缓存定性这是允许的，但它确实是"新的落盘物"，已在此登记供复核。
3. 发现既有身份行为缺陷（§7 第 1 条）。修复它会改变身份语义（5.2）与增量等价口径，属于 20.6 范畴，本次**不做**，仅报告。

---

## 10. 修改文件清单

新增：

- `packages/core/src/index/fastpath.ts`（纯判定器 + reason code + change plan 门）
- `packages/core/src/index/fastpath-runtime.ts`（派生快照缓存、单文件 SCIP、document 守卫、tsconfig 绝对化）
- `packages/core/test/fastpath.test.ts`、`packages/core/test/fastpath-cache.test.ts`、`packages/core/test/fastpath-integration.test.ts`
- `fixtures/F21-file-fastpath/`、`fixtures/F22-vue-script-fastpath/`
- `tools/perf/fastpath.mjs`
- `docs/phase-09-file-fastpath-report.md`（本文件）

修改：

- `packages/core/src/index/declarations.ts`：把单文件声明收集抽为 `collectDeclarationNodesFromSourceFile` / `collectDeclarationsFromSourceFile`，导出 `declarationStructuralText` / `declarationSignatureText`；`collectDeclarations` 行为不变（同一实现，既有测试通过）。
- `packages/core/src/index/build.ts`：`analyzeRoot` 的 SCIP 阶段支持"重放派生 document + 单文件 SCIP"（仅开关打开时），新增 `FastPathRequest` / `FastPathSummary` 与进度日志、commit 后写派生快照。
- `packages/core/src/worker/client.ts`：worker 环境白名单加入 `NEXUS_FILE_FASTPATH`；配置开关随 `loadedConfig` 传入 worker，两条路径一致。
- `docs/24-implementation-status.md`：§24.4 新增一条"窄快路径（实验性，默认关闭）"。
- `CHANGELOG.md`：新增 Unreleased 条目。

未修改：`schemaVersion`；**既有**持久化表/列/查询模型；`tools/perf/run.mjs` 的 P1–P8 口径；公开 CLI 参数（配置新增实验字段除外）。v1.26 中经负责人特许修订了 `docs/05` §5.9、`docs/11`、`docs/16`、`docs/17`、`docs/19`、`docs/20` 的根路由与 init 默认值描述，与本方案无关。
