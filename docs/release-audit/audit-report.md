# Anemia Nexus 正式版发布前全仓库审计报告

> **基线 Commit**：`9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（`main`，审计开始时工作区干净）
> **审计日期**：2026-12-11（Asia/Shanghai）
> **审计对象**：`packages/core`、`packages/cli`、`packages/mcp`、`packages/adapter-vue`、全部配置/测试/构建/发布脚本
> **环境**：Windows 10.0.19045 x64 / Node **v22.16.0** / npm 10.9.2 / TypeScript 5.9.3
> **规范依据**：docs v1.24 冻结正文 + v1.25/v1.26 实现裁定，`.dsh/AGENTS.md`

---

## 1. 总体结论

# 发布判定：BLOCKED

存在 **4 个未解决的 P1**（ANX-A03、ANX-A04、ANX-D03、ANX-F02）与若干发布产物阻断项（G01/G03）。

- **没有 P0**：未发现任意文件访问/破坏、命令注入、路径穿越、数据不可恢复损坏级别的漏洞。
- **核心确定性/完整性保证在正常支持场景存在已证实的缺口**：
  - 增量与从零全量在“就地签名修改”下不等价（A04）；
  - 符号身份迁移的证据制置信度未实现（A03）；
  - API 兼容性分级漏报规范明列的 breaking（D03）；
  - MCP 机器输出可被仓库内容/参数注入控制序列与伪造字段（F02）。
- 本轮**已修复 10 个确认问题**（含 8 个 P1、2 个 P2），每个都有独立回归测试；但按发布判定标准，**未解决 P1 即 BLOCKED**，不能将 BLOCKED 改为 PASS。

**成功标准不是修改了多少代码，而是是否有可复现证据证明系统在声明支持范围内可发布。证据表明：主路径可运行、构建可复现、打包可安装，但核心保证仍有阻断性缺口。**

---

## 2. 审计范围与覆盖率

| 范围 | 文件/内容 | 覆盖方式 |
|---|---|---|
| core index/discovery | 24 个源文件（build.ts 2529 行分段全读） | Agent A + H 交叉验证 |
| core graph/vue | 8 + 6 个源文件（含 declarations 982 行） | Agent B + A/H 复核 |
| core store/worker/scheduler | 11 + 3 + scheduler（commit 804、recovery 621、read 609） | Agent C + H 独立崩溃复现 |
| core audit/query/surface | 11 + 4 + 7 个源文件（impact 1332、service 1293、builder 704） | Agent D + G/H 复核 |
| cli | 10 个源文件（cli.ts 1804、render 1369）+ 3 个测试文件 | Agent E 真实进程执行 |
| mcp + adapter-vue | 8 个源文件（tools 618）+ adapter 全部 | Agent F 真实 stdio 攻击 |
| 跨包/构建/发布 | 全部 package.json/tsconfig/tsup/CI/changeset/tools | Agent G 真实 build/pack/install |
| 独立对抗 | 13 个 P1 复现 + 自身边界场景 | Agent H（不依赖其他 Agent 结论） |
| 规范/文档 | docs 01–24、appendix、README、CHANGELOG、release 记录 | 主 Agent + 各 Agent |

**源码覆盖**：`packages/*/src/**` 36,852 行 + 测试 7,686 行 + 全部包配置/构建/发布脚本。**没有“只读大型文件”或跳过小模块**；每个子 Agent 都追踪了实际调用链。
**未覆盖范围**（如实记录）：Node 24/Linux/macOS 复跑、50k+ 性能、真实 `npm publish`、真实掉电、MCP fuzz、依赖漏洞/许可证扫描。

---

## 3. 执行方式

- **8 个专业子 Agent 并行**：A（Core Index/Identity）、B（Graph/Vue）、C（Storage/Recovery）、D（Audit/Query/Surface）、E（CLI）、F（MCP 安全）、G（跨包/发布）、H（独立对抗）。
- 第一轮全部只读生产代码，各自产出结构化 findings + 独立取证测试；主 Agent 建立基线、统一口径、去重、交叉复核。
- 第二轮由主 Agent 分配**文件所有权**修复：A 修 A01/A02/A06/A07/A11/A12；B 修 B01/B02/B05/B06；C 修 C01/C02/C03；主 Agent 修 D01/D02/D04/D05/E01。无并发写同一文件。
- **H 独立复现了全部 13 个上报 P1**：13/13 CONFIRMED，0 REFUTED。修复后 H 复核确认 A01/B01/B02/C01/C02/D01/D02/D04/D05 缺陷不再复现；A02 经补强后由主 Agent 用 H 的原始测试独立验证（`verifyIncrementalEquivalence.pass=true`）。

---

## 4. 发现统计

| 级别 | 数量 | 已修复 | 未解决 |
|---|---|---|---|
| **P0** | 0 | 0 | 0 |
| **P1** | 16 | 12 | **4**（A03、A04、D03、F02） |
| **P2** | 57 | 7 | 50 |
| **P3** | 47 | 0 | 47（含边界/维护性） |
| **Info** | 11 | — | — |

> 明细见 `findings.md`；每条均有 `findings/agent-*.md` 的 file:line、触发条件、实际/预期、复现证据、根因与修复建议。

### 已修复（有回归测试）

| 编号 | 级别 | 摘要 | 回归 |
|---|---|---|---|
| ANX-A01 | P1 | package.json/锁文件变化不参与失效与指纹 | `audit-fixes-a.test.ts` + 真实 CLI（mode=full） |
| ANX-A02 | P1 | fastpath 环境声明不等价（含普通 `.ts` declare global 补强） | `audit-fixes-a.test.ts` + H XVAL-A02 |
| ANX-A06 | P2 | `**/` glob 根级失效 | `audit-fixes-a.test.ts` |
| ANX-A07 | P2 | DB 不可读时 update 判 fresh | `audit-fixes-a.test.ts` |
| ANX-A11 | P2 | configHash 缺 experimental/workspaces | `audit-fixes-a.test.ts` |
| ANX-A12 | P2 | 指纹缺 ignoreHash/内置基线 | `audit-fixes-a.test.ts` |
| ANX-B01 | P1 | 外部 npm 导入被当项目/跨包依赖边 | `audit-fixes-b.test.ts` |
| ANX-B02 | P1 | 模板 fallback 名字匹配标 certain | `audit-fixes-b.test.ts` + 更新 golden |
| ANX-B05 | P2 | `.vue` script CSS import 无 style 边 | `audit-fixes-b.test.ts` |
| ANX-B06 | P2 | `.vue` baseUrl 解析/静默丢弃 | `audit-fixes-b.test.ts` |
| ANX-C01 | P1 | 丢弃 pending 后历史表污染 | `audit-fixes-c.test.ts` |
| ANX-C02 | P1 | prune 删除活跃读者 build | `audit-fixes-c.test.ts` |
| ANX-C03 | P2 | schema 校验前执行 DDL | `audit-fixes-c.test.ts` |
| ANX-D01 | P1 | root 作用域 Surface diff 误报 sibling root-removed | `audit-fixes-d.test.ts` |
| ANX-D02 | P1 | search 静默截断（可见性已修，分页游标仍缺） | `audit-fixes-d.test.ts` |
| ANX-D04 | P1 | `api-snapshot --root` 丢失其它 root | `audit-fixes-d.test.ts` |
| ANX-D05 | P1 | git 非 ASCII 路径被静默丢弃 | `audit-fixes-d.test.ts` |
| ANX-E01 | P1 | 空基线写出导致 CI 假绿 | `audit-fixes-e.test.ts` + 真实 CLI |
| ANX-F01 | P1 | MCP search 静默截断（与 D02 同源） | `audit-fixes-d.test.ts`（core 查询层） |

### 未解决 P1（阻断发布）

| 编号 | 摘要 | 为什么不能在修复轮安全修复 |
|---|---|---|
| **ANX-A03** | 身份迁移 E1–E6 证据制置信度整体缺失，恒 high/same-build，无 E21/successor | 涉及身份语义与历史表持久化模型，docs/20 §20.6 架构级决策 |
| **ANX-A04** | 就地签名修改：增量保留旧 ID、从零全量新建 ID，12.2 门禁不成立 | docs/05 §5.2.5.10 与 docs/12 §12.2 规范冲突，需架构裁定 |
| **ANX-D03** | api-diff 参数顺序/返回收窄判 ambiguous，默认 `--fail-on breaking` 放行 | 需要 TypeChecker 级签名比较或持久化结构化签名，属功能补齐 |
| **ANX-F02** | MCP content 未消毒：ESC 注入、换行伪造 counts/staleness | 需要统一消毒策略并覆盖所有文本渲染点，避免破坏输出契约 |

### P2 主题（未解决，节选；完整见 deferred-issues.md）

- **Core**：A05 嵌套 root ignore 基准、A08/A09 引用分类、A10 指纹缺 Vue 版本、A13 rootSetHash 规范冲突、A14 import 绑定位置锚定。
- **Storage**：C04 invalid/corrupt 未被 build 消费、C05 同 pid marker、C06 锁窗口、C07 历史 PK、C09 tmp 清理、C10 异常误判。
- **Audit/Query/Surface**：D06 context 截断/游标、D07 候选基准、D08 manual 冲突、D09 api-diff 陈旧、D10 impact 降风险、D11 untracked、D12 E05 语义、D13 20k 上限。
- **CLI**：E02 0 字节 DB、E03 早期错误 JSON、E04 EPIPE、E05 cursor、E06 format 配置、E07 root 参数、E09 stdin 阻塞等。
- **MCP**：F03 任意 root、F04 watch EOF、F05 noop 写文件、F06 read-only WAL、F07 heuristic 隐藏、F08/F09 契约字段。
- **发布**：G01 cli exports、G02 changeset、G03 tarball 缺 LICENSE/README、G04 门禁漏 cli、G05 status 指纹、G06 聚合包缺失。

---

## 5. 跨模块问题

1. **确定性输入集合不一致**：A01/A11/A12/A13 共同说明 buildFingerprint/invalidation 的输入与 docs/12 §12.1/§12.5 不一致；修复 A01/A07/A11/A12 后仍缺 A10/A13。
2. **“外部/边界”判定在 references 与 deps 两条链不一致**：A16（references 静默丢弃外部）与 B01（deps 把外部当项目边）同源；B01 已修，A16 仍为 P3。
3. **截断/完整性字段跨 CLI/MCP 不一致**：D02/F01 同一 search 截断；D02 已让截断可见，但分页游标仍缺，且 CLI `--cursor` 的二次切片（E05）与之冲突。
4. **状态新鲜度**：A07 修复 update 侧，但 status 查询期未纳入 packageHash（A 报告残余风险），H01 又发现缺失/损坏 DB 时 status 仍 fresh。
5. **发布门禁自证不足**：G04（release verify 漏 cli）使 G01 在“12 项通过”下存在；G11（dogfood 依赖 gitignored 夹具）使门禁不可在干净 clone 复现。

---

## 6. 修复后的验证结果

| 验证 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npx eslint packages/*/src` | exit 0 |
| `npm run build` | exit 0（4 包 ESM+d.ts） |
| `npm pack --dry-run`（4 包） | exit 0；清单符合预期（缺 LICENSE/README，G03） |
| 隔离安装 + CLI/MCP 冒烟 | 通过（G 证据；本轮 build 后 CLI e2e 通过） |
| 确定性（同源码两次 build） | 指纹一致 |
| A01 增量（仅改 package.json） | update mode=full |
| E01（init 后未 build 直接 api-snapshot） | exit 1 / E19，不写 baseline |
| A02 独立复核 | verifyIncrementalEquivalence.pass=true |
| `npm test`（全量） | **31 files / 303 tests passed**，626.81s，exit 0 |
| `npm run gate:dogfood`（最终代码） | **8/8 PASS**，exit 0 |

> 全量测试在修复后重新执行；取证测试已移出 product glob，避免“断言旧缺陷”的文件污染发布门禁。

---

## 7. 发布风险与建议

### 必须修复（阻断正式版）

1. **A03/A04 身份语义**：按 docs/20 §20.6 提交架构问题报告，二选一统一 5.2.5.10 与 12.2，并实现证据制置信度；补 F15 八类场景。
2. **D03 API 分级**：实现 §6.4 的 breaking/additive 判定（TypeChecker 或结构化签名），确保默认 CI 门禁能拦截参数顺序/返回收窄。
3. **F02 MCP 消毒**：统一移除控制序列、转义单行字段，补恶意输入回归。
4. **G01/G03**：修正 `anemia-cli` exports/types 或改为 bin-only；tarball 补 LICENSE/NOTICE/README 与元数据。
5. **G02/G04**：修正 changeset baseBranch；release verify 覆盖所有包。

### 强烈建议（正式版前）

- 修复 A05/A10/A13、C04/C05/C06/C07/C09/C10、D06–D13、E02–E10、F03–F09、G05/G06。
- 在干净 clone 与 CI 中执行 dogfood + release smoke；补 Linux/macOS/Node 24 矩阵。
- 把 `status` 查询期新鲜度纳入 packageHash/ignore 指纹；补 H01 的 E05/E19 语义。
- 文档同步：`docs/24` 记录本轮残余限制与 A02 启发式边界；`docs/release` 更新 0.1.3 归档。

---

## 8. 最终判定说明

**BLOCKED**，依据 `docs/release-audit/README.md` 的判定标准：

- 存在未解决 P1（A03、A04、D03、F02）→ 直接触发 BLOCKED。
- 核心确定性保证（12.2 增量=全量）与身份可判定能力未达到规范要求。
- 安全边界存在未修复的 P1（MCP 文本注入）。
- 发布产物仍有 G01/G03 阻断项（解除 private 前）。

**不是 PASS WITH LIMITATIONS**：因为剩余问题不是“已明确说明且风险可接受的 P2/P3”，而是规范明列的核心能力与安全边界。**没有任何理由把 BLOCKED 写成 PASS。**
