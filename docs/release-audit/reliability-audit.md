# 可靠性审计（Reliability / Transaction / Recovery）

> 基线 `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`；审计日期 2026-12-11。
> 证据来源：Agent C（真实 `SIGKILL` 崩溃注入、双进程并发、锁持有者被杀、`PRAGMA integrity_check`）、Agent H 独立复核、Agent A（失效/指纹）、`docs/05`、`docs/12`、`docs/16`。

## 1. 总体结论

存储层的**主提交协议（单事务写入 → COMMIT → 只读校验 → 独立连接 flip → manifest/surface/workspace）在实测中正确**，恢复基本幂等，per-root 锁在多进程下互斥，WAL 自动恢复。但存在 **2 个 P1 数据一致性问题**与若干 P2/P3 崩溃/并发边角：

| 编号 | 级别 | 问题 | 状态 |
|---|---|---|---|
| ANX-C01 | P1 | 丢弃 pending build 后 `symbol_id_history` 仍保留其变更 | **已修复**（按 committed 符号集合校正；回归 `audit-fixes-c.test.ts`） |
| ANX-C02 | P1 | `pruneBuilds` 删除正在被读者使用的 committed build 行 | **已修复**（`openReadStore` 持只读事务钉住快照；回归测试） |
| ANX-C03 | P2 | `ensureSchema` 在版本校验前执行 DDL | **已修复**（先读 version；空库才 DDL 且包事务） |
| ANX-C04 | P2 | `buildWorkspace` 忽略 recovery `invalid`/`corrupt` | Open |
| ANX-C05 | P2 | 同 pid 存活 indexing marker 被当 stale 删除 | Open |
| ANX-C06 | P2 | 锁 `owner.json` 写入窗口崩溃后约 10 分钟不可回收 | Open |
| ANX-C07 | P2 | 历史表 PK + insert-or-ignore：内容回退时无 active 历史行 | Open |
| ANX-C08 | P3 | 原子写临时文件崩溃后永久残留 | Open |
| ANX-C09 | P2 | `.nexus/tmp` 跨进程全局清空 + 启动不清空 | Open |
| ANX-C10 | P2 | recovery 任意异常判 corrupt/E07；pending 删除失败被吞 | Open |
| ANX-C11 | P3 | recovery 写路径不持 per-root 锁；flip 不校验行数 | Open |
| ANX-C12 | P3 | >30min 存活构建 marker 被删 | Open |
| ANX-C13 | P3 | `countFiles`/`sampleFilePaths` 缺 build_id 过滤 | Open |
| ANX-C14 | P3 | worker 不继承 `NEXUS_CRASH_AT`，recovery 无注入点 | Open |
| ANX-C15 | P3 | 子进程 IPC 部分输出未做身份/范围校验 | Open |
| ANX-C16 | P3 | `history.ts` 死代码 | Open |
| ANX-C17 | P3 | 无 FOREIGN KEY；assertClosure 覆盖不全 | Open |
| ANX-C18 | P3 | schema 不匹配折叠为 E01（应 E06） | Open |
| ANX-C19 | Info | WAL + synchronous=NORMAL 的掉电耐久性边界 | 已记录 |

> 注：修复状态以 Agent C 修复轮最终回报为准；本文件在归档时同步。若某项修复未通过回归，状态回退为 Open 并计入阻断。

## 2. 提交协议与状态机（实测推导）

```text
(0) recoverWorkspace(projectRoot)                 // 不持锁
(1) withRootLock(rootDir)                         // 写入口
(2)   recoverPending(dbPath)
(3)   beginIndexing → indexing.json
(4)   analyze (SCIP/TS/Vue)
(5)   ensureSchema（先版本校验；空库 DDL）
(6)   BEGIN IMMEDIATE + build_record(pending) + 全量行
(7)   tests / applyHistory / assertClosure / 索引检查
(8)   COMMIT
(9)   只读连接校验 pending+fingerprint
(10)  独立连接 UPDATE status='committed'
(11)  pruneBuilds(keep=2)
(12)  manifest 原子写（fsync+rename）
(13)  surface 原子写
(14)  workspace 原子写（全部 root）
(15)  clearTmp
(16)  finally endIndexing
```

验证成立的不变量（Agent C 实测）：

- I1 恢复后 `manifest.buildId` == DB 最新 committed（DB 权威）。
- I2 pending build 永不被读者当作当前索引。
- I5（写路径）同一 root 同一时刻只有一个写者；死主锁（有 owner.json）可立即回收。
- I7 manifest→surface→workspace 写序正确。
- 双进程同 root 并发构建均退出 0，最终 manifest==committed，历史一致。
- worker 超时/崩溃/取消：保留旧索引、清理锁/marker。
- WAL 自动恢复；多 root 隔离；调度器无丢失/重复/死锁。

验证被违反的不变量（已修复或待办）：

- I3 丢弃 pending 后其副作用未完全消失 → **C01（已修复）**。
- I6 committed 行在读者使用期间不保持可读 → **C02（已修复）**。
- I9 schema 不匹配时不写库 → **C03（已修复）**。
- I10 构建期不得报 fresh → C05/C12（Open）。
- I11 E06/E07/E19 语义稳定 → C04/C10/C18（Open）。

## 3. 崩溃矩阵（实测）

| 现场 | 期望 | 实测 | 结论 |
|---|---|---|---|
| `after-rows-before-commit` | WAL 回滚，旧索引正常 | recovery normal | OK |
| `after-commit-before-flip` | 丢弃 pending、保留旧 committed | pending-discarded；历史表曾污染 | C01 已修复 |
| `after-flip-before-manifest` | manifest 滞后 → 以 DB 修复 | manifest-repaired，stale，可读 | OK |
| `manifest-tmp-written` | 重写 manifest | manifest-repaired；遗留 tmp | C08 |
| `after-manifest-before-surface` | surface 滞后 → stale | stale-surface，不伪造 | OK |
| `after-surface-before-workspace` | workspace 可重建 | normal；旧 workspace 下次 reconcile | OK |
| `workspace-before-cleanup` | 清 `.nexus/tmp` | 崩溃后残留，下次构建结束时才清 | C09/B07 |
| recovery 中途再次崩溃 | 幂等、可重入 | 第二次 recovery normal | OK |
| prune 事务中途被 kill | 回滚 pruning | 事务回滚，manifest 未写→下次修复 | OK |
| flip 事务中途被 kill | pending 保持→下次丢弃 | 同上 + C01 | C01 已修复 |
| holder 被 SIGKILL（有 owner） | 死主锁可回收 | 立即回收 | OK |
| holder 被 SIGKILL（owner 写入窗口） | 死主锁可回收 | ~10 分钟 E08 | C06 |
| SQLite busy/locked | 可恢复，不判损坏 | recovery 外层 catch 判 corrupt/E07 | C10 |
| 掉电（非进程崩溃） | 崩溃一致性 | synchronous=NORMAL：最近 COMMIT 可能丢；manifest 已 fsync → 回退上一 committed | Info |
| 读与 prune 并发 | 读者不得看到中间态 | 旧读者行被删 → 空/部分 | C02 已修复 |

## 4. 并发与调度

- **锁**：proper-lockfile + 自写 owner.json；`clearDeadLock` 只删死主；stale=10min。竞态窗口：取锁成功但 owner.json 未写入即崩溃（C06）。
- **多进程写**：双进程同 root 串行化正确；recovery 写路径仅靠 marker 门禁、不持锁（C11），但实测未造成损坏。
- **Worker**：spawn 失败/EPERM 降级进程内并发；超时 kill、取消传播、崩溃保留旧索引均通过 existing parallel.test；IPC 输入双向 Zod，但部分字段 `z.unknown`/looseObject，rootId 未比对（C15）。
- **Scheduler**：Ready Queue + 内存准入；未发现任务丢失/重复执行/饥饿/死锁；进程内模式峰值是进程级读数（docs/24 已声明），不据此 per-root 降级。
- **读取一致性**：单查询内 ReadStore 现钉住快照（C02），但 CLI/MCP 多次独立 openReadStore 之间仍可能跨越一次构建（跨调用一致性不在承诺内，需文档声明）。

## 5. 文件系统异常

- 部分成功：manifest/surface/workspace 原子写（fsync+tmp+rename）不会留下半文件；但 tmp 残留永不清理（C08）。
- 权限/磁盘满：DB 已 committed 后 manifest 写失败 → 失败上报，manifest 修复在下次恢复；可恢复。corrupt DB 会被误分类（C10）。
- 删除 `.nexus/tmp` 是全局 `clearTmp`，并发构建可互删临时 token（C09）。

## 6. 未完成的可靠性验证

1. 未做真实掉电/断电模拟；只做进程级 `SIGKILL`。
2. 未在 Windows 文件系统重负载（杀毒软件锁文件、网络盘）下验证全部路径。
3. 未覆盖 recovery 期间再次崩溃的所有注入点（C14）。
4. `pruneBuilds` 与多读者/多写者的组合只做了单读者场景。

## 7. 结论

存储层的核心提交/恢复设计在进程崩溃级别是可靠的，C01/C02/C03 已在本轮修复并有回归测试。**仍存在 C04/C05/C06/C07/C09/C10 等 P2 与 C08/C11–C18 等 P3**；其中 C04/C10 会在损坏库场景给出误导性错误码，C06 影响崩溃后可用性，C09 影响并发/临时文件清理。未发现未修复的 P0/P1 存储问题（以 Agent C 最终回归为准）。
