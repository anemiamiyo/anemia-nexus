# 测试覆盖审计（Test Coverage Audit）

> 基线 `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`；审计日期 2026-12-11。
> 证据来源：基线全量运行、Agent A–H 的测试盲区分析、本轮新增回归测试。

## 1. 基线测试状态（审计开始时）

| 命令 | 结果 |
|---|---|
| `npm test`（`vitest run`） | **26 files / 272 tests passed**，退出 0，耗时 633.26s |
| `npm run typecheck` | 退出 0 |
| `npm run lint` | 退出 0 |
| `npx eslint .`（G 在修复轮前复跑，含审计新增文件） | 仅审计新增测试文件 1 处 unused import 失败；`src/**` 无新增违规 |

修复后（最终代码）：`npm test` → **31 files / 303 tests passed**，626.81s，exit 0；`npm run gate:dogfood` → 8/8 PASS。完整日志 `evidence/final-test.log`。

结论：既有测试套件是绿的，但**测试通过不等于审计通过**。本轮确认的 13 个 P1 均未被既有测试捕获，说明覆盖存在系统性盲区（见 §3）。

## 2. 本轮新增测试（修复回归）

| 文件 | 覆盖 | 状态 |
|---|---|---|
| `packages/core/test/audit-fixes-d.test.ts` | D01 root 作用域 Surface diff；D02 搜索截断可见性；D04 `--root` 基线合并；D05 非 ASCII git 路径 | 4 passed |
| `packages/core/test/audit-fixes-e.test.ts` | E01 空基线拒绝写入（E19，零副作用） | 1 passed |
| `packages/core/test/audit-fixes-c.test.ts` | C01 两条 discard 路径历史校正 + 幂等；C02 跨进程 prune 下读者快照；C03 schema 版本门禁 | 6 passed |
| `packages/core/test/audit-fixes-a.test.ts` | A01 package.json/锁失效与指纹；A02 fastpath 等价；A06 glob；A07 缺失 DB；A11 configHash；A12 ignoreHash | 见 Agent A 回报 |
| `packages/core/test/audit-fixes-b.test.ts` | B01 外部依赖不产边；B02 fallback heuristic；B05/B06（如完成） | 见 Agent B 回报 |

审计取证测试（断言**当前缺陷行为**的 `audit-agent*.test.ts`）已移至 `docs/release-audit/evidence/tests/`，避免其进入发布测试门禁；这是审计证据归档，不是产品测试。

## 3. 关键测试盲区（按模块）

### Core Index（Agent A）
1. `incremental.test.ts:71-104` 用伪造 `configHash/tsconfigHash` 验证“配置变化”，没有任何真实编辑 `package.json`/`tsconfig`/`ignore` 的用例 → A01/A11/A12 无覆盖。
2. `incremental.test.ts:121-141` 的 fresh no-op 用例不覆盖“DB 缺失/损坏但 manifest 存在” → A07 无覆盖。
3. `incremental.test.ts:143-190` 的增量/全量对照只做新增/删除/重命名，不覆盖就地签名修改 → A04 靠 twin 规避。
4. `fastpath-integration.test.ts` 的差分夹具（F21）没有环境/全局声明、重载、枚举成员、嵌套 root ignore 边界 → A02/A05/A08/A09/A06 无覆盖。
5. `fastpath.test.ts` 只测判定器纯函数，不测“单文件 SCIP 解析环境不等价”。

### Graph / Vue（Agent B）
- 外部 npm 导入（B01）、模板 fallback 作用域遮蔽（B02）、Vue script CSS import（B05）、baseUrl 解析（B06）均无夹具。
- `vue-fallback.test.ts:109-129` 曾把 B02 的缺陷固化为 certain（本轮已更新 golden）。
- 嵌套 root/样式同名多扩展名/`__VLS_` 用户符号无覆盖。

### Storage / Recovery（Agent C）
- 无“丢弃 pending 后历史表一致”与“并发 prune + 长读者”用例（本轮补）。
- 无 0 字节/损坏 DB、SQLITE_BUSY、多 pending、recovery 中途再崩溃的注入用例。
- F16 只覆盖串行 crash 注入；worker 不继承 `NEXUS_CRASH_AT`，recovery 内部无注入点（C14）。

### Audit / Query / Surface（Agent D）
- 多 root postflight / `api-diff --root`（D01）、>200 命中（D02）、参数顺序/返回收窄（D03）、`--root` 基线覆盖（D04）、非 ASCII 路径（D05）均无既有用例。
- 未覆盖未跟踪文件、stale index 下的 api-diff、Surface 不可用时的 impact、>20k 依赖。

### CLI（Agent E）
- 既有 38 项 CLI 测试全过，但**没有真实进程级**场景：broken pipe、SIGINT、stdin 管道、TTY 模拟、0 字节 DB、`--format json` 早期错误、全局 flag 生效性。
- 别名、`--cursor` 二次切片、空基线 CLI 端到端均无覆盖。

### MCP（Agent F）
- 无恶意输入/协议污染/ESC 注入/无 initialize 直接 call/超大响应用例。
- `mcp.test.ts:108` 反向固化了 format Schema 非 enum（F08）。

### 跨包 / 发布（Agent G）
- `tools/release/verify.mjs` 第 6/7 项漏 anemia-cli（G04）。
- 无干净 clone dogfood 测试（G11）；无 CI release smoke（G12）。

## 4. 测试可靠性问题

- **断言旧缺陷**：4 个审计取证文件（A/B/C/D）最初断言“当前缺陷行为”；A/B 已移出 product glob 或转换，C 已转换为修复后断言；H 的确认文件需在归档前移出，否则全量测试会红。
- **过度依赖合成输入**：incremental 测试使用伪造 hash；未真实编辑配置/清单。
- **规避式对照**：增量/全量对照使用 `twinWithHistory`，回避“从零全量”语义（A04）。
- **fileParallelism=false**：测试串行化，单文件超时 300s；全套 ~10 分钟，CI 成本高但稳定。
- 未发现随机/时间敏感导致 flaky 的测试；但 Windows 文件锁/子进程场景依赖超时。

## 5. 未完成的测试验证

1. 未在 Linux/macOS/Node 24 CI 矩阵执行。
2. 未做大规模（50k+）性能回归。
3. 未做真实掉电、只读磁盘、权限拒绝的系统性故障注入。
4. 未对 MCP 做 fuzz；未对恶意仓库做完整 Unicode 控制字符矩阵。
5. 未执行 `npm audit`/依赖许可证扫描。

## 6. 结论

既有 272 项测试全部通过，但本轮 13 个 P1 中**没有一个被既有测试捕获**，证明测试覆盖不足以支撑正式版发布结论。本轮为已修复的 P1/P2 增加了 5 个回归测试文件（D/E/C/A/B），并记录了每个修复的验证命令；在剩余 P1（A03/A04/D03/F02）修复前，测试覆盖审计结论为**不充分**。
