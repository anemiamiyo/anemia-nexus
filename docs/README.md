# Anemia Nexus 项目文档

> **文档名称**：《Anemia Nexus》技术设计与开发任务书
> **产品版本**：0.1.3（预览版，不是正式版；4 个包仍为 `private`）；0.1.1–0.1.3 变更见 `CHANGELOG.md`
> **规范版本**：v1.24（已冻结）+ v1.25 实现裁定（见 `00-revision-notes.md` §0.4）
> **基线**：v1.23 评审修订版 / v1.0 rev 29
> **适用对象**：项目负责人、架构评审人员、AI Coding Agent
> **文档状态**：v1.24 技术正文保持冻结；Phase 00–07 已全部实施完毕，Phase 00/01/06/07 为 `pass-with-limits`，Phase 02–05 为 `pass`。各阶段的范围裁定、任务清单与实施报告已合并为 `24-implementation-status.md`，过程原文保留在 git 历史中。产品以 0.1.3 预览版交付，尚未正式发布。

> **0.1.0 实现补充（2026-12-06）**：本版新增人工终端的语义高亮与 build/update 进度条、`nex search` 的模糊检索（路径 glob、文件名通配、不完整符号），版本号统一为 0.1.0。新增行为以实现为准；`07-code-search.md`、`11-cli.md`、`14-agent-integration.md`、`15-output-contract.md` 末尾的「0.1.0 实现补充」记录具体口径，不修改冻结正文。

> **0.1.1 文档整理（2026-12-10）**：命令参数表已按实际 `--help` 校正；`status --json-schema` 自 0.1.1 起提供；阶段目录 `phase-00/` … `phase-07/` 已移除，结论与限制集中到 `24-implementation-status.md`。行为修复见 `CHANGELOG.md`。

> **0.1.2 多 Root 并行（2026-12-10）**：`resources.concurrency` 默认 `"auto"`；多 root 默认子进程优先并行，子进程不可创建时自动降级为进程内受限并发；`build` / `update` 新增 `--concurrency <1..32>`，`--serial` 始终优先。实施与验证见 `phase-08-multi-root-parallel-build-report.md`，限制见 `24-implementation-status.md` §24.4。

> **0.1.3 Vue `<script>` 调用图（2026-12-10）**：静态调用边新增 Vue `<script>` / `<script setup>`（`analysisEngine = vue-script`），模板表达式调用仍不提取，并作为「Vue template calls not analyzed」盲区显式声明；`status.capabilities.callGraph = "static-ts+vue-script"`、`callGraphTemplate = "not-analyzed"`。限制见 `24-implementation-status.md` §24.4 第 7 条。

本目录是 Anemia Nexus 的技术规范主体。第 1–23 章与附录由任务书按章节拆分，**技术内容原文照录**；各章末尾的「实现补充/裁定」与 `24-implementation-status.md` 是新增的实现记录，不修改冻结正文。

> 原始任务书不存放在本仓库。本目录即当前工作区的规范依据；如需变更规范，必须走评审与版本化流程（见文末「文档变更纪律」），不得由实现者就地改写。

## 1. 建议阅读顺序

1. `01-scope-and-positioning.md`：先判断项目定位、适用对象、非目标与最小成功判据。
2. `02-technical-baseline.md`、`03-tech-stack-and-build.md`：技术基线与选型结论。
3. `04-architecture.md`、`05-data-model.md`：分层架构、索引管线、符号身份与存储模型。
4. 按任务涉及的领域阅读第 6–18 章。
5. `19-delivery-phases.md`、`20-prohibitions.md`：阶段门禁与禁令；`21-phase-00.md` 保留为 Phase 00 的历史执行要求。
6. `appendix-a-d.md`：兼容矩阵、文档职责、冻结清单与修订对照。
7. `24-implementation-status.md`：当前实现状态、实现裁定、性能摘要与已知限制。

## 2. 文档清单与职责

| 文件 | 覆盖章节 | 唯一职责 |
|---|---|---|
| `00-revision-notes.md` | 第 0 章 | v1.24 修订性质、十条主线变更、未关闭事项、版本演进 |
| `01-scope-and-positioning.md` | 第 Ⅰ 章、第 1 章 | 适用范围、前置条件、框架支持、成本收益、定位、能力承诺、非目标、成功判据、设计原则 |
| `02-technical-baseline.md` | 第 2 章 | 产品技术基线、命名与命令、运行环境五层口径 |
| `03-tech-stack-and-build.md` | 第 3 章 | 技术选型、依赖准入、npm workspaces + tsup + changesets 构建发布链路、发布验证 |
| `04-architecture.md` | 第 4 章 | 总体架构、Vue 确定性索引管线、样式依赖链、多分析器语义统一 |
| `05-data-model.md` | 第 5 章 | 实体、符号身份、元字段、坐标、Schema、SQLite 存储、多根工作区、配置分发、根路由、资源协调器、构建指纹、健康指标 |
| `06-api-surface.md` | 第 6 章 | API 边界分类、公开证据来源、Surface 条目、基线快照、差分分级、弃用链路 |
| `07-code-search.md` | 第 7 章 | 代码检索能力与无结果语义 |
| `08-relations.md` | 第 8 章 | 关系三分类、四档置信度、盲区清单、输出一致性 |
| `09-reuse-detection.md` | 第 9 章 | 相似 API 检索、Preflight 已存在能力检测、重复实现巡检 |
| `10-impact-analysis.md` | 第 10 章 | 变更影响分析、风险等级、计数口径、输出字段 |
| `11-cli.md` | 第 11 章 | 命令分层、全局/专有参数、格式优先级、退出码、非 TTY 行为 |
| `12-indexing.md` | 第 12 章 | 失效传播、增量一致性门禁、提交协议、崩溃恢复、状态机、忽略规则、资源调度 |
| `13-audit-and-ci.md` | 第 13 章 | Preflight / Postflight / CI 门禁与报告约束 |
| `14-agent-integration.md` | 第 14 章 | MCP 8 工具、refresh 护栏、运行模式、SDK 实现、冒烟、格式约束、AGENTS 模板 |
| `15-output-contract.md` | 第 15 章 | 三层输出、完整性字段、预算、排序、稳定性、紧凑行格式、pretty 层 |
| `16-nfr-and-errors.md` | 第 16 章 | 准确率、八类性能场景、错误码 E00–E24、错误输出规范 |
| `17-testing.md` | 第 17 章 | 合成夹具 F01–F18、真实项目接入、重点验证项、格式与数据安全断言 |
| `18-security.md` | 第 18 章 | 六类操作边界、降级策略、配置执行模型、自定义命令与第三方工具 |
| `19-delivery-phases.md` | 第 19 章 | 阶段 00–07 总表、贯穿性验收、阶段交付物清单 |
| `20-prohibitions.md` | 第 20 章 | 48 条针对 AI Coding Agent 的禁令、架构问题上报要求 |
| `21-phase-00.md` | 第 21 章 | Phase 00 十组验证、项目描述文档要求、内存预算与校准 |
| `22-onboarding.md` | 第 22 章 | 首次接入失败路径、零前置自举、体验指标 T0–T4 |
| `23-conflicts.md` | 第 23 章 | 跨章节冲突登记与消解结论（评审第一张检查表） |
| `appendix-a-d.md` | 附录 A–D | Analyzer/Schema 兼容矩阵、文档职责边界、冻结验收清单、修订对照 |
| `runtime-api.md` | 2.2 / 3.1（衍生维护文档） | Node 内置 API 最低版本登记；随代码维护，非架构规范 |
| `24-implementation-status.md` | 实现记录（非规范） | 阶段结论、实现裁定、性能摘要、已知限制与复核入口；不替代第 1–23 章 |
| `release/` | 发布验证 | `npm pack` 独立安装的 12 项发布验证记录（按版本归档）；`0.1.0-preview.md` 为预览版说明，未冒充正式发布验证 |

### 2.1 阶段材料

阶段 00–07 的入场裁定、任务清单、编码前门槛与实施报告已合并为 `24-implementation-status.md`。需要逐项证据时，使用 git 历史取回原文（例如 `git show 4367aa6:docs/phase-06/03-implementation-report.md`）。这些材料是过程记录，不是产品规范，也不改写 v1.24 原文。

## 3. 章节编号约定

- 文件名携带原始章号，正文中的「见 12.4」「5.2.2」等交叉引用**均指原任务书章节号**，与文件名一一对应。
- `01-scope-and-positioning.md` 同时承载第 Ⅰ 章与第 1 章，正文保留原有编号。
- 第 3 章在原任务书中为二级标题（`## 3.`），拆分后保持原样，未调整层级。

## 4. 文档职责边界（依据附录 B）

| 文档 | 唯一职责 | 不该写什么 |
|---|---|---|
| 本目录（技术设计） | 架构、数据模型、模块职责、接口与验收约束 | 逐步操作教程、具体安装命令的长篇解释 |
| 根目录 `README.md` | 安装、运行、配置、上手顺序、能力边界 | 内部数据模型细节、实现取舍的历史争论 |
| `.dsh/AGENTS.md` | 项目级 AI 协作规则、开发约束、关键入口 | 工具用法全集、错误码表 |
| `docs/runtime-api.md` | Node API 最低版本清单 | 架构决策 |
| git 历史中的阶段报告 | 实施结果、测试证据、遗留问题 | 设计变更理由（应回写到规范） |
| `24-implementation-status.md` | 当前实现状态、已知限制与复核入口 | 新的架构或验收口径（属规范变更） |

冗余控制规则：

1. 同一份规则只允许一个权威来源；需要重复表达时写成引用（「见 12.4」），不复制内容。
2. 错误码表、状态名、字段名三类内容不得在多个文档中各存一份，一律引用本目录。
3. 修改权威来源时，必须在同一次提交中检查所有引用点。
4. 两处内容不一致时，以本技术规范为准并修正另一处，不得"两个都留着"。
5. 文档版本与代码版本必须可对应：`24-implementation-status.md` 记录阶段结论与当前限制，新行为同步更新 `CHANGELOG.md`。

## 5. 文档变更纪律

- 第 1–23 章与附录的技术内容与任务书 v1.24 一致；v1.25 实现裁定记录在对应章节的「实现补充/裁定」小节与 `00-revision-notes.md` §0.4。任何对架构、数据模型、接口、验收口径的修改，都属于规范变更，必须由项目负责人确认并形成新的版本记录。`24-implementation-status.md` 只是实现状态记录，不改变规范。
- 实现过程中发现文档冲突、缺失或无法落实时，先记录问题与影响，按 `20-prohibitions.md` 的 20.6 提交《架构问题报告》，**不得自行修改规范或作出架构级决策**。
- 新增跨章节概念时，必须同步更新 `23-conflicts.md` 或登记到对应章节，否则视为文档缺陷（第 23 章维护规则）。
