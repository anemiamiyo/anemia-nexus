---
name: nexus
description: Query the Anemia Nexus index over MCP for symbol, reference, dependency and change-impact evidence. Use MCP tools only; never use the nex CLI.
---

# Nexus（Anemia Nexus）

Nexus 把符号、引用、依赖与变更影响做成**可复核的索引事实**。Agent 只能通过 MCP 读取这些事实；索引由人类或 CI 在终端维护。

## 不可协商的规则

1. **只走 MCP。** 只调用本 Skill 列出的 8 个 MCP 工具。禁止执行 `nex` / `anex` / `anemia` / `npx nex`，禁止用 shell、文件搜索或 `git grep` 代替工具查询，也禁止「先用 CLI 建索引、再回 MCP 查询」这种混用。
2. **先 status。** 每个任务的第一步必须是 `status`。没拿到可用状态前，不回答代码结构类问题。
3. **阻断即停。** `uninitialized` / `failed` / `indexing` 时停止推断，原样输出工具给出的引导信息并请用户处理；`dirty` / `stale` 时在回答开头声明索引状态与影响。
4. **不伪造完整性。** 引用数、影响范围、覆盖率只引用工具输出。`heuristic` 与 `dynamic-unresolved` 必须标注并请人工确认；「未发现引用」不等于「不存在引用」；静态引用数不是调用频率。
5. **refresh 是唯一写工具。** 只在确有改动且用户允许时调用；它只做增量、只写 `.nexus/`。被拒绝（需要全局重建、改动文件过多、锁被占用）时不要重试或绕道，请人类在终端维护索引。
6. **公共 API 变更。** 先 `impact`。`api-diff` 与 `postflight` 没有对应的 MCP 工具，属于人类与 CI 的终端步骤：提示用户执行，不要自己调用 CLI。
7. **失败不降级。** MCP 不可用时明确报告「本次未使用 Nexus，结论未经索引校验」，不得静默改用文本搜索得出「完整」结论。

## 工具选择

| 目标 | 工具 | 关键参数 |
| --- | --- | --- |
| 状态、覆盖范围、staleness、roots | status | 无 |
| 按名称/类型/路径/文件名模糊查找符号与文件 | search | term（片段/路径/glob）、type、path、public/internal |
| 单个符号详情（签名、Surface、组件 props/emits/slots） | symbol | identifier, history |
| 引用全集与三分类计数 | references | identifier, includeHeuristic, noTemplate |
| 文件/模块/样式/静态调用依赖 | deps | target, type, reverse |
| 变更影响、风险、关联测试 | impact | target 或 symbol, depth |
| 任务分层上下文（可游标续读） | context | task 或 target/symbol, depth, contextLines, cursor |
| 增量刷新（唯一写工具） | refresh | timeoutMs, root |

多 root 仓库没有唯一活动 root 时，工具会返回候选并提示显式选择：从 `status.roots` 取 `rootId`，用 `root` 或 `roots` 限定，不要「取第一个」。MCP 返回恒为紧凑文本；需要结构化数据时传 `format: "json"`，不要要求 pretty/markdown。

## 推荐流程

1. `status`：确认 `state`、`staleness`、`roots` 与 `coverage`。
2. 定位：先 `search`，需要签名与 Surface 归属时再用 `symbol`。
3. 判定影响面：`references` 取引用全集；跨包或跨文件再看 `deps`；需要源码上下文用 `context`。
4. 变更前：`impact`（文件或符号）拿到风险、受影响 Surface/组件/测试与盲区。
5. 变更后：重新 `status`；若索引 `dirty` / `stale` 且用户允许，用 `refresh` 做小范围增量，否则请人类在终端更新。
6. 回答：给出结论后列证据（工具名 + 文件:行 + 计数），并明确区分 `certain` / `heuristic` / `dynamic-unresolved`。

## 输出约定

- 先结论，后证据；不要复述整段工具输出。
- 标注索引状态与覆盖范围；不要承诺「全仓库零漏报」。
- 工具报错时原样转述错误码、原因与下一步，不要编造修复结果。
- 本次未使用 Nexus 时，回答开头声明「本次未使用 Nexus，结论未经索引校验」。
