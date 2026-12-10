# Agent B 审计发现 — Graph / Dependency / Vue

- 审计基线: `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（工作区另有 A/C/D 的新增审计测试文件与 `docs/release-audit/`，生产代码未改动）
- 审计范围: `packages/core/src/graph/*.ts`（architecture, blindspots, builder, calls, cross-root, dependencies, style, vue-imports）、`packages/core/src/vue/*.ts`（declarations, dump, project, references, shadow, template-fallback），以及 `graph.test.ts` / `vue.test.ts` / `vue-calls.test.ts` / `vue-fallback.test.ts` 与 F05/F13/F14/F20 夹具。
- 取证测试: 修复前证据归档于 `docs/release-audit/evidence/tests/audit-agentB.test.ts`（已移出 vitest glob，保存缺陷期行为）；修复后回归契约见 `packages/core/test/audit-fixes-b.test.ts`。
- 标注: 无「运行复现」标记的条目为**静态分析发现**（由代码路径推导，已在「复核」给出推导链）；有运行证据的条目给出实际输出。

## 汇总

| 级别 | 数量 | 编号 |
|---|---|---|
| P0 | 0 | — |
| P1 | 2 | ANX-B01、ANX-B02 |
| P2 | 5 | ANX-B03、ANX-B04、ANX-B05、ANX-B06、ANX-B07 |
| P3 | 5 | ANX-B08、ANX-B09、ANX-B10、ANX-B11、ANX-B12（B13 为 Info） |
| Info | 1 | ANX-B13 |

结论：Graph/Vue 两条链路的**确定性排序、坐标转译、`__VLS_` 常规过滤、四类模板边、样式文件级边界**总体是按规范实现的，但存在两类系统性问题：
1) 依赖图把**外部 npm 库**当成项目依赖/跨包边（B01），在任何导入第三方库的真实项目中都会出现，并污染 `crossRootEdges` 与 multi-root 盲区；
2) 模板 fallback 把**按名字匹配**的关系标为 `certain`（B02），与 `references.ts` 自身的 heuristic 判定及 docs/08 8.1.1 直接矛盾。


## Round 2 修复记录（2026-12-11，修复负责人 Agent B）

| 发现 | 状态 | 修复内容 | 回归测试 |
|---|---|---|---|
| ANX-B01 | Fixed | `graph/dependencies.ts`：`ts.resolveModuleName` 解析为 `isExternalLibraryImport === true` 且 specifier 包名不是已选 workspace 包（`crossRoot.hasPackage(packageName) !== true`）时直接跳过——不产依赖边、不计 `unresolved`/`dynamicImports`；单 root（无 crossRoot）同样跳过；workspace 包（含 hoisted `node_modules` 符号链接）与未声明依赖的 workspace 包仍走原 `package-boundary` 判定（certain / unresolved + reason） | `audit-fixes-b.test.ts` B01：单 root、monorepo hoisted、F14 正例；`graph.test.ts` F14 |
| ANX-B02 | Fixed | `vue/template-fallback.ts`：所有按名匹配的 fallback 边（含 required prop、`props.x`/`$props.x`、同文件声明）一律 `heuristic`，与 docs/08 §8.1.1 及 `references.ts:459-471` 对齐；v-for / slot 别名遮蔽 required prop 不再产 `certain`。`test/vue-fallback.test.ts` golden 同步修正语义（不是降低断言标准：原先把同名匹配断言为 certain 本身违反规范） | `audit-fixes-b.test.ts` B02 + `vue-fallback.test.ts`；F05 golden 无变化（`vue.test.ts`、`vue-calls.test.ts`） |
| ANX-B05 | Fixed | `graph/style.ts`：解析 `.vue` 的 `<script>` / `<script setup>` 块，其中 `import "./x.css"` 产 `style-import` 边（`analysisEngine = script-side`），支持 `nex deps <style-file> --reverse` 找到 SFC 消费方 | `audit-fixes-b.test.ts` B05（正向 + 反向） |
| ANX-B06 | Fixed | `graph/dependencies.ts`：`resolveVueSpecifier` 增加 (a) `baseUrl` 直解析（排在 `paths` 之后，保持 TS 优先级），(b) `paths` 无 `baseUrl` 时相对 tsconfig 目录（新增可选 `rootDirectory`，由两个调用方传 `rootAbs`）；`.vue` specifier 解析失败（含 `.vue` `<script>` 侧、裸 alias）登记 `not-found`，不再静默丢弃（docs/08 §8.4） | `audit-fixes-b.test.ts` B06（baseUrl 单 root；嵌套 root `paths` 无 baseUrl；缺失 `.vue` 记 not-found） |

验证（Round 2）：`npx vitest run packages/core/test/audit-fixes-b.test.ts packages/core/test/graph.test.ts packages/core/test/vue.test.ts packages/core/test/vue-calls.test.ts packages/core/test/vue-fallback.test.ts` → 5 files / 26 tests passed；`npm run typecheck` 退出 0；`npx eslint`（改动文件）0 error。生产改动仅 `graph/dependencies.ts`、`graph/style.ts`、`vue/template-fallback.ts`（`graph/cross-root.ts` 未改：修复点位于调用方，保留 `CrossRootResolver` 对「已选 root 的声明依赖」语义）。

遗留：ANX-B07（`.nexus/tmp` 启动清理）仍 Open，fix-plan 批次 2 与 ANX-C09 择一；ANX-B03/B04/B08/B12 按 fix-plan 不修复（功能补齐/架构评审）。`audit-agentH-*.test.ts` 中仍有断言 B01/B02 旧缺陷行为的用例，修复后需由 H/Lead 移出 vitest glob 或改为断言修复后行为，否则全量 `npm test` 会红。

---

## P1

### ANX-B01 外部 npm 依赖被记成项目依赖边 / 跨包边，并污染 crossRootEdges 与 multi-root 盲区
- Severity: P1
- Module / File:
  - `packages/core/src/graph/dependencies.ts:203-250`（`ts.resolveModuleName` 之后，先判断 `isInside(rootAbs, resolvedFile)`）
  - `packages/core/src/graph/dependencies.ts:271-326`（`crossRoot.resolve` 在“外部库/项目外”判定之前）
  - `packages/core/src/graph/dependencies.ts:347`（注释明确“Bare external packages are out of the project graph; no edge, no noise”）
  - `packages/core/src/graph/cross-root.ts:169-181`（`targetRoot` 不存在但 `caller.dependencies` 声明了该包 → `failure('root-not-indexed')`）
  - `packages/core/src/graph/cross-root.ts:42-50`（`declaredDependencies` 收集的是**全部** dependencies/devDependencies/peerDependencies，包括外部库）
  - `packages/core/src/index/build.ts:1035-1056`（`CrossRootResolver` 总是用完整声明依赖构造）
  - `packages/core/src/graph/blindspots.ts:168-208`（`isCrossRoot && relationClass !== 'certain'` 直接进 multi-root 盲区）
  - `packages/core/src/graph/builder.ts:182-184`（`unresolvedDependencies` / `crossRootEdges` 计数）
- 问题描述: 外部 npm 包（`react`/`vue`/`lodash` 等）不是项目内文件，不应产 Dependency 边（代码注释也如此声明）。实际按 `node_modules` 位置产生两种错误边：
  1. **单包仓库**（`node_modules` 在 root 内）：命中 `resolvedFile !== null` 且不在 `scannedPaths` 的分支，记为 `depType: import`、`relationClass: dynamic-unresolved`、`unresolvedReason: target-not-covered`、`evidence.missReason: ignored`。含义变成“目标文件被 ignore 规则排除”，这是错误的原因码。
  2. **monorepo 提升依赖**（`node_modules` 在 root 之外，如 `packages/app` + 根 `node_modules`）：`ts.resolveModuleName` 解析到 root 外 → `crossRoot.resolve('left-pad')` 因包名出现在 `dependencies` 中而返回 `failure('root-not-indexed')` → 记录为 `depType: cross-package`、`isCrossRoot: true`、`analysisEngine: package-boundary`、`unresolvedReason: package-boundary:root-not-indexed`，且 `evidence.constraints = ['declared-dependency','exports-resolved']`。它同时出现在 `deps` 的 `crossRootEdges` 段（该段文案称“来自已声明的 package 依赖”），并进入 multi-root 盲区（`missReason: package-boundary:root-not-indexed`，`manualCheckHint` 建议“确认目标 root 已建索引后重建”）。
- 触发条件: 任意被 `package.json` 声明、并被源码 import 的外部 npm 包（绝大多数真实项目）。单包仓库触发形态 1；monorepo 提升依赖触发形态 2。
- 实际行为（运行复现，见取证测试 ANX-B01a/B01b）:
  - 单包：`[{depType:'import', relationClass:'dynamic-unresolved', unresolvedReason:'target-not-covered', missReason:'ignored', isCrossRoot:false}]`。
  - monorepo：`[{depType:'cross-package', relationClass:'dynamic-unresolved', unresolvedReason:'package-boundary:root-not-indexed', isCrossRoot:true, evidence:{constraints:['declared-dependency','exports-resolved'],…}}]`，且 `deps.data.crossRootEdges.length === 1`（`specifier: 'left-pad'`）。
- 预期行为: 外部库导入属于项目依赖图之外，不产边、不计数（或至少明确标 `external`）；绝不进入 `crossRootEdges` 与 multi-root 盲区；`package-boundary` 的 `constraints` 不能对未解析 exports 的外部库声称 `exports-resolved`。
- 影响: `nex deps <file>` 对任意导入第三方库的文件输出误导性行；`stats.unresolvedDependencies` 与 `unresolved-dependency`/`multi-root` 盲区随导入数量膨胀；`crossRootEdges`（docs/05 §5.9 承诺“只列已声明的 package 依赖”）出现假边；按 `root-not-indexed` 的人工核查建议会引导用户去“重建 root”，而目标根本不是 workspace root。不会把关系升级为 certain（未破坏“不确定不得伪装确定”），但核心依赖图在正常场景系统性出错。
- 复现/证据:
  - `npx vitest run packages/core/test/audit-agentB.test.ts -t "ANX-B01"`（两个用例 + `CrossRootResolver` 推导用例）。
  - 推导链：`loadWorkspaceRootInfo` 收集全部声明依赖（cross-root.ts:42-50, 238-251）→ `CrossRootResolver.resolve` 对“已声明但非 root”的包返回 `root-not-indexed`（cross-root.ts:172-177）→ `extractDependencies` 在 external/outside 判定前先消费 crossRoot（dependencies.ts:271, 301-326）→ 外部库必然落入 cross-package 分支。单包形态则是 `isInside(rootAbs, node_modules/...)` 为真但不在 `scannedPaths`，先命中 226-268。
- 根因: 依赖分类顺序/判据错误。`CrossRootResolver` 无法区分“外部 npm 包”与“工作区内未建索引的包”，而调用方又在 `isExternalLibraryImport`/`node_modules` 判定之前调用它；`scannedPaths` 分支同样缺少 node_modules/外部库排除。
- 修复建议: 在 `extractDependencies`/`extractVueScriptDependencies` 解析后先判定 `resolved?.isExternalLibraryImport === true` 或路径位于任一 `node_modules`，直接 `continue`（不产边）；`CrossRootResolver` 只应接收“工作区包名集合”（roots 的 packageName）而不是调用方完整 `dependencies`，或在 `resolve` 入口用 `hasPackage()` 预检：`!hasPackage(packageName)` 时：若声明了且不是 workspace 包 → 返回 `null`（外部库），只有“已声明且是 workspace 包但未选中”才 `root-not-indexed`。补回归夹具：单包 + 外部依赖、monorepo 提升依赖、未声明外部依赖。
- 状态: Fixed（Round 2；见文末「Round 2 修复记录」）
- 复核: H 独立构造单包/monorepo 两形态验证；G 检查 `crossRootEdges`/blindSpots 输出契约。与 A16（外部引用在 references 侧被静默丢弃）同源但不同链路，修复时统一 external 判定。

### ANX-B02 模板 fallback 把按名匹配的模板引用标为 certain（且忽略模板局部作用域与导入别名重定向）
- Severity: P1
- Module / File:
  - `packages/core/src/vue/template-fallback.ts:130-141`（`resolveBare`：命中 prop 且 `required` → `certain`；命中同文件声明 → `certain`，仅按 `findValueDeclaration(name)` 名字匹配）
  - `packages/core/src/vue/template-fallback.ts:51-69, 90-110`（名字→声明、类型名→成员；无模板作用域模型：v-for 别名、slot props、事件参数、$event 等均不参与）
  - `packages/core/src/vue/template-fallback.ts:195-215`（仅按表达式文本是否含 `.` 或已知 prop 名决定是否解析）
  - `packages/core/src/vue/references.ts:459-471`（对照：同类“名字命中 prop”在 SCIP 路径中被明确标注为 heuristic，并注释引用 docs/08 §8.1）
  - `packages/core/src/vue/references.ts:548-593`（fallback 边原样入 references，`confidence: typed` 当 `relationClass: certain`）
  - `packages/core/test/vue-fallback.test.ts:109-129`（测试把该行为固化为 certain）
- 问题描述: fallback 是“SCIP occurrence 缺失/不可回指时的最后手段”。它只凭同文件同名声明/必填 prop 名生成边，却把结果记为 `relationClass: certain`（`confidence: typed`）。docs/08 §8.1.1 明确规定“同名匹配”属于 `heuristic`；`references.ts:459-470` 自己也对同类证据标注 `usedPropFallback → heuristic`。因此同一证据类别在两条链路得到不同 `relationClass`，违反 docs/08 §8.3.1（同一关系在不同命令中必须一致）与审计章程“heuristic/dynamic 不得伪装 certain”。
  另外，fallback 没有模板词法作用域概念，以下合法模板形态会被错误绑定：
  - `v-for="title in titles"` 中 `{{ title }}`（v-for 别名遮蔽同名 prop/脚本变量）；
  - `<template #row="{ item }">` slot 参数遮蔽；
  - 事件内联参数/`$event`；
  - 被导入符号的别名（fallback 直接使用 import 绑定声明的 symbolId，未经过 `aliasRedirect`，与 docs/08 §8.4.2/8.4.4 的“导入绑定不是独立语义目标/应归并到规范符号”不一致）。
- 触发条件: 某模板位置没有可回指的 SCIP occurrence（fallback 的设计前提，docs/24 §24.4 第 7 条也承认映射可能缺失），且表达式含 `.` 或包含某个 prop 名；随后按名字命中声明/必填 prop。
- 实际行为（运行复现，取证测试 ANX-B02）: 脚本无 `title` 声明、模板 `v-for="title in titles"`、`{{ title }}`，fallback 输出
  `[{ target: 'sym-prop-title', relationClass: 'certain' }]`，而该位置的 `title` 是 v-for 别名（prop 被遮蔽），属于错误引用且被标为 certain。
- 预期行为: 由名字/结构推断的恢复边必须标 `heuristic`（或直接不产边）；只有在 checker/SCIP 能证明绑定时才可 certain。docs/08 §8.1.1、§8.3.1；charter §3“不确定性”。
- 影响: 模板引用全集与 `certain` 计数可能包含错误目标（错误符号、错误文件/位置），`references <symbol>` 会给出不存在的消费方，`impact` 也会沿错误边传播；因为被标为 certain，用户无法按置信度过滤。触发依赖 SCIP 缺失，属“正常支持的降级路径”，但正是该路径的承诺被破坏。
- 复现/证据: `npx vitest run packages/core/test/audit-agentB.test.ts -t "ANX-B02"`；`packages/core/test/vue-fallback.test.ts:51-130` 直接断言 `title`（必填 prop）与 `formatter`（脚本 const）为 `certain`，与该文件注释“last resort”及 references.ts 的 heuristic 判定冲突。
- 根因: fallback 以“同名即同一绑定”为前提，却没有模板作用域、导入别名重定向与不确定性标注；`emit()` 的 `relationClass` 由调用方自行选择，未复用 references.ts 的 `usedPropFallback` 规则。
- 修复建议: ① `resolveBare` 对“必填 prop”“同文件声明”一律输出 `heuristic`，与 `references.ts:459-470` 对齐；② 对裸标识符套用 `aliasRedirect` 后再写边；③ 建立最小模板作用域模型（至少识别 v-for/`v-slot`/slot-scope/内联箭头参数，出现在作用域链内的名字不解析为组件声明），或在无法建模时对该类位置不产边；④ 更新 `vue-fallback.test.ts` 的 golden 期望（该测试固化了缺陷）。
- 状态: Fixed（Round 2；见文末「Round 2 修复记录」）
- 复核: A 或 H 独立复核：构造 v-for/插槽遮蔽与必填 prop 的 SFC，确认 `references` 中不得出现 certain 的错误绑定；并跑 F05 确认修复后模板边集合不退化。

---

## P2

### ANX-B03 盲区清单未覆盖 docs/08 §8.2 强制要求的多类动态关系
- Severity: P2
- Module / File:
  - `packages/core/src/graph/blindspots.ts:53-268`（实际只产出：`dynamic-import`、`unresolved-dependency`、`unresolved-call`、`out-of-scope`(Vue 模板调用)、`style-unresolved`、`multi-root`、`coverage`）
  - `packages/core/src/audit/impact.ts:334-380`（targeted blindspots 仅 `target-not-covered`/`unresolved-consumer`/`test-relations-missing`）
  - `packages/core/src/graph/calls.ts:171-186`（只有 `eval`/`Function`/动态 callee 才产生 unresolved；`provide`/`inject`/`app.component`/`bus.on` 等解析到外部符号后被 `calls.ts:399-402` 当 external 直接跳过，既不产边也不计 unresolved）
- 问题描述: docs/08 §8.2“盲区清单（强制输出）…至少覆盖”要求代码侧包含：动态 import、运行时注册、字符串键查找、依赖注入、事件总线、模板字符串拼接路径、框架约定（自动导入/约定式路由）、反射与 eval；多根侧包含“未声明依赖的跨包引用、越界的 packages 路径别名、未建立索引的 root”。实现只覆盖其中少数：`provide/inject`、事件总线、字符串 key、装饰器/DI、运行时注册、自动导入/约定式路由、模板字符串路径均无对应盲区条目；`missReason` 枚举中的 `runtime-registration`/`string-key`/`di-container`/`event-bus`/`framework-convention` 在 `packages/core/src` 中**从未被产出**（grep 仅 docs 命中）。Vue 项目（主目标）大量使用 provide/inject 与全局组件注册，但 `blindSpots` 不会提示这些关系未被分析。
- 触发条件: 任意使用上述模式的构建；查询 `deps`/`impact`/`status` 的盲区清单。
- 实际行为: 盲区清单缺失相应条目（无 affectedFiles/manualCheckHint），用户会认为这些关系已被覆盖或不存在。
- 预期行为: 按 docs/08 §8.2 至少输出 8 类 code 侧 + 3 类多根侧盲区；`provide/inject` 等即使不建模，也必须以 `dynamic-unresolved`/`framework-convention` 等 reason 登记并计入 coverage。
- 影响: “可验证的完整性/负证据”被削弱；impact 的 `certain-with-blind-spots` 能力声明（`status.ts:32`）与实际盲区覆盖不符；属契约层实质性误导。
- 复现/证据（静态分析）: `blindspots.ts` 全文仅 5 个 code 侧 `missReason`；`grep -rn "event-bus|runtime-registration|di-container|string-key|framework-convention" packages/core/src` 仅命中 `calls.ts` 的 `reflection` 与 `style.ts` 的 `dynamic-path`。
- 根因: 盲区注册表是硬编码的少量条目，没有按 docs/08 §8.2 枚举建模；分析器对“解析到外部符号的调用”统一静默跳过，丢失了“该关系可能属于 DI/事件总线”的证据。
- 修复建议: 按 §8.2 建立 reason 注册表与产出点：`provide/inject`/事件总线/运行时注册可由 import 源（`vue`、常见事件库）与调用形态识别为 `dynamic-unresolved` 并登记；模板字符串动态路径、自动导入/约定式路由在扫描阶段按框架约定登记 `framework-convention`；补 `blindspots.test.ts` 断言每类 reason 至少一条。与 ANX-B01 的外部依赖判定一起改，避免把外部调用既静默跳过又不登记。
- 状态: Deferred（fix-plan §不修复：盲区 reason 注册表属功能补齐）
- 复核: D 检查输出契约字段；A/H 构造 Vue provide/inject + 事件总线夹具确认盲区出现。

### ANX-B04 Vue Props/Emits/Slots 在运行时对象语法与 Options API 下静默为空，且无降级记录
- Severity: P2
- Module / File:
  - `packages/core/src/vue/declarations.ts:274-313`（`collectProps` 仅当 `call.typeArgument !== null`，否则返回 `[]`）
  - `packages/core/src/vue/declarations.ts:315-321, 372-378`（emits/slots 同样要求类型实参）
  - `packages/core/src/vue/declarations.ts:575-710, 887`（`visitTopLevel` 只处理 import/变量/函数/类/接口/类型/枚举/namespace；`export default defineComponent({...})` 这类 Options API 完全没有分支）
  - `packages/core/src/vue/declarations.ts:891-952`（component draft 的 props/emits/slots 为空也照常写入，`source` 仅记 `'syntax'`/`'none'`）
  - `packages/core/src/index/build.ts:569-617`（汇总 `propsCoverage`，无任何 unresolved/降级条目）
  - `packages/core/src/surface/builder.ts:411-433`（`total === 0` 时仅把 stability 置 `experimental`）
- 问题描述: 只有 `defineProps<T>()`/`defineEmits<T>()`/`defineSlots<T>()` 的类型实参（含 `withDefaults` 包裹）会被解析。Vue 3 合法的运行时声明 `defineProps({ msg: { type: String, required: true } })`、`defineEmits(['done'])` 产出空 props/emits，且 `propsCoverage = {resolved:0,total:0}` 会被当作“已完整覆盖 0 个 prop”；Options API `export default { props: {...}, emits: [...] }` 同样完全没有采集路径。docs/01 Ⅰ.3 承诺 Vue 3 “SFC 语义、Props、Emits、Slots”，docs/04 §4.1.3 要求 `propsCoverage` 的 unresolved 逐条列出并附人工核查命令——当前既不解析也不登记 unresolved/降级。
- 触发条件: `<script setup>` 使用对象式 `defineProps/defineEmits`（常见），或 Options API SFC（常见）。
- 实际行为（运行复现，取证测试 ANX-B04）: 对对象式声明构建后组件元数据为 `props: []`、`emits: []`、`slots: []`、`source: 'syntax'`、`propsCoverage: {resolved:0,total:0,unresolved:[]}`；无 `degraded` 条目。
- 预期行为: 至少登记为 unresolved/degraded（reason 如 `runtime-props-syntax` / `options-api`），使 `propsCoverage` 不可被读成“完整”；或实现运行时对象语法与 Options API 的静态提取。
- 影响: API Surface 的组件 props/emits 与 breaking/additive 差分对这类组件完全失效（Surface 只看到 `experimental`，无法给出变更）；`nex symbol` 展示 `props=0`；MCP/上下文给 Agent 的组件契约为空。文档对外承诺超过可证明能力。
- 复现/证据: `npx vitest run packages/core/test/audit-agentB.test.ts -t "ANX-B04"`；`declarations.ts:281`、`:321`、`:378` 的 `typeArgument === null → []`；`declarations.ts:575-887` 无 `ts.isExportAssignment` 分支。
- 根因: Props/Emits/Slots 采集绑定到宏的**类型实参**，而非组件类型/值；声明收集器只按“顶层语句白名单”遍历，没有 Options API 的组件对象模型。
- 修复建议: ① 对 `defineProps` 无类型实参时标记 `source: 'runtime'` 并在 `propsCoverage.unresolved` 或 manifest `degraded` 中登记；② 对 Options API 从 `__VLS_` 生成的组件类型或 `export default` 对象读取 `props/emits`，无法解析时逐条登记；③ 补 F05 之外的运行时语法/Options API 夹具与 golden。
- 状态: Deferred（fix-plan §不修复：Props 语法解析属功能补齐）
- 复核: D（Surface 影响）+ A（Vue 管线）联合复核；确认修复后 F05 golden 不变。

### ANX-B05 `.vue` `<script>` 内的 CSS import 不产 style-import 边，样式反向依赖漏 Vue 消费者
- Severity: P2
- Module / File:
  - `packages/core/src/graph/dependencies.ts:492-494`（Vue script 依赖提取明确跳过样式后缀，注释称“left to the style chain”）
  - `packages/core/src/graph/style.ts:358-395`（script-side 样式边只遍历 `program.getSourceFiles()`，而 `.vue` 不在 TS program 中）
  - `packages/core/src/graph/style.ts:397-438`（只处理 Vue `<style src>`）
  - `packages/core/src/graph/builder.ts:78-108`（两条链路串行，互不覆盖该形态）
- 问题描述: SFC `<script setup> import './global.css'` 既不被依赖图（跳过 style 后缀）处理，也不被样式链（只扫 TS program）处理，导致该 CSS 文件**没有任何消费方边**；`nex deps <css> --reverse` 与 `nex impact <css>` 漏掉 Vue SFC。docs/04 §4.2 将“TS/JS `import "./x.css"`”列为 v1 必做的文件级依赖形态，并承诺反向查询“谁引用了该样式文件”。
- 触发条件: 任意 Vue SFC 在 `<script>`/`<script setup>` 中静态 import CSS/SCSS/Less。
- 实际行为（运行复现，取证测试 ANX-B05）: 构建含 `src/App.vue`（`import './global.css'`）与 `src/global.css` 的项目后，`queryDependencies(App.vue, type=style)` 返回 `[]`；`queryDependencies(global.css, type=style, reverse)` 也返回 `[]`。
- 预期行为: 产出一条 `depType: 'style-import'`、`analysisEngine` 为 `script-side`（或 `vue-script`）的 certain 文件级边，并出现在 CSS 的反向消费者中。
- 影响: 样式文件级反向依赖/影响面在 Vue 项目中不完整（docs/04 §4.2 “v1 必做”），且无盲区提示；删除/重命名该 CSS 时 impact 不会列出 Vue 消费者。
- 复现/证据: `npx vitest run packages/core/test/audit-agentB.test.ts -t "ANX-B05"`；F13 夹具只覆盖 `main.ts` 侧 `import './styles/theme.css'` 与 `<style src>`，没有 Vue script 侧用例（测试盲区）。
- 根因: 样式链路以“TS program”为脚本侧输入，未复用 `extractVueScriptDependencies` 已解析的 import 列表；而依赖图又主动跳过样式 specifier。
- 修复建议: 在 `extractVueScriptDependencies` 中把样式 specifier 交给 `resolveTarget`（style.ts 导出可复用的解析函数），或在 style.ts 增加 Vue script 扫描；补 F13/F05 用例与反向查询断言。
- 状态: Fixed（Round 2；见文末「Round 2 修复记录」）
- 复核: A 复核（同一 SFC/样式解析基准），G 检查 deps/impact 契约。

### ANX-B06 `.vue` 裸导入经 baseUrl 解析（无 paths）时被静默丢弃，违反 docs/08 §8.4
- Severity: P2
- Module / File:
  - `packages/core/src/graph/dependencies.ts:133-171`（`resolveVueSpecifier` 只尝试相对/绝对路径与 `compilerOptions.paths`；**不使用 `baseUrl`**）
  - `packages/core/src/graph/dependencies.ts:301-347`（`resolved === null` 且非相对路径 → 落到末尾“Bare external packages … no edge”直接丢弃）
  - `packages/core/src/graph/dependencies.ts:554-585`（Vue script 侧同样 `!isRelative → continue`，静默丢弃）
  - `packages/core/src/graph/vue-imports.ts:66-76`（`.vue` 的 import 绑定解析失败直接 `continue`，不登记）
  - `packages/core/src/graph/dependencies.ts:148-149`（`paths` 无 `baseUrl` 时以 `projectRoot` 为基准，而不是 tsconfig 所在目录；嵌套 root 下 `@/*` 类别名会解析到错误目录）
- 问题描述: `ts.resolveModuleName` 不认识 `.vue`，只能由 `resolveVueSpecifier` 兜底；该函数遗漏 `baseUrl` 裸解析与“`paths` 无 `baseUrl` 时相对 tsconfig 目录”的语义（TS 5.x 合法配置）。因此 `import Child from 'src/Child.vue'`（`baseUrl: "."`）或嵌套 root 下无 `baseUrl` 的 paths 别名 `.vue` 导入会返回 null，随后被“裸包 = 外部库”分支静默丢弃：不产依赖边、不产组件 import 引用、不登记 unresolved。docs/08 §8.4 明确“解析失败仍记 `dynamic-unresolved(not-found)`，不静默丢弃”。
- 触发条件: `baseUrl` 裸路径 `.vue` 导入；或嵌套 root（rootPath≠"."）下 `paths` 未配 `baseUrl` 的 `.vue` 别名导入。
- 实际行为（运行复现，取证测试 ANX-B06）: `baseUrl: "."` + `import Child from 'src/Child.vue'` 的项目构建成功，但 `deps` 中该 specifier **没有任何行**（既不 certain 也不 not-found）。
- 预期行为: 能解析则产 certain `.vue` 文件级边 + 组件 import 引用；不能解析则记 `dynamic-unresolved(not-found)` 并进入 coverage/盲区。
- 影响: Vue 项目依赖图/引用/impact 漏掉一类合法的组件导入；docs/08 §8.4 的“不静默丢弃”承诺被违反。与 A05（嵌套 root 路径基准）相关但独立（A05 是 ignore/include，本条是 module 解析）。
- 复现/证据: `npx vitest run packages/core/test/audit-agentB.test.ts -t "ANX-B06"`；静态推导：`resolveVueSpecifier` 的 `else` 分支只遍历 `paths`（:148-164），`baseUrl` 仅作为 paths 的基准兜底，从未直接拼 `baseUrl + specifier`。
- 根因: 手写模块解析器只实现了 paths 别名子集，未覆盖 baseUrl 与“paths 相对 tsconfig 目录”。
- 修复建议: `resolveVueSpecifier` 增加 baseUrl 候选（`path.resolve(baseUrl, specifier)`），并在 `paths` 无 baseUrl 时以 tsconfig 目录（而非 `projectRoot`）为基准（调用方已有 `rootAbs`/tsconfig 路径）；解析失败且 `specifier.toLowerCase().endsWith('.vue')` 时登记 `not-found` 行而不是 `continue`。
- 状态: Fixed（Round 2；见文末「Round 2 修复记录」）
- 复核: A 复核路径基准；H 用真实 monorepo tsconfig 复现。

### ANX-B07 `.nexus/tmp` 的“下次启动清理残留”未实现，崩溃后影子文件可长期残留
- Severity: P2
- Module / File:
  - `packages/core/src/index/build.ts:865-867`（单 root 的 `finally` 仅清理本次 token 目录）
  - `packages/core/src/index/build.ts:1556, 1581`（root 级 catch/finally 仅清本次 `tmpToken`）
  - `packages/core/src/index/build.ts:316-323, 2520`（`clearTmp(projectRoot)` 只在 `buildWorkspace` **成功结束**时整体清 `.nexus/tmp`；全仓库没有启动时调用）
  - `packages/core/src/doctor.ts:114-121`（doctor 提示“startup and shutdown clear .nexus/tmp”，但代码中不存在 startup 清理）
  - `packages/core/src/doctor-repair.ts:34-37, 117`（仅 `doctor --repair` 手工清理）
- 问题描述: docs/04 §4.1.1 要求影子文件“构建结束（成功或失败）立即删除该目录，下次启动先清理残留”，验收条件明确“异常退出后的残留能在下次启动被清理”。实现依赖进程内 `finally` 和成功路径末尾的 `clearTmp`；进程被 kill/崩溃（无 finally）后残留的 `.nexus/tmp/vue/<token>/` 不会在下次 `build`/`update` 启动时被清理，只会在此后某次**成功**构建结束时被顺带删除；若后续构建继续失败，残留持续存在。`force` 处理的 `fs.rmSync` 只在执行到该行时生效。
- 触发条件: 构建/SCIP 运行期间进程崩溃或被杀（F16 崩溃恢复注入点即模拟此类场景），随后再次运行 build；或连续失败。
- 实际行为: 下次启动不做清理；`doctor` 报 `tmp-clean warn` 并提示“startup … clear”，与实际不符。
- 预期行为: build/update 启动（拿到全局/root 锁后、扫描前）先清 `.nexus/tmp`（或至少清理过期 token 目录），失败路径与崩溃恢复路径同样保证最终为空。
- 影响: 影子 TS（包含 `.vue` 源码的投影文本）与 `index.scip` 可长期留在项目 `.nexus/` 中，违反 docs/20 #24 的“仅构建期临时态”定性；磁盘占用与源码副本残留属可恢复但文档承诺不成立。与 C 的崩溃恢复测试相关（F16 未覆盖 tmp 残留）。
- 复现/证据（静态分析）: `grep -rn "clearTmp" packages/core/src` 仅 `build.ts:2520` 调用、`build.ts:316` 定义、CLI/init 无调用；`buildWorkspace` 开始处（约 1900-2100 行区间）无清理调用；`doctor.ts:120` 文案与实现矛盾。
- 根因: 启动清理遗漏；成功路径的清场被误当作启动清理。
- 修复建议: 在 `buildWorkspace` 获得锁后、`discoverRoots` 之前调用 `clearTmp(projectRoot)`（保留 `crashPoint` 测试注入点语义），并在 `update`/`watch` 入口同样执行；或按 token 前缀清理过期目录。补 F16 用例：崩溃后下次 build 前断言 tmp 为空。
- 状态: Open（fix-plan 批次 2 候选，与 ANX-C09 择一；本轮未做）
- 复核: C（崩溃恢复）复核，H 构造 kill -9 场景。

---

## P3

### ANX-B08 `__VLS_` 过滤仅按名字，未实现“名称 + generated-only 位置”双判；references 输出无 E11 守卫
- Severity: P3
- Module / File:
  - `packages/core/src/vue/declarations.ts:101-103, 607-609`（`isInternalName(name)` 仅看前缀，命中即过滤，先于 `addDeclaration` 的坐标回指判定）
  - `packages/core/src/vue/declarations.ts:511-514`（注释声称“name and its full range map back”双判，与实现不一致）
  - `packages/core/src/vue/references.ts:437-446, 471-482`（引用侧按名字/路径过滤；无 E11 断言）
  - `docs/04-architecture.md:90-98`（规则 1 要求 name 与 generated-only 区间同时命中；规则 3 要求 references 出现 `__VLS_` 名字直接 E11）
- 问题描述: 规范要求“name 命中 `__VLS_` **且** 定义位于 generated-only 区间（无映射段）”才判内部符号；实现只要名字以 `__VLS_` 开头（或等于宏名）就过滤，用户显式声明的 `const __VLS_X = ...`（虽罕见但为真实源码符号）会被静默从符号表/引用中丢弃。同时 docs/04 §4.1.2 要求的“references 结果出现 `__VLS_` 名字即 E11”守卫在查询层不存在（grep 无实现），失去对过滤回归的兜底。
- 触发条件: 用户声明以 `__VLS_` 开头的符号；或过滤逻辑未来回归导致内部符号泄漏到 references。
- 实际行为: 真实符号被当内部符号丢弃（静默）；泄漏时无 E11。
- 预期行为: 仅当声明范围无法映射回 `.vue` 源码时才丢弃；references 输出前断言目标/源符号名不匹配 `__VLS_`，否则 E11。
- 影响: 边界性完整性缺口；docs/04 §4.1.2 的验收（用户符号集合与 vue-tsc 一致）在极端命名下不成立。F05 测试的 `userSymbolNames` 辅助函数本身也按前缀过滤（`vue.test.ts:164`），因此测试套件无法发现该误删。
- 复现/证据（静态分析）: `declarations.ts:607` 在 `addDeclaration` 之前直接 `return`；`references.ts` 无 `__VLS_` 断言/抛错；`grep -rn "__VLS_" packages/core/src/query packages/core/src/status.ts` 无结果。
- 根因: 以实现简化（按名）替代规范的双判；E11 守卫未实现。
- 修复建议: 将内部判定改为“名字前缀命中 **且** `mapRange()` 失败（无映射段）”；在 references 组装完成处加断言，泄漏则抛 E11；补“用户定义 `__VLS_` 名称”与“注入内部符号”两类单测。
- 状态: Deferred（fix-plan §不修复：需与 Vue 管线一起评审）
- 复核: A 复核（Vue 分析器）；H 构造内部符号泄漏回归。

### ANX-B09 `.vue` script 中相对路径上跳到 sibling root 记 `not-found`，与 ts-ast 的 `outside-root` 不一致且不进 multi-root 盲区
- Severity: P3
- Module / File:
  - `packages/core/src/graph/dependencies.ts:554-602`（Vue script：`resolvedFile` 已解析但目标不在本 root 扫描集 → `crossRoot === null` → `isRelative → not-found`）
  - `packages/core/src/graph/dependencies.ts:328-346`（ts-ast：同一形态记 `dynamic-unresolved` + `out-of-scope`/`outside-root`）
  - `packages/core/src/graph/blindspots.ts:168-208`（multi-root 盲区只收 `isCrossRoot`；该形态为 false，不出现）
  - docs/20 §20.4 #31、docs/08 §8.2（多根侧“未声明依赖的跨包引用/越界的 packages 路径别名”）
- 问题描述: monorepo 中 `.vue` `<script>` 通过相对路径上跳导入 sibling root 的文件（docs/20 #30 明确不得据此建立跨包依赖）时，ts-ast 链路把它登记为 `outside-root`/`out-of-scope`，而 Vue script 链路登记为 `not-found`；两者 missReason/语义不一致（docs/08 §8.3.1 要求同一关系一致），且 `isCrossRoot=false` 使该越界引用不会进入 multi-root 盲区（只落进 code/unresolved-dependency）。
- 触发条件: `.vue` script 的 `import x from '../../other-root/src/x'` 且目标存在但不在当前 root 的扫描集内。
- 实际行为: `depType: import`、`relationClass: dynamic-unresolved`、`unresolvedReason: 'not-found'`；ts-ast 同形态为 `'outside-root'`。
- 预期行为: 统一为 `unresolved(package-boundary/outside-root)` 并归入“越界 packages 路径别名/未声明跨包引用”的 multi-root 盲区类别。
- 影响: 跨 root 消费方与盲区统计的 reason 码/分类不一致，影响机器判定与人工核查；无虚假 certain。
- 复现/证据（静态分析）: `dependencies.ts:522-602` 与 `:328-346` 对照；`blindspots.ts:168-170` 过滤条件。
- 根因: 两条提取链路各自实现 reason 映射。
- 修复建议: 抽出统一的 specifier 分类结果（resolved-in-root / resolved-outside-root / unresolved-alias / external / workspace-boundary），两条链路复用；outside-root 统一 reason 并允许其进入 multi-root 盲区。
- 状态: Open（未排期）
- 复核: A 复核（同 A05 path 基准问题）；G 检查 reason 码契约。

### ANX-B10 `style.html` 与 `vue.typeResolver` 配置被接受但完全未实现，且无警告
- Severity: P3
- Module / File:
  - `packages/core/src/config/schema.ts:100-108`（两个字段被 strict schema 接受）
  - `packages/core/src/status.ts:20-43`（`htmlFileRef: 'experimental-off'` 硬编码；无 typeResolver 能力字段）
  - `packages/core/src/graph/style.ts`（全文无 HTML 解析；`grep -rn "html" packages/core/src` 仅 schema）
  - `packages/core/src/vue/declarations.ts`（无 `vue.typeResolver` 命令执行/降级路径）
- 问题描述: docs/04 §4.2 将 HTML `<link rel="stylesheet">`/`<style src>` 定义为 `style.html` opt-in（开启后标 experimental），docs/04 §4.1.3 将 `vue.typeResolver` 定义为可选前置命令（须经授权、失败降级 heuristic）。实现只接受配置，不做任何事：开启 `style.html` 后不索引 HTML、不加 experimental 标记、不报错；设置 `vue.typeResolver` 不执行、不降级、不提示。
- 触发条件: 配置 `style.html: true` 或 `vue.typeResolver: "<cmd>"`。
- 实际行为: 静默 no-op；`status.capabilities.htmlFileRef` 恒为 `experimental-off`，与实际配置无关。
- 预期行为: 要么实现（并标 experimental），要么在加载配置时以明确错误/警告拒绝未实现的实验字段。
- 影响: 配置契约误导；docs/18（安全章节）把两者列为需显式授权的“危险字段”，但实际并不执行，安全说明与实现不一致（风险被高估但能力被低估）。
- 复现/证据（静态分析）: schema 接受字段；全仓库无读取点（`grep -rn "typeResolver|style.html" packages/core/src` 仅 schema）。
- 根因: 配置 schema 超前于实现，缺少“未实现字段”治理。
- 修复建议: 在配置加载/合并处对未实现的实验字段报 E17 或 warning；或实现后同步 docs/24 已知限制与 status capabilities。
- 状态: Open（未排期）
- 复核: D（配置治理）/E（CLI 提示）复核。

### ANX-B11 样式同 basename 多扩展时，先探测到的磁盘文件若未入扫描集则提前返回 `ignored`，不再尝试后续扩展
- Severity: P3
- Module / File: `packages/core/src/graph/style.ts:230-257`（`for (const candidate of candidateSpecifiers(...))` 内部：`stylesByPath` 未命中就 `fs.existsSync(absolute)` → 立即 `return 'ignored'`）
- 问题描述: `candidateSpecifiers` 按扩展顺序产出 `theme.css`、`_theme.css`、`theme.scss`…。若 `theme.css` 存在于磁盘但被 ignore/超限未扫描，而 `theme.scss` 在扫描集内，函数在第一个候选就返回 `ignored`，漏掉真正可解析的 `theme.scss` 边。反之亦然（先 `.css` 后 `.scss` 的配置顺序决定结果）。
- 触发条件: 同目录同名不同扩展，且较早扩展的文件未进入扫描集（ignore/大小过滤）而较晚扩展的文件在索引中。
- 实际行为: 该 `@import`/`@use` 被登记为 unresolved(ignored)，丢失一条可静态确定的样式边。
- 预期行为: 先在所有候选中查找已扫描文件，全部失败后再按存在性判定 ignored/not-found。
- 影响: 边界场景下的样式依赖漏报（仍标 unresolved，不伪造 certain）；影响 `deps --reverse` 完整性。
- 复现/证据（静态分析）: `style.ts:240-255`：`stylesByPath.get(normalized)` 未命中后立即做存在性判定并 return。
- 根因: 候选循环中“未扫描但存在”的判定位置过早。
- 修复建议: 两阶段循环：先找 `stylesByPath` 命中；只有所有候选都未命中时，再检查是否存在未扫描文件并返回 `ignored`。
- 状态: Open（未排期）
- 复核: A/H 构造 css+scss 同名夹具。

### ANX-B12 Vue `symbol_map.engine_ref`/evidence 持久化了含每次构建随机 token 的 SCIP symbol
- Severity: P3
- Module / File:
  - `packages/core/src/vue/shadow.ts:140-163`（影子目录 `.nexus/tmp/vue/<token>`；`documentPrefix`/`shadowDocPathByProjectPath` 由 token 决定）
  - `packages/core/src/index/build.ts:384-395`（Vue 声明的 `symbol_map` 行：`engineRef = scipSymbol`、`evidence.descriptor = scipSymbol.slice(-160)`）
  - `packages/core/src/vue/references.ts:611-613`（`scipSymbolToSymbolId` 暴露 SCIP 原始字符串）
  - `docs/phase-09-file-fastpath-report.md:55-57`（项目自己实测：同一 `.vue` 在不同 token 下 SCIP symbol 不同）
- 问题描述: docs/04 §4.3.2 要求 `engine_ref` 记录引擎原生引用（对 SCIP 就是 symbol 字符串）；但 Vue 的 SCIP symbol 由写盘影子目录决定，包含 `.nexus/tmp/vue/<rootId>-<Date>-<random>` token。该字符串被写入权威 SQLite（`symbol_map.engine_ref` 与 evidence），使同一源码两次构建的 mapping 行不同；与 docs/20 #14（禁止随机/时间等不稳定因素）和章程确定性口径相冲突，也与 phase-09 P0.4 自己“影子 symbol 含 token、不能跨构建复用”的结论相矛盾。
- 触发条件: 任意含 `.vue` 的仓库重复构建，比较 `symbol_map` 表。
- 实际行为: `engine_ref`/`evidence.descriptor` 跨构建不同；12.2 等价门禁不比较 `symbol_map`，所以门禁仍通过（与 A17 的“12.2 只覆盖十项字段”同源）。
- 预期行为: 持久化层不得包含 token 路径；或对 `engine_ref` 做 token 归一化（替换为稳定根相对路径），或明确登记该表不在确定性承诺内。
- 影响: 目前无查询路径读取 `symbol_map`（`store/read.ts` 无读取器；仅 recovery 闭包检查），用户不可见；但“权威 SQLite 逐字节可复现”被破坏，跨构建比较/未来映射缓存会受影响。
- 复现/证据（静态分析）: `build.ts:388` 写入完整 symbol；`shadow.ts:140` 路径含 token（token 由 `build.ts:1279` 的 `Date.now()+randomBytes` 生成）；phase-09 报告已实测 token 进入 symbol。
- 根因: 按规范保存原生 SCIP symbol，未剥离构建期临时目录成分。
- 修复建议: 在写 `symbol_map` 前把 `documentPrefix`（`.nexus/tmp/vue/<token>`）归一化为稳定占位（如 `.nexus/tmp/vue/_shadow`），或在 12.2/确定性文档中显式排除 mapping 表并登记（交叉 ANX-A17）。
- 状态: Deferred（fix-plan §不修复：A14/B12 需重定义 boundary canonical）
- 复核: 与 A17 合并评审；C 检查 recovery/equivalence 是否依赖该字段。

---

## Info

### ANX-B13 能力声明与次要边界汇总（非缺陷，需文档对齐）
- Severity: Info
- 证据:
  1. `packages/core/src/status.ts:25`：`templateReferences: ['component-use','template-binding','interpolation']` 只列 3 类，而 docs/04 §4.1.4 定义四类（含 `dynamic-argument`，实现确实产出该类边，见 `vue/references.ts:175-177` 与 F05 golden）。建议补 `dynamic-argument`（或注明仅列 certain 类型）。
  2. `packages/core/src/graph/dependencies.ts:101-118`：动态 `import('./x', { with: {...} })` 因要求 `arguments.length === 1` 不计入 `dynamicImports`，会低估该盲区计数（不伪造关系，仅少计）。
  3. `packages/core/src/graph/dependencies.ts:80-95`：只处理顶层 `import = require('x')`，不处理 `export =`/嵌套 namespace 内 import；属边界。
  4. `packages/core/src/vue/declarations.ts:66-73`：`defineModel` 在 MACROS 中但从未读取，`defineModel()` 生成的 `modelValue` prop 不会出现在组件元数据中；docs 未承诺 defineModel，但应在 docs/24 已知限制登记。
  5. 全局组件/动态组件（`<component :is>`）不产模板边、也不登记盲区（见 ANX-B03）。
  6. `packages/core/src/graph/calls.ts:181-184`：`foo.call(...)`/`foo.apply(...)` 一律记 unresolved(dynamic-call-target)，即便 `foo` 可静态解析——保守，不算错，但会让 `unresolved-call` 盲区偏大。
- 影响: 低；建议在 docs/24/能力字段中逐条对齐，避免能力声明与实现不一致。

---

## 测试覆盖盲区（本次审计确认）

1. `graph.test.ts` 的 F14 只测 workspace 包与 `paths` 越界，**没有外部 npm 依赖**用例 → ANX-B01 完全无覆盖。
2. `vue.test.ts` / `semantic-map` 只覆盖 `defineProps<>()` 类型语法；无运行时对象语法、无 Options API 夹具 → ANX-B04 无覆盖。
3. `F13-style-deps` 只覆盖 `main.ts` 的 CSS import 与 `<style src>`；无 `.vue` `<script>` CSS import → ANX-B05 无覆盖。
4. 无 `baseUrl` 裸 `.vue` 导入、无 `paths` 无 `baseUrl` 的嵌套 root 夹具 → ANX-B06 无覆盖（也与 A05 的路径基准盲区相邻）。
5. 无 `.nexus/tmp` 崩溃残留后“下次启动清理”的断言（`vue.test.ts:517` 只断言成功构建后为空；F16 恢复注入点未涉及 tmp）→ ANX-B07 无覆盖。
6. `vue-fallback.test.ts` 把“按名匹配 → certain”固化为期望（`:109-129`），与 docs/08 §8.1.1 冲突； `vue.test.ts:164` 的 `userSymbolNames` 自身按 `__VLS_` 前缀过滤，无法发现 ANX-B08 的误删。
7. `blindspots` 相关测试只断言存在 style/multi-root 条目与字段形状（`graph.test.ts:125-138`、`vue-calls.test.ts:151-171`），无“docs/08 §8.2 每类 reason 至少一条”的清单断言 → ANX-B03 无覆盖。
8. 取证测试文件（本报告）：`packages/core/test/audit-agentB.test.ts`，8 项通过（断言当前缺陷行为，修复后需同步更新）。

## 已核对且未发现问题的正例（供复核参考）

- 依赖边排序确定性（`dependencies.ts:351-358`）、call 边排序（`calls.ts:539-545`）、reference 排序（`references.ts:595-605`）、样式边去重排序（`style.ts:440-454`）。
- `__VLS_` 常规过滤在健康流上有效：F05 断言符号无 `__VLS_` 前缀、`manifest.vue.errors == []`、`falseMatchCount == 0`；`filteredInternal > 0` 证实过滤确实发生。
- 四类模板边：F05 golden 中 `component-use`/`template-binding`/`interpolation`/`dynamic-argument` 齐备，动态参数为 `dynamic-unresolved`，成员表达式为 `heuristic`（`references.ts:157-184`）。
- 跨 root certain 边：F14 中仅“已声明 + exports 可解析”的 `@f14/ui` 产 certain 边；`@f14/ghost`（未建索引）、`@f14/lib`（未声明）、`paths` 越界分别记 `root-not-indexed`/`undeclared-dependency`/`outside-root`——与 docs/05 §5.7 一致（B01 是 external 分类缺陷，不否定该正例）。
- 样式能力边界：不产 style 符号、`styleSelector: none`、`htmlFileRef: experimental-off`，F13 断言 symbols 表无样式行——符合 docs/20 #26/#27。
- 影子文件不落 SQLite：`vue_file_meta` 只存 hash/version/计数（`schema.ts:144-155`），无影本文本/映射段（B07/B12 分别是清理与 token 问题，不是文本持久化）。
- Vue Language Core/TS 兼容处理：`typescript@5.9.3` 为直接依赖（`packages/core/package.json`），`VUE_LANGUAGE_CORE_VERSION`/`VUE_TSC_VERSION` 锁定并写入 `ANALYZER_VERSION`（`analyzer.ts:11-28`），`vue.test.ts:35-51` 校验 lib/枚举序列化；未发现 TS 版本漂移路径。

## 文件清单（已读）

- Graph: `packages/core/src/graph/{architecture,blindspots,builder,calls,cross-root,dependencies,style,vue-imports}.ts`（全部通读）
- Vue: `packages/core/src/vue/{declarations,project,references,shadow,dump,template-fallback}.ts`（全部通读）
- 关联：`packages/core/src/index/build.ts`（Vue/SCIP/依赖图装配、tmp 生命周期、manifest 摘要，相关段落）、`index/alias.ts`、`index/equivalence.ts`、`store/{schema,read,commit}.ts`、`audit/impact.ts`、`status.ts`、`query/service.ts`、`config/schema.ts`、`doctor.ts`、`doctor-repair.ts`
- 测试：`packages/core/test/{graph,vue,vue-calls,vue-fallback}.test.ts`、`helpers.ts`
- 文档：`docs/release-audit/AUDIT-CHARTER.md`、`docs/01`、`docs/04`、`docs/05`（§5.7/§5.9）、`docs/08`、`docs/12`、`docs/18`、`docs/20`、`docs/24`、`docs/phase-09-file-fastpath-report.md`、`.dsh/AGENTS.md`

## 跨模块提示

- ANX-B01 与 Agent A 的 A05（嵌套 root 路径基准）、A16（外部引用静默丢弃）同源于“external/workspace-boundary 分类缺失”，建议一处修复同时覆盖 dependencies / references / mapping。
- ANX-B07 属崩溃恢复语义，需与 Agent C 的 F16/tmp 断言合并验证。
- ANX-B04（propsCoverage 0/0）影响 Surface/API diff，需 Agent D 复核 `surface/builder.ts:411-433` 的 stability 规则是否足够。
- ANX-B12 与 Agent A 的 A17（DB 内时间戳、12.2 只比十项）同源，建议合并为“确定性承诺边界”条目。
- 取证测试文件为新增审计文件，不修改既有测试；`npx eslint packages/core/test/audit-agentB.test.ts` 通过。
