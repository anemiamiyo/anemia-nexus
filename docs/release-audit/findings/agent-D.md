# Agent D 审计发现 — 变更审计 / 查询 / 公共 API 治理

- 审计基线：`9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`，Node v22.16.0，Windows
- 审计范围：`packages/core/src/audit/**`、`packages/core/src/query/**`、`packages/core/src/surface/**`，相关测试（audit / surface / fuzzy / reuse / regressions / unit）
- 方法：逐文件通读 + 调用链追踪；端到端夹具实验（隔离临时目录，`.nexus/test-tmp/agentd-*`，已清理）；证据测试文件 `packages/core/test/audit-agentD.test.ts`（15 项，全部通过，断言的是**当前行为**）
- 生产代码零修改；未执行 build / pack / git 写操作
- 标注「静态分析发现」的条目由代码路径推导，未经运行时复现；其余均有测试/命令输出证据

## 汇总

| ID | 级别 | 标题 | 证据类型 |
|---|---|---|---|
| ANX-D01 | P1 | 按 root 受限的 Surface 差分把其它 root 全部判为 `root-removed` breaking（postflight / api-diff --root / impact --root） | 运行时复现 |
| ANX-D02 | P1 | `nex search` 符号截断 200 / 文件截断 100，`truncated=false`、`counts.total` 声称完整 | 运行时复现 |
| ANX-D03 | P1 | api-diff 把参数顺序变化 / 返回类型收窄 / 参数类型放宽一律判 `ambiguous`，默认 `--fail-on breaking` 不阻断 | 运行时复现 |
| ANX-D04 | P1 | `nex api-snapshot --root <id> --yes` 用单 root 覆盖整份基线，静默丢弃其它 root | 运行时复现 |
| ANX-D05 | P1 | `git diff` 路径被 Git quoting 后未解码，非 ASCII 路径改动被 postflight 静默丢弃 | 运行时复现 |
| ANX-D06 | P2 | context 包静默截断 tests/docs/similar 且返回不可消费的 `nextCursor` | 运行时复现 |
| ANX-D07 | P2 | preflight 的 similar 与 `nex similar` 数据基准不一致（0.55 过滤 / top10 静默） | 运行时复现 |
| ANX-D08 | P2 | `surface.manual` internal 覆盖导出符号时无冲突提示，Surface 条目静默消失 | 运行时复现 |
| ANX-D09 | P2 | `nex api-diff` 读取上次构建的 surface，不检查陈旧度，可对未重建的 breaking 改动给出绿色差分 | 运行时复现 |
| ANX-D10 | P2 | impact 在 Surface 证据不可用时仍降级风险（High→Medium），且 per-root note 被 `impactData` 丢弃 | 运行时复现 |
| ANX-D11 | P2 | postflight 完全忽略未跟踪文件（git diff 语义），新增 API 无法进入报告 | 运行时复现 |
| ANX-D12 | P2 | E05 把 not-covered / analysis-failed 合并成 not-found，并输出 `evidence.covered=true`；空查询结果无 `reason` 码 | 运行时复现 |
| ANX-D13 | P2 | `readDependencies(limit=20000)` + 内存过滤导致大型仓库 impact/deps 静默漏报（静态分析发现） | 静态分析 |
| ANX-D14 | P3 | postflight `test-coverage-missing` 固定标 `origin: introduced`，把既有测试缺口归因给本次变更 | 静态分析 |
| ANX-D15 | P3 | verify 输出摘要 4000 字符静默截断，`truncated` 仅覆盖 maxBuffer 场景 | 静态分析 |
| ANX-D16 | P3 | search 符号命中不带 `match` / `score` 标签，模糊/路径回退命中与精确命中不可区分 | 运行时复现 |
| ANX-D17 | P3 | `similar --scope public` / 重复巡检使用 `symbol.isPublic` 而非 Surface 归属 | 静态分析 |
| ANX-D18 | Info | duplicates 候选对仅按名称词干分桶，阈值 ≥0.7 时可能漏掉靠编辑距离达阈值的对（启发式，无完整性承诺） | 静态分析 |
| ANX-D19 | P3 | 多 root 的 impact/preflight `docs` 只保留第一个 root 的结果 | 静态分析 |
| ANX-D20 | Info | postflight 的重命名/删除符号归属在「先重建后审计」流程下必然 `unidentified`（规范允许，记录限制） | 静态分析 |

---

### ANX-D01 按 root 受限的 Surface 差分把其它 root 全部判为 `root-removed` breaking
- Severity: P1
- Module / File: `packages/core/src/audit/postflight.ts:520`（runPostflight）、`packages/core/src/surface/service.ts:257`（diffCurrentSurface）、`packages/core/src/surface/service.ts:75-78`（createSurfaceSnapshot 的 rootIds）、`packages/core/src/surface/diff.ts:244-270`（diffSnapshots 的 root-removed 分支）、`packages/cli/src/cli.ts:1131-1136`（api-diff 传 `context.root`）、`packages/cli/src/cli.ts:357`（全局 `--root`）、`packages/core/src/audit/impact.ts:811`（impact 传 `rootId`）
- 问题描述: `createSurfaceSnapshot({rootId})` 只生成该 root 的当前快照；`diffSnapshots` 对「baseline 有、current 无」的 root 逐条导出 `breaking: root-removed`。于是任何按 root 受限的差分都会把**未参与本次差分的兄弟 root 的整份公共 Surface** 判为 breaking。postflight 在主循环里对每个有改动的 root 分别调用 `diffCurrentSurface({rootId, base})`，而 base 读取的基线包含全部 root，因此多 root 仓库只要有任何改动，就会对其它每个 root 的每条导出产生 breaking 假阳性。
- 触发条件: 多 root 工作区 + 已写入包含多个 root 的 `nexus.baseline.json` + 任一 root 有 Git 改动后运行 `nex postflight`；或 `nex api-diff --root <id>`；或 `nex impact --root <id>`（impact 的 `surface.diff` 字段同样包含这些伪 breaking 项，若同名 Surface 条目在受影响集合中还会把 `diffLevel` 抬成 `breaking`、风险抬成 `Critical`）。
- 实际行为: 未改动的 `f14-lib` 的全部导出被报告为 `breaking / surface-removed / root-removed`，postflight 产生 `surface-breaking` finding 并 exit 1；`nex api-diff --root ui` 同样 exit 1。
- 预期行为: 按 root 受限的差分应只比较被请求的 root（过滤 baseline.roots 到相同 root 集合），或当前快照始终覆盖全部 root、按 root 分别判定；未改动 root 不应出现在结果中（docs/06 §6.3 按 root 分段、§6.4 只对真实变更分级）。
- 影响: 多 root（Phase 08 的正式能力）下 postflight/CI 门禁系统性假失败；全局 `--root`（`cli.ts:357`）对 api-diff 直接生效；impact 报告被污染甚至误判 Critical。
- 复现/证据: `packages/core/test/audit-agentD.test.ts` → "reports every unchanged sibling root as a breaking root-removed surface diff"：F14-multi-root，基线三 root，仅改 `packages/ui/src/button.ts`，postflight 输出 `surfaceDiff.breaking` 含 `rootId=f14-lib`、`code=root-removed`，`exit.code=1`；`git diff --name-status HEAD` 仅 button.ts。
- 根因: 差分函数假设 current 与 baseline 的 root 集合同构，但 `createSurfaceSnapshot` 支持 root 子集而 `diffSnapshots` 没有做「比较范围」参数。
- 修复建议: `diffCurrentSurface` 在 `options.rootId` 存在时把 baseline.roots 过滤为同一 rootId（或按 root 逐个 diff 后合并）；补充多 root postflight / `api-diff --root` 回归测试。
- 状态: Fixed（`packages/core/test/audit-fixes-d.test.ts` 覆盖；多 root 回归）
- 复核: 待 G 独立复核（多 root 夹具 + `--fail-on breaking` 的 CI 行为）

### ANX-D02 `nex search` 符号/文件命中静默截断
- Severity: P1
- Module / File: `packages/core/src/query/service.ts:708-709`（symbolLimit=200 / fileLimit=100）、`:769-774`（slice symbolLimit）、`:813-814`（slice fileLimit）、`:780-789`（counts.total 用截断后的 items）、`:378-395`（envelope 固定 `truncated:false, nextCursor:null`）、`packages/core/src/store/read.ts:145-156`（readAllSymbols 上限 20000）、`:228`（searchSymbols limit ≤1000）
- 问题描述: 搜索在排序后直接 `slice(0, 200)` / `slice(0, 100)`，随后把 `counts.total`/`returned` 设为截断后的长度并固定 `truncated=false`。docs/07 第 2 条明确「任何列表型结果必须声明总数与是否完整，不得只给前 N 条而无说明」；docs/15.2/15.3 禁止静默截断。底层 `readAllSymbols(...,20000)`、`searchSymbols(limit:1000)` 也静默截断。
- 触发条件: 单个 root 命中 >200 个符号（如 `nex search ""` 或宽泛词）或 >100 个文件（如 `nex search "*.ts"`）。
- 实际行为: 230 个符号的项目中 `nex search ""` 返回 200 条，`truncated=false`、`counts.total=200`；230 个匹配文件时 `counts.files=100` 且 `truncated=false`。
- 预期行为: `truncated=true` 且给出可用的分页游标/总数，或完全返回；至少 `counts.total` 不得等于截断后的数量而不声明。
- 影响: Agent/MCP 消费者把截断结果当作全集；与 docs/01 §1.2「可验证的完整性」直接冲突。
- 复现/证据: 测试 "caps symbol hits at 200 and file hits at 100 without truncated=true"（生成 230 文件夹具，`querySearch(..., '', {})` 与 `querySearch(..., 'f*.ts', {})`）。
- 根因: 输出契约字段没有接到截断点，`rootGroup/envelope` 不了解上层 slice。
- 修复建议: 在 slice 处记录 `total` 与 `truncated`，提供 offset/keyset 游标；`counts.total` 使用完整命中数；`readAllSymbols` 的超限应显式降级并声明。
- 状态: Fixed（截断现为可见：truncated=true + 完整 counts；搜索分页游标仍缺，见 deferred-issues）
- 复核: 待 G 复核（CLI `--cursor` 通用分页与 `counts` 语义）

### ANX-D03 api-diff 对规范明列的 breaking/additive 签名变化判为 ambiguous
- Severity: P1
- Module / File: `packages/core/src/surface/diff.ts:81-120`（paramStats 只统计参数个数/必填数）、`:122-133`（signatureChange）、`:143-160`（comparePublic）
- 问题描述: 归一化签名不同时，只比较「必填参数个数是否增加」「参数个数是否增加」；其余一律 `ambiguous: signature-changed`。docs/06 §6.4 明确把「参数顺序变化」「返回类型收窄」「泛型约束收紧」列为 breaking，把「类型放宽」列为 additive。实现无法识别这些语义，全部落到 ambiguous。
- 触发条件: 公共导出的参数顺序调整、参数类型放宽/收窄、返回类型收窄但文本仍变化（如 `(): string` → `(): "a"`）。
- 实际行为: 参数顺序变化 → `ambiguous / signature-changed`；`--fail-on breaking` 下 exit 0、CI 放行；返回类型收窄同理。
- 预期行为: 参数顺序变化应为 breaking；返回类型收窄应为 breaking；参数类型放宽应为 additive（docs/06 §6.4）。
- 影响: API 治理兼容性判断错误（charter 将「API 治理错误兼容性判断」列为 P1）；破坏性变更可穿过默认 CI 门禁。
- 复现/证据: 测试 "classifies a parameter-order change as ambiguous instead of breaking"、"classifies a narrowed return type as ambiguous instead of breaking"（`diffSnapshots` 直接构造 before/after）；对照「新增必填参数」仍为 breaking。
- 根因: 没有类型级比较（无 TypeChecker 语义比较，仅正则/字符串参数切分）。
- 修复建议: 至少把「参数名/位数变化 + 必填/可选结构不变」识别为参数顺序变化（breaking）；返回类型文本变化默认按 breaking 保守处理，或在 6.4 允许下明确写 `ambiguous` 并保证默认门禁仍按 breaking 处理（docs/06 §6.4「无法判定必须 ambiguous 不得默认归 breaking」与 CI 默认值需要产品裁决——建议按规范补类型比较）。
- 状态: Open
- 复核: 待 G 独立验证 CLI `nex api-diff --fail-on breaking` 的实际 exit code

### ANX-D04 `nex api-snapshot --root <id>` 覆盖整份基线，丢弃其它 root
- Severity: P1
- Module / File: `packages/core/src/surface/service.ts:166-215`（writeBaselineSnapshot 用 `createSurfaceSnapshot(options)` 的 roots 重建整份文件）、`:75-78`（rootId 限制 snapshot 集合）、`packages/cli/src/cli.ts:1069-1077`（api-snapshot 传 `rootId: context.root`）、`:1061`（help 示例 `nex api-snapshot --root ui`）
- 问题描述: `--root` 只生成单 root 快照，随后 `writeBaselineSnapshot` 以该快照的 roots 作为**整个** baseline 内容写盘，不合并旧 baseline 的其它 root；`previous` 仅用于 `preserveSince`。
- 触发条件: 多 root 项目执行 `nex api-snapshot --root ui --yes`（CLI help 已把 `nex api-snapshot --root ui` 作为示例）。
- 实际行为: 基线文件被重写为只含 `f14-ui`；其它 root 的 entries/internal/deprecated 全部消失。随后 `nex api-diff` 会把其它 root 视为 `root-added`（additive），原有 breaking 历史丢失。
- 预期行为: 要么拒绝在 `--root` 下写整份基线，要么只更新该 root 段落并与旧 baseline 合并（docs/06 §6.3 基线按 root 分段、快照提交 git，不能静默缩小范围）。
- 影响: 受版本控制的基线文件被静默数据降级；API 治理历史丢失，后续差分结果系统性失真。
- 复现/证据: 测试 "overwrites the workspace baseline with only the requested root"：`writeBaselineSnapshot({rootId:'f14-ui', yes:true})` 后 `readBaseline` 的 roots 键仅为 `['f14-ui']`。
- 根因: baseline 写入是「整文件替换」语义，未区分「更新某 root」与「重建整个基线」。
- 修复建议: `--root` 时读旧 baseline、只替换该 root 段落并保留其余 root，或要求显式 `--all-roots`；测试覆盖多 root 基线增量更新。
- 状态: Fixed（`--root` 写入现与既有 baseline 合并；回归测试覆盖）
- 复核: 待 G 复核 CLI 语义与 docs/06 §6.3 一致性

### ANX-D05 Git path quoting 导致非 ASCII 路径改动被 postflight 静默丢弃
- Severity: P1
- Module / File: `packages/core/src/audit/git.ts:104-153`（diffNameStatus：`--name-status`、按 `\t` 分割、无 `-z`/`core.quotePath=false`、无 unquote）、`packages/core/src/audit/postflight.ts:328-336`（selectRootForFile 匹配失败即 `continue`）、`:716-721`（仅一条 notes）
- 问题描述: `git diff --name-status` 默认 `core.quotePath=true`，含非 ASCII 字符的路径输出为带引号的八进制转义（如 `"src/\346\214\211\351\222\256.ts"`）。`diffNameStatus` 不做解码，直接作为路径使用：嵌套 root 下 `startsWith('<rootPath>/')` 失败 → 改动文件被整条丢弃；单 root 下路径在索引中不存在 → changed.files 记录转义串、符号 `unidentified`、`diffLineRanges` 返回空。
- 触发条件: 被改动文件的路径含中文/非 ASCII（本项目文档与用户环境常见）；尤其嵌套 root。
- 实际行为: 只改 `packages/ui/src/按钮.ts`（公共导出签名破坏性变更）并重建后运行 `nex postflight --base HEAD --fail-on breaking`：`changed.files=[]`、无 error finding、`confidence=high`、`exit.code=0`；notes 只有「1 changed file(s) are outside every selected root」。该 Surface breaking 改动即便已在当前快照中也不进入报告（因为该 root 没有进入差分循环）。
- 预期行为: 完整解析 `--name-status`（`-z` 或 `-c core.quotePath=false`）并正确映射 root/符号；任何改动文件都必须被分析或显式声明无法分析（docs/13 §13.2 #2/#3）。
- 影响: 非 ASCII 文件名下 postflight 对真实 breaking 变更静默放行；这是 audit 门禁的「假绿」。
- 复现/证据: 测试 "silently drops a breaking change in a non-ASCII nested-root path"（F14，`git diff --name-status HEAD` 输出含 `\346`；postflight exit 0）。
- 根因: 把 git 的人类可读 quoting 输出当作路径真值。
- 修复建议: 使用 `git diff --name-status -z`（NUL 分隔、无 quoting）或 `-c core.quotePath=false` + 必要时 C-style unquote；补非 ASCII/空格/引号路径测试。
- 状态: Fixed（`git diff --name-status -z` 原样解析；非 ASCII 回归测试覆盖）
- 复核: 待 G 复核（postflight CLI 端到端）

### ANX-D06 context 包静默截断 tests/docs/similar 并返回不可消费的 nextCursor
- Severity: P2
- Module / File: `packages/core/src/audit/context.ts:79-137`（50/100/10/20/20 的 slice）、`:138-139`（truncated 只看 direct>50 或 indirect>100）、`:145-158`（counts.returned 不含 tests/docs；nextCursor 固定字符串）、`packages/core/src/audit/context-service.ts:156-196`（total/returned 基于已截断 tagged；分页游标 base64）、`packages/cli/src/context.ts:94-110`（CLI 只接受 base64url offset 游标）
- 问题描述: `buildTaskContext` 把 similar 截到 10、tests/docs 截到 20，但 `truncated` 只反映 direct/indirect 超限，`counts.returned` 只汇总 direct/indirect/similar；preflight 输出的 packet 还携带 `nextCursor: 'context:relations:100'`——它不是 CLI 的 base64url offset token，`nex context --cursor` 会 E00。`runContext` 重新分页时 `counts.total` 只统计已截断条目，真实总数不可见。
- 触发条件: 关联测试/文档/相似候选超过 10/20 的变更；或 direct>50 后把 preflight 的 nextCursor 交给 `nex context`。
- 实际行为: 30 tests + 30 docs + 15 similar 的 context 包只保留 20/20/10 条，`truncated=true` 仅因 direct=60；若 direct=10、tests=30 则 `truncated=false`、无游标、无遗漏说明。preflight 包 `nextCursor='context:relations:100'` 被 CLI 拒绝。
- 预期行为: 任何列表截断都置 `truncated=true` 并提供可被 `--cursor` 消费的游标；`counts.total` 反映完整数（docs/15.2/15.3）。
- 影响: Agent 上下文缺失测试/文档证据而不自知；preflight 的 nextCursor 是不可用字段。
- 复现/证据: 测试 "caps tests/docs/similar without setting truncated and emits an unusable cursor"（`buildTaskContext` 输入 60 direct / 30 tests / 30 docs / 15 similar）。
- 根因: 分层预算在 packet 构建阶段硬编码，未接入分页；fake cursor 是占位符。
- 修复建议: 让 context 分页逻辑（context-service）成为唯一裁剪点，packet 只带完整数据或带正确的 total/truncated/cursor；preflight 不输出未实现的 cursor。
- 状态: Open
- 复核: 待 G 复核 CLI/MCP context 输出

### ANX-D07 preflight 的 similar 与 `nex similar` 使用不同的候选基准
- Severity: P2
- Module / File: `packages/core/src/audit/similar.ts:329-343`（`score < 0.55` 丢弃 + top10 slice）、`packages/core/src/audit/preflight.ts:292-301`（preflight 调 findSimilar(top10, scope all)）、`packages/core/src/audit/similar-service.ts:304-316`（只丢弃 score<=0）、`:319-337`（top 截断但只写 note）
- 问题描述: 规范 9.2 要求 preflight 复用 9.1 的候选集；实现里 preflight 走 `findSimilar`（静默丢弃 <0.55、top10），`nex similar` 走 `runSimilar`（保留所有 >0，`--top` 截断只写 note），两者候选集合与排序不一致。`suggestion: 'new'`（<0.55 档）在 preflight 中永远不会出现，与 9.1.3 三档建议不符。`runSimilar` 的 `truncated` 恒为 false，即使 `counts.total > returned`。
- 触发条件: preflight `--task`/target 与 `nex similar <symbol>` 对同一符号查询。
- 实际行为: 测试中 `nex similar useOverlay` 含 <0.55 候选，而 preflight 候选全部 ≥0.55；`top:1` 时 `counts.total=5, returned=1, truncated=false`。
- 预期行为: preflight 与 similar 同源同阈值；任何 top 截断置 `truncated=true` 并给 nextCursor（docs/15.2）。
- 影响: 两个入口给出不同复用建议；preflight 无法给出「相似但分数低 → 建议新建」的证据。
- 复现/证据: 测试 "preflight drops every candidate below 0.55 while nex similar keeps them"。
- 根因: 阈值/截断逻辑分散在 findSimilar 与 runSimilar 两处。
- 修复建议: 统一 candidates 生成函数与阈值参数；`truncated`/`nextCursor` 接到 top 截断点。
- 状态: Open
- 复核: 待 G 复核 9.1.3/9.2 一致性

### ANX-D08 manual internal 覆盖真实 package export 时无冲突提示
- Severity: P2
- Module / File: `packages/core/src/surface/builder.ts:362-393`（冲突只在两条 manual 互相矛盾时记录）、`:478-495`（manual internal 直接 `continue`，group 从 public entries 移除）、`:470`/`:491`（只有 manual-conflict 才写 `manualOverrideConflict`）
- 问题描述: docs/06 §6.1.1 #5 要求 `manual-override` 与自动判定冲突时以手动为准，但必须打印冲突提示。实现对「manual internal + package-exports 自动 public」不记录任何冲突：符号被移入 internal、public entry 消失、surface warnings 为空。status/api-snapshot 也无对应提示。
- 触发条件: `.nexus/nexus.config.json` 的 `surface.manual` 把某个 package-exports 导出符号标记为 `internal`。
- 实际行为: 重建后 `add` 从 entries 消失、出现在 internal；`surface.warnings` 无 conflict；api-snapshot 无提示。
- 预期行为: 打印 manual 与自动证据来源的冲突提示（status/api-snapshot 输出），供评审复核。
- 影响: 手工配置可静默把真实公共契约从 Surface 中隐藏；虽然后续 api-diff 会把它报成删除（breaking），但隐藏动作本身无审计痕迹。
- 复现/证据: 测试 "removes a package-exports entry from Surface and records no manual conflict"（F07，manual `add`→internal）。
- 根因: `manualOverrideConflict` 语义只实现「manual vs manual」，未实现「manual vs automated evidence」。
- 修复建议: 在 group 处理时比较 manual 结果与自动 evidenceSources，冲突时写 warning 并置 `manualOverrideConflict=true`。
- 状态: Open
- 复核: 待 G 复核 Surface 证据来源规则

### ANX-D09 api-diff 读取上次构建 surface，不检查陈旧度
- Severity: P2
- Module / File: `packages/core/src/surface/service.ts:257-259`（current = createSurfaceSnapshot，读 `.nexus/roots/*/surface.json`）、`packages/core/src/surface/store.ts:89-96`（只校验 buildId/fingerprint 与 manifest 一致）、`packages/core/src/surface/types.ts:149-165`（SurfaceDiff 无 staleness 字段）、`packages/cli/src/cli.ts:1131-1160`（api-diff 不读 status）
- 问题描述: `nex api-diff` 的「current」是上一次 build 写入的 surface.json；源码修改后未重建时，diff 仍对旧快照与基线比较，且输出没有 `staleness` 字段或 warning（docs/15.2 强制完整性字段含 staleness）。此时 `nex status` 明确显示 root 非 fresh。
- 触发条件: 修改公共导出签名后不运行 build/update，直接 `nex api-diff --base HEAD`。
- 实际行为: 测试中把 `oldAdd(a,b)` 改为 `oldAdd(a,b,c)` 后（未重建）`diffCurrentSurface` 返回 `counts.total=0`、无 items、无 warning；`statusReport` 的 root staleness 非 fresh。
- 预期行为: 至少输出 `staleness` 并提示「结论基于 X 时刻索引，工作区有未索引改动」（docs/10 §10.3、docs/15.2 #4）；或在非 fresh 时拒绝对 breaking 给绿色结论。
- 影响: CI/人工可得到「无 API 变化」的错误绿色结论。
- 复现/证据: 测试 "reports a clean diff after a breaking source edit without rebuild"。
- 根因: surface diff 只依赖 `.nexus` 派生数据，没有把 status/freshness 纳入输出。
- 修复建议: diffCurrentSurface 读取 status（或 verifyFreshness）并把 `staleness`/`staleReason` 写入结果；非 fresh 时 UI 明确降级。
- 状态: Open
- 复核: 待 G 复核 CLI 输出契约

### ANX-D10 Surface 证据不可用时 impact 仍给出较低风险，且 per-root note 丢失
- Severity: P2
- Module / File: `packages/core/src/audit/impact.ts:782-838`（surface.json 不可用/不匹配 → surfaceEntries 空、diffLevel not-available，note push 到 report.notes）、`:963-1019`（风险提升只看 surfaceEntries/diffLevel）、`:1264-1331`（impactData 只返回 result.notes，未合并 report.notes）、`packages/core/src/audit/preflight.ts:98-106`（surfaceEntriesFor 不匹配时静默返回 []）
- 问题描述: 当 `readSurface` 缺失或与 manifest 不匹配时，impact 把「未命中 Surface」当成事实，风险从 High 降到 Medium/Low；唯一说明写在 `report.notes`，而 `impactData` 只 flatten `result.notes`，该说明不会出现在 CLI/JSON 输出。preflight 的 `existingApis` 同样静默为空。
- 触发条件: `.nexus/roots/<root>/surface.json` 缺失/损坏/buildFingerprint 不匹配（崩溃残留、手工清理、部分恢复）。
- 实际行为: 测试中删除 surface.json 后：`surface.affected=[]`、`diffLevel='not-available'`、risk 从 `High` 降为 `Medium`，`impactData().notes` 不含 "surface.json is unavailable"。
- 预期行为: Surface 证据不可用时不得据此下「未命中 Surface」结论（docs/10 §10.1 Low 的定义前提），应保留/升级风险并在输出中含覆盖缺口说明（docs/08 §8.2 覆盖侧盲区）。
- 影响: 风险被低估且无提示；依赖 impact 判断「可安全修改」的用户会被误导。
- 复现/证据: 测试 "reports no surface hit and a lower risk when surface.json is missing"。
- 根因: 风险规则把「无 surface 命中」与「surface 数据不可用」混同；impactData 丢 report.notes。
- 修复建议: 增加 `surface.available`/`coverage` 状态并在不可用时把风险至少保持为中/高且写入 blindSpots；impactData 合并 per-root notes。
- 状态: Open
- 复核: 待 G 复核 impact 输出契约

### ANX-D11 postflight 忽略未跟踪文件
- Severity: P2
- Module / File: `packages/core/src/audit/postflight.ts:309`（`diffNameStatus(projectRoot, base)`，即 `git diff`，不含 untracked）、`:713-715`（changes=0 时只 note「no tracked changes」）、`:661-711`（无改动 root 不计算 Surface diff）
- 问题描述: `git diff <base>` 不包含 untracked 文件；本地预提交（base=HEAD）场景下，新增模块/新增公共导出不会出现在 changed.files，也不触发 Surface 差分（该 root 不在 changedByRoot）。
- 触发条件: 新增文件尚未 `git add` 时运行 `nex postflight --base HEAD`。
- 实际行为: 只新增 `src/brand-new.ts`（导出新函数）时：changed.files=[]，notes 含「no tracked changes」，findings 仅有 index-stale（新文件使索引 dirty）；新增 API 未被列为 additive。
- 预期行为: postflight 的 diff 基准应包含工作区未跟踪文件（或明确声明忽略策略），新增公共导出应产生 additive 差分（docs/13 §13.2 #1/#4）。
- 影响: 预提交审计漏掉新增 API；与 `git status --porcelain` 为空的门禁假设不一致（docs/13 §13.3）。
- 复现/证据: 测试 "reports nothing to audit when the only change is a new untracked module"。
- 根因: 只用 `git diff` 名称状态，未合并 `git ls-files --others --exclude-standard`。
- 修复建议: 结合 `git status --porcelain -z`/`git ls-files --others` 把 untracked 作为 added；或在报告中显式声明 ignored-untracked 并置 confidence low。
- 状态: Open
- 复核: 待 G 复核

### ANX-D12 E05 把 not-covered / analysis-failed 合并为 not-found
- Severity: P2
- Module / File: `packages/core/src/query/service.ts:312-347`（resolveSymbol：E05 `reason: no symbol named ... in the covered files`、`evidence: {covered:true}`）、`:553-559`、`:651-657`（多 root 场景同样 E05）、`:817-819` / `:836-840`（search 空结果只有 notes）、`packages/core/src/audit/impact.ts:162-196`（同名 E05）、`packages/core/src/audit/similar-service.ts:162-171`
- 问题描述: 符号名查询在索引里找不到时一律 E05「symbol does not exist」并带 `evidence.covered=true`，即使目标文件被 ignore、分析失败、或因超限被跳过。docs/07 §3 要求无结果区分 `not-found`/`not-covered`/`ambiguous`/`stale`/`analysis-failed` 且逐一带 `reason` 码，§4 禁止把 not-covered/analysis-failed 合并成 not-found；docs/01 §1.2 禁止用「未发现」表达「确认不存在」。实现没有 `reason` 字段，search 的空结果只有自由文本 notes。
- 触发条件: 查询位于 `defaults.ignore.dirs`（或分析失败/跳过）文件中的符号；或直接用 `nex search` 查询未覆盖区域。
- 实际行为: 测试中 `src/ignored/ghost.ts` 被 ignore 后，`querySymbol('ghostFn')` 抛 E05，reason 为 `no symbol named ghostFn in the covered files`，`evidence.covered=true`；`querySearch('ghostFn')` 返回空 items 且 envelope 无 `reason` 字段。
- 预期行为: `not-covered` + coverage 证据（filesIgnored/ignore 规则/root 未索引），或 `analysis-failed`；不得声称 `covered:true`。
- 影响: 对外结论的「证据可追溯性」被破坏；Agent 会把未覆盖误判为不存在（和 docs/01 §1.2 的禁止表述直接冲突）。
- 复现/证据: 测试 "reports an ignored symbol as E05 vanished and gives search no reason code"。
- 根因: 查询层没有把 coverage/ignore/failed 状态接入 no-result 分类。
- 修复建议: 为无结果增加结构化 `reason` 与 coverage 证据；E05 不再携带 `covered:true`，按 ignore 规则/coverage 选择 not-covered/analysis-failed。
- 状态: Open
- 复核: 待 G 复核 CLI/MCP 错误结构（docs/07 §3）

### ANX-D13 `readDependencies(limit=20000)` + 内存过滤导致大型仓库 impact/deps 静默漏报
- Severity: P2
- Module / File: `packages/core/src/audit/impact.ts:489-496`（targetDependencies 全表 20000 后 filter targetFile）、`:661-664`（间接 BFS 每文件全表 20000 后 filter）、`packages/core/src/audit/impact.ts:428`（crossRootConsumers 同上）、`packages/core/src/query/service.ts:1073` / `:1129`（deps 全表 20000）、`packages/core/src/store/read.ts:419-425`（SQL limit 硬上限 20000，无截断标志）
- 问题描述:（静态分析发现）`readDependencies` 按 `source_file,line,...` 排序后 `limit 20000`。impact/deps 在内存中按 `targetFile === <target>` 过滤，而不是使用已有的 `targetPrefix`/`reverse` 过滤能力。当 root 依赖边超过 20000 时，排在后面的 source_file 全部被 SQL 截掉；如果目标文件的消费方恰好落在截断区，impact 会得到「无消费方」并给出 Low risk，且无任何 truncated/partial 标志（docs/15.3 禁止静默截断）。
- 触发条件: 单 root 依赖边 >20000（大型 monorepo；docs/24 §24.4 第 6 条承认只验证到 10k 行）。
- 实际行为: 截断不可见；impact 的 direct 集合可能为 0；deps 结果缺失；无 `truncated=true`。
- 预期行为: 使用 SQL 过滤（`target_file = ?` / `source_file = ?` / `is_cross_root`）或返回截断标志；影响面结论在截断时标 partial。
- 影响: 大仓库下核心能力（影响分析）漏报消费方并低估风险。
- 复现/证据: 静态推导：`readDependencies` 的 ORDER BY 与 limit 组合 + `impact.ts:492` 的 `.filter(...)` 在 limit 之后执行；可用 >20000 依赖边夹具验证（本轮未构造，避免超长构建）。
- 根因: 复用全量读取接口而不是按目标查询。
- 修复建议: 为 impact/cross-root 使用 `readDependencies({targetPrefix})`/`reverse` 或新增精确 target 查询；超限时返回 truncated 并标 partial。
- 状态: Open
- 复核: 待主 Agent/性能负责人评估大仓库可复现性

### ANX-D14 postflight 把既有测试缺口标成 introduced
- Severity: P3
- Module / File: `packages/core/src/audit/postflight.ts:578-602`（test-coverage-missing finding，`origin: 'introduced'`）
- 问题描述:（静态分析发现）被改动符号没有关联测试时，finding 的 `origin` 固定为 `introduced`；但「没有测试」通常是工作区原有状态，不是本次改动引入。docs/13 §13.4 要求把工作区原有问题与本次修改引入的问题分列（`pre-existing` / `introduced`）。
- 触发条件: 修改了没有被测试引用的符号。
- 实际行为: 报告显示 1 个 introduced finding，即使测试缺口在变更前就存在。
- 预期行为: 按「该符号在基线/改动前是否已缺测试」判定 origin，或标 `pre-existing`。
- 影响: 报告归因错误，评审者误判为本次变更引入的问题。
- 修复建议: 用 base 侧符号/测试关系判定 origin；无法判定时按 pre-existing（保守）。
- 状态: Open
- 复核: 无（P3）

### ANX-D15 verify 输出摘要 4000 字符静默截断
- Severity: P3
- Module / File: `packages/core/src/audit/verify.ts:211-215`（truncateOutput 恒 slice(0,4000)）、`:243-244`（truncated 仅由 maxBuffer 错误推断）、`:266-270`
- 问题描述:（静态分析发现）所有 stdout/stderr 摘要都被截到 4000 字符；`truncated` 只在 execFile maxBuffer 超限时报 true。普通命令输出 >4000 字符时，报告丢失内容却不声明（docs/13 §13.4 #72、docs/15.2）。
- 触发条件: 白名单命令输出摘要超过 4000 字符。
- 实际行为: `stdoutBytes` 为真实字节数，`stdoutSummary` 只有前 4000 字符，`truncated=false`。
- 预期行为: 摘要截断时 `truncated=true` 并说明限制。
- 影响: 低风险；CI 报告不完整。
- 修复建议: truncateOutput 返回 `{summary, bytes, truncated}`。
- 状态: Open
- 复核: 无（P3）

### ANX-D16 search 符号命中缺少 match/score 标签
- Severity: P3
- Module / File: `packages/core/src/query/service.ts:776-789`（toSymbolItem 输出无 match/score）、`packages/core/src/query/fuzzy.ts:189-231`（scoreSymbol 返回 match 标签但被丢弃）、`:274-284`（排序使用 score）、`packages/core/src/query/service.ts:62-97`（SymbolItem 无 match 字段）
- 问题描述: 文件命中带 `match`/`score`（docs/07 §0.1.0 要求文件条目含 path/language/match/score），符号命中只保留排序结果，不返回匹配类型或分数。路径回退（`filePath.includes(query)` 得 720 分）与子序列低分模糊（fuzzy）命中在外观上与精确命中完全相同。
- 触发条件: 任意 `nex search` 符号命中（尤其模糊/路径回退）。
- 实际行为: 测试中 `querySearch('useOverlay')` 的 item 无 `match`/`score` 属性。
- 预期行为: 符号条目至少带 match 类型/分数（或 confidence），避免把低分回退命中当作精确命中（docs/07 §0.1.0「模糊匹配只用于找到候选」）。
- 影响: 用户/Agent 无法判断命中可信度；低风险但影响判断。
- 修复建议: 在 SymbolItem 上输出 `match` 与 `score`（或 `confidence`），并在 pretty/lines 中体现。
- 状态: Open
- 复核: 无（P3）

### ANX-D17 similar/duplicates 的 scope 使用 `symbol.isPublic` 而非 Surface 归属
- Severity: P3
- Module / File: `packages/core/src/audit/similar.ts:256`（surfaceScore 用 `isPublic`）、`:294`（surfaceScope 同）、`packages/core/src/audit/similar-service.ts:307`（`--scope public` 过滤 isPublic）、`packages/core/src/audit/duplicates.ts:240`
- 问题描述:（静态分析发现）docs/09 §9.1.1「导出范围：同属 Surface / 同属 internal」要求按 Surface 归属；实现用符号是否从模块导出（`isPublic`），会把内部模块导出当作 public、也无法反映 manual-override/barrel 等 Surface 证据。
- 触发条件: `--scope public` 或 surface 分项评分。
- 实际行为: 内部模块 export 参与 public scope；真实 Surface 条目（manual-override 提升）可能缺失。
- 预期行为: 按 `readSurface` 的 entries/internal 判定。
- 影响: 复用建议的分档口径与规范不一致（启发式结果，影响有限）。
- 修复建议: 用 SurfaceLookup 计算 scope/surfaceScore。
- 状态: Open
- 复核: 无（P3）

### ANX-D18 duplicates 阈值 ≥0.7 的候选对生成可能漏对
- Severity: Info
- Module / File: `packages/core/src/audit/duplicates.ts:187-192`（注释声称无名称重叠无法到 0.80）、`:258-301`（仅按词干桶生成候选对）、`packages/core/src/audit/similar.ts:114-132`（nameScore = 0.6*Jaccard + 0.4*editScore）
- 问题描述:（静态分析发现）候选对只在「共享名称词干/整名」的桶里生成。注释认为无名称重叠不可能到 0.80，但 nameScore 的编辑距离分量可以在 Jaccard=0 时贡献 0.4*editScore；例如单 token 小写名 `getuser` vs `getuses`（编辑距离 1/7≈0.857 → nameScore≈0.343），其余分项满分时总分 ≈0.803，达到默认阈值却不会进入候选对。docs/09 §9.3 未承诺 0 漏报（heuristic），故记为已知边界而非缺陷。
- 触发条件: 阈值 ≥0.7、名字由单个 token 构成且仅编辑距离相近。
- 实际行为: 该类对不被评估，不会出现在分组中。
- 预期行为: 可接受（启发式）；若想覆盖，可对编辑距离近邻另建索引。
- 影响: 极少数命名风格下的重复候选漏报。
- 修复建议: 若需提升召回，可在 nameScore 编辑距离 > 阈值时补充候选生成；需在文档声明。
- 状态: Deferred
- 复核: 无（Info）

### ANX-D19 多 root 的 impact/preflight `docs` 只保留第一个 root
- Severity: P3
- Module / File: `packages/core/src/audit/impact.ts:1287`（`docs: first.docs`）、`packages/core/src/audit/preflight.ts:324-329`
- 问题描述:（静态分析发现）`impactData` 与 preflight 只取 `reports[0].docs`；其它 root 的相关文档命中被丢弃，且无说明。其余字段（direct/indirect/tests/blindSpots）都做了 flatMap，行为不一致。
- 触发条件: 多 root 且文档命中出现在非首个 root 的 report。
- 实际行为: docs 列表不完整；无 truncated 标记。
- 预期行为: 合并各 root 文档命中或显式声明只展示首个 root。
- 影响: 上下文供给不完整（低风险）。
- 修复建议: flatMap 去重合并，保持与其它字段一致。
- 状态: Open
- 复核: 无（P3）

### ANX-D20 postflight 重命名/删除符号归属的限制
- Severity: Info
- Module / File: `packages/core/src/audit/postflight.ts:356-403`（D 场景 readSymbolsForFile 当前索引；R 场景 oldSymbols 也来自当前索引）
- 问题描述: 现行推荐流程是「改动后先 build 再 postflight」；此时被删除/重命名文件的旧路径已不在索引，`readSymbolsForFile(oldPath)` 恒为空，D 场景总走 `unidentified: no-indexed-symbols`，R 场景无法给出 removed 符号。docs/13 §13.2 #3 允许「识别不出时标 unidentified」，Surface 级删除仍由 baseline 差分覆盖，故不算缺陷，但「符号级 removed」在实践中不可用。
- 触发条件: 删除/重命名 + 先重建后审计。
- 实际行为: changed.symbols 无 removed 条目；unidentified 列表记录文件。
- 预期行为: 可接受（规范允许）；若要改进，需要按 base 版本索引或 git show 重建符号表。
- 修复建议: 在文档中明确该限制，或引入 base 侧符号视图。
- 状态: Deferred
- 复核: 无（Info）

---

## 附：与其它 Agent 的交叉影响

- **Agent G（CLI/MCP/构建）**：
  - ANX-D01/D04/D05 会直接改变 CLI 退出码/基线文件内容，属跨包契约，需要 G 在 CLI 层复核并补 e2e。
  - ANX-D02/D06 的 `truncated`/`counts` 语义同时影响 MCP `search`/`context` 返回体（MCP 只暴露 lines/json，字段同源），G 需确认 MCP schema 是否需要同步声明。
  - ANX-D03/D09 影响 `nex api-diff` 的 CI 门禁与 `--fail-on` 语义。
- **Agent H（复核）**：建议独立复核 P1 条目（ANX-D01/D02/D03/D04/D05）的复现；我的证据测试可直接运行：
  `npx vitest run packages/core/test/audit-agentD.test.ts`
- **文档/规范漂移**：
  - docs/07 §3 的五类 reason 码未实现（D12）。
  - docs/06 §6.1.1 #5 的 manual 冲突提示未实现（D08）。
  - docs/15.2/15.3 的「任何裁剪必须 truncated + nextCursor」在 search/context/similar/verify 多处未落实（D02/D06/D07/D15）。
  - docs/13 §13.4 的 introduced/pre-existing 区分在 test-coverage-missing 上未落实（D14）。

## 附：审计覆盖清单

已完整阅读：
- `packages/core/src/audit/`: `impact.ts`(1332) `postflight.ts`(811) `preflight.ts`(413) `git.ts`(216) `verify.ts`(391) `context.ts`(173) `context-service.ts`(198) `similar.ts`(399) `similar-service.ts`(391) `duplicates.ts`(442) `docs.ts`(116)
- `packages/core/src/query/`: `service.ts`(1293) `routing.ts`(199) `fuzzy.ts`(291) `symbol-select.ts`(38)
- `packages/core/src/surface/`: `builder.ts`(704) `diff.ts`(395) `export-graph.ts`(219) `exports.ts`(203) `service.ts`(387) `store.ts`(144) `types.ts`(165)
- 测试：`audit.test.ts`、`surface.test.ts`、`regressions.test.ts`（相关段）、`helpers.ts`；`fuzzy/reuse/unit` 以 grep 检索相关断言语义
- 关联实现：`store/read.ts`（限制/排序语义）、`graph/cross-root.ts`、`cli/src/cli.ts`（api-diff/postflight/search/context 接线）、`cli/src/context.ts`（cursor 解码）

未覆盖/未验证：真实 >20k 依赖边大仓库（ANX-D13 为静态分析）；Windows 以外平台；分布式/网络文件系统。
