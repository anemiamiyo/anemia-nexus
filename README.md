# Anemia Nexus

**把“这次改动会影响谁”变成能核对的事实。**

Anemia Nexus 是面向 TypeScript / Vue 仓库的确定性索引、变更审计与 API 治理工具。它先建立一份本地索引，再回答引用、依赖、影响面与公共 API 的问题，并给出覆盖范围、证据和置信度，而不是靠 grep 猜测。

- 当前版本：**1.0.0**
- 运行环境：Node.js **≥ 22.16.0**（ESM）
- 默认离线、默认只读；除 `.nexus/` 外不写项目文件

## 安装

全局安装（推荐，直接使用 `nex`）：

```bash
npm install -g anemia-cli
nex --version
```

也可以装在项目内：

```bash
npm install -D anemia-cli
npx nex --version
```

`nex`、`anex`、`anemia` 是三个等价的命令入口。

## 快速开始

在要分析的仓库根目录执行：

```bash
cd /path/to/your-project

nex init --yes     # 发现 root，写入 .nexus/nexus.config.json
nex build          # 建立索引
nex status         # 查看索引状态、覆盖范围与能力
```

`nex init` 默认选中所有可索引 root；非 TTY 环境需要 `--yes`。之后就可以查询：

```bash
nex search useOverlay                       # 模糊查找符号、文件、路径
nex references useOverlay                   # 引用全集（certain / heuristic / dynamic）
nex deps src/components/Overlay.tsx         # 依赖、静态调用、样式链
nex impact src/components/Overlay.tsx       # 改动影响面、风险与相关测试
nex context src/components/Overlay.tsx      # 给 Agent 的分层上下文
```

治理公共 API：

```bash
nex api-snapshot                            # 写入 nexus.baseline.json
nex api-diff --fail-on breaking             # 与基线比较，breaking 时非零退出
```

提交前后审计：

```bash
nex preflight src/components/Overlay.tsx    # 改之前：已有能力、相似实现、影响面
nex postflight                              # 改之后：diff、公开 API、架构与测试
nex verify                                  # 运行配置白名单内的检查命令
```

输出默认在 TTY 下是 `pretty`，管道 / CI 下是 `lines`。需要稳定机器格式时显式指定：

```bash
nex references useOverlay --format json
nex impact src/components/Overlay.tsx --format markdown
```

完整命令、参数与退出码见 [`docs/11-cli.md`](docs/11-cli.md)。

## 接入 Agent（MCP）

索引由人或 CI 在终端维护；Agent 只通过 MCP 读取索引事实。接入分三步：

**1. 建立索引**

```bash
cd /path/to/your-project
nex init --yes
nex build
```

**2. 生成并合并 MCP 配置**

```bash
nex print mcp-config --client claude    # 也支持 dsh / cursor
```

该命令只把 JSON 打印到 stdout，不写任何文件。把输出合并到客户端配置即可。形态如下：

```json
{
  "mcpServers": {
    "anemia-nexus": {
      "command": "nex",
      "args": ["mcp", "--project", "/absolute/path/to/your-project"]
    }
  }
}
```

> `nex print mcp-config` 会按本机 Node 与安装路径生成可直接使用的配置；Windows 下如果客户端不能直接启动 `.cmd`，优先使用它生成的 `node + 脚本路径` 形式。

**3. 让 Agent 先查 `status`**

MCP 提供 8 个工具，只有 `refresh` 会写索引：

| 工具 | 用途 |
| --- | --- |
| `status` | 索引状态、覆盖范围、staleness、roots；每个任务的第一步 |
| `search` | 按名称、类型、路径或文件名模糊查找符号与文件 |
| `symbol` | 单个符号的签名、Surface、组件 props/emits/slots |
| `references` | 一个符号的引用全集和三分类计数 |
| `deps` | 文件、模块、样式与静态调用依赖 |
| `impact` | 变更影响、风险等级、关联测试与盲区 |
| `context` | 分层任务上下文，支持游标续读 |
| `refresh` | 增量刷新（唯一写工具，只写 `.nexus/`） |

也可以把接入约定直接交给 Agent：

```bash
nex print agents    # AGENTS.md 模板
nex print skill     # Agent Skill 定义
```

两者都只写 stdout。需要保存时自行重定向，例如：

```bash
nex print agents > AGENTS.md
nex print skill > .claude/skills/nexus/SKILL.md
```

手动启动 MCP 服务可用 `nex mcp --project /path/to/project`（stdio）。`--read-only` 只注册 7 个工具并禁用 `refresh`。MCP 的完整契约、`--watch` 与 `refresh` 拒绝条件见 [`docs/14-agent-integration.md`](docs/14-agent-integration.md)。

## 能做什么

| 你想知道 | 命令 |
| --- | --- |
| 建立 / 更新索引 | `nex init` → `nex build` → `nex update` |
| 查状态、诊断环境 | `nex status`、`nex doctor` |
| 模糊查找符号、文件、路径 | `nex search` |
| 一个符号的完整引用 | `nex references` |
| 依赖、模块、静态调用 | `nex deps` |
| 一次改动的影响和风险 | `nex impact` |
| 改之前先查“有没有现成的” | `nex preflight` |
| 改之后做提交前审计 | `nex postflight` |
| 跑白名单里的验证命令 | `nex verify` |
| 管理公共 API 基线 | `nex api-snapshot`、`nex api-diff` |
| 找相似 / 重复实现 | `nex similar`、`nex audit-duplicates` |
| 给 Agent 分层上下文 | `nex context` |
| 让 Agent 通过 MCP 查询 | `nex mcp`、`nex print mcp-config` |

## 工作方式

1. **发现 root**：读取 `package.json` / `tsconfig`，每个可独立类型检查的包是一个 root。
2. **建立索引**：SCIP 为主，TypeScript Compiler API 校验，Vue SFC 通过 `@vue/language-core` 投影；索引存进内置 `node:sqlite`。
3. **标注关系等级**：`certain`（语义确定）、`heuristic`（启发式）、`dynamic-unresolved`（动态、明确不保证）。任何“全集”结论都必须同时给出覆盖范围。
4. **增量更新**：按内容 Hash 发现变化，保守地重建受影响的 root。

## 配置

`nex init` 生成 `.nexus/nexus.config.json`（纯 JSON，Zod 严格校验，未知字段报 E17）：

```json
{
  "configVersion": 1,
  "workspaces": { "mode": "prompt", "roots": ["ui", "docs"] },
  "experimental": { "fileFastPath": false }
}
```

- 查询不指定 `--root` / `--roots` 时默认全部 root；例如 `nex references useOverlay --root ui` 只查一个 root。
- 组件库的 `package.json` 如果只把 `exports` 指向 `dist/`，需要在配置里显式声明源码入口，否则该 root 的 API Surface 为 0：
  ```json
  { "roots": { "ui": { "surface": { "entries": ["src/index.ts"] } } } }
  ```
- `.ts` 配置属于可执行代码，未显式授权不会加载；默认只执行内建逻辑，不执行项目 scripts。

配置字段与优先级见 [`docs/05-data-model.md`](docs/05-data-model.md) 第 5.8 节与 [`docs/18-security.md`](docs/18-security.md)。

## 边界与已知限制

- 支持 TypeScript、TSX、Vue 3 SFC、JSON 与常见配置文件；CSS/SCSS/Less 只做文件级依赖。
- 静态调用图覆盖 TS/TSX 与 Vue `<script>`；Vue 模板表达式不产调用边，并按盲区声明。
- 不做 IDE、LSP、运行时追踪、代码生成或自动修复。
- “零漏报”只适用于 `certain` 关系，且只在覆盖完整、分析成功的文件上成立；**“未发现引用”不等于“确认不存在引用”**。
- 增量粒度是 root，不是文件；50k 以上规模没有实测记录，不把 10k 结果外推。

完整限制清单（身份证据边界、`search` 截断、WAL、性能目标等）见 [`docs/24-implementation-status.md`](docs/24-implementation-status.md) §24.4。

## 本地开发

```bash
npm install
npm run build          # tsup，ESM + d.ts
npm run typecheck      # tsc --noEmit
npm test               # Vitest
npm run lint
npm run format:check
npm run gate:incremental
npm run gate:dogfood
```

没有常驻 dev server。开发时直接运行构建后的 CLI：

```bash
node packages/cli/dist/main.js --help
node packages/cli/dist/main.js status --format pretty
```

也可以 `npm link -w anemia-cli`，之后直接用 `nex`。

## 文档

- [`docs/README.md`](docs/README.md)：规范索引与阅读顺序。
- [`docs/11-cli.md`](docs/11-cli.md)：命令、参数、格式与退出码。
- [`docs/14-agent-integration.md`](docs/14-agent-integration.md)：MCP 工具、契约与 Agent 接入纪律。
- [`docs/24-implementation-status.md`](docs/24-implementation-status.md)：实现状态、性能摘要与已知限制。
- [`docs/release/1.0.0.md`](docs/release/1.0.0.md)：1.0.0 验证记录。
- [`docs/release/publishing.md`](docs/release/publishing.md)：npm 发布操作与发布后检查。
- [`CHANGELOG.md`](CHANGELOG.md)：版本变更。

## 许可

[Apache License 2.0](LICENSE)。版权人：`anemiamiyo <anemia114514@gmail.com>`，详见 [NOTICE](NOTICE)。
