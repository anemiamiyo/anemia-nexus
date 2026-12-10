# Agent C — 存储、事务与崩溃恢复审计发现

> 审计基线：`9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（clean tree，Node v22.16.0，内置 `node:sqlite`）
> 审计范围：`packages/core/src/store/**`（commit/recovery/read/db/schema/manifest/state/workspace/lock/history/inject）、`packages/core/src/worker/**`（client/entry/protocol）、`packages/core/src/scheduler.ts`；对照测试 `recovery.test.ts`、`writer.test.ts`、`scheduler.test.ts`、`parallel.test.ts`、`crash-child.ts`。
> 依据：AUDIT-CHARTER.md §3/§4/§5；docs/05 §5.5–5.12、docs/12 §12.1–12.5、docs/16 §16.3–16.4、docs/24 §24.2–24.4。
> 纪律：只读生产代码；唯一新增测试文件 `packages/core/test/audit-agentC.test.ts`；所有破坏性实验在 `os.tmpdir()` 的 `anx-agentc-*` 目录完成后清理；未触碰仓库 `.nexus/`、未改既有测试、未运行 build/pack、无 git 写操作。

## 0. 方法与证据

真实进程级崩溃模拟：复用既有 `packages/core/test/crash-child.ts` + `NEXUS_CRASH_AT`（`store/inject.ts:8-27`）以 `SIGKILL` 杀死子进程，复现“写前 / 写中 / commit 后未 flip / manifest 临时文件后 / surface 前 / recovery 中途”各现场；并发实验用两个独立 Node 进程同时构建同一 root；锁实验用子进程持锁后 `SIGKILL`。

新增测试（`packages/core/test/audit-agentC.test.ts`，Round 2 后 651 行；另有 `packages/core/test/audit-fixes-c.test.ts` 410 行）结果：

```text
$ npx vitest run packages/core/test/audit-agentC.test.ts
Test Files  1 passed (1)
     Tests  10 passed | 1 expected fail (11)   Duration ~30s   [exit code: 0]
（Round 1 初始为 9 passed | 3 expected fail；Round 2 修复后 C01/C02/C03 改为断言修复后行为，仅留 ANX-C05 一个 expected-fail）
```

`it.fails(...)` 是刻意的“规范断言当前被违反”用例：其内部断言失败即 `it.fails` 通过，等于缺陷已复现。Round 1 初版有 4 个 expected-fail（ANX-C01/C02/C03/C05）；Round 2 修复 C01/C02/C03 后，本文件对应断言改为断言修复后行为，最终只保留未修复的 ANX-C05 一个 expected-fail，其余用例给出缺陷证据（C04/C06/C07/C08）以及“确实成立”的不变量（锁互斥、死主锁回收、恢复幂等、双进程串行化）。

## 1. 汇总

| ID | Severity | 标题 | 状态 |
|---|---|---|---|
| ANX-C01 | **P1** | pending build 被丢弃后 `symbol_id_history` 仍保留其变更 | **Fixed (R2)** |
| ANX-C02 | **P1** | `pruneBuilds` 删除正在被读者使用的 committed build 行，查询静默返回空/部分结果 | **Fixed (R2)** |
| ANX-C03 | P2 | `ensureSchema` 在版本校验前执行 DDL，E06 之前已部分修改旧库 | **Fixed (R2)** |
| ANX-C04 | P2 | `buildWorkspace` 忽略 recovery 的 `invalid`/`corrupt` 分类，继续在 E19 库上构建并留下孤儿行 | Open |
| ANX-C05 | P2 | recovery 把“同 pid 的存活 indexing marker”视为 stale 并删除，构建期查询报 `fresh` | Open |
| ANX-C06 | P2 | 锁回收依赖 `owner.json`；取锁与写 owner 之间的崩溃/写失败会留下约 10 分钟不可回收的锁（E08） | Open |
| ANX-C07 | P2 | 历史表主键 `(symbol_id, valid_from_build)` + `insert or ignore`：内容回退到历史指纹时符号无 active 历史行 | Open |
| ANX-C08 | P3 | manifest/surface/workspace 原子写临时文件在崩溃后永不清理 | Open |
| ANX-C09 | P2 | `.nexus/tmp` 跨进程全局清空 + 启动时不清空（12.3.4），并发构建互删临时产物 | Open |
| ANX-C10 | P2 | `recoverRoot` 把任意异常（含 SQLITE_BUSY/临时 FS 错误）判为 corrupt/E07；pending 删除失败被吞掉仍报 pending-discarded | Open |
| ANX-C11 | P3 | recovery 写路径不持 per-root 锁，仅靠 marker 门禁；`seal()` flip 不校验影响行数 | Open |
| ANX-C12 | P3 | `clearStaleIndexingMarker` 在 age ≥ 30min 时删除仍存活进程的 marker（>30min 长构建） | Open |
| ANX-C13 | P3 | `read.ts` 的 `countFiles` / `sampleFilePaths` 缺 `build_id` 过滤 | Open |
| ANX-C14 | P3 | 崩溃注入覆盖不足：worker 不继承 `NEXUS_CRASH_AT`、recovery 内部无注入点 | Open |
| ANX-C15 | P3 | 子进程 IPC 输出部分未做身份/范围校验（`z.unknown()`、looseObject、`outcome.rootId` 未比对） | Open |
| ANX-C16 | P3 | `history.ts` 的 `applyHistory`/`readActiveHistory` 是与 commit.ts 重复且未使用的死代码 | Open |
| ANX-C17 | P3 | 无 FOREIGN KEY；`assertClosure` 仅覆盖 references/calls/tests，未覆盖 12.3.2 要求的全部边闭合 | Open |
| ANX-C18 | P3 | 查询路径把 schema 不匹配折叠为 E01，未按 16.3/5.5 报 E06 | Open |
| ANX-C19 | Info | WAL + `synchronous=NORMAL` 的耐久性边界与“manifest 先落盘于 DB 持久化”的顺序窗口 | — |

统计：P0 = 0，P1 = 2，P2 = 8，P3 = 9，Info = 1。

### 1.1 Round 2 修复记录（2026-12-11，修复负责人 agent-c）

| ID | 状态 | 生产改动 | 回归测试 |
|---|---|---|---|
| ANX-C02 | **Fixed** | `store/read.ts` `openReadStore`：打开后 `BEGIN` 并保持只读事务，schema 校验与 `latestCommittedBuild` 均在快照内取得；错误路径 `ROLLBACK`+close | `audit-fixes-c.test.ts`（读者持快照时**另一进程**构建并 prune，读者仍返回完整 B1；新读者见新 build；close 后库仍可写）；`audit-agentC.test.ts` 的 C02 用例改为断言修复后行为 |
| ANX-C01 | **Fixed** | `store/commit.ts` 新增导出 `reconcileHistoryAfterDiscard`，`recoverPending` 与 `store/recovery.ts` `recoverRoot` 的 discard 事务内调用：按 pending fingerprint 复活“被该 pending 构建 retire 且仍存在于 committed”的行、删除“该 pending 引入且不在 committed”的 active 行；无 committed 时仅删除 pending 引入的 active 行 | `audit-fixes-c.test.ts` 覆盖两条 discard 路径（`recoverRoot` / `recoverPending`）、幂等（第二次 recovery 为 no-op）、add-only（不得误删 committed active）；`audit-agentC.test.ts` C01 用例改为断言 active 集合 == committed 符号集合 |
| ANX-C03 | **Fixed** | `store/db.ts` `ensureSchema`：先 `readSchemaVersion`；空库才在同一事务中执行 DDL+写版本；已存在且不匹配直接 E06，不再执行任何 DDL；当前版本仅执行幂等 `CREATE IF NOT EXISTS` 修复 | `audit-fixes-c.test.ts` C03 用例（E06 后 `tests` 表不存在且 `schema_version` 仍为 3）；`audit-agentC.test.ts` C03 用例改为断言修复后行为 |

验证命令与结果（全部退出码 0）：

```text
npx vitest run packages/core/test/audit-fixes-c.test.ts packages/core/test/recovery.test.ts packages/core/test/writer.test.ts packages/core/test/incremental.test.ts
  -> Test Files 4 passed (4); Tests 22 passed (22)

npx vitest run packages/core/test/audit-agentC.test.ts packages/core/test/integration.test.ts   packages/core/test/graph.test.ts packages/core/test/vue-calls.test.ts
  -> Test Files 4 passed (4); Tests 31 passed | 1 expected fail (32)
     （唯一 expected-fail 为未在本轮修复的 ANX-C05）

npm run typecheck   -> exit 0
npx eslint packages/core/src/store/{read,commit,recovery,db}.ts   packages/core/test/audit-fixes-c.test.ts packages/core/test/audit-agentC.test.ts -> exit 0
```

残留风险（修复后）：

1. **Agent H 的独立取证文件仍断言旧缺陷**：`packages/core/test/audit-agentH-store.test.ts`（XVAL-C01/C02）在修复后 2 项失败；该文件属 H 的写入所有权，需由 H/Lead 改判为 FIXED 并改为断言修复后行为，否则全量 `npm test` 仍会红。除该文件外，本次改动覆盖的既有测试均通过。
2. **读事务生命周期**：`openReadStore` 的快照保持到调用方 `store.db.close()`。当前所有调用方（query/audit/equivalence 等）都在单次操作内关闭；若未来出现长驻 store，只会延迟 WAL checkpoint（WAL 增长），不会阻塞写者（WAL 语义与实测均确认）。
3. **C01 修复依赖 pending fingerprint**：恢复只回滚能由“pending fingerprint + committed 符号集合”限定的历史变更；正常序列（单个 pending + 一个 committed）已覆盖并验证。极端“同一 fingerprint 曾属于更早 committed build”的多 pending 场景，SQL 条件已限制 committed 集合避免误删，但未构造多 pending 回归。
4. 本轮未修复的 `ANX-C04/C05/C06/C07/C08` 与 P3 项仍 Open（见 fix-plan 批次 2）；`audit-agentC.test.ts` 保留 1 个 ANX-C05 expected-fail 作为未修复缺陷证据。
5. 未由我执行全量 `npm test`（其他 agent 正在并行修改工作区）；上述定向套件 + typecheck + lint 已覆盖本次改动。

---

## 2. 状态机、提交协议与不变量推导

### 2.1 持久/瞬时状态清单

| 状态载体 | 位置 | 权威性 | 写入者 |
|---|---|---|---|
| `build_record.status` = `pending` / `committed` | `index.db` | **权威**（12.3.3“以 DB 为准”） | `commit.ts` `BuildWriter.begin/seal` |
| 本次 build 的数据行（均带 `build_id`） | `index.db` 各表 | 权威（按 committed buildId 读取） | `commit.ts` |
| `symbol_id_history`（**无 `build_id`**，`status` active/retired） | `index.db` | 权威、全局 | `commit.ts:649-670` `applyHistory()`（在 pending 事务内） |
| `manifest.json` | `.nexus/roots/<id>/` | 派生视图 | `build.ts:1528`、recovery repair |
| `surface.json` / `workspace.json` | 同上 / `.nexus/` | 派生视图 | `build.ts:1530`、`2503`；recovery 只降级 |
| `indexing.json`（pid/phase） | `.nexus/roots/<id>/` | 瞬时提示（非权威） | `state.ts:109-132` |
| `<root>.lock/owner.json` | `.nexus/roots/` | 并发门禁元数据 | `lock.ts:84-95` |
| `index.db-wal` / `-shm` / `.manifest.json.*.tmp` / `.nexus/tmp` | 各目录 | 临时 | SQLite / 原子写 / 构建 |

### 2.2 代码实际提交顺序（对照 12.3.2）

```text
 (0) buildWorkspace: recoverWorkspace(projectRoot)            build.ts:1793      ← 不持锁
 (1) executeRootBuildTask: withRootLock(rootDir)              build.ts:1612-1628
 (2)   recoverPending(dbPath)                                 build.ts:1275
 (3)   beginIndexing → indexing.json                          build.ts:1276
 (4)   analyze (SCIP/TS/Vue)                                  build.ts:1312
 (5)   ensureSchema: DDL_CURRENT 先执行、后校验版本            db.ts:74-98        ← ANX-C03
 (6)   BEGIN IMMEDIATE + build_record(pending) + 全量行        commit.ts:358-398
 (7)   populateTests / applyHistory / assertClosure / 索引检查  commit.ts:681-696   ← applyHistory 写全局历史表
 (8)   COMMIT                                                 commit.ts:698
 (9)   只读连接重开校验 pending+fingerprint                    commit.ts:709-727
(10)   独立连接 UPDATE status='committed'（不校验行数）        commit.ts:729-746  ← ANX-C11
(11)   pruneBuilds(keep=2)                                    commit.ts:747      ← 删除旧 committed 行；ANX-C02
(12)   writeManifestAtomic（fsync+rename）                     build.ts:1528
(13)   writeSurface（fsync+rename）                            build.ts:1530
(14)   writeWorkspaceAtomic（全部 root 完成后）                build.ts:2503
(15)   clearTmp(projectRoot)  ← 删除整个 .nexus/tmp            build.ts:2520      ← ANX-C09
(16)   finally endIndexing                                    build.ts:1584
```

与 12.3.2 的偏差：`pruneBuilds` 在 manifest 落盘之前执行（第 11 步）；`symbol_id_history` 无 build 维度，导致第 8 步一提交即产生全局可见副作用（ANX-C01）；第 15 步是全局删除而非按本次 `tmpToken`（ANX-C09）；第 0 步的恢复与第 1 步的写锁不串行（ANX-C11）。

### 2.3 状态机（`state.ts` 实现推导）

| 状态 | 来源（代码） | 进入/离开 |
|---|---|---|
| `fresh` | `deriveRootState` 无 hard reason（state.ts:246-260） | 只由 manifest `staleness:'fresh'` + 哈希一致推导 |
| `dirty` | 仅 `files-changed`（state.ts:259） | 查询期派生，不落盘 |
| `indexing` | marker 存在且 `isProcessAlive(pid)`（state.ts:198-200） | 构建期瞬时；`beginIndexing/endIndexing` |
| `stale` | 覆盖失败/配置/分析器/recovered/stale marker/`last-failure`（state.ts:246-258） | manifest `stale`、recovery repair、`recordFailure` |
| `failed` | manifest 缺失/`state:'failed'`/`staleness:'failed'`；status 另把 DB 不可读判 failed（status.ts:523-531） | `recordFailure`（无旧 manifest 时）或派生 |

实测问题：`indexing` 的判定依赖 marker 的 pid 与年龄（ANX-C05、C12），因此存在“构建中却被报告为 `fresh`/`stale`”的窗口；`assertTransition` 在生产代码中没有任何调用点（仅导出 + doctor 用 `isTransitionAllowed` 做展示校验，`doctor.ts:308`），状态机是“事后检查”而非运行时强制。

### 2.4 不变量（I）与结论

| # | 不变量 | 结论 | 证据 |
|---|---|---|---|
| I1 | 恢复后 `manifest.buildId` 必等于 DB 最新 `committed`（DB 权威） | **成立** | recovery.ts:468-504；C08 用例 |
| I2 | `pending` build 永不被读者当作当前索引 | **成立** | read.ts:45-50、`latestCommittedBuild` 只取 committed；recovery.test 既有用例 |
| I3 | 丢弃 `pending` 后其全部副作用消失 | **成立（R2 修复）** | `reconcileHistoryAfterDiscard` 在两个 discard 路径回滚历史；回归 `audit-fixes-c.test.ts`（C01） |
| I4 | `symbol_id_history` active 集合 == 当前 committed build 符号集合 | **C01 已修复；C07 仍违反** | C01 修复后恢复路径成立；普通构建的回退指纹冲突仍为 C07（未在本轮修复） |
| I5 | 同一 root 同一时刻只有一个写者（含恢复） | **部分违反** | 写路径有锁；recovery 写路径只查 marker（recovery.ts:373-380），且同 pid 被当 stale → C05/C11 |
| I6 | committed build 的行在读者使用期间保持可读 | **成立（R2 修复）** | `openReadStore` 的只读事务钉住快照（read.ts）；回归 `audit-fixes-c.test.ts`（C02，含跨进程 prune） |
| I7 | manifest 只在 flip 成功后写，surface 在 manifest 后，workspace 在全部 root 后 | **成立** | build.ts:1528-1530、2496-2513 |
| I8 | 崩溃/异常不得改动旧 committed 数据或历史语义 | **违反** | C01（历史）、C10（误判/吞错） |
| I9 | schema 版本不匹配时不写库、不迁移 | **成立（R2 修复）** | `ensureSchema` 版本门禁前置（db.ts）；回归 `audit-fixes-c.test.ts`（C03） |
| I10 | 任意报告的 `staleness` 必须来自状态机且构建期不得报 `fresh`（12.4.3-3/4） | **违反** | C05（same-pid marker 被删）、C12（>30min live marker 被删） |
| I11 | E06/E07/E19 语义与触发条件稳定 | **部分违反** | C04（E19 被绕过/劣化为 E23）、C10（E07 误报）、C18（E06 折叠为 E01） |

### 2.5 崩溃矩阵（实测 + 静态推导）

| 现场（注入点/操作） | 规范期望（12.3.3/12.3.4） | 实测/推导结果 | 结论 |
|---|---|---|---|
| `after-rows-before-commit` | WAL 回滚，旧索引正常 | recovery `normal`（既有 F16 + 本次幂等用例） | OK |
| `after-commit-before-flip` | 丢弃 pending、保留旧 committed | `pending-discarded`；**历史表被污染** | **C01** |
| `after-flip-before-manifest` | manifest 滞后 → 以 DB 修复 | `manifest-repaired`，`staleness: stale`，可读 | OK |
| `manifest-tmp-written` | 重写 manifest | `manifest-repaired`；遗留 `.manifest.json.<pid>.tmp` | **C08** |
| `after-manifest-before-surface` | surface 滞后 → stale | `stale-surface`，不伪造 surface | OK |
| `after-surface-before-workspace` | workspace 可重建 | `normal`；workspace 旧值（派生，下次 reconcile） | OK（P3 记录） |
| `workspace-before-cleanup` | 清 `.nexus/tmp` | 崩溃后 tmp 残留；下次构建只在**结束时**全局清空 | **C09** |
| recovery 中途（marker 已删、DB 事务前/后） | 幂等、可重入 | 第二次 recovery `normal`；marker 非必需（本次用例） | OK |
| prune 事务中途被 kill | 回滚 pruning；committed 不变 | 事务回滚；manifest 未写 → 下次按 DB 修复 | OK（但见 C14 语义） |
| flip 事务中途被 kill | pending 保持 → 下次丢弃 | 同上 + **C01** | C01 |
| 多进程同 root 并发写 | 锁串行化 | 双进程用例：均 exit 0，最终 manifest==committed，history 一致 | OK |
| holder 被 SIGKILL | 死主锁可回收 | 有 owner.json 时立即回收（本次用例） | OK（无 owner 时 **C06**） |
| worker 异常退出/超时 | 保留旧索引 + 清理锁/marker | parallel.test 既有用例覆盖（E23/E20）；清理条件是 `WorkerRunError && started`（build.ts:2226-2230） | OK |
| SQLite 异常（busy/locked） | 失败可恢复，不得判损坏 | recovery 外层 catch 一律判 `corrupt`/E07 | **C10** |
| 磁盘满 / EACCES（manifest 阶段） | 旧索引保持可用 | DB 已 committed、manifest 写失败 → 失败上报；下次恢复修复到 committed，索引前进 | 可恢复（P3） |
| schema 版本不匹配（v3 DB） | E06，不迁移 | E06 抛出，但旧库已被 DDL 添加新表/索引 | **C03** |
| 掉电（非进程崩溃） | 崩溃一致性 | `synchronous=NORMAL`：最近 COMMIT 可能丢失；manifest 已 fsync → 恢复回退到上一 committed | **C19 Info** |
| 读与 prune 并发 | 读者不得看到中间态 | 长期读者所读 build 的行被删除 → 空/部分结果 | **C02** |

---

## 3. 逐条发现（章程 §5 格式）

### ANX-C01 丢弃 pending build 后 `symbol_id_history` 仍保留其变更
- Severity: P1
- Module / File: `packages/core/src/store/commit.ts:649-670`（`BuildWriter.applyHistory`，执行于 pending 事务内）；`packages/core/src/store/commit.ts:153-198`（`recoverPending` 删除清单）、`packages/core/src/store/recovery.ts:428-466`（`recoverRoot` 丢弃清单）均**不含** `symbol_id_history`；`packages/core/src/store/schema.ts:130-140`（历史表无 `build_id` 列）。
- 问题描述: `applyHistory()` 在写入本次 build 数据与 `build_record(status='pending')` 的**同一事务**内，直接对全局表 `symbol_id_history` 执行 `update ... status='retired'` 与 `insert ... status='active'`。事务 COMMIT 后、`seal()` 把记录翻成 `committed` 之前进程崩溃（或 `seal()` 在 COMMIT 后因校验/IO 异常抛错），恢复流程按 12.3.3 丢弃该 pending build 的 `build_id` 行，但历史表没有 `build_id`，无法定位、也从未回滚这些变更。
- 触发条件: 任一“数据事务已 COMMIT、尚未完成 committed flip”的崩溃或失败：CRASH 注入点 `after-commit-before-flip`（已实测）；或 `seal()` 第 6 步只读校验失败、`openDatabase` 抛 EACCES/AV 锁等。
- 实际行为: 恢复后 `manifest.json` 仍指向旧 committed build，`symbols` 表也只剩旧 build 的行，但 `symbol_id_history` 出现只属于被丢弃 build 的 active 行（`valid_from_build` = 被丢弃 build 的指纹），同时被丢弃 build 删除的符号被错误标 `retired`。实测残留行 id 示例 `s_qeljofbucvm3sls7`，其 `valid_from_build != manifest.buildFingerprint`。
- 预期行为: 12.3.3 要求“丢弃 pending 数据，保留旧索引”；历史表属本次 build 的派生记录（5.2.6 `valid_from_build/valid_to_build` 为构建区间），恢复必须使其与当前 committed build 自洽（active 集合 == committed 符号集合）。
- 影响: 直接破坏 5.2.6 / 5.2.5 的身份连续性证据：`nex symbol --history`（`query/service.ts:301` 读 `readHistory`）会把仍存在于当前索引的符号报告为“已失效”，把从未提交的符号报告为“某次构建生效”；`api-diff` 依赖历史判断 rename（5.2.6 明确要求），可导致误判“删一个加一个”。后续身份迁移基于被污染的历史，错误会继续传播（并与 ANX-C07 叠加成长期缺失 active 行）。
- 复现/证据: `it('ANX-C01 evidence: a discarded pending build leaves symbol_id_history mutated')` 与 `it.fails('ANX-C01: pending-discard restores symbol_id_history ...')`（audit-agentC.test.ts）。流程：基线构建 → 追加新导出 → `NEXUS_CRASH_AT=after-commit-before-flip` 子进程构建被 SIGKILL → `recoverWorkspace` 返回 `pending-discarded`、manifest 仍为旧 buildId → 读取 DB 发现 active 历史集合 ⊃ committed 符号集合。命令与退出码：`npx vitest run packages/core/test/audit-agentC.test.ts` → `3 expected fail`，exit 0。
- 根因: 历史维护被放进“可被丢弃”的 pending 事务，但表本身无 build 维度、恢复删除清单未覆盖；`recoverPending`/`recoverRoot` 的删除列表是手工枚举，新增全局派生表时容易遗漏。
- 修复建议: 首选给历史行加 `build_id`/`source_fingerprint` 并在丢弃清单中删除该 build 的历史变更（或改为 append-only 事件表 + 由 committed build 重建 active 视图）；次选把 `applyHistory` 移出 pending 事务，在 flip 为 committed 后与 manifest 修复同源重建。必须以“丢弃后 active 集合 == committed 符号集合”为恢复断言。
- 状态: **Fixed（Round 2, 2026-12-11）** — `store/commit.ts` `reconcileHistoryAfterDiscard` + `recoverPending`、`store/recovery.ts` `recoverRoot`；回归 `packages/core/test/audit-fixes-c.test.ts`。
- 复核: 修复前由 Agent H 独立复现（CONFIRMED）。修复后需 H 将 `audit-agentH-store.test.ts` 的 XVAL-C01 改判为 FIXED 并复跑。

### ANX-C02 `pruneBuilds` 删除正在被读者使用的 committed build 行
- Severity: P1
- Module / File: `packages/core/src/store/commit.ts:201-237`（`pruneBuilds`，`keep=2`，按 `started_at desc`）；`packages/core/src/store/read.ts:32-55`（`openReadStore` 只记录 `latestCommittedBuild`，不 `BEGIN` 只读事务、不 pin build）。
- 问题描述: 查询层一次查询内多次调用 `read*` 函数，每次都是独立 SQLite 读事务，但全部以打开时取得的 `store.build.buildId` 过滤。若两次读之间另一进程完成第 3 次构建，`seal()` 内 `pruneBuilds` 会删除第 1 个 committed build 的所有行；读者后续语句按已删除的 buildId 查询，返回 0 行/部分行，且 `store.build` 仍宣称该 build 是当前索引。
- 触发条件: 存在一个“打开 `openReadStore` 后执行较长查询（impact/audit/search 多语句）”的读者，同时另一进程在同一 root 上连续完成 2 次构建（例如 MCP watch/refresh 与 CLI `nex update` 并行，或 CLI 查询期间另一个终端 build）。
- 实际行为: 读者打开时 build=B1；随后 B2、B3 提交，`pruneBuilds(keep=2)` 删除 B1；同一 `ReadStore` 的 `readSymbolsForFile(store,'src/index.ts')` 返回 **0**（实测），`store.build.buildId` 仍为 B1，且该 buildId 已不在 `build_record` 中（count=0）。单条查询由此可能返回空结果而不报错。
- 预期行为: 12.3.2 §11 的保留策略不得使“已开始读取的 committed 版本”失效；查询期间的数据必须一致（12.4.3 规则 3/7：索引期间查询须带 staleness，且不得把缺失结果当作 `not-found`）。
- 影响: 静默的假阴性/部分结果；`references` 的 0 漏报承诺、`impact` 完整性在并发更新窗口被破坏，且用户看不到任何错误。
- 复现/证据: `it('ANX-C02 evidence: a live reader snapshot is pruned by later builds')`：B1 后 `openReadStore`（记录 B1 与初始符号数 >0），再连续 build 两次，然后对同一 reader 复读：`build_record` 中 B1 行数 = 0、`readSymbolsForFile` 长度 = 0，而 `store.build.buildId` 仍为 B1。命令：`npx vitest run packages/core/test/audit-agentC.test.ts`（该用例通过，即缺陷现场确定）。
- 根因: 读者侧无快照隔离（未 `BEGIN DEFERRED` 固定 read transaction）也无引用计数/租约；pruner 只保留最近 2 个 committed，不感知活跃读者。
- 修复建议: 打开 store 后立即 `BEGIN` 并保持到查询结束（WAL 下快照隔离），或让 `pruneBuilds` 跳过 `last_success`/读者 pin 的 buildId（例如维护 `active_readers` 文件/心跳），并把 prune 移到 manifest 成功之后。
- 状态: **Fixed（Round 2, 2026-12-11）** — `store/read.ts` `openReadStore` 打开后 `BEGIN` 钉住 committed 快照；回归 `packages/core/test/audit-fixes-c.test.ts`（跨进程 prune）。
- 复核: 修复前由 Agent H 独立复现（CONFIRMED）。修复后需 H 将 `audit-agentH-store.test.ts` 的 XVAL-C02 改判为 FIXED 并复跑。

### ANX-C03 `ensureSchema` 在版本校验前执行 DDL，E06 前已部分修改旧库
- Severity: P2
- Module / File: `packages/core/src/store/db.ts:74-98`（`ensureSchema`：`db.exec(DDL_CURRENT)` 在 `readSchemaVersion` 之前）；DDL 内容 `schema.ts:14-266`（`CREATE TABLE/INDEX IF NOT EXISTS`）。
- 问题描述: 对旧版/未知版本的 `index.db`，`ensureSchema` 先按当前 v4 声明式 DDL 建表建索引（每条 DDL 自动提交），然后才读 `meta.schema_version` 并抛 E06。也就是说被 E06 拒绝的库已经被“部分迁移”。
- 触发条件: 存在 `SCHEMA_VERSION` 不匹配的 `index.db`（升级/降级、旧版本残留），调用写路径（`commitBuild`→`ensureSchema`）或任何会 `ensureSchema` 的入口。
- 实际行为: 实测：v4 库改为 `meta.schema_version='3'` 并删除 `tests` 表后再次 `ensureSchema` → 抛 `E06`，但 `tests` 表已被重新创建（应用了 DDL）。当前 DDL 只有 `IF NOT EXISTS`，所以损害限于新增表/索引；一旦未来版本引入 `ALTER TABLE`/数据迁移，将在 E06 之前部分执行，形成半迁移状态。
- 预期行为: docs/05 §5.5、docs/24 §24.2.3：“旧版本库由 `ensureSchema` 报 E06，不自动迁移”；不兼容变更默认策略是重建，不做任何部分迁移。
- 影响: 被拒绝的库状态被改变，`doctor --schema` 的 `PRAGMA table_info` 比对与“原样保留供检查/人工删除重建”的约定失效；未来升级路径存在半迁移风险。
- 复现/证据: `it.fails('ANX-C03: schema-mismatched DB is not mutated before E06')`（实测 E06 抛出后 `sqlite_master` 中 `tests` 已存在）。现有 `writer.test.ts:326-358`“refuses a v3 database with E06”只断言错误码、未断言库未被改动，因此未发现该问题。
- 根因: DDL 执行与版本校验的顺序颠倒；DDL 未包在事务里、也未先校验 `meta`。
- 修复建议: `readSchemaVersion` 先行：`meta` 存在且版本不符 → 直接 E06（不执行 DDL）；仅当库为空（无任何表）时才执行 DDL，并把 DDL 包在单事务内。
- 状态: **Fixed（Round 2, 2026-12-11）** — `store/db.ts` `ensureSchema` 版本门禁前置；回归 `packages/core/test/audit-fixes-c.test.ts`。
- 复核: Agent H 可按本文件 C03（已改为断言修复后行为）与 `audit-fixes-c.test.ts` 复跑。

### ANX-C04 `buildWorkspace` 忽略 recovery 的 invalid/corrupt 分类
- Severity: P2
- Module / File: `packages/core/src/store/recovery.ts:403-415`（`committed===null && files>0` → `invalid`/E19）、`:386-394`（integrity fail → `corrupt`/E07）；`packages/core/src/index/build.ts:1793`（`const recovery = recoverWorkspace(projectRoot)` 后直接继续）、`:2527`（只在结果里附带 `recovery`）。
- 问题描述: build/update 启动时执行恢复，但 `buildWorkspace` 不检查 `recovery.invalid` / `corrupt`，也不据此拒绝构建：
  - `invalid`（无 `build_record` 但表中有数据，12.3.3 要求 E19 + 重建）：构建继续并成功写入新 committed build，旧的无主行永久保留；随后 `doctor` 再跑恢复已显示 `normal`，E19 被静默绕过。
  - `corrupt`（`PRAGMA integrity_check` 失败）：构建继续做完整分析，直到 `commitBuild`→`ensureSchema` 的 `openDatabase` 抛出原生 SQLite 错误，经 `mapUnknownError` 变成 **E23 internal error**（而不是 E07/E19），浪费整轮分析且给出错误归因。
- 触发条件: 进程崩溃/旧版本/外部破坏造成上述两类库状态后，用户执行 `nex build` / `nex update`（这是恢复后的第一条建议命令）。
- 实际行为: 实测 invalid 场景：`recoverWorkspace` 返回 `outcome:'invalid', errorCode:'E19', readable:false`，随后 `buildWorkspace` 仍成功，`symbols` 表同时保留旧无主 build 与新 build 的行（`count(distinct build_id)>1`）。corrupt 场景按代码推导以 E23 失败。
- 预期行为: 12.3.3 “`database 损坏：删除整个 root 的 index.db 并重建；禁止在损坏库上继续增量`”、E19 “禁止返回旧数据，doctor --repair 提供重建命令”；build/update 应显式失败或走显式重建路径，而不是静默采纳。
- 影响: 无主数据永久累积（影响 DB 体积/未来全表扫描）、E19 契约被弱化、损坏库得到误导性的 E23。
- 复现/证据: `it('ANX-C04 evidence: a build proceeds over a DB classified invalid (E19) instead of refusing')`（实测通过，断言“构建成功 + 孤儿行保留”）。
- 根因: recovery 结果未被 build 决策消费；`recoverWorkspace` 对 invalid/corrupt 只分类不阻断。
- 修复建议: `buildWorkspace` 在 `recoverWorkspace` 后：`invalid` → 抛 E19（提示 `doctor --repair`）；`corrupt` → 抛 E07；或在显式 `--repair` 下先删除该 root 的 `index.db` 再全量构建。并在 `recoverRoot` 修正损坏库路径后给出 E07 而非让 `ensureSchema` 冒泡 E23。
- 状态: Open
- 复核: Agent H 复跑 C04 用例并补 corrupt 场景。

### ANX-C05 recovery 把“同 pid 的存活 indexing marker”视为 stale 并删除
- Severity: P2
- Module / File: `packages/core/src/store/recovery.ts:373-380`（`if (marker !== null && isProcessAlive(marker.pid) && marker.pid !== process.pid) return normal;` 否则 `endIndexing`）；触发方 `packages/core/src/query/service.ts:126-141`（查询前 `needsRecovery`→`recoverWorkspace`）。
- 问题描述: 恢复的“有人在构建，勿动”保护显式排除了 `marker.pid === process.pid`。当同一个进程用进程内执行器（`process-fallback` / `serial`，见 5.10 降级与 MCP refresh）构建时，任何并发查询/status 都会进入恢复分支：删除仍属活跃构建的 `indexing.json`，继续按旧 manifest 判定 `normal`。若同进程内还发生第二次恢复，则可能对活跃构建的 DB 做 pending 删除/manifest 修复。
- 触发条件: MCP 服务器或任何宿主进程内同时运行 `buildWorkspace`（in-process）与查询；`prepareContext` 在 build 的 scan/analyze 阶段被调用。
- 实际行为: 实测：写入 `{pid: process.pid, phase:'write'}` 的 marker 后调用 `recoverWorkspace`，marker 被删除（`readIndexingMarker` 返回 null），恢复 `outcome:'normal'`。marker 删除后，构建期的 `status`/查询会按旧 manifest 推导为 `fresh`（12.4.3-4 明令禁止把 indexing 标成 fresh），并在构建崩溃时丢失“正在索引”的信号。
- 预期行为: 12.3.3/12.4.3-1/2/8：存活进程的 marker 不得被删除；构建期状态应为 `indexing`；恢复只处理“进程已死”或明确超龄的现场。
- 影响: 状态机承诺被破坏（构建中报 fresh，completeness 语义错误）；恢复与写入失去互斥门禁，放大 ANX-C11 的竞态窗口。
- 复现/证据: `it.fails('ANX-C05: a live in-process indexing marker is preserved by recovery')`（it.fails 通过 = 缺陷成立）。
- 根因: 用 pid 相等作为“非活跃”的启发式（意图可能是处理 pid 复用），但没有区分“本进程正在构建”与“历史遗留同 pid”的场景；也没有用锁持有信息二次确认。
- 修复建议: `marker.pid === process.pid` 时应查询本进程构建注册表（或直接视为 active），仅在确有“陈旧”证据（如 `startedAt` 超时且无本进程任务）时清理；更好的做法是恢复前尝试获取 per-root 锁（不可得即跳过），以锁而非 pid 判定。
- 状态: Open
- 复核: Agent H 独立复核（进程内执行器 + 并发查询）。

### ANX-C06 锁回收依赖 `owner.json`，缺失时约 10 分钟不可回收
- Severity: P2
- Module / File: `packages/core/src/store/lock.ts:51-63`（`clearDeadLock`：`owner===null` → return false）、`:69-121`（`withRootLock`）、`:84-95`（`lockfile.lock().then(...)` 中才写 owner，写失败被 `catch {}` 吞掉）；`recovery.ts:594-597`；常量 `STALE_MS=10min`（lock.ts:7）。
- 问题描述: `proper-lockfile` 的锁目录由 `lock()` 原子创建，而 `owner.json` 在 Promise resolve 之后才写入；两者之间存在窗口。若进程恰在此窗口被 SIGKILL（或 `fs.writeFileSync(ownerPath)` 因 EACCES/磁盘满/只读 FS 失败且被静默吞掉），锁目录无 owner 元数据。此后 `clearDeadLock` 因 `readOwner()===null` 拒绝回收，而 proper-lockfile 只按 mtime/stale(10min) 判陈旧，因此后续构建要等待最长约 10 分钟才可能抢到锁，默认 30s 等待后直接 E08。
- 触发条件: 取锁后、写 owner 前崩溃（kill -9/断电/异常退出）；或 owner 文件写失败（权限/磁盘/FS 只读）。
- 实际行为: 实测：手工构造无 owner 的 `<root>.lock/` 后，`withRootLock(dir, fn, 1000)` 抛出 `E08` 且 `fn` 未执行；对照：owner.json 记录死 pid 时立即回收并执行（两场景均在同一用例中验证）。恢复流程 `recoverWorkspace` 的 `clearDeadRootLock` 同样无法清理无 owner 锁。
- 预期行为: 12.3.5：stale 锁回收阈值 10 分钟可配；崩溃恢复不应因元数据缺失而额外阻塞；`docs/16 E08` 应给出持锁进程与回收建议。
- 影响: 崩溃后一段时间内 `build/update` 全部 E08（CI 连续构建最易触发）；用户被要求“等待”且无法自助恢复（E08 提示只说明可自动回收）。
- 复现/证据: `it('a dead-owner lock left by SIGKILL is reclaimed; a lock without owner metadata is not (ANX-C06)')`（通过：断言无 owner 时 E08、死主时回收）。
- 根因: 锁的“存活/死亡”判定依赖事后写入的旁路元数据，而非锁本身的原子创建内容；写入失败被静默忽略。
- 修复建议: 在锁目录创建成功后、进入受保护动作前，把 owner 元数据以原子方式写入（失败则释放锁并 E22，而不是吞掉）；`clearDeadLock` 在无 owner 时回退到 proper-lockfile 的 stale 判定/读取锁目录创建时间，并提供 `nex doctor` 显式清理命令；把 owner 文件纳入锁内容的原子写（写临时文件后 rename）。
- 状态: Open
- 复核: Agent H 复核（可在 Windows 上 kill -9 精确复现取锁窗口）。

### ANX-C07 历史表主键 + `insert or ignore` 导致回退构建丢失 active 行
- Severity: P2
- Module / File: `packages/core/src/store/schema.ts:130-140`（`PRIMARY KEY (symbol_id, valid_from_build)`）；`packages/core/src/store/commit.ts:656-668`（`insert or ignore into symbol_id_history ... where not exists(active)`）；`valid_from_build` 取 `buildFingerprint`（commit.ts:654、657、668）。
- 问题描述: `valid_from_build` 是构建指纹（内容/配置决定）。若某符号在 B1（指纹 fp1）为 active、B2 中删除（行被更新为 `retired, valid_to_build=fp2`）、B3 又恢复到与 B1 完全相同的内容（指纹回到 fp1），`applyHistory` 会尝试插入 `(symbol_id, fp1, active)`，与 B1 留下的 `(symbol_id, fp1, retired)` 主键冲突，`insert or ignore` 静默跳过；retire 语句只处理 active 行，不会把旧行复活。
- 触发条件: 内容回退/分支切换/revert 到曾构建过的完全相同内容，且期间符号被删除过（同一 root）。
- 实际行为: 实测三步构建（基线含 `label` → 删除 `label` → 恢复原文件）后：最新 committed build 的 `symbols` 含 `label` 的 `symbol_id`，但 `symbol_id_history` 中该 id 无 `active` 行（仍为 `retired`）。历史表与权威 DB 再次不一致。
- 预期行为: 5.2.6：`active` 每个 symbolId 至多一条；历史按构建指纹区间记录，符号重新出现时应重新 active（或至少保留可解释状态），不得出现“当前索引有符号、历史无 active”。
- 影响: 与 ANX-C01 同类的结果——`--history`/api-diff 把现存符号当已删除；后续迁移的 `readActiveHistory` 视图缺失该身份；C01 的污染还会让此缺陷更易触发。
- 复现/证据: `it('ANX-C07 evidence: a reverted build leaves a symbol without an active history row')`（通过：断言 committed `symbols` 含该 id 且 active 历史不含）。
- 根因: 用“构建指纹”作为区间起点主键，回退时指纹重复；历史维护用 `insert or ignore` 掩盖冲突而没有 upsert/复活逻辑。
- 修复建议: 复活语义：存在 `(symbol_id, valid_from_build)` 的 retired 行时将其更新为 active 并清空 `valid_to_build`（或把该行 `valid_to_build` 保留为历史区间、另建新 active 行并使用单调序号/buildId 作主键）；主键改用 `(symbol_id, sequence)`，`valid_from_build` 仅作普通列。
- 状态: Open
- 复核: Agent H 复跑 C07 用例并核对 5.2.6 的区间语义。

### ANX-C08 原子写临时文件在崩溃后永不清理
- Severity: P3
- Module / File: `packages/core/src/store/manifest.ts:171-199`（`writeManifestAtomic`：临时文件 `.<basename>.<pid>.tmp`，`crashPoint('manifest-tmp-written')` 在 rename 前）；`packages/core/src/store/workspace.ts:40-67`、`packages/core/src/surface/store.ts:15-42`（同样模式）；`packages/core/src/store/state.ts:65-84`；清理逻辑只有 `build.ts:316-323`（只清 `.nexus/tmp`）。
- 问题描述: 崩溃发生在 tmp 写入之后、rename 之前时，临时文件留在 `.nexus/roots/<id>/` 或 `.nexus/` 根下；恢复流程只重建 manifest，不删除任何 `.tmp`。12.3.4 要求“`.nexus/tmp` 启动先清空、构建结束清空”，但原子写临时文件不在 `.nexus/tmp` 下，也没有任何清理路径。
- 触发条件: 在 `manifest-tmp-written`/surface/workspace 原子写窗口内 kill -9（已用 `NEXUS_CRASH_AT=manifest-tmp-written` 实测）。
- 实际行为: 恢复后 `manifest-repaired` 成功，但目录中存在 `.manifest.json.<pid>.tmp`；反复崩溃会累积残留文件。`doctor` 只对 `.nexus/tmp` 报告，不会发现这些文件。
- 预期行为: 12.3.4 临时数据应被清理；残留非空应被 `doctor` 报 warn。
- 影响: 目录污染、诊断噪声；极端情况下磁盘占用。
- 复现/证据: `it('ANX-C08 evidence: a crash between manifest tmp-write and rename leaves a tmp file behind')`（通过）。
- 根因: 原子写工具函数只保证 rename 原子性，未注册/清理自己的临时文件；恢复无“扫描 `.tmp` 并删除”的步骤。
- 修复建议: 启动恢复时按 root 目录清理 `.manifest.json.*.tmp`/`.surface.json.*.tmp`/`.workspace.json.*.tmp`（仅限本工具命名模式且非活动 pid）；`doctor` 增加该项检查。
- 状态: Open
- 复核: Agent H 可在 Windows 上用同一注入点复现。

### ANX-C09 `.nexus/tmp` 全局清空 + 启动时不清空
- Severity: P2（静态分析发现）
- Module / File: `packages/core/src/index/build.ts:316-323`（`clearTmp`：`fs.rmSync(<project>/.nexus/tmp, {recursive,force})`）、`:2520`（`buildWorkspace` 结束时调用）；`:1279`（`tmpToken` 每 root 唯一）、`:1556`/`:1581`（`buildRoot` 只删自己的 token）；全局 grep：`clearTmp` 仅在 build 结束与 `doctor-repair.ts:117` 调用，**没有任何启动路径调用**。
- 问题描述: 两个问题叠加：① 12.3.4 要求“每次进程启动先清空 `.nexus/tmp`”，实现只在构建**结束**时清空；② `clearTmp` 删除整个共享目录，而 12.3.5 的锁粒度是 **per-root**，因此两个并发进程（例如终端 A 构建 root X、终端 B/MCP 构建 root Y）是合法且预期支持的。先结束的进程会删掉另一进程正在使用的 `.nexus/tmp/<rootId>-<time>-<rand>/`（其中含 `index.scip`、Vue 投影影子文件，见 `build.ts:886/940`），导致对方分析阶段读不到中间产物或直接失败。
- 触发条件: 同一项目内两个进程并发 buildWorkspace（单进程内多 root 并行不受影响：parent 只在全部 settle 后清空，且各 worker 只删自己的 token）；或崩溃残留后下一次启动（不清理）。
- 实际行为: 代码推导：进程 A `finally` 清理自身 token 并返回 → 父进程在全部 root 完成后 `clearTmp`；此时进程 B（不同 root）可能仍在 `analyzeRoot`，其 token 目录被 A 的 `clearTmp` 删除。崩溃残留则一直保留到下一次构建结束才被清掉。
- 预期行为: 12.3.4：启动先清空、结束清空；并发写入按 root 隔离，临时目录也应按 root/进程隔离，不得跨进程互相删除。
- 影响: 多进程并发构建（CLI 双开、MCP watch + CLI update）偶发失败/不确定性；崩溃残留违反 12.3.4 的启动清理约定。
- 复现/证据: 静态分析（生产代码只读）：调用点 grep 与 tmp 路径构造见上述行号；未做破坏性并发构建实验以免制造 flaky 证据。判定链：per-root 锁允许不同 root 并发（12.3.5）→ 共享 `.nexus/tmp` 无锁 → 全局 rmSync 必然与对方写入竞争。
- 根因: 临时目录按项目而非按构建/进程隔离；清理时机与规范不一致（缺启动清理）。
- 修复建议: `buildRoot` 启动时清理本进程 token 前缀的残留；`buildWorkspace` 启动时清理“无活跃锁 owner 的 root token”；结束时不删除整个 tmp，只删本次构建的 token（或按 root 命名空间保留）；`doctor` 报告残留。
- 状态: Open
- 复核: Agent H 可在两个真实进程中并发构建不同 root 复核；建议同时补启动清理断言。

### ANX-C10 恢复把任意异常判为 corrupt/E07；pending 删除失败被吞掉仍报成功
- Severity: P2（静态分析发现）
- Module / File: `packages/core/src/store/recovery.ts:540-546`（外层 `catch` 把 `error.code ?? 'E07'`、`outcome:'corrupt'`）、`:430-466`（`db.exec('BEGIN IMMEDIATE')` 在 try 之外，失败直接进外层 catch；468-459 删除循环的 catch 只 ROLLBACK 不重抛，随后仍 `actions.push('pending-discarded')`、`discarded = pending.length`）。
- 问题描述: ① 恢复期任何异常（SQLite `SQLITE_BUSY`/`database is locked`、临时 EACCES/磁盘满、manifest 写失败）都被归类为 `corrupt` 且 `errorCode='E07'`（索引损坏），语义上把“暂时打不开/并发占用”误报为数据损坏，给出的建议是“删除 index.db 重建”，具有误导性与破坏性风险。② pending 删除事务若失败（rollback 后继续），函数仍报告 `pending-discarded` 并按成功路径继续修复 manifest，可能在下一次恢复前让“未丢弃的 pending”与“已标记 stale 的 manifest”共存。
- 触发条件: 查询/构建与另一个写事务并发（`DatabaseSync` timeout=5s 后 busy）、manifest 写入时权限/磁盘异常、恢复事务失败。
- 实际行为: 代码推导：`BEGIN IMMEDIATE` 抛 `SQLITE_BUSY` → 外层 catch → `outcome:'corrupt', errorCode:'E07', readable:false`；`recoverWorkspace` 将其计入 `invalid`。删除循环失败 → 吞掉 → 仍 `pending-discarded`。
- 预期行为: 16.3：E07 仅用于“索引损坏”，E08 用于锁占用；恢复失败应保留现场并可重试（幂等），不得把暂时性错误报成损坏，也不得在修复未生效时宣称已修复。
- 影响: 用户在并发/权限问题下被建议删库重建（可能销毁仍可用的索引且违背“损坏库保留供检查”的 24.4-14）；失败的 pending 清理被静默掩盖，恢复结果不可信。
- 复现/证据: 静态分析；判定链与行号如上（未注入 OS 级文件锁以保证证据可复现）。同族可测证据：`recoverPending` 在打开失败时静默返回 0（commit.ts:153-160），使调用方无法区分“无 pending”与“打不开”。
- 根因: 恢复的错误处理粒度过粗（一个 catch-all），且把“修复动作失败”当作“修复完成”。
- 修复建议: 区分错误类别（busy/locked → E08 可重试；权限 → E22；完整性失败 → E07）；删除事务失败必须重抛并返回 `outcome:'invalid'`/保留 actions 记录；恢复结果携带 `repaired:false` 与原因，调用方不得据此宣称 stale 已处理。
- 状态: Open
- 复核: Agent H 可用第二连接持有写事务 + 短 timeout 复现 E07 误判。

### ANX-C11 recovery 写路径不持 per-root 锁；`seal()` flip 不校验影响行数
- Severity: P3
- Module / File: `packages/core/src/store/recovery.ts:358-547`（`recoverRoot` 全程无 `withRootLock`，仅 `clearDeadRootLock`）；`recovery.ts:576-621`（`recoverWorkspace` 同样不加锁）；`packages/core/src/store/commit.ts:729-750`（`update ... where build_id=? and status='pending'` 不检查 `changes`；`pruneBuilds` 在同一连接随后执行）。
- 问题描述: 写者路径由 `withRootLock` 串行化，但恢复的 DB 写（删除 pending、写 manifest）不以锁为前提，只靠 `indexing.json` + pid 判活。`indexing.json` 的写入发生在取锁之后（build.ts:1275-1276），二者之间存在窗口；C05 的同 pid 分支又绕过该门禁。理论上另一进程的恢复可在写者 COMMIT(pending) 之后、flip 之前删除 pending 行；此时 `seal()` 的 flip 更新 0 行却仍返回成功（无 rowcount 断言），调用方随后写出指向“未 committed build”的 manifest（下一次恢复会修复，但本次构建报告成功且索引被回退）。
- 触发条件: 需要上述竞态窗口（同进程 in-process 构建 + 并发查询恢复最可能）；`seal()` 期间连接错误导致 flip 未生效的重试/异常路径。
- 实际行为: 代码推导（未构造出稳定复现）：flip 影响 0 行时 `seal()` 仍继续 `pruneBuilds` 并返回 `{buildId,...}`；`build.ts:1528` 写 manifest 指向该 buildId。
- 预期行为: 协议假设写者独占该 root（12.3.2/12.3.5）；恢复也属于写者，必须与构建互斥；flip 必须原子地验证“恰好 1 行从 pending 变成 committed”。
- 影响: 恢复与写入竞争时的状态错乱（manifest→非 committed build）与错误成功上报；属防御性缺陷，窗口窄但后果是 I1 被破坏。
- 复现/证据: 静态分析（代码行号如上）。
- 根因: 锁只覆盖 buildRoot，未覆盖 recovery；flip 缺少行数校验；`clearDeadRootLock` 只清理不加锁。
- 修复建议: 恢复的 DB 修改应在 `withRootLock` 内执行（或先尝试非阻塞获取锁，失败则延后/幂等重试）；`seal()` 在 flip 后断言 `changes===1`，否则 E19 并回滚语义（不写 manifest）；flip+prune 与 manifest 写入顺序再评审（prune 移到 manifest 成功后）。
- 状态: Open
- 复核: Agent H 评估是否可构造稳定竞态；至少补 flip rowcount 的单元断言。

### ANX-C12 `clearStaleIndexingMarker` 删除仍存活进程的 marker（长构建）
- Severity: P3
- Module / File: `packages/core/src/store/state.ts:159-171`（`if (alive && Number.isFinite(age) && age < staleAfterMs) return null; endIndexing(...)`，`staleAfterMs` 默认 30 分钟）；调用方 `status.ts:263`（status 是只读命令却删除 marker）、`build.ts:2229`。
- 问题描述: marker 的 `startedAt` 在 `updateIndexingPhase` 中被保留（state.ts:124-132），因此构建总时长一旦超过 30 分钟，`clearStaleIndexingMarker` 即使发现 pid 存活也会删除 marker；默认单 root 超时为 30 分钟（client.ts:20），百万行档允许更长。
- 触发条件: 构建 > `staleAfterMs`（默认 30min）期间任意 `nex status`/查询/父进程失败清理调用。
- 实际行为: 代码推导：存活进程的 marker 被删除 → 状态从 `indexing` 变为按旧 manifest 推导（`fresh`/`stale`），查询在构建期间被标记为 fresh；12.4.3-4 禁止。
- 预期行为: 只有“进程已死”或明确超过单 root 超时且无存活证据的 marker 才可清除。
- 影响: 状态机承诺错误（低概率、长构建场景）。
- 复现/证据: 静态分析（行号如上）。
- 根因: 以固定 30min 年龄作为“陈旧”判据，未与构建超时/存活探测组合。
- 修复建议: 存活即不清理（仅清理死 pid），或把阈值与 `rootTimeoutMs` 对齐并在清理时记录诊断事件；status 不应有副作用。
- 状态: Open
- 复核: 可单测 `clearStaleIndexingMarker` 边界。

### ANX-C13 `countFiles` / `sampleFilePaths` 缺 `build_id` 过滤
- Severity: P3
- Module / File: `packages/core/src/store/read.ts:276-279`（`select count(*) from files`）、`:238-243`（`select path from files order by path limit ?`）；对比同文件其他读取均带 `build_id`（如 `readFileRecords:258-265`、`fileCovered:281-286`）。
- 问题描述: `pruneBuilds(keep=2)` 会在库中保留 2 个 committed build 的 `files` 行；这两个函数统计/抽样**所有 build** 的 `files`，与 `ReadStore.build.buildId` 无关。
- 触发条件: 任意保留了两个 committed build 的索引上调用这两个导出函数（经 `packages/core/src/index.ts` 作为公共 API 暴露）。
- 实际行为: `countFiles` 返回约 2× 实际文件数；`sampleFilePaths` 可能返回已被删除/不再属于当前 build 的路径。当前仓库内无调用点（grep 仅定义），因此是导出 API 的潜在错误。
- 预期行为: 读取必须限定当前 committed build（12.4.3-3 的 staleness/版本一致性）。
- 影响: 外部 SDK 使用者得到错误计数/路径；若未来内部使用会直接影响 coverage 输出。
- 复现/证据: 静态分析；grep 证明无内部调用（`countFiles(`/`sampleFilePaths(` 仅 read.ts 定义）。
- 根因: 两个早期辅助函数遗漏 build 过滤（`files` 表按 build 保留多版本）。
- 修复建议: 加 `where build_id = ?` 并使用 `store.build.buildId`；补单测覆盖“保留两个 committed build”场景。
- 状态: Open
- 复核:  trivial 单测即可。

### ANX-C14 崩溃注入覆盖不足：worker 不继承 `NEXUS_CRASH_AT`、recovery 内部无注入点
- Severity: P3
- Module / File: `packages/core/src/worker/client.ts:105-129`（`sanitizedEnv()` 白名单不含 `NEXUS_CRASH_AT`）；`packages/core/src/store/inject.ts:8-16`（7 个注入点均在 build 主链路，无 recovery 内部点）；`packages/core/test/recovery.test.ts:50-105`（单 root fixture → 自动 `serial`，未覆盖 worker 路径）。
- 问题描述: 默认多 root 策略是 `process-parallel`（24.2-11），但子进程环境被白名单化，`NEXUS_CRASH_AT` 不会传给 worker，因此 F16 “recovers every injection point”只验证了 `serial` 进程内路径；worker 进程在各提交阶段被 kill 的情形（以及 worker 崩溃后的锁/marker 清理）没有用崩溃注入覆盖（parallel.test 用假 worker 覆盖 exit/timeout，但不是提交协议各阶段）。
- 触发条件: 依赖“F16 已覆盖全部崩溃点”的发布结论；真实默认执行模式为 worker。
- 实际行为: 在 worker 模式注入 `NEXUS_CRASH_AT` 构建不会崩溃（env 被过滤），测试静默退化为正常构建。
- 预期行为: 17.1.1/12.3.3 的崩溃矩阵应在两种执行模式下都被验证；测试工具链不应让注入静默失效。
- 影响: 发布证据与实际默认路径不一致（测试覆盖缺陷，非产品崩溃语义缺陷）。
- 复现/证据: 静态分析（sanitizedEnv 行号 + CRASH_POINTS 列表 + recovery.test 单 root）。
- 根因: 环境白名单化时未保留测试钩子；注入点只设计在 buildRoot 内部（worker 也会执行，但 env 被剥离）。
- 修复建议: 在 `sanitizedEnv` 中保留 `NEXUS_CRASH_AT`（仅测试/内部开关），并在 recovery 的“pending 删除后/manifest 修复后”增加注入点；CI 增加 worker 模式的 F16 变体。
- 状态: Open
- 复核: Agent G/H 在 CI 证据中确认。

### ANX-C15 子进程 IPC 输出部分未做身份/范围校验
- Severity: P3
- Module / File: `packages/core/src/worker/protocol.ts:184-202`（`rootBuildOutcomeSchema` 为 `looseObject`，`coverage/vue/changed` 为 `z.unknown()`，计数字段无范围）；`:95-101`（`degradationFlagsSchema` 之外的 task 子结构多为 loose）；`packages/core/src/worker/client.ts:436-446`（校验通过后直接返回，未比对 `result.rootId` 与请求的 root）。
- 问题描述: 两个方向都用 Zod 校验（这一点正确），但 worker→parent 的 `root-result` 中：`rootId` 未与请求 root 比对；`coverage`/`vue`/`changed` 与各计数字段不做范围/结构约束（负数、NaN 之外的异常值、超大对象可通过）。父进程只用 outcome 做报告（不落盘 manifest），因此不构成持久化污染，但会错误归因/报告。
- 触发条件: worker 代码缺陷或被注入的 worker 返回畸形结果（IPC 属不可信输入，`.dsh/AGENTS.md` 6.1/6.3.2）。
- 实际行为: `settle` 用父进程记录的 `record.root.rootId` 归类结果，但 `outcome.buildId/fingerprint/counts/degraded` 原样进入 `RootBuildResult` 与 CLI 输出。
- 预期行为: 校验结果归属（rootId 必须相等）、计数字段非负整数、`coverage/` `changed` 结构化校验或显式拒绝。
- 影响: 低（自产 worker），但属于不可信边界处理不完整。
- 复现/证据: 静态分析（行号如上）。
- 根因: 输出 schema 以“宽松兼容”优先。
- 修复建议: 对 `root-result.rootId` 与任务 root 比对；计数用 `z.number().int().nonnegative()`；`coverage`/`vue`/`changed` 用严格 schema 或限制尺寸。
- 状态: Open
- 复核: parallel.test 的协议用例可扩展。

### ANX-C16 `history.ts` 中存在重复且未使用的历史维护实现
- Severity: P3
- Module / File: `packages/core/src/store/history.ts:13-69`（`readActiveHistory`、`applyHistory`）；实际生效的实现是 `commit.ts:649-670`；grep 显示 `history.ts` 的 `applyHistory`/`readActiveHistory` 无任何调用点（仅 `readHistory:82` 被 `query/service.ts:301` 使用）。
- 问题描述: 两套历史维护逻辑（JS Set 版 vs SQL 版）并存，其中一套是死代码；二者语义并不完全等价（如 `insert or ignore` 的冲突处理、active 判定）。
- 触发条件: 维护/修复历史逻辑时改动错误的一份。
- 实际行为: 无运行时影响；审计与回归成本增加。
- 预期行为: 单一实现源（20-prohibitions 的“不得文档/实现双源”精神）。
- 影响: 维护性风险；可能误导后续修复（例如修 ANX-C07 时改到死代码）。
- 复现/证据: grep 调用点（本文件第 0 节命令）。
- 根因: 历史重构后未删除旧实现。
- 修复建议: 删除未使用的 `applyHistory`/`readActiveHistory`，或让 `commit.ts` 复用唯一实现并加单测。
- 状态: Open
- 复核: 代码审查即可。

### ANX-C17 无 FOREIGN KEY，`assertClosure` 仅覆盖部分关系表
- Severity: P3
- Module / File: `packages/core/src/store/schema.ts:14-266`（DDL 中无 `FOREIGN KEY`）；`packages/core/src/store/db.ts:44-55`（`enableForeignKeyConstraints: true` 实际无约束可启用）；`packages/core/src/store/commit.ts:239-283`（`assertClosure` 只 join `references`、`calls`、`tests`）。
- 问题描述: 12.3.2 第 4 步要求事务内做“外键闭合（每条边的 source/target 均存在）”，但当前只有三张表被手工校验：`references` 的 source/target symbol、`calls` 的 caller/callee、`tests` 的 target symbol。`symbol_map.symbol_id`、`components.symbol_id`、`vue_file_meta`、`dependencies.source_file/target_file`、`files.path` 与 `build_record` 的对应关系均未校验；schema 没有 FK，`json` 中的坏数据不会被 DB 拒绝。
- 触发条件: 映射/图/组件生成器产出指向未写入符号或路径的边（代码缺陷时）。
- 实际行为: `assertClosure` 通过，坏行被提交；查询时 join 不到则表现为空名称/空文件，而非显式失败。
- 预期行为: 12.3.2 要求完整性检查失败即回滚；至少要覆盖 spec 列出的所有边。
- 影响: 写入器对上游缺陷的防线不完整（当前上游实现正确，属防御缺口）。
- 复现/证据: 静态分析（DDL 全文无 FK；assertClosure SQL 仅 5 个查询）。
- 根因: 用应用层手工校验替代声明式约束，且覆盖不全。
- 修复建议: 增加 `symbol_map`/`components`/`vue_file_meta` 的符号存在校验（以及 `files` 路径校验）；或为 STRICT 表增加 FK 并 `PRAGMA foreign_keys=ON`（需评估 build_id 复合键与 prune 删除顺序）。
- 状态: Open
- 复核: writer.test 可增加“孤儿 mapping/component 行必须回滚”用例。

### ANX-C18 查询路径把 schema 不匹配折叠为 E01
- Severity: P3
- Module / File: `packages/core/src/store/read.ts:32-55`（`readSchemaVersion(db) !== SCHEMA_VERSION` → 关闭并返回 null）；`packages/core/src/query/service.ts:953-956`（`openReadStore` 为 null → `nexusError('E01','index does not exist')`）。
- 问题描述: 当 `index.db` 存在但 `schema_version` 不属于当前版本时，查询层不区分“不存在”和“版本不匹配”，统一返回 E01；而 16.3 定义了 E06（Schema 版本不匹配，给出重建命令），5.5 也要求 doctor 报告版本不一致。`ensureSchema` 只在写路径触发 E06，查询路径永远看不到 E06。
- 触发条件: 升级/降级产品后直接执行查询命令，未先 build/doctor。
- 实际行为: 用户看到“索引不存在，请 init/build”，真实原因是 schema 版本不匹配；`doctor --schema` 能发现但查询不报告。
- 预期行为: 16.3/5.5：E06 语义稳定、可操作。
- 影响: 错误码契约偏差；误导排查（用户可能误删索引）。
- 复现/证据: 静态分析（行号如上）；`recoverRoot` 对版本不匹配返回 E06（recovery.ts:395-397），但查询路径不经过它（`needsRecovery` 在 manifest 存在时为 false）。
- 根因: `openReadStore` 用 null 表示所有“不可读”原因，丢失了版本信息。
- 修复建议: `openReadStore` 返回可区分的结果（missing/schema-mismatch/corrupt），查询层映射 E01/E06/E07。
- 状态: Open
- 复核: 简单集成测试（改 meta 版本后查询）。

### ANX-C19 WAL + `synchronous=NORMAL` 的耐久性边界（Info）
- Severity: Info
- Module / File: `packages/core/src/store/db.ts:51-55`（`journal_mode=WAL`、`synchronous=NORMAL`）；`packages/core/src/store/commit.ts:698-750`（COMMIT 后再 flip）；`build.ts:1528`（manifest fsync 后 rename）。
- 问题描述: 进程崩溃（本次全部注入测试）下 WAL 保证数据完整；但 `synchronous=NORMAL` 在 **OS 掉电/硬复位** 下可能丢失最近一次 COMMIT，而 `manifest.json` 已 fsync 并 rename。恢复以 DB 为准，会把 manifest 回退到上一 committed（`manifest-repaired` / `stale`），数据不会损坏，只是本次构建被回退；`symbol_id_history` 的变更与该事务同生共死，因此 C01 的污染在掉电场景不会出现（只在“事务已持久化、flip 未完成”的进程崩溃场景出现）。
- 触发条件: 断电/强制断电而非进程崩溃。
- 实际行为/预期行为: 符合 12.3.3“以数据库为权威、manifest 可重写”的裁定；属于已声明的耐久性边界，不是缺陷。
- 影响: 断电后最多丢失最近一次构建（可重建），旧索引保持可用。
- 复现/证据: 静态分析 + docs/24 §24.4（未做断电实验）。
- 根因: 性能与 fsync 成本的权衡。
- 修复建议: 若要求更高耐久性，可在 manifest rename 前对 DB 执行 `PRAGMA wal_checkpoint(FULL)` 或 `synchronous=FULL`（需性能评审）；至少在文档中明确该边界。
- 状态: Info
- 复核: 架构负责人确认是否接受。

---

## 4. 已验证成立（未发现缺陷）的关键不变量

以下项通过代码阅读 + 现有测试 + 本次新测试确认，列出以避免重复审计：

1. **单事务原子性**：`BuildWriter` 的 rows 与 `build_record(pending)` 同事务；生成器中途抛错全部回滚（writer.test.ts:206-292，本次未见反例）。
2. **提交后校验**：COMMIT 后用独立只读连接验证 `pending`+fingerprint（commit.ts:709-727），随后独立短事务 flip，符合 12.3.2 第 5-7 步。
3. **`recoverPending`/`recoverRoot` 的 pending 丢弃是事务性的**且先于查询/构建，WAL 回滚保证 `after-rows-before-commit` 现场安全。
4. **恢复幂等**：同一现场第二次 `recoverWorkspace` 返回 `normal`；恢复不依赖 marker 存在（本次用例）。
5. **多进程同 root 串行化**：两个真实子进程同时 build，均 exit 0；最终只有一个 committed、无 pending、manifest==committed、history active==committed symbols（本次用例）。
6. **per-root 锁互斥与死主回收**：第二进程 E08；`SIGKILL` 持有者后，owner.json 存在时可回收（本次用例）；`proper-lockfile` 用法符合 12.3.5（未自研锁）。
7. **worker 生命周期**：ready 超时、运行超时（E20）、非预期退出（E23）、取消传播、退出后锁/marker 清理路径（parallel.test.ts:260-476）与 IPC 双向 Zod 严格对象校验（parallel.test.ts:203-258）。
8. **WAL/临时遗留**：`index.db-wal/-shm` 由 SQLite 在下次打开时自动恢复；`dbSizes` 统计 wal 字节（manifest.ts:230-239）。
9. **E06 写路径**：版本不匹配时不会写入数据行（`ensureSchema` 抛错发生在任何 INSERT 之前），现有 writer.test 覆盖错误码，但未覆盖 DDL 副作用（见 C03）。
10. **多 root 隔离**：每个 root 独立 `index.db`/manifest/lock/history，查询按 root 分组；未发现跨 root 数据混写（`workspace.json` 为派生数据、last-writer-wins，属 5.10.5 可接受范围，已在 C09 备注）。
11. **scheduler 无任务丢失/重复执行**：`tasks`/`running` 以 rootId 唯一、`settle` 先 `running.delete` 再处理；`reserve` 在 `active.size===0` 时强制准入，内存不足不会死锁；依赖环走显式 break 分支（build.ts:2344-2485）。`cycleBreaks` 统计在该分支同时可能包含“内存阻塞”情形，但准入逻辑保证 `active.size===0` 时首任务必被强制准入，当前不可达，仅提示信息可能误导（P3 未单列）。
12. **查询读取版本一致**：`openReadStore` 以 `latestCommittedBuild` 快照 buildId，所有 `read*` 都带 `build_id` 过滤（C13 两个例外）；单查询内不会混读两个 build——除非 prune 并发（C02）。

## 5. 已复核文件

生产代码（全量逐行）：`store/commit.ts`(804)、`store/recovery.ts`(621)、`store/read.ts`(609)、`store/db.ts`(206)、`store/schema.ts`(290)、`store/manifest.ts`(239)、`store/state.ts`(261)、`store/workspace.ts`(152)、`store/lock.ts`(151)、`store/history.ts`(107)、`store/inject.ts`(27)、`worker/client.ts`(478)、`worker/entry.ts`(195)、`worker/protocol.ts`(381)、`scheduler.ts`(596)；关联调用点 `index/build.ts`（提交/恢复/锁/tmp/worker 生命周期相关段落 300-340、1230-1669、1740-1860、2060-2529）、`query/service.ts`(126-180, 300, 500-720, 950-960)、`query/routing.ts`(100-139)、`status.ts`(230-290, 470-550)、`errors.ts`(135-160)、`doctor.ts`(300-320, 445-484)、`doctor-repair.ts`(34, 110-180, 240-250)、`surface/store.ts`(1-100)。

测试：`recovery.test.ts`、`writer.test.ts`、`scheduler.test.ts`、`parallel.test.ts`、`crash-child.ts` 全文。

## 6. 交付物与可复现命令

```bash
# 取证测试（唯一新增测试文件；os.tmpdir 内构造项目，结束清理）
npx vitest run packages/core/test/audit-agentC.test.ts --reporter=verbose
# 结果：Test Files 1 passed；Tests 9 passed | 3 expected fail；exit code 0

# 新测试文件的类型与风格门禁（均 exit 0）
npx tsc --noEmit -p tsconfig.typecheck.json
npx eslint packages/core/test/audit-agentC.test.ts

# 生产代码只读验证
git status --porcelain   # 仅新增 docs/release-audit/ 与各 agent 的 audit-*.test.ts，未改 src/config/docs 技术正文
```

P0/P1（ANX-C01/C02）按章程 §7 需 Agent H 独立复核；本文件的 C01/C02 用例可直接复用为复核基线。
