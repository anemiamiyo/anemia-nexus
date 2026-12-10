# Phase 08 多 Root 资源感知并行构建实施报告

- 日期：2026-12-10
- 交付版本：0.1.2（`resources.concurrency` 默认 `"auto"`；代码、测试、CLI 与文档版本号同步至 0.1.2）
- 范围：`packages/core` 调度与 Root 执行链路、内部 Worker、CLI 配置与日志、测试、文档
- 依据：`docs/20-prohibitions.md` §20.6、`docs/05-data-model.md` §5.8.2/§5.10、`docs/12-indexing.md` §12.1–12.4、`docs/16-nfr-and-errors.md` §16.2、`docs/24-implementation-status.md` §24.2–24.4、`architecture-issue-report-2026-12-10.md` §4/§7.1
- 结论：**核心目标已实现；有明确限制，见 H/I**

---

## A. 原始问题

实施前代码并不是"没有资源调度器"，而是**调度器与执行链路脱节**：

1. `scheduler.ts` 已经计算 `ResourceBudget.concurrency`，`GlobalResourceCoordinator` 也提供 `resourceSummary()` 与五级降级阶梯，但 `buildWorkspace` 的 Root 循环仍是：
   `for (const root of ordered) { await withRootLock(... buildRoot(...)) }`。
   计算出的并发位只出现在摘要里，不参与派发。
2. `config/schema.ts` 的 `resources.concurrency` 默认 `1`，即使补上并行也不会默认生效。
3. 没有 Root Worker 入口、IPC 协议、子进程池、降级判定与并行取消路径。
4. `docs/05-data-model.md` §5.8.2 要求"每个 root 独立子进程、独立 SQLite、独立锁文件，由 5.10 统一分配并发"，与实现存在偏差。

本次先逐项核实源码（不是直接采信问题报告行号），再实施。

---

## B. 架构设计

### B.1 父子职责

```text
buildWorkspace (parent)
  ├─ discovery / configHash / recovery / workspace.json 校验
  ├─ 执行模式判定（serial | process-parallel | process-fallback）
  ├─ Resource Coordinator：预算、权重、准入、降级阶梯
  ├─ Root 依赖图 + Ready Queue + 状态机
  ├─ 结果按 discovery 顺序聚合、workspace.json 统一写入
  │
  ├─ process-parallel：每个 root 一个一次性 worker
  │     worker: executeRootBuildTask() → withRootLock → buildRoot
  │
  └─ process-fallback：同一父进程内的受限并发池
        executeRootBuildTask() → withRootLock → buildRoot
```

- **同一业务实现**：两条路径都调用 `executeRootBuildTask`，内部 `withRootLock` + `buildRoot`；没有第二套扫描、SCIP、Vue、Surface、Commit 实现。
- **父进程不持 Root 锁**：锁由实际执行者（子进程或父进程内的执行任务）获取，避免父子争抢同一把锁。
- **每个 root 独立 SQLite 连接**：`buildRoot` 每次按 `databasePath(projectRoot, rootId)` 打开自己的连接；并行 root 不共享连接或事务。
- **提交保持 root 级原子性**：每个 root 独立走既有 12.3.2 commit 协议；父进程只做跨 root 汇总与 `workspace.json` 原子更新。分析并行，提交仍由各 root 独立串行完成。

### B.2 执行模式

| 模式 | 触发 | 执行者 |
|---|---|---|
| `serial` | `--serial`、`--concurrency 1`、配置 `concurrency: 1`、单 root | 父进程内，并发 1 |
| `process-parallel` | 默认 auto 且 Worker 预检成功 | 每个 root 独立 Node 子进程 |
| `process-fallback` | auto 下 Worker 预检/派发失败，或显式 in-process | 父进程内受限并发池 |

`process-fallback` 不是"发现任意异常就重跑整个 `buildWorkspace`"。只有**尚未收到 `root-start`、即尚未执行任何 Root 副作用**的任务才回退；已运行任务等待完成/取消，已提交 root 不重跑。

### B.3 Worker 与 IPC

- 入口：`packages/core/src/worker/entry.ts`，构建为 `dist/worker.js`（tsup 第二入口）。它不是公开 CLI 命令，也不在包 `exports` 中。
- 开发/测试：父进程从源码位置识别 `.ts` 入口，通过 `tsx` loader fork；发布产物直接 fork 同目录 `worker.js`。
- 协议版本：`ROOT_WORKER_PROTOCOL_VERSION = 1`。
  - 父 → 子：`worker-init`、`build-root`、`cancel`、`shutdown`
  - 子 → 父：`worker-ready`、`root-start`、`root-progress`、`root-result`、`root-error`、`resource-report`、`worker-exit`
- **双向 Zod 校验**：父进程校验子消息，子进程校验父消息；任务中的 `rootId`、绝对路径、root 位于项目根内、模式/flag 枚举均运行时校验。
- **错误序列化**：`{ code, message, reason, suggestion, file, evidence, recoverable, started, tempResourcesPossible }`；不直接传 `Error` 对象，不信任 IPC 错误文本。子进程 `root-error` 由父进程重建 `NexusError`。
- **进度**：子进程的 `BuildProgressEvent` 经 `root-progress` 转发给既有 `onProgress`。父进程只在 Worker 真正上报 `root-start` 后发进度事件；spawn 失败不会产生"幽灵 root-start"或重复开始事件。
- **资源上报**：worker 每 250ms 上报自身 RSS，父进程记为对应 root 的 live peak；最终结果再带 `peakRssMB`。

### B.4 资源预算与准入

沿用 §5.10，不新建第二套协调器：

- CPU 上限：`cpu 核数 - 1`（保留系统余量）。
- 内存预算：`min(配置 maxMemoryMB, 可用内存 × 0.5)`；未知时按既有 900 MB 基线。
- 初始并发：`min(用户上限, floor(预算 / 单任务估计), CPU-1, root 数)`。
- `concurrency: "auto"` 的上限为 32，不直接等于物理核数。
- 运行期准入：
  - `可用派发预算 = 全局预算 − 父进程保留 − 系统余量`；
  - 每个运行 root 预留历史峰值（首次按均分估计）；
  - 子进程模式额外预留固定 worker 开销（64 MB）；
  - 子进程 live RSS 只更新**该 root** 的预留，不把子进程 RSS 当作父进程 RSS；
  - root 完成后以实际峰值 × 1.1 校准后续估计；
  - 内存不足时停止派发新 root；若当前没有运行任务，则强制准入一个任务（避免死锁），并记录 `forcedSerialAdmissions`。
- 进程内降级模式按 0.75 的保守系数计算并发上限；共享 V8 堆的峰值不按 root 归属，见 H。

### B.5 Root 依赖与 Ready Queue

- `computeRootDependencies` 从各 root `package.json` 的 `dependencies/devDependencies/peerDependencies` 构建仅包含**本次选中 root** 的有向边。
- `orderRootsByDependencies` 保持原有稳定拓扑序；就绪队列按该顺序选择。
- 依赖失败不阻止后续 root（保持既有失败隔离策略）；循环依赖在没有 ready root 且无运行任务时按稳定顺序打破并记录事件，不无限等待。
- 最终 `roots` 按 discovery 顺序输出，`failedRoots` 同序，保证不同完成时序不改变摘要。

### B.6 取消、超时与崩溃

- 父进程收到 `AbortSignal`：停止派发，向所有 worker 发 `cancel`；15s 后仍未退出则 `SIGKILL`。进程内任务共享同一个 signal。
- 每个子进程 root 默认 30 分钟超时（`rootTimeoutMs` 可覆盖）：先 `cancel`，5s grace 后 kill，按失败处理并保留旧索引。
- Worker 崩溃：父进程记录失败、清理死锁（仅 owner pid 已死时）、清理 stale indexing marker；不重试已开始 root，避免重复提交。
- 子进程结果到达后保持存活，等父进程 `shutdown` 再退出，避免"结果消息与 exit 竞态"。
- 失败 root 保持上一次 committed 索引；父进程写 `stale` manifest；不会删除其他 root 的有效数据。

---

## C. 修改文件清单

| 文件 | 变更 |
|---|---|
| `packages/core/src/config/schema.ts` | `concurrency` 支持 `"auto" \| number`，默认 `"auto"`；保留数字兼容 |
| `packages/core/src/scheduler.ts` | 依赖图；预算的 auto/CPU/内存/root 上限；父/系统保留；`reserve/reportLivePeak/release`；校准；执行 scope；父子峰值与总峰值 |
| `packages/core/src/index/build.ts` | 导出 `RootBuildOutcome` 与 `executeRootBuildTask`；执行模式判定；Ready Queue 调度/状态机；进程内与子进程执行器；降级、取消、超时、崩溃处理；确定性聚合；执行信息 |
| `packages/core/src/index.ts` | 导出新增公共类型与 `computeRootDependencies` |
| `packages/core/src/store/manifest.ts` | manifest `resources` 增加 Phase 08 可选观测字段（不升 schemaVersion） |
| `packages/core/src/worker/protocol.ts` | 新增：IPC 版本、Zod 消息 Schema、任务序列化、错误序列化、路径校验 |
| `packages/core/src/worker/entry.ts` | 新增：内部 Worker 入口与消息循环 |
| `packages/core/src/worker/client.ts` | 新增：父进程 Worker 客户端（预检、启动、进度、RSS、超时、取消、shutdown） |
| `packages/core/tsup.config.ts` | 增加 `worker` 构建入口 |
| `packages/cli/src/cli.ts` | `--concurrency`；执行模式/资源日志；`execution` 输出 |
| `packages/cli/src/render.ts` | pretty 输出 execution 行 |
| `packages/core/test/parallel.test.ts` | 新增：预算/准入/IPC/真实子进程/EPERM-EACCES-ENOENT 降级/中途降级/崩溃/超时/三模式等价 |
| `fixtures/F19-parallel/` | 新增 4 个独立 root 夹具 |
| `tools/perf/parallel.mjs` | 新增 P5 三模式、2/4/8 root 性能采集 |
| `docs/05-data-model.md` | 5.8.2 降级边界；5.10.3 实现补充 |
| `docs/11-cli.md` | `--concurrency`、执行日志与 `execution` 字段 |
| `docs/16-nfr-and-errors.md` | 测量字段增加执行模式、父子 RSS、降级 |
| `docs/24-implementation-status.md` | 实现裁定、P5 实测、已知限制 |
| `docs/00-revision-notes.md` | v1.25 追记并行裁定 |
| `CHANGELOG.md` | 0.1.2 行为变化 |
| `.dsh/AGENTS.md` | 同步当前实现状态（该目录不入库） |

未修改：SQLite schemaVersion、数据模型表结构、Symbol/Relation 身份规则、公开 API 签名（只新增可选字段/类型）、Commit 协议。

---

## D. 配置变化

| 配置 | 旧行为 | 新行为 |
|---|---|---|
| `defaults.resources.concurrency` 缺省 | `1`（串行） | `"auto"`（自动并发） |
| `concurrency: 1` | 串行 | **仍串行**（显式上限，不静默改写） |
| `concurrency: N` | 上限 N | 上限 N，仍受内存/CPU/root 数钳制 |
| `--serial` | 串行 | 串行，优先级最高 |
| `--concurrency N` | 不存在 | 本次运行上限 N（1..32；1 = 串行） |

- 旧 JSON 配置可直接解析，无需迁移。`configVersion` 未变。
- 新 `nex init` 写出的配置包含 `"concurrency": "auto"`。
- 已存在的显式 `"concurrency": 1` 是用户配置，不会被自动改写；要启用并行可改为 `"auto"` 或删除该字段，或用 `--concurrency N`。这是有意的向后兼容取舍。
- 默认值变化会改变 `configHash`，升级后的首次构建可能触发 root 全量重建；这是配置语义变化的一次性成本，未改变索引内容。

---

## E. 测试结果

### E.1 真实执行的命令

| 命令 | 结果 |
|---|---|
| `node -e "spawnSync(node, ['-e','console.log(42)'])"` | **PASS**，exit 0，输出 `42`；本机允许创建子进程 |
| `npx tsc --noEmit -p tsconfig.typecheck.json` | **PASS**，exit 0 |
| `npx eslint packages/core/src/scheduler.ts packages/core/src/index/build.ts packages/core/src/config/schema.ts packages/core/src/worker packages/core/test/parallel.test.ts packages/cli/src/cli.ts packages/cli/src/render.ts tools/perf/parallel.mjs` | **PASS**，exit 0（修复 1 处 unused var 后） |
| `npx vitest run packages/core/test` | **PASS**，18 files / 143 tests（含新增并行测试与既有 F18） |
| `npx vitest run packages/core/test/parallel.test.ts` | **PASS**，15 tests |
| `npx vitest run packages/core/test/scheduler.test.ts packages/core/test/incremental.test.ts packages/core/test/recovery.test.ts` | **PASS**，35 tests |
| `npx vitest run packages/cli/test packages/mcp/test` | **PASS**，4 files / 53 tests |
| `npm test` | **PASS**，22 files / 196 tests，exit 0 |
| `npm run lint` | **PASS**，exit 0 |
| `npm run format:check` | **PASS**，exit 0 |
| `npm run build` | **PASS**，4 个包 dist 构建成功；`dist/worker.js` 生成 |
| `node tools/perf/parallel.mjs --roots 2,4,8 --repetitions 2 --output ...` | **PASS**，18 次全量构建，无失败 root、无降级 |
| 构建后 CLI 冒烟（F19，4 root） | **PASS**：默认 stderr 输出 `Build execution mode: process-parallel`、`Resource budget: 3 workers`，JSON `processWorkers=4`、4 个不同 PID；`--serial` 输出 `mode: serial`、`serialRoots=4` |

### E.2 覆盖映射

| 要求 | 覆盖 |
|---|---|
| CPU/内存/用户上限/auto/0/1/多 root | `parallel.test.ts` 预算单元测试 |
| 零 Root | 既有 CLI/status 路径；`buildWorkspace` 对空 roots 安全返回 |
| 单 Root | 既有全部单 root 测试；默认走 serial |
| 动态缩容/强串行/进程内预算 | 准入单元测试 + 三模式测试 |
| 多 Root 子进程成功并行 | F19 真实 4 worker；断言 4 个不同 PID、4 次 root-start、至少 2 个 root 在首个完成前启动 |
| IPC Schema / 非法消息 / 非法错误码 | `parseChildMessage` 单测 |
| 进度转发 | 进程测试断言 root-start/done；不重复 |
| Worker 异常退出 / 非法结果 / 超时 | crash dummy、超时 dummy（100ms + cancel grace） |
| 子进程无法创建 | 注入 `EPERM`/`EACCES`/`ENOENT` 三个用例 |
| 中途 spawn 失败 | 第 2 个任务 spawn 失败：1 个真实 worker + 3 个进程内 root，全部成功 |
| 已派发/已提交不重复 | 中途降级不重跑已运行 root；崩溃后旧 buildId 保持 |
| 锁冲突/旧索引保留 | 崩溃用例检查 manifest `stale` 且 buildId 不变、锁目录已清理 |
| 并发取消多个 Root | 首个 root-done 后 abort：运行中 root 全部以 E20 收敛、无死锁、锁目录清理 |
| 三模式索引等价 | F19 四 root × serial/process/in-process，两两 `verifyIncrementalEquivalence` 全字段相等 |
| F18 依赖顺序/失败隔离/取消 | 既有 `scheduler.test.ts` 10 项全部通过 |
| P5 2/4/8 root 真实数据 | `tools/perf/parallel.mjs` |
| CLI 兼容 | `cli.test.ts` 21 项、MCP 15 项全部通过 |

### E.3 结论标签

- **PASS**：预算/调度/真实子进程并行/三种 spawn 错误降级/中途降级/崩溃保留旧索引/超时取消/三模式等价/CLI/MCP/类型检查/Lint/构建。
- **PASS-WITH-LIMIT**：小规模（2–4 root）子进程启动固定开销；进程内模式 RSS 归属；Windows 不轮询任意子进程实时 RSS；长时 30 分钟超时只验证了缩短阈值路径。
- **BLOCKED**：无（本机子进程创建被真实验证；未出现必须标记 BLOCKED 的子进程集成项）。
- **FAIL**：无。

---

## F. 性能对比

采集：`node tools/perf/parallel.mjs --roots 2,4,8 --repetitions 2`。每次重复删除 `.nexus/roots` 与 `workspace.json` 后做冷全量构建；耗时取 2 次中位。项目为生成的独立 root，每个 root 5 个符号/9 条引用。

| Roots | serial | process-parallel | process-fallback | process workers / in-process roots |
|---|---|---|---|---|
| 2 | 3201 ms | 5602 ms | 3057 ms | 2 / 2 |
| 4 | 5828 ms | 6162 ms | 3245 ms | 4 / 4 |
| 8 | 11535 ms | 7291 ms | 5164 ms | 8 / 8 |

内存（8 root）：

| 模式 | 父进程峰值 | 单 root 最大峰值 | 保守总峰值 | 并发 |
|---|---|---|---|---|
| serial | 579 MB | 579 MB | 579 MB | 1 |
| process-parallel | 552 MB | 189 MB | 2127 MB | 7 |
| process-fallback | 1503 MB | 1503 MB（进程级，非单 root） | 1503 MB | 6 |

观察：

- 8 root 时子进程并行把墙钟从 11.5s 降到 7.3s；4 root 基本持平；2 root 因 worker + 独立 SCIP 子进程固定开销变慢。
- 进程内并发在小规模更快，但共享 V8 堆峰值更高；8 root 时父进程峰值约 1.5GB。
- 子进程峰值是单个 worker 自身 RSS（约 189MB），父进程峰值约 552MB，不能相加当成父进程读数；`estimatedTotalPeakMB` 是保守上界。
- 所有运行 `degraded=[]`；未出现 OOM 降级或准入拒绝。
- 这些是合成小项目数据，不能外推到 50k+/真实 monorepo。

---

## G. 正确性验证

三模式对照使用仓库既有 12.2 门禁 `verifyIncrementalEquivalence`，逐 root 比较：

- `symbols`：`symbolId/name/kind/signature/visibility/identityConfidence`
- `identity`：`symbol_id_history` active 集合
- `references`：`(source,target,kind,relationClass,confidence)` 多重集
- `exports` 与 `surfaceHash`
- `files`：`(path,sourceHash,status)`
- `edges`：dependencies + calls 全字段（含 `analysisEngine`）
- `buildFingerprint` 与 `degraded`
- `coverage`
- `manifest`（忽略 `buildId/builtAt/timings/memory/dbBytes/resources/configLoads/gitCommit/mode` 等非语义字段）

F19 四 root 的 serial、process-parallel、process-fallback 两两比较全部 `pass=true`、差异字段为空。另在实施过程中用 F18 链式依赖做过同样对照，结果一致。

**忽略项**：时间戳、buildId、耗时、RSS、DB 字节数、执行模式/资源摘要、`statHash`、tsconfig mtime/size、git commit、config load 时间。它们不影响符号/关系/覆盖/指纹语义。

`degraded` **不在忽略项**：正常资源下三种模式均为空并通过；若资源压力导致某一模式触发 5.10.4 降级，则按 12.2「`degraded` 不同即判不等价」处理。这是显式声明的执行差异，不得隐藏或强行抹平。

未比较：跨机器/跨 Node 版本结果；50k+ 规模；真实大型 monorepo 的 SCIP 输出差异。

---

## H. 已知限制

1. **进程内模式峰值不可按 root 归属**：多个 TypeScript Program 共享一个 V8 堆，`manifest.memory.peakRssMB` 与 `resources.peakRssMBGlobal` 是进程级读数。该模式只做进程级保守准入，不用聚合 RSS 触发 per-root 降级阶梯（否则会误中止后续 root）。
2. **Windows 跨进程实时 RSS 不假设可用**：采用历史峰值 + worker 上报 + 完成后校准 + 保守准入；估算可能滞后或保守。
3. **小规模固定开销**：2–4 个极小 root 时子进程模式可能慢于串行；默认仍按负责人批准的子进程优先策略。可用 `--serial`/`--concurrency 1` 退出并行。
4. **并发上限依赖运行环境**：CPU/可用内存读数受容器/宿主影响；`process.availableMemory()` 不可用时会回退到 `os.freemem()` 或 900MB 基线。
5. **超时只验证了缩短阈值路径**：默认 30 分钟没有真实等待；测试用 100ms 阈值覆盖 timeout → cancel → 5s grace → kill 路径。
6. **进程内模式的 manifest 峰值会偏高**：下一轮预算会因此更保守，可能降低并发，但不会高估为"子进程 RSS"。
7. **未验证 50k+/300k/1M 行与真实 monorepo**：性能数据仅限 2/4/8 个合成 root。
8. **Worker 崩溃的 DB 恢复依赖既有 12.3.3**：父进程只做失败标记、死锁清理和旧索引保留；若子进程在 DB commit 后、manifest 写入前被杀，下次启动的 recovery 才以 DB 为准修复 manifest。本次没有新增跨进程事务协调。
9. **`workerSpawner` 是内部测试钩子**：未写入用户文档；生产路径使用 `child_process.fork`，不引入新依赖。

---

## I. 最终结论

1. **多 Root 是否已经真正支持子进程并行？** 是。默认多 root 构建会启动独立子进程；真实测试断言了 4 个不同 worker PID 与 root 重叠启动。
2. **默认是否自动并行？** 是。`resources.concurrency` 默认 `"auto"`；单 root 或 `concurrency: 1`/`--serial` 例外。
3. **子进程受限时是否可以自动降级？** 是。`EPERM`/`EACCES`/`ENOENT`、Worker 入口/IPC 初始化失败、中途 spawn 失败均验证；不需要重启 CLI 或改配置。
4. **降级后是否仍然可以并发？** 是。进程内受限并发池受保守内存预算控制；预算不足时降为 1。
5. **资源不足时是否可以安全退化？** 是。准入拒绝后续派发，运行中的 root 不被强杀；首个任务超预算时强制单任务推进，避免死锁。
6. **三种执行模式结果是否一致？** 是。serial / process-parallel / process-fallback 通过 12.2 十项等价门禁，差异为空。
7. **是否符合 5.8.2 和 5.10？** 默认路径符合（独立子进程、独立 SQLite、独立锁、5.10 统一预算）；受限环境的进程内降级已在 5.8.2 记录为 v1.25 执行边界，未改变子进程隔离要求，也未引入第二套协调器。
8. **是否还有未完成验收门禁？** 本次范围无 BLOCKED；但 50k+/真实 monorepo 并行性能、长时间 30 分钟超时、进程内峰值精确归属仍属未验证/受限项，不能宣称已证明。
