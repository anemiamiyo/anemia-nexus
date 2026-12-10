# 暂缓修复的问题（Deferred Issues）

> 基线 `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`。本文件列出审计确认但**未在本轮安全修复**的问题，说明原因、风险、影响范围、是否阻断正式发布与后续修复建议。
> 任何 P0/P1 未解决即构成发布阻断（见 `audit-report.md` 最终判定）。

## A. 阻断发布（未解决 P1）

### ANX-A03 符号身份迁移的证据制置信度未实现（P1）
- **原因**：docs/05 §5.2.4–5.2.6 要求 E1–E6 证据、`high/medium/low` 判定、`identityAmbiguous`/E21 与 `successor_id`。实现只有「locator 复用 + 结构指纹去重」，恒输出 `high` + `same-build`。补齐需要 git rename 检测、导出图/引用邻域、历史表模型变更，属架构级改动（docs/20 §20.6），不能在审计修复轮安全完成。
- **风险**：`identityConfidence` 与 `identityEvidence` 对外呈现“已完成证据校验”的假象；`symbol --history`、`api-diff`、Surface 的 identity 判定建立在不完整证据上。
- **影响范围**：`packages/core/src/index/mapping.ts`、`store/commit.ts`、`store/history.ts`、`surface/builder.ts`、`query/service.ts`；F15 身份夹具与 rename/move/re-export 场景。
- **是否阻断正式发布**：**是**（核心三条能力之一「增量下的身份可判定」未按规范实现）。
- **后续修复建议**：立项实现 E1（git diff -M）/E3/E4/E5/E6 采集与判定表；`low`/多候选一律新建 ID 并输出 E21；历史表记录“当时 locator”与 `successor_id`；补 F15 八类场景验收。若产品决定降级该能力，必须先走规范变更并同步 docs/24。

### ANX-A04 就地签名修改的增量 ≠ 从零全量（P1）
- **原因**：docs/05 §5.2.5.10（内容大幅修改 ID 不变）与 docs/12 §12.2（增量 = 同源全量）在“无历史的全量构建”上数学冲突；实现选择“增量保留旧 ID、从零全量新建 ID”，现有 `gate:incremental` 用 twin 历史规避。
- **风险**：12.2 发布门禁在正常支持场景（改公共签名）不成立；增量与 CI 全量构建的 symbolId/引用目标不一致。
- **影响范围**：`index/mapping.ts`、`index/equivalence.ts`、`packages/core/test/incremental.test.ts`、`fastpath-integration.test.ts`。
- **是否阻断正式发布**：**是**（确定性/增量等价核心保证）。
- **后续修复建议**：按 20.6 二选一：A) 全量构建也读取 committed 历史/baseline 作为 prior；B) ID 永远由结构 canon 生成并改写 5.2.5.10。无论哪种，门禁必须覆盖“就地签名修改”，不得 twin 规避。

### ANX-D03 api-diff 语义分级不足（P1）
- **原因**：`surface/diff.ts` 仅比较参数个数/必填数；参数顺序变化、返回类型收窄、泛型约束收紧、参数类型放宽分别应为 breaking/additive（docs/06 §6.4），实现一律 `ambiguous`，默认 `--fail-on breaking` 因此放行。
- **风险**：破坏性 API 变更可穿过 CI 默认门禁（假绿）；API 治理结论不可信。
- **影响范围**：`packages/core/src/surface/diff.ts`；`packages/cli` 的 `api-diff --fail-on`；`postflight`。
- **是否阻断正式发布**：**是**。
- **后续修复建议**：引入 TypeChecker 级签名比较（或在索引期持久化结构化签名），实现 §6.4 分级表；无法判定的才落 `ambiguous`，并为 `ambiguous` 提供显式 CI 策略。补参数顺序/返回收窄/类型放宽 golden。

### ANX-F02 MCP 文本未消毒（P1，安全）
- **原因**：MCP `content` 直接输出被分析仓库源码片段与 `status.root`/错误 `reason`，未过滤 ESC 控制序列或换行；恶意仓库可用 ESC 注入终端、用换行伪造 `counts`/`staleness` 行。修复面涉及 `mcp/format.ts` 与所有文本渲染点，并需决定宿主是否渲染 ANSI，故未在修复轮仓促修改。
- **风险**：不可信仓库 → MCP 客户端/宿主终端注入；完整性字段可被伪造，误导 Agent。
- **影响范围**：`packages/mcp/src/format.ts`、`tools.ts` 的所有 `content[].text` 渲染；CLI 人类输出层同源文本。
- **是否阻断正式发布**：**是**（安全边界；外部 MCP Client 不可信）。
- **后续修复建议**：机器层输出前统一消毒：移除 `\x1b` 控制序列（除 pretty 装饰层），对单行字段转义 `\r`/`\n`；补恶意源码/恶意 root 字符串回归；宿主侧仍按纯文本渲染。

### ANX-C01 丢弃 pending build 后历史表被污染（P1）
- **原因**：`symbol_id_history` 无 build 维度，`applyHistory` 在 pending 事务内写全局历史；恢复只删 build-scoped 行。修复需要在不改持久化模型的前提下精确回滚（Agent C 正在按 committed 符号集合校正），若无法保证两处 discard 路径均安全则不提交半成品。
- **风险**：崩溃后 `nex symbol --history` / api-diff 把未提交符号报告为生效、把仍存在符号报告为失效；历史污染继续传播。
- **影响范围**：`store/commit.ts`、`store/recovery.ts`、`store/schema.ts`、`query/service.ts`（history）。
- **是否阻断正式发布**：**是**（数据完整性 / 事务恢复）。
- **后续修复建议**：给历史行增加 `build_id`/`source_fingerprint` 维度并在 discard 清单删除；或改为 append-only 事件 + 由 committed build 重建 active 视图。恢复断言：discard 后 active 集合 == committed symbols。

## B. 不阻断但需在正式版前处理的 P2（节选）

| 编号 | 摘要 | 风险 | 建议 |
|---|---|---|---|
| ANX-A10 | 指纹缺 Vue 投影器/SFC 编译器版本 | 升级后 `.vue` 结果陈旧 | 加入指纹 canonical |
| ANX-A13 | rootSetHash 进入指纹但 update 不比较 | 增删 root 后指纹滞后、12.2 门禁失败 | 规范裁定（移出指纹或轻量重算） |
| ANX-B03 | 盲区清单缺 §8.2 多类强制条目 | 完整性/负证据被削弱 | 建立 reason 注册表与产出点 |
| ANX-B04 | 运行时对象语法/Options API Props 为空且无降级 | Surface 对组件契约失效 | 至少登记 unresolved/degraded |
| ANX-C04 | recovery invalid/corrupt 未被 build 消费 | E19 被绕过、corrupt 报 E23 | build 入口按分类抛 E19/E07 |
| ANX-C05 | 同 pid 存活 marker 被删除 | 构建期查询报 fresh | marker 仅按死亡进程清理 |
| ANX-C06 | 锁 owner.json 写入窗口不可回收 | 崩溃后约 10 分钟 E08 | 先写 owner 再取锁或原子化 |
| ANX-C07 | 历史表 PK + insert-or-ignore 导致无 active 行 | 内容回退后历史缺失 | 调整主键/重建 active 视图 |
| ANX-C09/B07 | `.nexus/tmp` 启动不清理、跨进程全局清空 | 影子文件残留/互删 | 启动清过期 token，结束只清本次 token |
| ANX-C10 | recovery 任意异常判 corrupt/E07 | 误报损坏、误删建议 | 区分 SQLITE_BUSY/IO |
| ANX-D06 | context 截断与 nextCursor 不可消费 | Agent 证据缺失 | 统一分页/游标 |
| ANX-D07 | preflight/similar 候选基准不一致 | 复用建议不一致 | 共用候选函数 |
| ANX-D08 | manual internal 隐藏 package export 无提示 | 公共契约静默消失 | 记录 manual 冲突 warning |
| ANX-D09 | api-diff 不检查索引陈旧 | 可能绿色假结论 | 输出 staleness |
| ANX-D10 | Surface 不可用时 impact 降风险 | 风险低估 | 保持风险并写入盲区 |
| ANX-D11 | postflight 忽略未跟踪文件 | 新增 API 漏审 | 合并 `git ls-files --others` |
| ANX-D12 | E05 not-covered/not-found 合并 | 错误负证据 | 区分 reason 码 |
| ANX-D13 | readDependencies 20000 上限 | 大仓库静默漏报 | 分页/流式过滤 |
| ANX-E02 | 0 字节 DB 时 status 报 fresh | 用户误判索引健康 | status 检查 committed 行 |
| ANX-E03 | 早期错误不遵守 --format json | 自动化解析失败 | argv 早探测格式 |
| ANX-E04 | EPIPE 未捕获 | 管道使用打印堆栈 | 捕获 EPIPE 静默退出 |
| ANX-E05 | 全局 --cursor 二次切片 | 余下数据不可达 | 与分页统一 |
| ANX-E06 | defaults.output.format 不生效 | 配置承诺失效 | 读取正确键 |
| ANX-E07 | status --root 被忽略 | CLI 契约失效 | 接线并报 E16 |
| ANX-E08 | 裸 nex/help 未知命令零输出 0 | 用户困惑 | 输出帮助/非零 |
| ANX-E09 | doctor --repair stdin 管道阻塞 | 自动化挂起 | 依据 stdin 判断交互 |
| ANX-E10 | deps 目标不存在退出 0 | 与其他命令不一致 | 统一 E05 |
| ANX-E12 | --width/--pager 等无效 | 文档承诺失效 | 接线或移除 |
| ANX-F03 | status 接受任意 root | 越权/误导 | 校验 root 存在 |
| ANX-F04 | --watch stdin EOF 不退出 | 遗留进程 | EOF 关闭 watcher |
| ANX-F05 | noop refresh 改写 workspace.json | 只读语义破坏 | noop 不落盘 |
| ANX-F06 | --read-only 仍创建 -shm/-wal | 只读介质失败 | 只读打开参数/接受 WAL 说明 |
| ANX-F07 | references 默认排除 heuristic 无提示 | “Complete” 误导 | 显式提示/描述修正 |
| ANX-F08 | format Schema 非 enum | 契约不严格 | z.enum |
| ANX-F09 | lines 缺 mode 首行/完整性字段 | 输出契约不符 | 补字段 |
| ANX-G01 | anemia-cli exports 指向可执行入口 | 发布后 import 语义错误 | 构建库入口或 bin-only |
| ANX-G02 | changeset baseBranch 错误 | 无法 changeset status | 改 main |
| ANX-G03 | tarball 缺 LICENSE/README | 许可证合规风险 | npm files 增补 |
| ANX-G04 | release verify 漏 cli | 门禁漏检 | 补 cli |
| ANX-G05 | CLI status 指纹为 null | 完整性字段缺失 | 接线 |

## C. 明确的能力边界（Info / 非缺陷）

- 文件级增量未实现（root 级重建），P3 查询 p95 超标，50k+ 未实测 —— `docs/24 §24.4` 已声明。
- Vue 模板调用不产调用边；样式只做文件级；`nex test` 未提供 —— 规范明确不支持，不作为缺陷。
- `nex --read-only` 下 SQLite WAL 文件的创建属 SQLite 行为，需文档说明（F06）。
- ESM-only、`private:true` 预览版、首次发布自洽基线 —— 设计约束，不是缺陷。
