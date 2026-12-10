# Anemia Nexus

**把“这次改动会影响谁”变成能核对的事实**：一个面向 TypeScript / Vue 仓库的确定性索引、变更审计与 API 治理工具。

> **版本 0.1.3（预览版，不是正式版）**。包仍是 `private`，发布流程未启用；接口和输出可能继续调整。0.1.3 新增 Vue `<script>` / `<script setup>` 静态调用边（Vue 模板调用仍不在范围内，已作为盲区显式声明），并包含 0.1.2 的多 Root 资源感知并行构建；多 root 查询默认覆盖全部 root 并按 root 分组，`nex init` 默认写入全部 root 的配置。变更见 [`CHANGELOG.md`](CHANGELOG.md)。项目用 Node.js ≥ 22.16.0，默认离线，除 `.nexus/` 外不写项目文件。

---

## 这是什么

在大型前端仓库里，改一个公共符号最危险的不是编译报错，而是**静默漏报**：你只搜到 3 处引用，就以为只有 3 处，然后改了签名。

Anemia Nexus 先建立一份本地索引，再回答：

- 这个符号到底有多少处引用？哪些是确定的，哪些是猜的？
- 改这个文件/符号，会影响哪些模块、API Surface、组件和测试？
- 当前公共 API 和基线相比，哪一处是 breaking？
- 这段代码是不是已经有人写过类似的了？

它**不是**更快的 grep，也不做运行时追踪。它的价值是给出带覆盖范围、证据和置信度的结论。

## 能做什么

| 你想知道 | 命令 |
| --- | --- |
| 建立/更新索引 | `nex init` → `nex build` → `nex update` |
| 查状态、诊断环境 | `nex status`、`nex doctor` |
| 模糊找符号、文件、路径 | `nex search` |
| 看一个符号的完整引用 | `nex references` |
| 看依赖、模块、静态调用 | `nex deps` |
| 评估一次改动的影响和风险 | `nex impact` |
| 改之前先查“有没有现成的” | `nex preflight` |
| 改之后做提交前审计 | `nex postflight` |
| 跑白名单里的验证命令 | `nex verify` |
| 管公共 API 基线 | `nex api-snapshot`、`nex api-diff` |
| 找相似实现/重复实现 | `nex similar`、`nex audit-duplicates` |
| 给 Agent 分层上下文 | `nex context` |
| 让 Agent 通过 MCP 查询 | `nex mcp`（8 个工具，只有 `refresh` 会写索引） |

完整命令说明见 [`docs/11-cli.md`](docs/11-cli.md)。`nex`、`anex`、`anemia` 是同一个入口。

## 快速开始

```bash
npm install
npm run build

# 在项目根目录执行：发现全部 root、写配置、建索引（非 TTY 需 --yes）
node packages/cli/dist/main.js init --yes
node packages/cli/dist/main.js build
node packages/cli/dist/main.js status
```

也可以先 `npm link -w anemia-cli`，之后直接用 `nex`：

```bash
nex status
nex search useOverlay
nex references useOverlay
nex impact src/components/Overlay.tsx
```

默认输出在 TTY 下是 `pretty`，管道/CI 下是 `lines`。需要稳定机器格式时显式指定：

```bash
nex references add --format json
nex references add --format markdown
```

## 终端体验：颜色和进度

`pretty` 不是“整屏一个颜色”。不同信息用不同语义色：

- 路径青色，行号/列号黄色；
- 符号 ID 灰色，符号名加粗；
- `certain` 绿、`heuristic` 黄、`dynamic-unresolved` 红；
- `pass/ok/fresh` 绿，`warn/dirty` 黄，`fail/stale` 红；
- 风险与 Surface 等级分别着色；
- 错误：消息红、原因黄、建议加粗。

颜色永远不单独承载信息，文字标记和颜色同时存在；`lines` / `json` / `markdown` 不含 ANSI。

如果你的终端环境全局设置了 `NO_COLOR`，默认会尊重它。想强制彩色：

```bash
nex status --color always
```

`build` / `update` 在人工终端（stderr 是 TTY）会显示实时进度条：

```text
⠹ ui ███████████░░░░░░░  61% 8.4s vue 23/23 SFCs projected
```

非 TTY 下只输出少量阶段行，不刷屏。`--quiet` 可完全关闭进度和提示。

## 模糊搜索

`nex search` 同时搜符号、路径和文件名，不需要记精确名称：

```bash
nex search useOver                  # 不完整的符号
nex search "useOver*"               # 符号/文件名通配
nex search "*.vue"                  # 按后缀找文件
nex search Button.vue               # 文件名精确匹配
nex search "src/**/*.ts"            # 路径 glob（** 可匹配零层目录）
nex search src/components           # 路径前缀/路径段
nex search trim --path "src/utils/**" --type fn
```

匹配结果按“精确 → 前缀 → 子串 → 子序列”排序；`--type` 限定符号种类，`--path` 支持前缀或 glob，`--public` / `--internal` 限定可见性。搜索不到时会明确返回“无匹配”，不会拿旧数据或猜测结果充数。

## 配置

`nex init` 生成 `.nexus/nexus.config.json`（纯 JSON，Zod 严格校验，未知字段报 E17），默认选中所有可索引 root 并直接写入；`--no-write-config` 只打印。需要时可手改：

```json
{
  "configVersion": 1,
  "workspaces": { "mode": "prompt", "roots": ["ui", "docs"] },
  "experimental": { "fileFastPath": false }
}
```

- 查询不指定 `--root` / `--roots` 时默认全部 root，结果按 root 分组；`--root ui` 只看一个 root。
- 组件库的 `package.json` 若把 `exports` 指向 `dist/`，源码入口需要在配置里显式声明，否则该 root 的 API Surface 为 0 条。这不是静默失败：`nex status` / `nex doctor` 会告警并打印可复制片段；`nex api-snapshot` 会拒绝写入空基线。
  ```json
  { "roots": { "ui": { "surface": { "entries": ["src/index.ts"] } } } }
  ```
  `entries` 相对所属 root（不是项目根）；详见 [`docs/06-api-surface.md`](docs/06-api-surface.md) §6.1.2。
- 查询目标路径先按项目根解析，未命中再按当前目录解析；从子包内执行 `nex deps src/x.ts` 与在仓库根执行 `nex deps packages/ui/src/x.ts` 等价（见 [`docs/11-cli.md`](docs/11-cli.md) §0.1.3）。
- `experimental.fileFastPath` 是默认关闭的实验开关；开启后切换配置的第一次 `update` 仍需一次全量重建。
- 同时存在 `.json` 与 `.ts` 配置、或 `.ts` 配置未授权时报 E17 / E18；默认不执行配置文件。

## 它是怎么工作的

1. **发现 root**：读取 `package.json` / `tsconfig`，每个可独立类型检查的包是一个 root。
2. **建索引**：SCIP 为主，TS Compiler API 校验，Vue SFC 通过 `@vue/language-core` 投影；索引存进内置 `node:sqlite`，只写 `.nexus/`。
3. **分关系等级**：`certain`（语义确定）、`heuristic`（启发式）、`dynamic-unresolved`（动态、明确不保证）。任何“全集”结论都必须同时给出覆盖范围。
4. **增量更新**：按内容 Hash 发现变化，保守地重建受影响 root；文件级局部 AST 复用尚未实现（实验性窄快路径只在单文件函数体改动时跳过整 root SCIP，默认关闭）。
5. **输出分层**：`json` 给机器，`markdown` 给报告，`lines` 给 Agent/CI，`pretty` 给人。

## 边界

- 支持 TypeScript、TSX、Vue 3 SFC、JSON 与常见配置文件；CSS/SCSS/Less 只做文件级依赖，不做选择器。
- 跨 root 只承认"已声明依赖 + `exports` 可解析"的边（`docs/05` §5.7）；通过 `tsconfig paths` 等绕过 `exports` 的消费方**不会**并入影响面，但会作为 `multi-root / package-boundary-consumer` 盲区报告并抬高风险。`nex references` 遇到跨 root 同名符号会标注"多个身份、计数是求和"。
- 静态调用图覆盖 TS/TSX 与 Vue `<script>` / `<script setup>`；Vue 模板表达式（事件绑定、插值、`v-*`）不产调用边，并作为盲区声明。
- 不做 IDE、不做 LSP、不做运行时探针、不做代码生成或自动修复。
- “零漏报”只适用于 `certain` 关系，且只在覆盖完整、分析成功的文件上成立；**“未发现引用”不等于“确认不存在引用”**。
- 增量粒度是 root，不是文件；10k 行夹具上单文件增量仍超过 2s 目标，查询 p95 也超过 30ms 目标（详见 [`docs/24-implementation-status.md`](docs/24-implementation-status.md)）。实验性窄快路径默认关闭，会写 `.nexus/cache/fastpath/`，且不覆盖 `.vue`。
- 多 root 默认并行，但 2–4 个极小 root 时子进程固定开销可能抵消收益；可用 `--serial` / `--concurrency 1` 退出并行。
- 50k/300k/1M 行档未验证，不把 10k 的结果外推。
- 4 个 workspace 包仍为 `private: true`，`0.1.3` 不是稳定发布版。

## 开发

```bash
npm install
npm run build          # tsup，ESM + d.ts
npm run typecheck      # tsc --noEmit
npm test               # Vitest
npm run lint
npm run format:check
npm run gate:incremental
npm run gate:dogfood    # 真实组件库 + 文档站夹具的发布门禁
npm run perf
```

没有常驻 dev server。开发时直接运行构建后的 CLI：

```bash
node packages/cli/dist/main.js --help
node packages/cli/dist/main.js status --format pretty
```

## 文档

- [`docs/README.md`](docs/README.md)：规范索引与阅读顺序。
- [`docs/11-cli.md`](docs/11-cli.md)：命令、参数、格式、退出码。
- [`docs/15-output-contract.md`](docs/15-output-contract.md)：输出契约、pretty 层、颜色与进度。
- [`docs/07-code-search.md`](docs/07-code-search.md)：检索能力。
- [`docs/14-agent-integration.md`](docs/14-agent-integration.md)：MCP 工具与 Agent 接入纪律。
- [`docs/24-implementation-status.md`](docs/24-implementation-status.md)：实现状态、性能摘要与已知限制。
- [`CHANGELOG.md`](CHANGELOG.md)：0.1.0–0.1.3 变更摘要。

## 许可

[Apache License 2.0](LICENSE)。版权人：`anemiamiyo <anemia114514@gmail.com>`，详见 [NOTICE](NOTICE)。
