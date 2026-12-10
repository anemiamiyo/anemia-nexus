# Anemia Nexus 正式版发布前审计归档

> 本目录是 **0.1.3（预览版）→ 正式版**发布决策的完整审计归档。
> 归档日期：2026-12-11（Asia/Shanghai）。

## 1. 审计基线

| 项 | 值 |
|---|---|
| 仓库 | `D:\anemia-nexus` |
| Commit | `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（`main`） |
| 审计开始时工作区 | `git status --porcelain` 为空 |
| 产品/规范版本 | `0.1.3`（4 包 `private:true`，预览版）/ docs v1.24 + v1.25/v1.26 |
| 环境 | Windows 10.0.19045 x64 / Node **v22.16.0**（= 最低支持版本）/ npm 10.9.2 / TypeScript 5.9.3 |

## 2. 最终结论

# BLOCKED

存在 **4 个未解决 P1**：

| ID | 摘要 |
|---|---|
| ANX-A03 | 符号身份迁移的证据制置信度（E1–E6/low/E21/successor）未实现 |
| ANX-A04 | 就地签名修改时增量 ≠ 从零全量，12.2 门禁不成立 |
| ANX-D03 | api-diff 把参数顺序/返回收窄判 ambiguous，默认 CI 门禁放行 |
| ANX-F02 | MCP 文本未消毒：ESC 注入、换行伪造完整性字段 |

另有发布产物阻断项（解除 `private` 前必须修）：**G01** `anemia-cli` exports/types 指向可执行入口；**G03** tarball 缺 LICENSE/NOTICE/README。

**未发现 P0。** 主路径（构建、查询、审计、CLI、MCP、打包安装）在声明最低版本上可运行；构建可复现；但核心确定性/身份/API 治理/安全边界存在规范级缺口，不能判定 PASS 或 PASS WITH LIMITATIONS。

## 3. Agent 分工

| Agent | 范围 | 发现数（P0/P1/P2/P3/Info） |
|---|---|---|
| A | Core Index & Symbol Identity（index/discovery） | 0/4/10/2/1 |
| B | Graph, Dependency & Vue | 0/2/5/5/1 |
| C | Storage, Transaction & Recovery | 0/2/8/9/1 |
| D | Audit, Query, Surface & Governance | 0/5/8/5/2 |
| E | CLI, Rendering & UX | 0/1/12/11/2 |
| F | MCP & External Integration Security | 0/2/7/7/2 |
| G | Cross-package, Build & Release | 0/0/6/7/2 |
| H | Independent Adversarial Testing | 0/0/2/1/0（另：13/13 P1 CONFIRMED） |
| Lead | 基线、交叉复核、修复集成、最终验证 | — |

合计 **131 条发现**（P0=0，P1=16，P2=57，P3=47，Info=11；H03 与 A08 合并计数）。详细统计见 `findings.md`。

## 4. 执行方式

1. **Phase A 基线**：git 状态/commit、Node/npm、规范阅读、package scripts、基线 `npm test`（26 files/272 tests pass）、typecheck、lint。
2. **Phase B 并行审计**：A–H 独立审计，只读生产代码；各自产出 `findings/agent-*.md` 与独立取证测试（隔离临时目录）。
3. **Phase C 交叉验证**：H 用**自己的夹具**独立复现全部 13 个上报 P1 → **13/13 CONFIRMED，0 REFUTED**；主 Agent 去重、合并、裁定严重程度。
4. **Phase D 修复**：主 Agent 按文件所有权分配；A/B/C 与 Lead 各修本域 P1/P2；每个修复附回归测试；H 复核。
5. **Phase E 最终验证**：typecheck、lint、build、全量测试、确定性、增量、E01/A02 独立复核、pack、CLI/MCP 冒烟。
6. **Phase F 归档**：本目录。

## 5. 报告索引

| 文件 | 内容 |
|---|---|
| `audit-report.md` | **完整审计报告**：总体结论、范围、统计、未解决 P1、跨模块问题、发布风险、最终判定 |
| `security-audit.md` | 安全审计：信任边界、F02、已验证安全的攻击面、未完成验证 |
| `reliability-audit.md` | 事务/并发/崩溃恢复：提交协议、不变量、崩溃矩阵、C01–C19 |
| `compatibility-audit.md` | Node/TS/ESM/Vue/npm 发布兼容性与未完成验证 |
| `test-coverage-audit.md` | 测试覆盖、既有盲区、新增回归、测试可靠性问题 |
| `release-validation.md` | 真实 build/pack/install/CLI/MCP/确定性验证结果与未执行项 |
| `findings.md` | **统一问题清单**（全部 128 条，含状态） |
| `deferred-issues.md` | 未修复问题的原因、风险、影响范围、发布影响、后续建议 |
| `fix-plan.md` | Round 2 修复排期与文件所有权 |
| `AUDIT-CHARTER.md` | 审计章程：口径、严重程度、发现格式、协作纪律 |
| `findings/agent-A.md` … `agent-H.md` | 各 Agent 的逐条结构化发现与证据 |
| `evidence/agent-G/` | 构建/打包/安装/发布验证原始日志与 tarball 清单 |
| `evidence/agent-F/` | MCP raw JSON-RPC 探针与复跑说明 |
| `evidence/tests/` | **修复前**缺陷取证测试（断言基线行为，不进入 product vitest glob） |

## 6. 修复摘要

- **已修复 19 项**（P1：A01、A02、B01、B02、C01、C02、D01、D02（可见性）、D04、D05、E01、F01；P2：A06、A07、A11、A12、B05、B06、C03）。
- 新增回归测试：`packages/core/test/audit-fixes-a/b/c/d/e.test.ts`。
- 修复前取证测试移出 product glob，避免“断言旧缺陷”污染发布门禁。
- 每个修复均执行：目标测试 + 相关既有测试 + `npm run typecheck` + `eslint`；主 Agent 最终集成验证见 `release-validation.md`。

## 7. 如何复跑

```bash
# 环境：Node 22.16.0、npm 10.9.2
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm pack --dry-run -w anemia-core
npm run gate:dogfood      # 需要 fixtures/local/anemia-ui（见 G11）
node tools/release/verify.mjs --skip-tests
```

失败或未执行项必须如实记录，不得通过改断言/放宽口径制造绿色。

## 8. 归档纪律

- 本目录不修改 `docs/` 技术正文；所有结论引用规范原文。
- 所有 P0/P1 均有可复现证据或明确静态推导链；H 独立复核 13/13 CONFIRMED。
- 修复只改与缺陷直接相关的文件；未做未经授权的大规模重构；未提交 git commit。
- 未把已知限制（文件级增量未实现、Vue 模板调用、样式文件级、`nex test` 未提供等）误判为缺陷。
