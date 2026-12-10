# Agent H — 独立对抗性复核与自建发现（ANX-H）

- 基准 Commit：`9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（审计开始 `git status --porcelain` 仅 `docs/release-audit/` 未跟踪；审计期间他人在工作区持续打补丁，见 §1.3 / §2.4）
- 环境：Windows 10 / Node v22.16.0 / 内置 `node:sqlite` / Vitest 5.1.0
- 方法：**不阅读、不依赖其他 Agent 的取证文件**；所有场景用自建的临时工程（`os.tmpdir()/anx-audit-h-*`）或自带最小夹具重新实现，全部跑真实构建/真实子进程/真实 git 仓库。
- 生产代码零修改；未改既有测试；未运行 `npm run build` / `npm pack`；未提交 git；实验目录收尾清理。
- 本轮新增取证测试（均以 `packages/core/test/audit-agentH-*.test.ts` 命名，断言的是**基线缺陷行为**；基线修好后这些断言会变红，属预期）：
  - `audit-agentH-crossval.test.ts`（A/B）
  - `audit-agentH-store.test.ts`（C）
  - `audit-agentH-gov.test.ts`（D）
  - `audit-agentH-own-index.test.ts` / `-own-store.test.ts` / `-own-edge.test.ts` / `-mcp.test.ts`（自建）
- 复跑命令：`npx vitest run packages/core/test/audit-agentH-crossval.test.ts packages/core/test/audit-agentH-store.test.ts packages/core/test/audit-agentH-gov.test.ts packages/core/test/audit-agentH-own-index.test.ts packages/core/test/audit-agentH-own-store.test.ts packages/core/test/audit-agentH-own-edge.test.ts packages/core/test/audit-agentH-mcp.test.ts`

---

## 1. 第一轮 P1 交叉验证（独立复现）

### 1.1 结论表

口径：**CONFIRMED** = 在基线 commit 上，我用自建夹具独立复现了报告描述的行为（不是"同意报告"，而是我自己观测到同一现象）。"工作区状态"是 2026-12-11 02:00 左右我对自己取证测试复跑的结果（当时工作区已有他人在改 `packages/*/src`，见 §1.3）。

| ID | 报告的主张 | 我的判定 | 我的证据（自建） | 02:00 工作区复跑 |
|---|---|---|---|---|
| ANX-A01 | 只改 package.json/锁文件时 update 判 fresh、指纹不变 | **CONFIRMED** | `XVAL-A01`：`skipped=true`、buildId/buildFingerprint 逐字节相同；`fingerprint.ts` 导出面不含 packageJson/lockfile 输入 | 已修复（root 不再 skipped） |
| ANX-A02 | fastpath 会把「环境声明不在单文件程序内」的 body-only 改动写成与全量不等价 | **CONFIRMED** | `XVAL-A02`：`fastpath-applied` 后与零起点全量构建比对，`references` 不等价 | **仅部分修复**（见 §1.2） |
| ANX-A03 | 身份迁移无 E1–E6 证据，恒 high，无 low/E21 | **CONFIRMED** | `XVAL-A03`：全部 `high` + `['same-build']`；重命名+改写后新 ID 仍 `same-build`；无任何 `low`；`assignIdentities` 新声明单元级验证 | 仍存在 |
| ANX-B01 | 外部 npm 导入产生假依赖边/假跨包边 | **CONFIRMED**（两种形态） | `XVAL-B01a`：单 root → `{depType:import, dynamic-unresolved, target-not-covered}`；`XVAL-B01b`：monorepo 提升 → `cross-package/isCrossRoot + package-boundary:root-not-indexed`，且进入 `deps.data.crossRootEdges` | 已修复（外部包不再产边） |
| ANX-B02 | 模板 fallback 把按名匹配标 certain（v-for 别名遮蔽必填 prop） | **CONFIRMED**（集成+单元） | `XVAL-B02`：真实 SFC（必填 prop `title` + `v-for="title in titles"`）在别名位置 line 8 col 15 产出 `certain/template:template-binding`；`XVAL-B02-unit`：直接调用 `collectTemplateFallbackEdges` 对 `title` 返回 `certain` | 已修复（改为 `heuristic`） |
| ANX-C01 | `after-commit-before-flip` 崩溃后 `symbol_id_history` 残留被丢弃 build 的变更 | **CONFIRMED** | `XVAL-C01`：真实子进程 SIGKILL（Windows 上退出码 1、无 signal 标记），DB 留 `pending`；恢复后仍提交的 `beta` 历史行被标 `retired`，仅存在于被丢弃 build 的符号仍 `active` | 已修复（恢复时对账历史） |
| ANX-C02 | `pruneBuilds` 删除活跃读者正在使用的 build，查询静默 0/部分行 | **CONFIRMED** | `XVAL-C02`：`openReadStore` 后连做 2 次 build；同一 reader `countSymbols=0`、`readSymbolsForFile=[]`，`store.build.buildId` 仍指向已不存在的 build（`build_record` 计数 0） | 已修复（打开即 BEGIN 快照） |
| ANX-D01 | 多 root 下按 root 受限的 Surface 差分把未变 root 判 `root-removed` breaking | **CONFIRMED**（核心+e2e） | `XVAL-D01`：`diffCurrentSurface({rootId:'h-ui'})` 的 breaking 里全为 `h-lib/root-removed`；`XVAL-D01b`：真实多 root git 仓库 + postflight → `exit.blocking=true, code=1` | 已修复 |
| ANX-D02 | search 静默截断 200 符号 / 100 文件且 `truncated=false` | **CONFIRMED** | `XVAL-D02`：230 符号 → 200 条、130 文件 → 100 条；`truncated=false`、`nextCursor=null`、`counts.total=200` | 已修复（`truncated=true` 且 total 完整） |
| ANX-D03 | 参数顺序变化 / 返回收窄判 ambiguous，默认 `--fail-on breaking` 不阻断 | **CONFIRMED**（diff+CLI） | `XVAL-D03`：两种变化均 `ambiguous/signature-changed`、`breaking=0`；`XVAL-D03b`：真实 CLI `api-diff --fail-on breaking` 退出 0 | 仍存在 |
| ANX-D04 | `api-snapshot --root <one>` 覆盖整份 baseline，丢其他 root | **CONFIRMED** | `XVAL-D04`：完整 2-root baseline 后写 `rootId:'h-ui'`，文件 roots 只剩 `['h-ui']`，`@h/lib` 消失 | 已修复（保留其它 root） |
| ANX-D05 | git 非 ASCII 路径未解码，postflight 静默丢弃并退出 0 | **CONFIRMED** | `XVAL-D05`：`git diff --name-status` 输出含 `\346` 转义；postflight `changed.files=[]`、无 breaking、退出 0，notes 只有 "outside every selected root" | 已修复（非 ASCII 路径进入 changed） |

合计：**13/13 CONFIRMED，无 REFUTED，无 PARTIAL**（A02 的"部分"是指修复不完整，不是原报告不成立）。

### 1.2 对 ANX-A02 修复完整性的独立反证（重要）

02:00 工作区里 `fastpath-runtime.ts` 已加入 `declarationFiles: tsconfig.fileNames.filter(f => f.endsWith('.d.ts'))` 与「空 symbol occurrence 一律 fallback」的守卫。但我的独立夹具不使用 `.d.ts`，而是**普通 `.ts` 模块里的全局声明**，因此仍能稳定复现不等价：

```text
src/env.ts      declare global { var NEXUS_MAGIC: number; }  export {};
src/calc.ts     export function calc(value:number){ return value + 1; }
                →（仅函数体内） return value + NEXUS_MAGIC;
src/consumer.ts import { calc } from './calc.js';
```

`NEXUS_FILE_FASTPATH=1`：全量 build（写入快照）→ 上述 body-only update（日志 `fastpath-applied`）→ 复制同一源码零起点全量 build → `verifyIncrementalEquivalence` 失败，差异字段含 `references`。
命令：`npx vitest run packages/core/test/audit-agentH-crossval.test.ts -t XVAL-A02`（该用例断言基线缺陷，故现在仍绿；关键断言是 `fastpath-applied` + `references` 在 failing 字段中）。
建议修复：单文件程序应纳入 root 内所有可能提供全局/环境声明的非输出源码（含 `declare global` 的 `.ts`），或把守卫扩展为「变更文件中任一 occurrence 的解析目标发生变化即 fallback」。

### 1.3 审计期间工作区被并发修改的说明

审计开始时工作区仅 `docs/release-audit/` 未跟踪；01:44–02:00 期间 `git status` 出现 18 个 `packages/*/src` 修改与 `audit-fixes-a/b.test.ts` 等新增文件（HEAD 仍为 `9ae1f7a`）。因此上表"我的判定"针对基线 commit；"工作区状态"是针对**当时未提交补丁**的独立复跑。所有修复状态以我 02:00 复跑为准，仅用于给主 Agent 跟踪，不改变基线判定。

---

## 2. 自建发现（ANX-H）

### ANX-H01 索引不可读（缺失/损坏/Schema 不符）被回答成「符号不存在」，search 返回成功空集
- Severity: **P2**
- Module / File: `packages/core/src/query/service.ts:514-519`（`openReadStore === null` 只记 note 后 `continue`）、`:552-557`（循环后 `firstSymbol === null` → `throw E05 'symbol does not exist'`；references 同构于 `:645-655`）；对照 `docs/12-indexing.md` §12.4.1（`failed` 状态禁止查询、必须返回 E19/E02）、`docs/16` E05（必须区分「确认不存在」与「索引未覆盖」）。
- 问题描述: 查询层把「没有任何可读的 committed 索引」与「在该索引里查不到这个符号」合并成同一结果。`status`/状态机已经知道 root 不可用（缺失 DB → `failed`；损坏或 Schema 不符时因只看 manifest 仍报 `fresh`），但 `symbol`/`references` 仍以 `E05` 断言"符号不存在"，`search` 则以成功响应返回 0 命中且 `truncated=false`。
- 触发条件: 已有 manifest 与已提交 build，但 `index.db` 被删除 / 被替换为垃圾 / `meta.schema_version` 被改成旧版本；随后执行 `symbol`、`references` 或 `search`（CLI 与 MCP 共用同一查询层）。
- 实际行为（实测）:
  - missing DB：`status.roots[0].staleness = failed`；`symbol alpha` → `E05 "no symbol named alpha in the selected roots"`；`references` → E05；`search alpha` → 成功，`items=[]`、`truncated=false`、`staleness=failed`、notes 含 `no committed index` 与 `no matches`。
  - corrupt DB：`status.roots[0].staleness = fresh`；`symbol`/`references` → E05；`search` → 成功空集，`staleness=fresh`。
  - schema=3 DB：同上（fresh + E05 + 成功空集）。
  - 对照：同一状态下 `deps` 正确抛 `E01`（说明并非所有命令都这样）。
- 预期行为: 无可读索引属于 E01/E06/E07/E19 族，**不得**返回 E05"确认不存在"；`failed` 状态必须拒绝回答（12.4.1），`fresh` 也不得在 DB 不可读时成立。
- 影响: 对 Agent/CI 来说，"符号不存在"是最强的负证据结论之一；在索引丢失、杀毒软件误删、Schema 升级、磁盘损坏等都会把"查不到"伪装成"确认不存在"，直接破坏 docs/01 §1.2 的负证据纪律。`search` 的成功空集还会被当作"确实没有匹配"。
- 复现/证据: `packages/core/test/audit-agentH-own-store.test.ts`（3 个变体，全部通过=缺陷成立）。命令：`npx vitest run packages/core/test/audit-agentH-own-store.test.ts`。
- 根因: `openReadStore()` 用 `null` 同时表示"库不存在/打不开/Schema 不符/无 committed 记录"四件事，调用方没有把 `null` 升级为索引级错误；`querySymbol`/`queryReferences` 的兜底错误固定为 E05；`querySearch` 的 note 不进入错误通道。`status` 的 `fresh` 判定只依赖 manifest + 文件哈希，缺少"DB 可读"校验（与 ANX-A07 的 update 路径同源但触发在查询侧）。
- 修复建议: 在 `prepareContext`/`selectScope` 后统一校验每个被选中 root 的 committed DB 可读性：不可读 → E19（有 manifest 无 committed）或 E01（无 committed）或 E07（integrity 失败）或 E06（schema 不符），并让 `search` 以 error 返回而不是空集；`status` 在 `fresh` 判定中增加一次只读 open + committed 记录校验。补「删库/坏库/旧 schema 后查询」回归。
- 状态: Open（02:00 复跑仍存在）
- 复核: 与 ANX-A07（update 在库不可读时判 fresh 跳过）和 ANX-C18（schema 不符被折叠为 E01）同族但触发命令与观测不同：本条是 **查询层把不可读索引答成 E05**，并额外覆盖 `search` 成功空集、损坏库 `status=fresh`。建议与 A07/C18 合并为同一修复批次，但不要当作同一条重复发现关闭。

### ANX-H02 仅含 `.vue` 的 package 被判定「没有合法 tsconfig」而无法 init/build（E15）
- Severity: **P3**（边界/文档；不是所有 Vue 项目的常态）
- Module / File: `packages/core/src/discovery/tsconfig.ts:53-69`（`usable = errors.length === 0`；TS 对"无输入"报 TS18003）、`packages/core/src/discovery/roots.ts:272`（`!tsconfig?.ok` → reason "invalid tsconfig.json"）、`:361-362` 与 `packages/core/src/init.ts:168`（`E15 no indexable root found` + `reason: no candidate has a valid tsconfig.json`）。
- 问题描述: docs/01 Ⅰ.3 承诺 Vue 3 SFC 支持，docs/04 的 Vue 管线也以 `.vue` 为一等输入；但当某个 package 的 tsconfig 只包含 `.vue`（典型的纯组件库）时，TypeScript 的 `parseJsonConfigFileContent` 因"无 TS 输入"返回 TS18003 诊断，`readTsconfig().ok` 变 false，该 root 被判为"tsconfig 无效"，`init` 直接 E15，`build` 也无从进行。实际 tsconfig 语法/编译选项完全合法。
- 触发条件: package 的 `tsconfig.json` 的 `include` 只匹配 `.vue`（例如 `["src/**/*.vue"]`），且没有 `.ts/.tsx/.d.ts` 输入；执行 `nex init` / `nex build`。
- 实际行为（实测）: `readTsconfig` → `ok:false`、`errors:["No inputs were found in config file ... Specified 'include' paths were '["src/**/*.vue"]' ..."]`、`fileNames:[]`；`runInit` 抛 `E15`，`reason` 为 `no candidate has a valid tsconfig.json`；加入一个 `src/main.ts` 并把它写进 `include` 后，同一工程正常索引（`.vue` 作为 aux 文件进入）。
- 预期行为: 至少把「tsconfig 合法但没有 TS 输入、存在 `.vue` 输入」与「tsconfig 真的无效」区分开（前者应可用 vue-tsc 语义；至少给出准确原因并允许显式 root 声明），或在 docs/24 明确声明"仅含 `.vue` 的 package 不在支持范围"。
- 影响: 纯 Vue 组件库/设计系统（本产品最典型的目标形态之一）无法初始化；错误信息把合法 tsconfig 说成"无效"，会误导用户去改 tsconfig。
- 复现/证据: `packages/core/test/audit-agentH-own-edge.test.ts` → `ANX-H02`（`npx vitest run packages/core/test/audit-agentH-own-edge.test.ts -t ANX-H02`）。
- 根因: root 可索引性判定复用「TS 是否有输入」作为 tsconfig 有效性判据，未把 `.vue` 计入候选输入；E15 的 reason 文案复用同一结论。
- 修复建议: 在 root 发现阶段区分 `tsconfig-parse-error` 与 `tsconfig-no-ts-inputs`；后者若 root 内存在 `.vue` 文件则允许作为 root（Vue 管线本就把 `.vue` 作为 aux 文件发现），或要求用户显式 `--roots`/`workspaces.roots` 声明并给出针对性提示；同步 docs/24 已知限制。
- 状态: Open（边界/文档类，按章程 §3 "明确不支持的边界" 处理亦可，但错误文案与 docs/01 Ⅰ.3 需要澄清）
- 复核: 建议由主线确认该形态是否在支持范围内；若在，按缺陷修；若不在，更新 docs/24 与 E15 文案。

### ANX-H03 函数参数/局部变量的引用被系统性记为 `dynamic-unresolved`（ANX-A08 的同类机制，触发面远大于枚举成员）
- Severity: **P2**（与 ANX-A08 同根因；本条提供更普遍的触发证据，建议与 A08 合并修复，不单独计一条重复发现）
- Module / File: `packages/core/src/index/mapping.ts:356-407`（映射不到声明索引的项目内符号 → `relation_class='dynamic-unresolved'`, `confidence='unresolved'`, `unresolved_reason='unmapped-project-symbol'`）；`packages/core/src/index/declarations.ts` 不收集参数/局部变量为 Symbol；对照 `docs/08` §8.1.1（"同文件标识符引用"属 `certain`；`dynamic-unresolved` 仅限运行时行为）。
- 问题描述: SCIP 会为函数参数与局部变量生成定义符号，它们属于 `projectDefinitionSymbols` 但不在声明索引里，于是被统一归入 `dynamic-unresolved`。这不是动态关系，而是最典型的可静态判定引用。
- 触发条件: 任意含参数/局部变量的函数体，且这些名字被引用。
- 实际行为（实测，单文件）:
  ```ts
  export function calc(amount: number, rate: number): number {
    const subtotal = amount * rate;
    const tax = subtotal * 0.2;
    return subtotal + tax + amount;
  }
  export const useIt = (): number => calc(2, 3);
  ```
  `references` 表 7 条：6 条对参数/局部变量的引用全部 `dynamic-unresolved / unmapped-project-symbol`，仅 `calc(2,3)` 为 `certain`；一个"1 文件 1 导出函数无外部引用"的最小工程也出现 `refs=1, resolved=0, unresolved=1`（唯一引用是参数 `a`）。
- 预期行为: 同文件参数/局部变量引用应计为 `certain`（或至少 `direct` 的局部引用），或在不建模为 Symbol 时归入 `missReason: mapping` 的**非动态**桶；不得用 `dynamic-unresolved` 冒充"运行时不可判定"。
- 影响: `coverage.unresolved` / `unresolvedRate` 被函数体内部引用系统性抬高（几乎每个函数都贡献若干条），`certain` 计数被低估；agent 会把"参数引用"误读为动态盲区。ANX-A08 已就枚举成员报告同一机制，本条说明该机制在正常代码里普遍存在，修复优先级应提高。
- 复现/证据: 上述最小工程可用任意临时工程复现（本报告 §0 的临时沙箱脚本，已清理）；核心断言同 ANX-A08（`unmapped-project-symbol` → dynamic-unresolved）。未单独新增测试文件（避免与 A08 重复），建议 A08 修复时把本用例加入回归。
- 根因: `projectDefinitionSymbols`（SCIP 全部定义）与声明索引符号域不一致；`localOrUnmappedReferences` 统一以 dynamic-unresolved 输出。
- 修复建议: 与 A08 合并：把 `unmapped-project-symbol` 从 `dynamic-unresolved` 拆出（`relationClass` 仍 certain/heuristic 中择一 + `missReason: mapping`），或将参数/局部变量建模为局部引用（不进入对外 references，但计入 `confidence=direct` 的静态引用或单列 `localReferences` 计数）。
- 状态: Open（02:00 复跑仍存在；enum/member 同源未修）
- 复核: 由 A08 负责人合并复核；本条不单独计入"新的独立缺陷"统计，除非主 Agent 认为参数/局部变量需要独立条目。

---

## 3. 附加独立佐证（非本轮指定 P1，不另立 ID）

- **ANX-A04（就地声明内容修改时增量≠同源全量）**：我用自建最小夹具独立复现，02:00 仍存在：
  - `export interface Shape { width: number }` → 增加 `height?: number` → update 后 `Shape` 保持旧 ID；同源码零起点全量构建得到不同 ID（`symbols`/`identity` 不等价）。
  - Vue SFC：`const label = 'one'` → `'two'` 且新增顶层 `function greet` → update 后组件/`label` 保持旧 ID；零起点全量构建得到新 ID（组件 `structuralFingerprint` 覆盖全部顶层声明，`const` 初始值文本也进入指纹）。
  证据：`packages/core/test/audit-agentH-own-index.test.ts` 的 `type-only declaration edit` 与 `Vue SFC script + template body edits` 两例（设计为断言这两类**不**等价）。结论与 A04 一致：这是 12.2 门禁与 5.2.5.10 的架构冲突，不是新缺陷。

---

## 4. 尝试过且通过的场景（负证据）

以下均用自建夹具实测通过，未发现偏离规范的行为；对应测试见括号。

| 场景 | 观测结果 | 测试 |
|---|---|---|
| 确定性：同内容、不同绝对目录、不同文件创建顺序 | `buildFingerprint`、surfaceHash、symbols/references/files 行集合逐字节一致 | `own-index` determinism |
| CRLF 与 LF 仅行尾差异 | update 判 fresh（skipped），指纹不变（docs/05 §5.4） | `own-index` CRLF |
| 增量=全量：body-only 修改 / 新增文件 / 删除文件 / 文件重命名 / 文件移动 / tsconfig include 变更（触发全量重建） | `verifyIncrementalEquivalence` 十项字段全等 | `own-index` 6 例 |
| 特殊路径与标识符：空格、`#`、`%`、中文路径/目录、中文与 `$`/`_` 标识符 | 全部被索引，`querySymbol` 返回正确 `path`，`search` 命中 | `own-edge` NEG-3 |
| 目录 junction 指向项目外 | 外部文件不被索引（files=1，外部符号 E05），不读取外部源码 | `own-edge` NEG-2 |
| 嵌套 root 的 tsconfig `include: ['../shared/**/*.ts']` | 兄弟 root 文件被拒绝，`coverage.filesOutsideRoot=1`、`filesSkipped=1`（边界可见） | `own-edge` NEG-1 |
| 异常 git 状态：仓库无 commit、暂存的重命名（R） | 无 commit → E00（明确错误）；重命名被正确解析为 `status:'R', oldPath` | `own-edge` NEG-4 |
| 并发索引：两个独立进程同时 build 同一 root | 两者都成功（锁串行化），最终同一 `buildFingerprint`、`status=fresh`、40 文件一致 | 手工并发 CLI 复现（见 §6 命令记录） |
| MCP 不可信参数：`../` / 绝对路径 target（deps/impact/context）、越界 depth/contextLines、超长 term、未知 keys、`__proto__` payload、伪造 root id | 不读取/不泄漏项目外文件；未知 root → E16；越界/类型错误 → schema 拒绝；无原型污染 | `audit-agentH-mcp.test.ts` 5 例 |
| read-only MCP | 只注册 7 个工具，`refresh` 不可调用 | `audit-agentH-mcp.test.ts` MCP-5 |
| 默认忽略/敏感文件/大文件跳过 | 本轮未发现异常（未单独构造巨型文件） | — |

未覆盖/未验证（留给主 Agent 判断）：50k+ 规模性能、SCIP 版本升级矩阵、`.ts` 配置授权执行全链路（F17 夹具已有，未复跑）、发布/安装自洽（Agent G 范围）、Vue 模板调用（docs 明确 out-of-scope）。

---

## 5. 与其它发现的边界说明（避免重复计数）

- H01 与 **A07**（update 在库不可读时判 fresh 跳过）、**C18**（schema 不符被折叠为 E01）：同属"DB 不可读"族，但本条是**查询命令**返回 E05/成功空集且 `status` 在损坏库上仍 `fresh`，触发与观测不同；修复可合并，发现不应互相覆盖。
- H03 与 **A08**：同一机制（`unmapped-project-symbol` → dynamic-unresolved），本条给出参数/局部变量这一普遍触发形态；建议合并修复，不重复计数。
- A02 部分修复的反证（§1.2）应回填给 A02 负责人，不应把 A02 标 Fixed。

---

## 6. 复现命令与证据路径汇总

```bash
# 13 项 P1 交叉验证（基线缺陷断言；基线修正后部分会变红）
npx vitest run packages/core/test/audit-agentH-crossval.test.ts
npx vitest run packages/core/test/audit-agentH-store.test.ts
npx vitest run packages/core/test/audit-agentH-gov.test.ts

# 自建发现与负证据
npx vitest run packages/core/test/audit-agentH-own-index.test.ts
npx vitest run packages/core/test/audit-agentH-own-store.test.ts
npx vitest run packages/core/test/audit-agentH-own-edge.test.ts
npx vitest run packages/core/test/audit-agentH-mcp.test.ts

# 并发索引（手工，两个进程同时 build 同一 root）
# 1) 建工程并 init；2) 同时启动两个 `node packages/cli/dist/main.js build`
# 观测：两者均成功，status --format json 指纹一致、文件数一致
```

清理：所有 `os.tmpdir()/anx-audit-h-*`、`anx-audit-*-*` 临时工程由测试 `afterAll` 删除；`fixtures/local/audit-H/` 探针脚本在收尾时删除；未触碰仓库 `.nexus/` 与其它 fixtures。

## 7. 统计

| 类别 | 数量 |
|---|---|
| 指定 P1 交叉验证 CONFIRMED | 13（A01、A02、A03、B01a、B01b、B02、C01、C02、D01、D02、D03、D04、D05） |
| 指定 P1 REFUTED / PARTIAL | 0 / 0 |
| 新发现（本报告 ID） | 3（H01 P2、H02 P3、H03 P2-与A08合并） |
| 其中 P0 / P1 | 0 / 0 |
| 附加佐证（不另立 ID） | A04（1 类，2 个触发形态） |
| 明确通过（负证据）场景组 | 11 组 |
