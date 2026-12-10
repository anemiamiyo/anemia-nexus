# Agent A — 核心索引与符号身份审计（ANX-A）

- 审计基线：`9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（工作区仅 `docs/release-audit/` 为未跟踪新增）
- 审计范围：`packages/core/src/index/**`、`packages/core/src/discovery/**`，以及相关 `packages/core/test/**` 的覆盖盲区；为验证失效/映射链路只读调用了 `store/commit.ts`、`store/history.ts`、`store/schema.ts`、`config/merge.ts`、`config/builtin.ts`、`util/hash.ts`
- 方法：逐文件代码阅读 + 调用链追踪 + 自建差异测试（`packages/core/test/audit-agentA.test.ts`，10 项全部通过，真实运行）。单元/集成证据共 10 项，编号 A1–A11 对应正文证据列
- 复现环境：Windows 10 / Node 22.16.0 / 隔离临时目录 `os.tmpdir()`，测试后清理
- 未修改任何生产代码 / 既有测试 / 配置；未运行 `npm run build`、`npm pack`

## 覆盖清单

| 区域 | 文件（全部逐行阅读或按逻辑段阅读） |
|---|---|
| index | `alias.ts` `analyzer.ts` `build.ts`(2529 行分段全读) `declarations.ts` `equivalence.ts` `fastpath.ts` `fastpath-runtime.ts` `fingerprint.ts` `invalidation.ts` `mapping.ts` `scip.ts` `symbol-id.ts` |
| discovery | `ignore.ts` `roots.ts` `scan.ts` `tsconfig.ts` `typecheck.ts` |
| 依赖只读 | `store/commit.ts`(身份历史/提交段) `store/history.ts` `store/schema.ts`(索引/历史 DDL) `store/manifest.ts`(字段定义经 build.ts 引用) `config/merge.ts` `config/builtin.ts` `config/schema.ts` `util/hash.ts` `model.ts` |
| 测试阅读 | `test/helpers.ts`、`test/incremental.test.ts`、`test/fastpath-integration.test.ts`、`test/regressions.test.ts`(grep 覆盖) |
| 规范 | `docs/05`、`docs/08`、`docs/12`、`docs/16`、`docs/24`、`docs/01`、`docs/phase-09-file-fastpath-report.md`、`.dsh/AGENTS.md`、`AUDIT-CHARTER.md` |

未覆盖（时间/范围原因）：`surface/*`、`graph/*`、`query/*`、`vue/*` 的内部实现只读调用点未逐行审（与 B/D 范围重叠）；`scheduler` 只读调用契约。

## 统计

| 级别 | 数量 |
|---|---|
| P0 | 0 |
| P1 | 4（ANX-A01–A04） |
| P2 | 10（ANX-A05–A14） |
| P3 | 2（ANX-A15–A16） |
| Info | 1（ANX-A17） |

---

## Round 2 修复状态（2026-12-11）

| 编号 | 本轮 | 主要文件 | 回归证据 |
|---|---|---|---|
| ANX-A01 | Fixed | `index/invalidation.ts`, `index/fingerprint.ts`, `index/build.ts`, `store/manifest.ts` | `audit-fixes-a.test.ts` A01；`incremental`/`fastpath*`/`unit`/`security` 104 项 |
| ANX-A02 | Fixed | `index/fastpath-runtime.ts`, `index/build.ts` | `audit-fixes-a.test.ts` A02（含 H 的普通 `.ts` `declare global` 场景，12.2 全等）；`fastpath*` 67 项 |
| ANX-A06 | Fixed | `discovery/ignore.ts`, `discovery/roots.ts`, `index/invalidation.ts` | `audit-fixes-a.test.ts` A06；`unit`/`security` 等 104 项 |
| ANX-A07 | Fixed | `index/invalidation.ts` | `audit-fixes-a.test.ts` A07；`incremental`/`recovery` |
| ANX-A11 | Fixed | `config/merge.ts` | `audit-fixes-a.test.ts` A11；`incremental` 配置用例 |
| ANX-A12 | Fixed | `index/fingerprint.ts`, `index/build.ts`, `index/invalidation.ts`, `store/manifest.ts` | `audit-fixes-a.test.ts` A12（指纹 + classify）；`unit.test.ts` |

本轮未处理（保持 Open/Deferred）：ANX-A03/A04（需 20.6 身份语义裁定）、ANX-A05（嵌套 root ignore 基准，未分配本轮）、ANX-A08/A09/A14（重载/枚举/import 绑定 identity，需 canonical 重定义）、ANX-A10/A13（指纹/规范冲突）、ANX-A15/A16/A17。

## P1

### ANX-A01 package.json / 锁文件变化不参与失效与构建指纹
- Severity: P1
- Module / File: `packages/core/src/index/invalidation.ts:403`（`classifyRootChanges`，仅比较 config/tsconfig/ignore/analyzer/schema/staleness）；`packages/core/src/index/fingerprint.ts:29`（`computeBuildFingerprint` 字段无 package/lock 摘要）；`packages/core/src/index/build.ts:1348`（写入指纹的字段同源）
- 问题描述: 规范 12.1 明确「package.json / 锁文件 → 该 root 的依赖图、外部符号解析、架构规则；若声明依赖变化则一并失效 cross-package 边」。实现中 `INVALIDATION_RULES` 有条目（`invalidation.ts:58-63`），但失效判定与 `BuildFingerprintFields`（`fingerprint.ts:7-23`）都没有任何 package.json/lock 输入；`RootChangeInput`（`invalidation.ts:111-125`）也没有对应字段。
- 触发条件: 仅修改 `package.json`（依赖版本、`dependencies`/`peerDependencies`、`exports`）或锁文件，不修改任何被索引源码，然后执行 `nex update`。
- 实际行为: `diffFileSets` 只比较 TS/Vue/样式文件内容，`classifyRootChanges` 返回 `mode = 'fresh'`；`build.ts:2365-2385` 直接跳过该 root，`buildId` 与 `buildFingerprint` 逐字节不变（证据 A1 断言 `skipped === true` 且指纹相等）。
- 预期行为: 12.1 要求该 root 的依赖图/外部解析/cross-package 边失效并重建；构建指纹应随 package.json 变化，保证 12.2「增量 = 同源全量」。
- 影响: 依赖升级后外部类型解析、`package-boundary` 跨包边、`Surface` 的 `package-exports/evidenceSource` 全部保持旧结果，且 `status` 仍报告 `fresh`——静默过期的确定性错误，直接破坏「同一指纹可复现」与完整性承诺。
- 复现/证据: `packages/core/test/audit-agentA.test.ts` A1（真实 build → 修改 package.json 依赖 → update → 断言 `roots[0].skipped === true`、前后 `buildFingerprint`/`buildId` 相同）。静态推导链：`invalidation.ts:409`（文件 diff 只来自 committed `files` 表，package.json 不入表）→ `:425-440`（无 package 检查）→ `:486-492`（无文件变化 → fresh）→ `build.ts:2365`（跳过）。同类测试盲区：`incremental.test.ts:71-104` 只用伪造的 `configHash/tsconfigHash` 测 “config change”，无任何真实 package.json/tsconfig 编辑用例。
- 根因: 失效输入集合只覆盖「配置合并结果 + tsconfig + 忽略规则 + 源文件哈希」，遗漏了被分析项目的清单文件。
- 修复建议: 新增 `packageJsonHash`/`lockfileHash`（含 `workspaces` 字段）到 `RootChangeInput`、`classifyRootChanges` 与 `BuildFingerprintFields`；变化时 `mode = full`（保守，文档要求全局重建依赖图）；同时触发 Surface/cross-root 重算。补 A1 类型回归测试（含 `exports` 改动导致 surfaceHash 变化的断言）。
- 状态: Fixed（Round 2，2026-12-11）。文件：`index/invalidation.ts`（`currentPackageHash`、`computePackageHash`、classify full）、`index/fingerprint.ts`（`packageHash`）、`index/build.ts`（计算/写 manifest）、`store/manifest.ts`（`packageHash`）。
- 验证: `npx vitest run packages/core/test/audit-fixes-a.test.ts` A01 3 项通过（仅改依赖 → `skipped=false`/`mode=full`/指纹变化；lockfile 同样触发）；`incremental.test.ts`/`fastpath*.test.ts`/`unit.test.ts`/`security.test.ts` 104 项通过；`npm run typecheck` 退出 0；改动文件 `npx eslint` 通过。
- 复核: H 独立构造同一场景并检查 `verifyIncrementalEquivalence` 的 `buildFingerprint`/`edges`/`surfaceHash` 字段；Lead 复核修复设计（是否升 schema 无需，只是指纹输入）。

### ANX-A02 快路径在「环境声明不在单文件程序内」时会写入与全量不等价的索引
- Severity: P1
- Module / File: `packages/core/src/index/fastpath-runtime.ts:540-567`（`projectDefinitionSymbols`/`scipDocumentMatches` 只比较变更文件自身定义符号集合）；`packages/core/src/index/build.ts:876-931`（守卫通过即 `fastpath-applied` 并替换 document）；`packages/core/src/index/fastpath-runtime.ts:494-530`（单文件 tsconfig `files: [changed]`）；`packages/core/src/index/fastpath.ts:205-230`（跳过函数体骨架）
- 问题描述: 快路径把变更文件的 SCIP document 换成「单文件 tsconfig」产物，但单文件程序不包含未被变更文件 import 的环境声明/全局声明文件；守卫只检查该文件「项目定义符号集合」不变，无法发现变更文件内**引用解析**发生变化，因此会写出与全量构建不等价的结果。
- 触发条件: root 存在 `src/globals.d.ts`（`declare const MAGIC: number`）且在 tsconfig `include` 内；变更文件仅做函数体内改动，使函数体新增对 `MAGIC` 的引用（签名、导出、import、函数体之外 token 均不变）；开启 `experimental.fileFastPath`/`NEXUS_FILE_FASTPATH=1` 后执行 update。
- 实际行为: 判定器返回 eligible，单文件 SCIP 的 document 中 `MAGIC` 无定义、引用无法解析；守卫通过；`fastpath-applied`；随后 `verifyIncrementalEquivalence` 与「同源码从零全量构建」比较失败，`references` 字段存在差异（证据 A9 实测 `pass === false` 且 `references` 在差异字段中）。
- 预期行为: phase-09 报告 §2.1 第 8 条与 §3.1 要求「单文件 SCIP 与全量解析等价，任何疑问回退」；12.2 要求增量与全量十项一致，不等价必须显式失败而非写库。
- 影响: 开启实验开关时，引用/调用边会从 `certain` 静默降级或丢失（本项目最核心的「0 漏报」承诺被破坏）；`status` 仍报 fresh。开关默认关闭，故不判 P0，但这是快路径正确性论证本身的缺口。
- 复现/证据: 测试 A9（真实：建项目 → 全量 build 写快照 → 仅改 `calc` 函数体加 `+ MAGIC` → update 捕获 `fastpath-applied` → 从零全量 build → `verifyIncrementalEquivalence` 失败）。报告 §7 第 2 条已把该风险列为「理论残差」，但未给出守卫覆盖范围；本次实测证明可稳定触发。
- 根因: 单文件 tsconfig 只有 `files: [changed]`，丢失 root 的全局/环境声明与 `typeRoots` 上下文；守卫仅以「定义符号集合」近似「解析等价」。
- 修复建议: 单文件 tsconfig 的 `files` 追加全量 tsconfig 中所有 `.d.ts`（或至少全局声明文件）与必要的 `typeRoots`；守卫扩展为「变更文件中所有非函数体 occurrence 的 symbol 字符串 + 项目内引用目标集合不变」；若变更 document 出现任何项目定义/未知符号解析，直接 `fastpath-fallback reason=scip-document-mismatch`。补 A9 回归测试（含全量对照）。
- 状态: Fixed（Round 2，含 H 复核后补强）。文件：`index/fastpath-runtime.ts`（tsconfig 全部 `.d.ts` + `collectAmbientContextFiles` 检测普通 `.ts`/`.tsx` 的 `declare global`/`declare module`/顶层 `declare` 并追加；`scipDocumentMatches` 拒绝空符号与悬空 `local`/`typeLiteral` 引用）、`index/build.ts`（传 `declarationFiles`）。
- 验证: `audit-fixes-a.test.ts` A02 3 项：(a) `globals.d.ts` + body-only 引用 → `fastpath-applied` 且 12.2 十项全等；(b) H 场景 `src/env.ts` 内 `declare global { var NEXUS_MAGIC }` + `src/calc.ts` body-only 引用 + `src/consumer.ts` → `fastpath-applied`（env.ts 被识别）且 `verifyIncrementalEquivalence pass=true`；(c) guard 单测拒空符号/悬空 local、接受带定义的同文件局部符号。`fastpath-integration` 15 项、`fastpath` 44 项、`fastpath-cache` 8 项通过。
- 复核: H 独立按 A9 步骤构造（不同文件名/不同全局声明形式）复核；Lead 决定是否在修复前把该路径强制关闭（如 phase-09 建议保持默认关闭）。

### ANX-A03 符号身份迁移的「证据制置信度」未实现：无 E1–E6、无 low/歧义输出、历史表不更新
- Severity: P1
- Module / File: `packages/core/src/index/mapping.ts:94-185`（`assignIdentities`：仅按 locator 复用旧 ID 或按结构指纹新建）；`:113-116`（新符号一律 `high` + `same-build`）；`:142-145`（locator 命中即复制旧 confidence/evidence）；`packages/core/src/store/commit.ts:649-669`（`applyHistory` 只 retire/insert，不更新 locator、不写 successor）；`packages/core/src/store/history.ts:36-67`（同样逻辑的备用实现）
- 问题描述: docs/05 §5.2.4 规定身份迁移必须基于 E1–E6 证据表判定 `high/medium/low`，`low` 不得继承旧 ID，必须输出 `identityLowConfidence`/`identityAmbiguous`（E21）；§5.2.5.12 要求每次迁移输出证据与候选；§5.2.6 要求 `SymbolIdHistory.locator_json` 为「当时生效的 locator」且记录 `successor_id`。实现中不存在任何证据采集（无 git rename、无内容相似度、无导出图/引用邻域），`identityConfidence` 只会是 `high`/`medium`（`grep` 全库无 `'low'` 赋值），新声明即使来自重命名+内容修改也直接记 `high/same-build`；`successor_id` 永远 `null`；移动/重命名后 ID 未变（结构哈希天然相同）时历史行的 `locator_json` 保留首次构建的旧路径。
- 触发条件: (a) 任意首次构建后查看 `symbol.identityConfidence/evidence`；(b) 文件重命名并同时修改内容后 update；(c) 文件移动但内容不变后 update 再 `nex symbol --history`。
- 实际行为: (a) 全部 `high` + `['same-build']`（证据 A8）；(b) 旧 ID `retired`、新 ID `active`，但新 ID 的 evidence 仍是 `same-build`，没有 low/identityAmbiguous/E21；(c) 历史表只有一条 active 行，`locator_json` 仍指向旧路径，`successor_id = null`。
- 预期行为: 按 5.2.4 证据表输出置信度与证据码；低置信/多候选不得继承、必须新建并暴露歧义；5.2.5.12 强制输出迁移判据；5.2.6 历史行为「当时生效」并可带 successor。
- 影响: 「增量下的身份可判定」是本产品三条不可替代能力之一；API diff、rename 审计与 `status` 置信度汇总实际不可用，且 `high` 标注会误导用户认为已完成证据校验（比缺省更危险）。`identityConfidence` 进入 `Surface` 判定（`surface/builder.ts:434/464`）与 `identityAmbiguous` 查询（`query/service.ts:570/676`），错误置信度会传导到对外结论。
- 复现/证据: 测试 A8（两次 `assignIdentities`，断言 `high` + `same-build`、无 `E1–E6`）。静态：`mapping.ts:113-116` 初始值；`grep -rn "identityConfidence" packages/*/src` 无 `'low'`；`commit.ts:657-668` insert 只取 `s.identity_confidence`/`identity_evidence_json`，无 successor/locator 刷新；`commit.ts:650-654` retire 语句无 successor 写入。
- 根因: 只实现了「locator 复用 + 结构哈希去重」，未实现 §5.2.4 的迁移判定子系统；`SymbolIdHistory` 仅作为 active/retired 集合使用。
- 修复建议: 单独立项（涉及身份语义，属 20.6 架构决策）：采集 E1（git diff -M）/E2/E3/E4/E6，按 5.2.4 表判定；low/多候选时新建 ID 并以 E21/`identityLowConfidence`/`identityAmbiguous` 输出；历史行按迁移写入新 locator、`successor_id`（仅跨 root）；补 F15 夹具验收项。若短期不实现，必须在 docs/24 与 `status` 中显式声明「无迁移证据，所有身份为位置/结构推导」，不得继续标注 high 证据。
- 状态: Open（需 Lead 决定是修复还是按 20.6 降级披露）
- 复核: H 按 F15 场景（rename/move/barrel）独立验证置信度与历史输出；Lead 复核是否触发 20.6 架构评审。

### ANX-A04 就地修改签名时「增量 ≠ 同源全量」的 symbolId 分叉（12.2 门禁实际不成立）
- Severity: P1
- Module / File: `packages/core/src/index/mapping.ts:142-162`（locator 命中优先复用旧 ID；无历史时按新结构指纹生成）；对照 `docs/12-indexing.md:42-64`（12.2 十项等价）与 `docs/05-data-model.md:113`（5.2.5 第 10 条要求内容大幅修改不改变 ID）
- 问题描述: 同一份源码修改导出签名后：存在旧索引时 `assignIdentities` 按 locator 复用旧 `symbolId`；从零全量构建没有历史可复用，按新 `structuralFingerprint` 生成新 ID。规范同时要求 5.2.5.10「ID 不变」与 12.2「增量结果 = 同源全量」，这两条对「无历史的全量构建」在数学上冲突；实现选择增量侧保持 ID，导致门禁口径下不等价。
- 触发条件: 就地修改导出函数签名（行/列不变，例如 `sum(a: number, b: number)` → `sum(a: number, b: string)`），先 update 再与从零全量构建比对。
- 实际行为: 增量侧 `symbolId` 不变，全量侧生成新 ID；`symbols`/`identity`/`references`（target id）/`surfaceHash` 等字段差异，`verifyIncrementalEquivalence.pass === false`（证据 A7 单元测试；phase-09 报告 §7 第 1 条已承认该既有行为）。
- 预期行为: 12.2 门禁要求十项字段一致；若不希望 ID 变化，则全量构建也必须能从某个持久身份基线继承（当前从零构建没有）；若希望 ID 随结构变化，则 5.2.5.10 与 5.2.4 需重新裁定。二者必须显式二选一并写入规范，不能让门禁与实现长期背离。
- 影响: 发布门禁「增量=全量」在正常支持场景（改公共签名）不成立；`gate:incremental` 现有测试通过 `twinWithHistory` 对照规避（`fastpath-integration.test.ts:120-137`、签名用例 `:241-260`），即测试口径已经承认并非真正「从零全量」。
- 复现/证据: 测试 A7（纯函数级：同一变更声明在「有 prior」与「无 prior」两种输入下 ID 不同）。测试侧盲区：`incremental.test.ts:143-190` 的增量/全量对照只做新增+删除+重命名，不覆盖就地签名修改。
- 根因: ID 推导存在「有历史/无历史」两条路径，而规范没有定义全量构建如何载入历史身份。
- 修复建议: 按 20.6 做架构裁定：方案 A（推荐，保持 5.2.5.10）——全量构建也读取 `SymbolIdHistory`/baseline 作为 prior（例如从最近 committed 库或 `nexus.baseline.json`），并以 schema 版本变更说明；方案 B——取消按 locator 复用，ID 永远由结构 canon 生成，同时修改 5.2.5.10 并让「就地签名修改」产生显式迁移记录（E21/medium）。无论哪种，12.2 门禁必须覆盖「就地签名修改」场景，不得用 twin 规避。
- 状态: Open（Deferred，等待架构裁定；不修复前不得声称 12.2 门禁成立）
- 复核: H 独立按 F15/12.2 的真实从零全量对照复核；Lead 组织 20.6 裁定。

---

## P2

### ANX-A05 嵌套 root 下 ignore/include 的路径基准不一致（TS 文件用 project 相对，Vue/样式用 root 相对）
- Severity: P2
- Module / File: `packages/core/src/discovery/scan.ts:134-140`（tsconfig 分支：`path.relative(projectRoot, …)` 后交 `IgnoreMatcher`）；`:148-215`（`scanAuxFiles` 用 root 相对 `childRelative`）；`:270-320`（walk 分支同样 root 相对）；`packages/core/src/discovery/ignore.ts:61-73/90-108`
- 问题描述: 同一份 `ignore`/`include` 规则在同一个 root 内被两种路径基准解释；`roots.<rootId>.include: ["dist/types/**"]`（docs/05 §5.8.1 示例）在嵌套 root 中只对 walk 分支（Vue/样式）生效，对 tsconfig 文件列表（`.ts/.tsx/.d.ts`）永不生效。
- 触发条件: 多 root 工作区，root 位于 `packages/ui`；配置 `roots.ui.include = ["dist/types/**"]`（配合内置忽略 `dist`），且被包含的 `.d.ts` 在 `packages/ui/tsconfig.json` 的 `files/include` 中；执行 build。
- 实际行为: tsconfig 分支把路径算成 `packages/ui/dist/types/x.d.ts`，`dist/types/**` 不匹配 → 文件被忽略（`filesIgnored += 1`）；同一文件走 walk（如 Vue/样式）时算成 `dist/types/x.d.ts`，`include` 命中 → 被索引。证据 A6 实测两条分支结果不同（tsconfig 分支只剩 `packages/ui/src/a.ts`，walk 分支包含 `packages/ui/dist/types/x.d.ts`）。
- 预期行为: 5.8.1 的 root 覆盖 `include`/`ignore` 与 `scan` 的同一规则源应只有一种路径基准；全量与增量、TS 与 Vue 必须一致（12.5「全量 build、增量 update、watch 必须使用同一份规则源」的实质要求）。
- 影响: 嵌套 root 下「显式反向纳入 dist 类型声明」等边界配置失效或只对部分语言生效，导致索引范围与用户配置意图不符、`filesIgnored` 计数失真；也可能反向把 root 级 glob 匹配到错误层级。
- 复现/证据: 测试 A6（真实临时目录 + `scanFiles` 两分支对照，见上面断言）。静态：`scan.ts:252` 用的是 `shouldSkipFile(absolutePath, projectRootAbs, ignore)`；`scan.ts:199/305` 用的是 root 相对 `childRelative`。
- 根因: `IgnoreMatcher` 没有显式的 base 参数；两个调用点各自传入不同基准。
- 修复建议: 为 `IgnoreMatcher` 增加显式 `rootRelative`/`projectRelative` 基准（或统一改为 project 相对，并在构造 effective ignore 时把 `roots.<id>` 覆盖规则按该 root 前缀展开）；`scanAuxFiles`/walk 分支改为 project 相对；补嵌套 root 的 include/ignore 规则测试。
- 状态: Open
- 复核: B 复核 Vue/样式侧影响；H 构造嵌套 root 的 include 用例。

### ANX-A06 `**/` 通配翻译错误：`**/generated/**` 匹配不到项目根级 `generated` 目录
- Severity: P2
- Module / File: `packages/core/src/discovery/ignore.ts:6-27`（`globToRegExp` 把 `**` 译为 `.*`，随后保留字面 `/`）；`packages/core/src/discovery/roots.ts:166-188`（同一实现副本）；`packages/core/src/config/builtin.ts:29`（内置 `**/generated/**`）
- 问题描述: `**` 语义应为「零或多级目录」，实现译成 `.*` 且不消费随后的 `/`，导致 `^.*/generated/.*$` 要求 `generated` 前必须有一个 `/`；项目根级的 `generated/` 目录及其文件永远不会被匹配。目录匹配也使用同一正则，故 `isDirectoryIgnored('generated')` 为 false，连目录剪枝都不发生。
- 触发条件: 项目根存在 `generated/`（如根级代码生成产物），使用默认配置 build/update。
- 实际行为: 内置忽略基线 `**/generated/**` 对根级 `generated/` 完全失效，`generated/*.ts` 被当作源码索引（证据 A5：`isFileIgnored('generated/noise.ts') === false`，`scanFiles` 结果包含该文件）；而 `src/generated/x.ts` 能被正确忽略——同一模式在不同深度行为不一致。
- 预期行为: docs/12 §12.5 的默认基线要求 `**/generated/**` 在任意深度（含根级）排除生成物；标准 glob（minimatch）语义如此。
- 影响: 生成代码进入索引，产生重复符号/假引用（正是 12.5 要避免的噪声），并影响 `filesCoverage`/`filesIgnored` 口径；用户自定义 `**/xxx/**` 规则同样在根级失效。
- 复现/证据: 测试 A5（`IgnoreMatcher` + `scanFiles` 实测）。静态：`ignore.ts:10-14`（`**` → `.*` 后 `index += 1`，`/` 仍在循环中按字面追加）；`roots.ts` 的 `globToRegExp` 同样问题（影响包发现模式匹配）。
- 根因: 手写 glob 转换未处理 `**/` 段和零级目录。
- 修复建议: 统一移植既有 glob 库或实现 `**/` → `(?:.*/)?`、`/**` 收尾 → `(?:/.*)?` 的转换；`ignore.ts` 与 `roots.ts` 共用一份实现；补根级/深层/带斜杠/不含斜杠的模式测试。
- 状态: Fixed（Round 2）。文件：`discovery/ignore.ts`（统一 `**/` → `(?:.*/)?` 实现）、`discovery/roots.ts`（复用共享实现）、`index/invalidation.ts`（复用共享实现）。
- 验证: `audit-fixes-a.test.ts` A06 3 项：`**/generated/**` 命中根级与嵌套 `generated/`，`**/*.d.ts` 命中根级声明文件，scan 排除根级 generated；`unit.test.ts`/`security.test.ts` 等 104 项通过。
- 复核: H 用标准 minimatch 行为对照；Lead 确认无回归风险。

### ANX-A07 committed 文件表不可读取时 update 判定为 fresh 并跳过（索引缺失/损坏被掩盖）
- Severity: P2
- Module / File: `packages/core/src/index/invalidation.ts:144-177`（`readCommittedFiles` 任何异常/缺库返回 `null`）；`:403-425`（`previousFiles === null` → `files = []`）；`:486-492`（无文件变化 → `mode = 'fresh'`）；`packages/core/src/index/build.ts:2362-2385`（fresh 直接跳过并返回 manifest 旧值）
- 问题描述: 失效判定把「没有可读的 committed 文件表」当作「没有文件变化」。当 `index.db` 缺失/损坏/Schema 不匹配、而 `manifest.json` 仍存在且元数据哈希相同时，update 会报告 `fresh (no changes)`，不重建也不报错。
- 触发条件: build 成功后删除/损坏 `.nexus/roots/<rootId>/index.db`（保留 manifest.json），执行 `nex update`。
- 实际行为: `classifyRootChanges` 返回 `fresh`/`files: []`，`dispatch` 跳过该 root；manifest 仍显示旧 `buildId`、`staleness: fresh`（证据 A2 实测 `skipped === true`）。
- 预期行为: 12.3.3/12.4 要求 DB 损坏 → E07/E19 或重建；`fresh` 的定义是「索引内容与已确认源文件版本一致」，无 DB 不可能为 fresh；不得把不可读状态静默当作无变化。
- 影响: 索引文件丢失后状态机与查询结果不一致（`status` 报 fresh，查询报 E01/E19），且 update 永远无法自愈；也掩盖磁盘/杀毒/权限导致的数据丢失。
- 复现/证据: 测试 A2（真实 build → 删 `index.db` → 直接调用 `classifyRootChanges(..., null)` 得 fresh → update 跳过）。静态：`invalidation.ts:522-525` 只在 `previousManifest !== null` 时读文件表，读到 `null` 时没有降级分支；`build.ts:2365` 的 fresh 分支不校验 DB 存在性。
- 根因: `previousFiles === null` 与「真的零变化」共用同一语义；classify 无「索引不可读」状态。
- 修复建议: `previousFiles === null` 时不得返回 fresh：manifest 存在但 DB 不可读 → `mode = full`（重建）或直接抛 E07/E19；`dispatch` 的 fresh 跳过前增加 DB committed 行存在性校验；补「删库后 update」测试。
- 状态: Fixed（Round 2）。文件：`index/invalidation.ts`（`previousFiles === null` 且 manifest 存在 → `mode=full`，reason `committed-files-unavailable`）。
- 验证: `audit-fixes-a.test.ts` A07：删除 `index.db` 后 update 不再 skipped，`mode=full`、buildId 更新且 DB 重建；`incremental.test.ts`/`recovery.test.ts` 通过。
- 复核: C 复核事务/状态机语义；H 独立验证。

### ANX-A08 枚举成员引用被标为 `dynamic-unresolved`（静态可判定关系被降级为动态）
- Severity: P2
- Module / File: `packages/core/src/index/mapping.ts:356-407`（映射不到声明的项目内 symbol 一律 `relationClass = 'dynamic-unresolved'`）；`:281-285`（`projectDefinitionSymbols` 包含 SCIP 的所有定义符号）；`packages/core/src/index/declarations.ts:388-401`（enum 只收集枚举本身，不收集成员）
- 问题描述: SCIP 为枚举成员生成独立定义符号；声明收集器不把枚举成员作为符号，因此 `scipToSymbolId` 没有它，而它属于 `projectDefinitionSymbols`（非 external）→ 落入 `localOrUnmappedReferences` 并以 `dynamic-unresolved`/`unresolvedReason: unmapped-project-symbol` 输出。枚举成员访问 `Color.Red` 是 TS 可静态判定的 `certain` 关系（docs/08 §8.1.1），不属于运行时动态。
- 触发条件: 索引含 `export enum Color { Red }` 且代码中使用 `Color.Red`。
- 实际行为: 该引用边 `relation_class = 'dynamic-unresolved'`，`confidence = 'unresolved'`，目标 `target_symbol_id = null`（证据 A10a 实测每条枚举成员引用均为 dynamic-unresolved）。
- 预期行为: 8.1.1 将「类型解析后的成员访问」列为 `certain`；至少应把成员引用归并到枚举符号（`certain`）或按 `heuristic`/mapping-unresolved 分类，不能标为 dynamic-unresolved。
- 影响: `unresolvedRate`（5.12）被系统性抬高，`certain` 引用面被低估；按 8.3 输出时枚举成员引用永远不会进入 certain 计数；影响 impact/references 的完整性展示（虽然已计入 unresolved，不是静默丢失，但分类语义错误）。
- 复现/证据: 测试 A10（真实 build + 直接 SQL 断言 `enumRefs.every(relationClass === 'dynamic-unresolved')`）。
- 根因: SCIP 定义符号域（全部定义）与声明符号域（不含枚举成员等）不一致，映射把「未建声明的项目内符号」统一当作动态。
- 修复建议: 扩展声明收集到枚举成员（symbolId 可用 enum 成员 nameChain；kind 可归并为 `var`/新 kind），或在映射阶段把成员符号映射到其容器枚举并标 `certain`；至少把 `unmapped-project-symbol` 从 `dynamic-unresolved` 拆出，按 8.1.3 `missReason: mapping` 单独统计。
- 状态: Open
- 复核: H 构造 enum/namespace 成员用例；D 检查输出分类口径。

### ANX-A09 重载/声明合并的多个 identity 只有一个能收到引用（其余 identity 引用恒为 0）
- Severity: P2
- Module / File: `packages/core/src/index/mapping.ts:336-338`（`if (current === undefined) scipToSymbolId.set(entry.symbol, assignment.symbolId)`：同一 SCIP symbol 只绑定第一个 assignment）；`packages/core/src/index/declarations.ts:304-320/350-372`（每个重载签名/合并声明各自成为一个 Symbol）
- 问题描述: 重载函数（多签名）或声明合并（同名 interface 两段）在声明侧产生多个 `symbolId`，但它们共享同一个 SCIP symbol；映射只把该 SCIP symbol 绑定到排序后的第一个 assignment，其余 identity 的 `references` 计数恒为 0。
- 触发条件: `export function pick(v: string): string; export function pick(v: number): number; …`（或同名 interface 两段），并在其他位置调用 `pick("x")`。
- 实际行为: `symbols` 中存在多个 `pick` identity，但 `references.target_symbol_id` 只出现其中一个（证据 A10b 实测 `pickWithRefs.length === 1`）；其余 identity 查询 `references` 为 0，`identityConfidence` 仍为 high。
- 预期行为: 5.2.3 `declarationLocator.overloadOrdinal` 表明重载是被建模的独立声明；8.3 要求计数与 partial 语义一致；至少应把同一 SCIP symbol 的引用按声明规则归属（或明确合并为一个逻辑符号并在 nameChain/ordinal 上体现），不能让同一逻辑函数的部分 identity 永远无引用。
- 影响: 以 symbolId 为入口的引用/影响分析对重载的其他签名给出「0 引用」的确定性结论（若查询按 symbolId 而非按名聚合），可能误判可安全删除；api-diff 对重载签名变更的引用面不完整。
- 复现/证据: 测试 A10（真实 build + SQL 断言 `pickSymbols.length > 1` 且只有一个 identity 出现在 `references.target_symbol_id`）。
- 根因: `scipToSymbolId` 是 symbol→单 ID 的 1:1 映射，而声明模型是 1:N。
- 修复建议: 允许 SCIP symbol 对应多个 symbolId（映射到「规范 ID + 其余为 alias/overload 关系」）；`references` 查询按重载集合聚合并在输出标注 ordinal；或让重载共享同一 symbolId（需要重新定义 canonical 不含签名文本，属 5.2 决策）。补重载/声明合并夹具。
- 状态: Open
- 复核: H 用真实重载调用构造对照；D 复核 api-diff 影响。

### ANX-A10 构建指纹不含 Vue 投影器/SFC 编译器版本（升级不触发全局重建）
- Severity: P2
- Module / File: `packages/core/src/index/analyzer.ts:11-29`（`VUE_PROJECTOR_VERSION`、`VUE_COMPILER_SFC_VERSION` 存在但不在 `ANALYZER_VERSION` 五元组）；`packages/core/src/index/fingerprint.ts:29-43`（`computeBuildFingerprint` 只接收 `analyzerVersion`）
- 问题描述: docs/12 §12.1 明确「Vue 投影器或 language-core 版本 → 全部 `.vue` 文件的投影与坐标转译，等效全局重建」；5.11 的 analyzerVersion 是五元组，但投影器实现版本（`vue-projector@1`）与 `@vue/compiler-sfc` 版本变化不会改变 `buildFingerprint`，也不会改变 `configHash`，因此 update 会继续跳过 root。
- 触发条件: 升级/修改 SFC 投影器实现或 `@vue/compiler-sfc` 版本（不改变 language-core/TS 版本），保留旧索引执行 update。
- 实际行为: `buildFingerprint` 不变，root 判定 fresh，旧投影结果与坐标映射继续被使用（[静态分析发现]，推导链：analyzer.ts 常量 → fingerprint.ts canonical 无该字段 → invalidation.ts 仅比较 analyzerVersion/JSON 五元组）。
- 预期行为: 12.1 要求等效全局重建；指纹应覆盖所有能改变结果的投影器/编译器版本。
- 影响: 升级后 `.vue` 引用、模板边、props 覆盖与坐标可能长期陈旧，且与「同指纹结果一致」承诺不符（指纹相同但结果会因实现升级而不同）。
- 复现/证据: 静态分析（无法在不改生产代码的情况下模拟升级）。`vue.test.ts` 只断言常量与安装包版本一致，不检查指纹输入。
- 根因: 指纹输入清单来自 5.11 五元组，遗漏投影器实现版本。
- 修复建议: 把 `VUE_PROJECTOR_VERSION` 与 `VUE_COMPILER_SFC_VERSION` 纳入指纹 canonical（可新增独立字段 `projectorVersion`，不改变五元组结构）；或纳入 `ANALYZER_VERSION` 并同步文档；补「常量变化 → 指纹变化」单测。
- 状态: Open
- 复核: B/H 交叉复核；Lead 确认是否需升 schemaVersion。

### ANX-A11 configHash 不含 `experimental` 与 `workspaces`，与 5.8.1「实验开关变化会改变 configHash」矛盾
- Severity: P2
- Module / File: `packages/core/src/config/merge.ts:104-129`（`effective` 仅包含 ignore/budgets/resources/output/style/architecture/surface/vue/commands，`configHash = sha256(stableStringify(effective))`）
- 问题描述: docs/05 §5.8.1 规定「`experimental` 段…实验开关变化会改变 `configHash`，因此切换后的第一次 `update` 会先做一次全量重建」；实现 `effective` 完全不含 `experimental`，也不含 `workspaces`（`roots`/`exclude`/`followTsReferences`）。因此切换 `experimental.fileFastPath` 或 `workspaces.followTsReferences` 时 `configHash`/`ignoreHash` 均不变（证据 A11 实测相等）。
- 触发条件: 修改 `.nexus/nexus.config.json` 中 `experimental.fileFastPath` 或 `workspaces.followTsReferences`，不修改源码，执行 update。
- 实际行为: `configHash` 不变 → `classifyRootChanges` 不触发 `config-merge` full rebuild；若恰有单文件改动，会直接走（或尝试走）快路径，而不是文档承诺的「第一次全量重建」。
- 预期行为: 5.8.1 的实验开关切换语义；12.1「配置合并结果变化 → 该 root 全局重建」。
- 影响: 开启快路径后的首次 update 不在全量基线上执行，`fastpath` 只能靠 `old-content-unavailable` 兜底（当前可自愈，但语义与文档不符）；`followTsReferences` 的变更完全不产生任何行为差异；`status`/`doctor` 无法解释配置差异。
- 复现/证据: 测试 A11（`resolveRootConfig` 前后 `configHash` 相等）。注意 `followTsReferences` 本身在实现中没有任何读取点（`grep` 仅 schema 默认值与 init 写入），见 ANX-A16。
- 根因: configHash 的输入是「分析相关 effective 子集」而非「文档定义的合并后配置」。
- 修复建议: 将 `experimental`、`workspaces`（至少 roots/exclude/followTsReferences）纳入 configHash 语义（或单独 `experimentsHash` 并让 classify 触发 full）；若认为 `experimental` 不应影响索引结果，则修改 5.8.1 表述并走文档评审——二选一，不能实现与规范各说一套。
- 状态: Fixed（Round 2）。文件：`config/merge.ts`（effective/configHash 纳入 `workspaces` 与 `experimental`）。
- 验证: `audit-fixes-a.test.ts` A11：切换 `experimental.fileFastPath`、`workspaces.followTsReferences`、`workspaces.roots` 均改变 configHash；`incremental.test.ts` 配置用例通过。
- 复核: Lead 复核「configHash 口径」；G 检查跨包配置契约。

### ANX-A12 构建指纹未记录 `ignoreHash`/内置忽略基线（12.5 明示要求）
- Severity: P2
- Module / File: `packages/core/src/index/fingerprint.ts:7-43`（`BuildFingerprintFields` 无 `ignoreHash`，canonical 无忽略摘要）；`packages/core/src/index/build.ts:1432`（`ignoreHash` 只写入 manifest，不进入指纹）；`packages/core/src/config/merge.ts:128-134`（`ignoreHash` 仅哈希 config 合并结果，`builtinIgnore` 单独暴露但不参与哈希）
- 问题描述: docs/12 §12.5 要求「构建指纹记录 `ignoreHash` 与忽略清单摘要」。实现的指纹字段集不含 ignoreHash；且内置基线（`BUILTIN_IGNORE_DIRS/FILES/GLOBS`）变化不影响 `ignoreHash`/`configHash`/`analyzerVersion`，因此升级内置忽略规则后旧索引的指纹不变。
- 触发条件: 修改配置 ignore（该变更经 configHash 已覆盖，风险较低）；或发布新版本修改内置忽略基线（`config/builtin.ts`）后对旧索引执行 update。
- 实际行为: 内置基线变化时指纹不变 → root 判 fresh 跳过；[静态分析发现]（无法在不改源码的前提下模拟内置基线变更）。
- 预期行为: 12.5 的指纹记录义务；内置基线变化应使扫描边界变化 → 全局重建（12.5「ignore/include/style.aliases 任一变化 → 全局重建」）。
- 影响: 边界规则随版本升级后旧索引继续按旧边界回答，`filesIgnored`/完整性范围与 manifest 指纹不可复核。
- 复现/证据: 静态分析。配置 ignore 变化已被 configHash 覆盖（无需重复报警）；缺口仅在内置基线。
- 根因: 指纹输入使用 effective 子集，未纳入 ignoreHash/内置基线摘要。
- 修复建议: 在 `BuildFingerprintFields` 增加 `ignoreHash`（= effective ignore + builtin ignore 的稳定摘要），并在 classify 中比较；manifest 保留现有字段。
- 状态: Fixed（Round 2）。文件：`index/fingerprint.ts`（`ignoreHash` 字段 + `computeIgnoreFingerprintHash` 含内置基线摘要）、`index/build.ts`（写入指纹；manifest 现有 `ignoreHash` 保留 config-only 语义，新增 `fingerprintIgnoreHash`）、`index/invalidation.ts`（`currentIgnoreFingerprintHash` 变化 → full，reason `ignore-fingerprint`）、`store/manifest.ts`（字段）。
- 验证: `audit-fixes-a.test.ts` A12 2 项：ignoreHash 变化改变 buildFingerprint 且 helper 含内置基线并确定性；`fingerprintIgnoreHash` 变化经 `classifyRootChanges` 判 `mode=full`/reason `ignore-fingerprint`；`unit.test.ts` 指纹用例通过。
- 复核: G 复核发布升级路径；H 复核状态机影响。

### ANX-A13 `rootSetHash` 进入指纹但 update 不比较它：根集合变化后未重建 root 的指纹永久滞后
- Severity: P2
- Module / File: `packages/core/src/index/fingerprint.ts:36`（`rootSetHash` 纳入 canonical）；`packages/core/src/index/invalidation.ts:403-464`（`classifyRootChanges` 从不比较 `previous.rootSetHash` 与 `currentRootSetHash`）；`:441-444` 注释自认「rootSetHash 参与指纹，移除的 root 由 doctor 报告」
- 问题描述: docs/05 §5.8 要求根集合变化时「其余 root 仅按文件变更做增量」；但 5.11 又把 `rootSetHash` 写入 `buildFingerprint`，且 12.2 要求增量与同源全量指纹一致。实现选择 5.8：不比较 rootSetHash、跳过未变化 root，于是这些 root 的 fingerprint 仍是旧 root 集合的哈希，与「新根集合下从零全量构建」的指纹不同。
- 触发条件: 多 root 工作区，在 `.nexus/nexus.config.json` 增加/移除一个 root（不改动既有 root 源码），执行 update；随后对既有 root 与「同源码 + 新根集」的全量构建做 12.2 比较。
- 实际行为: 既有 root 被跳过、manifest 指纹保持旧值；[静态分析发现] 12.2 门禁在 `buildFingerprint`/`manifest` 字段会失败（`verifyIncrementalEquivalence` 在相同 root 上比较两侧 manifest）。
- 预期行为: 5.8 与 12.2 对 root 集合变化的口径需要统一：要么未受影响的 root 也重算指纹（轻量写 manifest 或重建），要么把 rootSetHash 移出 fingerprint（只保留在 workspace 汇总）。
- 影响: 增量/全量门禁在合法的「增删 root」流程下不成立；`doctor` 与全量重建报告不一致；本次审计的 `gate:incremental` 未覆盖该场景（测试盲区）。
- 复现/证据: 静态分析（根集合与 12.2 的组合需要多 root 夹具，未在审计测试中实现以控制时间）。推导链：fingerprint.ts:36 纳入 → classify 不比较 → build.ts:2365 跳过 → 旧 manifest 保留旧 rootSetHash。
- 根因: 规范内部冲突（5.8 增量语义 vs 5.11 指纹输入），实现按 5.8 执行。
- 修复建议: 提交 20.6 架构问题（规范冲突），推荐：`rootSetHash` 不再进入每个 root 的 `buildFingerprint`，改为 workspace 级汇总字段；或根集合变化时对所有 root 做一次「仅重算指纹的轻量重建」。补多 root 增删的 12.2 门禁用例。
- 状态: Open（架构决策）
- 复核: Lead/G 复核规范冲突裁定；H 复核门禁口径。

### ANX-A14 import 绑定使用位置锚定（含路径）symbolId，边界规范符号指向「第一个导入文件」的 ID
- Severity: P2
- Module / File: `packages/core/src/index/mapping.ts:117-141`（带 `importAlias` 的声明一律 `computeAnonymousSymbolId`：含 path/startLine/startCol）；`packages/core/src/index/symbol-id.ts:22-40`；`packages/core/src/index/alias.ts:54-110`（边界绑定 `module+imported` 折叠到排序后的第一个 assignment 的 symbolId）
- 问题描述: docs/08 §8.4.2 规定导入绑定是别名、不是独立语义目标；同一 `module + imported` 的边界绑定应「合并为一个规范符号，不再为每个导入文件生成 #hash 变体」。实现为每个 Vue 导入绑定分配位置锚定 ID（路径+行列进入 canonical），并把边界规范符号选为「排序第一个导入文件的绑定 ID」——规范目标本身仍是路径/行号相关的身份，导入文件移动或上方增删行都会改变该 ID。
- 触发条件: 两个以上文件从同一外部模块导入同名符号（Vue 脚本），或某个导入文件被重命名/在其上方新增 import 行。
- 实际行为: 每个导入绑定在 `symbols` 中有独立 ID；`alias.ts:77-108` 只把其余绑定 redirect 到第一个绑定的 ID，该「规范符号」仍是位置锚定的（`mapping.ts:129-136`），重命名/行位移后 ID 变化。[静态分析发现；A10 的 SQL 数据可间接看到 import 绑定符号，但未单独构造重命名对照]
- 预期行为: 8.4.2 的规范边界符号应与文件位置无关（例如 `sha(rootId|module|imported|kind)`），per-file 绑定仅作为不可查询的 alias 或至少不进入外部身份；5.2.2 禁止把路径写进非匿名 symbolId 的 canonical。
- 影响: 引用外部组件的边界 target ID 会随无关文件编辑漂移（历史表出现无意义 retired/active），api-diff/历史查询噪声；与 8.4.2 的「规范符号」目标不一致。
- 复现/证据: 静态分析：`symbol-id.ts:29-38` 把 `input.path`、`startLine`、`startCol` 写入 canonical；`mapping.ts:129-136` 对 importAlias 无条件走该函数；`alias.ts:99-107` 首个绑定成为 canonical。测试侧 `fastpath.test.ts` 只验证别名折叠数量，不验证 ID 稳定性。
- 根因: 为让 Vue oracle 计数的顶层绑定「可查询」，复用了匿名位置锚定 ID，而没有为外部边界建立与位置无关的 canonical。
- 修复建议: 为 `importAlias` 生成 `sha256(rootId|kind|module|imported)` 的稳定 ID（或 `s_`+名字链+module），把 `declarationLocator` 保留 path/line；`alias.redirect` 的 canonical 选择一个稳定的代表（不依赖排序/路径）。与 B（Vue 适配）联合修改并补跨文件重命名测试。
- 状态: Open
- 复核: B 复核 Vue 绑定语义；H 构造重命名/行位移对照。

---

## P3

### ANX-A15 `readTsconfig`/`computeTsconfigHash`/`tsconfigStat` 忽略 `relativePath` 并硬编码 `<root>/tsconfig.json`
- Severity: P3
- Module / File: `packages/core/src/discovery/tsconfig.ts:25-36`（`relativePath` 只被回填到返回值，实际 `path.join(rootPath,'tsconfig.json')`）；`packages/core/src/index/invalidation.ts:289-316`（`tsconfigStat`/`computeTsconfigHash` 同样硬编码）；`packages/core/src/discovery/roots.ts:283-304` 传入 `tsconfigRelativePath`
- 问题描述: API 声称按 `relativePath` 读取 tsconfig，实现完全忽略该参数。当前 root 发现只把 `<root>/tsconfig.json` 视为 tsconfig（`roots.ts:284-288`），因此暂未产生用户可见错误；但 `RootCandidate.tsconfigRelativePath`、`readTsconfig(root, rel)`、`computeTsconfigHash(root, rel)` 的契约是误导的，未来接入非标准命名/嵌套 tsconfig 配置时会静默读错文件或判 `syntax-only`。
- 触发条件: 直接调用 `readTsconfig(root, 'tsconfig.alt.json')`（或被未来配置/夹具使用）。
- 实际行为: 返回 `ok:false` + `tsconfig.json not found`，即使 `tsconfig.alt.json` 存在且合法（证据 A4 实测）。
- 预期行为: 读取传入的相对路径（5.7 的 root 元数据含 tsconfig 路径；12.1 依赖 tsconfig 变化检测）。
- 影响: 当前为潜在缺陷/API 契约问题；非标准 tsconfig 命名或 per-root tsconfig 配置一旦启用会直接降级为 syntax-only，且指纹哈希错误（可能读空内容）。
- 复现/证据: 测试 A4；`tsconfig.ts:26` 与 `invalidation.ts:301-304` 的硬编码。
- 根因: 实现先于「相对路径」参数落地，参数未接线。
- 修复建议: 统一 `const tsconfigPath = path.resolve(rootPath, relativePath)`（相对 root 或 project root 需明确），`tsconfigStat`/`computeTsconfigHash` 复用同一解析；`roots.ts` 只传一次绝对路径或统一相对基准；补非标准命名 tsconfig 测试。
- 状态: Open
- 复核: G 复核配置契约。

### ANX-A16 `unresolvedReason` 使用文档枚举外的 `unmapped-project-symbol`，且外部引用被静默丢弃
- Severity: P3
- Module / File: `packages/core/src/index/mapping.ts:368-405`（`relationClass = targetMapped ? 'certain' : 'dynamic-unresolved'`，`unresolvedReason: 'unmapped-project-symbol'`；external 符号 `continue` 仅计数）
- 问题描述: docs/08 §8.1.3 规定 `missReason` 枚举（`dynamic-import`/`dynamic-path`/…/`mapping`/`package-boundary`/`unknown`）。实现使用 `unmapped-project-symbol`（不在枚举内，语义应属 `mapping`）；对 `!isExternalSymbol` 的 occurrence 标 `dynamic-unresolved` 并用自定义 reason；外部符号既不产边也不给 missReason（只计入 `externalReferences` 计数）。
- 触发条件: 查询 references 并检查 `unresolvedReason`；或存在指向外部库的引用。
- 实际行为: reason 码与文档枚举不一致；外部引用无逐条原因。[静态分析发现]
- 预期行为: 8.1.3 的稳定枚举；8.2/8.3 要求盲区与 partial 语义可解释。
- 影响: 跨命令/跨版本 reason 码契约不稳定，用户无法按文档枚举做机器判断；影响较小（计数仍存在）。
- 复现/证据: `mapping.ts:391-405`；docs/08 §8.1.3 枚举。
- 根因: 实现自定义 reason 未登记。
- 修复建议: 映射到文档枚举（`mapping`），需要更细粒度时按 20.6 登记新码并同步 docs/08、docs/23。
- 状态: Open
- 复核: D 复核输出契约。

---

## Info

### ANX-A17 确定性检查结论：输出排序与指纹排除项基本正确；DB 内仍有构建时间戳，12.2 只覆盖十项字段
- Severity: Info
- Module / File: `packages/core/src/index/build.ts:1110`（`vueFileMeta.generatedAt = startedAt`）与 `packages/core/src/store/schema.ts:151`（`vue_file_meta.generated_at`）；`packages/core/src/index/equivalence.ts:14-25`（12.2 十项字段清单，不含 `vue_file_meta`）
- 问题描述: 确定性正例：`assignIdentities`/`mapping`/references/edges 均按稳定键排序（`mapping.ts:103-107/467-476`），指纹排除 `builtAt`/`gitCommit`（`fingerprint.ts:29-43`），路径统一 POSIX 相对（`scan.ts:93/323-326`），文件表来自排序后的扫描结果。残余：`vue_file_meta.generated_at` 把构建时间写入权威 DB（与 5.11「时间只写 manifest 供人读」不完全一致），12.2 也不比较该表，故「逐字节一致」不覆盖它。
- 触发条件: 同一源码的两次构建比较 DB 全表（非 12.2 十项）。
- 实际行为: `generated_at` 不同；12.2 门禁仍通过。
- 预期行为: 若查询输出/派生契约会暴露该时间，应移出 DB 或明确排除在确定性承诺外；若仅是内部诊断，建议在 `readVueFileMeta` 文档注明。
- 影响: 低（当前未在 `symbol`/`references` 输出中暴露该字段；`dumpVueMap` 只读映射）。记录为设计限制，不阻断发布。
- 复现/证据: 静态分析；`vue_file_meta` 读取点仅 `store/read.ts:333-346`。
- 修复建议: 需要时把 `generated_at` 改为 build 级 manifest 字段或从查询面移除；在 12.2 文档中明确「十项之外的诊断表不在确定性承诺内」。
- 状态: Open（Info）
- 复核: 无需独立复核，Lead 归档。

---

## 测试覆盖盲区（与本次发现直接相关）

1. `packages/core/test/incremental.test.ts:71-104` 用伪造 `configHash/tsconfigHash` 验证「配置变化」；没有任何真实编辑 `package.json`/`tsconfig`（含 `extends`）/`ignore` 的用例 → A01/A11/A12 无回归覆盖。
2. `incremental.test.ts:121-141` 的 fresh no-op 用例不覆盖「DB 缺失/损坏但 manifest 存在」→ A07 无覆盖。
3. `incremental.test.ts:143-190` 的增量/全量对照只做新增/删除/重命名，不覆盖就地签名修改 → A04 靠 `fastpath-integration.test.ts:120-137` 的 twin 规避。
4. `fastpath-integration.test.ts` 的差分对照夹具（F21）没有环境/全局声明、重载、枚举成员、嵌套 root ignore 边界 → A02/A08/A09/A05/A06 无覆盖。
5. `fastpath.test.ts` 只测判定器纯函数，不测「单文件 SCIP 解析环境不等价」；`fastpath-cache.test.ts` 不覆盖 `.d.ts`/`typeRoots` 上下文丢失。

## Round 2 验证记录（2026-12-11）

- 修复测试：`npx vitest run packages/core/test/audit-fixes-a.test.ts` → 13/13 passed（含 H 复核的普通 `.ts` `declare global` 场景与 guard 单测）。
- 既有相关测试（最终代码上复跑）：`audit-fixes-a` + `fastpath.test.ts` + `fastpath-cache.test.ts` + `fastpath-integration.test.ts` + `incremental.test.ts` + `unit.test.ts` + `security.test.ts` → 117/117 passed。
- 扩面回归（A02 二次补强前，同一修复集合）：`recovery.test.ts` + `regressions.test.ts` + `integration.test.ts` + `graph.test.ts` + `vue-calls.test.ts` + `surface.test.ts` → 44/44 passed；A02 补强只改 fastpath 分支（默认关闭，fastpath-integration 已覆盖）。
- 扩面回归：`npx vitest run recovery.test.ts regressions.test.ts integration.test.ts graph.test.ts vue-calls.test.ts surface.test.ts` → 44/44 passed。
- `npm run typecheck` 退出 0；改动文件 `npx eslint ...` 退出 0。
- 预修复缺陷取证测试已移出 vitest glob，归档到 `docs/release-audit/evidence/tests/audit-agentA.test.ts`（断言的是修复前行为，仅作证据，不再纳入 `packages/core/test/**` 收集）。
- 本轮未修改既有测试断言；未 git commit/reset。
## 交付说明

- 修复回归测试：`packages/core/test/audit-fixes-a.test.ts`（13 项，`npx vitest run packages/core/test/audit-fixes-a.test.ts`）。
- 预修复取证测试已归档：`docs/release-audit/evidence/tests/audit-agentA.test.ts`（断言修复前缺陷行为，已移出 vitest glob）。
- 静态检查：`npm run typecheck` 退出 0；改动文件 `npx eslint ...` 通过。
- 未运行 `npm run build`/`npm pack`；未 git commit/reset。
