# Anemia Nexus 正式版发布前全仓库审计 — 章程（内部工作文档）

> 性质：本次审计的权威工作约定。不改变 `docs/` 技术规范与 `docs/24-implementation-status.md` 的实现记录。
> 建立时间：2026-12-11（Asia/Shanghai）

## 1. 审计基线

| 项 | 值 |
|---|---|
| 仓库 | `D:\anemia-nexus` |
| 基线 Commit | `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（`fix: 修复嵌套 root 下 Vue 脚本依赖解析与跨 root 影响面统计`） |
| 分支 | `main` |
| 工作区 | 审计开始时 `git status --porcelain` 为空 |
| Node / npm | `v22.16.0` / `10.9.2`（等于最低支持版本） |
| 产品版本 | `0.1.3`（预览版，4 个包仍 `private`） |
| 规范版本 | v1.24 冻结正文 + v1.25/v1.26 实现裁定 |

基线验证结果（审计开始时）：

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 退出 0 |
| `npm run lint` | 退出 0 |
| `npm test` | 见 `docs/release-audit/release-validation.md`（收集中） |

## 2. 权威依据与裁决顺序

1. `docs/01`–`docs/23` + `appendix-a-d.md`（技术规范，v1.24 冻结；v1.25/v1.26 裁定见 `docs/00-revision-notes.md` §0.4）。
2. `.dsh/AGENTS.md`（协作纪律；不得纳入版本控制）。
3. 根 `README.md`、`CHANGELOG.md`、`docs/24-implementation-status.md`、`docs/phase-09-file-fastpath-report.md`、`docs/release/0.0.0.md`。
4. 各 `package.json` / `tsconfig*.json` / `tsup.config.ts` / `vitest.config.ts` / `eslint.config.js`。

冲突时以 `docs/` 为准；实现违反冻结规范 → 修实现；规范自身需要变更 → 记录为架构问题，不自行改规范。

## 3. 审计约束表（判定每一条发现时的口径）

| 项目 | 审计原则 |
|---|---|
| 确定性 | 相同 valid 输入（commit + 命令 + 参数 + buildFingerprint）必须得到逐字节一致的规范化结果 |
| 完整性 | 仅对 `relationClass = certain` 且文件在索引范围内、分析成功的静态关系承诺 0 漏报 |
| 不确定性 | heuristic / dynamic-unresolved / 降级 / partial 不得伪装为 certain |
| 身份连续性 | Rename / Move / Re-export 符合 `docs/05` 5.2；高置信继承 ID，低置信新建 ID，不强行合并 |
| 增量正确性 | 增量结果不得与规范定义下的完整重建产生语义偏差；不等价必须显式失败而非掩盖 |
| 事务安全 | 崩溃后不得留下无法识别或错误恢复的数据状态；恢复必须幂等 |
| API 治理 | Public Surface 必须有可追溯来源证据；误判 internal→public 保守可接受，反向不可接受 |
| MCP 安全 | 外部调用不可信；路径、参数、工作区边界必须校验 |
| 兼容性 | Node ≥ 22.16.0、TypeScript 5.9.3、内置 `node:sqlite`、ESM、npm workspaces |
| 文档一致性 | 对外承诺不得超出实现能力边界；不得出现 `docs/01` Ⅰ.7 禁止表述 |

明确不作为缺陷（除非实现违反自身声明）：

- 项目明确不支持的动态运行时关系；
- 明确标注 heuristic 的结果；
- 明确声明为 pass-with-limits / 已知限制的边界；
- 未提供的自动修复、LSP、运行时追踪、`nex test`。

## 4. 严重程度

| 级别 | 定义 | 发布处理 |
|---|---|---|
| **P0** | 数据不可恢复损坏；确定性/完整性核心保证被根本破坏；严重安全漏洞（任意文件访问/破坏）；核心结果系统性错误 | 立即阻断发布 |
| **P1** | 正常支持场景下核心功能错误；增量结果错误；事务/恢复在真实场景失效；API 治理错误兼容性判断；MCP 可利用权限绕过；主要流程不可用 | 发布前必须修复 |
| **P2** | 特定边界/配置下错误；明显性能退化；可恢复状态异常；文档/契约实质性误导 | 原则发布前修复，保留须说明理由与风险 |
| **P3** | 低风险边界、维护性、非关键 UX、非关键测试覆盖 | 记录并评估 |
| **Info** | 设计限制、已知能力边界、非缺陷技术债、优化建议 | 不得伪装成缺陷 |

## 5. 发现格式（提交到 `docs/release-audit/findings/<agent>.md`，并在消息中给摘要）

每条至少包含：

```md
### ANX-<AGENT><NN> <一句话标题>
- Severity: P0|P1|P2|P3|Info
- Module / File: packages/...:LINE (函数/类)
- 问题描述:
- 触发条件:
- 实际行为:
- 预期行为:
- 影响:
- 复现/证据: (命令、测试名、最小输入；静态分析需给推导链)
- 根因:
- 修复建议:
- 状态: Open | Fixed | Deferred | FalsePositive
- 复核: (由谁/如何复核；P0/P1 必填)
```

禁止：无代码依据的猜测；纯风格问题；无法解释触发条件；重复他人发现；无实际影响的臆测安全题。无法复现但可由代码逻辑证明的，标注「静态分析发现」并给推导过程。

## 6. 第一轮协作纪律（所有子 Agent）

1. **只读生产代码**：不得修改 `packages/*/src/**`、`package.json`、`tsconfig*`、`tsup.config.ts`、`docs/` 技术正文。发现需修复的，写入 findings 并交给主 Agent 排期。
2. 允许新建**独立命名**的测试文件用于取证，例如 `packages/core/test/audit-agentA.test.ts`；不得修改既有测试文件。
3. 允许在隔离临时目录（如 `fixtures/local/audit-<x>` 或 `os.tmpdir()`）创建实验项目；结束后清理，不得留下未跟踪文件或修改 `fixtures/` 既有内容。
4. 不得执行破坏性 git 命令；不得 commit / push。
5. 不得运行 `npm run build` / `npm pack`（由 Agent G 独占，避免 `dist/` 冲突）；其余验证命令可运行。
6. 报告必须引用实际代码行；不得凭函数名推断行为。
7. 越出支持范围的行为归类为边界/文档问题，不得报成正式缺陷。

## 7. 交叉复核安排

1. A 的 P0/P1 → H 独立构造测试复核。
2. B 的 Vue/Graph P0/P1 → A 或 H 复核。
3. C 的事务/恢复 P0/P1 → H 独立验证。
4. D 的治理/Surface P0/P1 → G 复核。
5. E 的 CLI 行为 → G 检查跨包契约。
6. F 的 MCP 安全 → H 攻击性验证。
7. G 汇总包间接口与构建问题。
8. 主 Agent 对全部 P0/P1 最终人工逻辑复核。

分歧不得以多数意见裁决，必须回到代码路径 + 规范 + 可复现测试。

## 8. 修复纪律

- 只在主 Agent 分配后修改生产代码；一个文件同一时间只有一个主要修复负责人。
- 每个修复附回归测试；不得删除/弱化既有测试；不得扩大 ignore；不得降低类型严格度。
- 修复后必须重跑：受影响测试 + `npm run typecheck` + `npm run lint`。
- 未验证的修复不得标 Fixed。
