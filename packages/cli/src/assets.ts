/**
 * Integration assets printed by `nex print` (docs/14-agent-integration.md 14.2/14.3).
 * These functions only build strings; the CLI writes them to stdout and never
 * to the filesystem. The Skill is read from the repository copy so the printed
 * asset and `skills/nexus/SKILL.md` cannot drift while the checkout is present;
 * an embedded baseline keeps `nex print skill` usable when only dist ships.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export type PrintAsset = 'mcp-config' | 'agents' | 'skill';
export type PrintClient = 'dsh' | 'claude' | 'cursor';

export const PRINT_ASSETS: readonly PrintAsset[] = ['mcp-config', 'agents', 'skill'];
export const PRINT_CLIENTS: readonly PrintClient[] = ['dsh', 'claude', 'cursor'];

const CLIENT_TARGETS: Record<PrintClient, string> = {
  dsh: 'the dsh MCP configuration file',
  claude: 'the Claude desktop MCP configuration file',
  cursor: 'the Cursor MCP configuration file',
};

export interface McpConfigContext {
  /** Absolute path of the CLI entry that the MCP client should launch. */
  entryPath: string;
  /** Project root the MCP server must index. */
  projectRoot: string;
}

export function isPrintAsset(value: string): value is PrintAsset {
  return (PRINT_ASSETS as readonly string[]).includes(value);
}

export function isPrintClient(value: string): value is PrintClient {
  return (PRINT_CLIENTS as readonly string[]).includes(value);
}

export function clientTarget(client: PrintClient): string {
  return CLIENT_TARGETS[client];
}

function posixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

/**
 * Prints a launchable stdio config. `--project` is explicit because an MCP
 * client may start the server from any working directory; the agent must not
 * be told to fix the index from a shell (Agent calls MCP only).
 */
export function mcpConfigAsset(client: PrintClient, context: McpConfigContext): string {
  const config = {
    mcpServers: {
      'anemia-nexus': {
        command: posixPath(process.execPath),
        args: [posixPath(context.entryPath), 'mcp', '--project', posixPath(context.projectRoot)],
      },
    },
  };
  void client;
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function agentsAsset(): string {
  return `# AGENTS.md（Anemia Nexus 接入约定）

<!-- 由 \`nex print agents\` 打印到终端；本工具不会创建或修改任何文件。 -->

## 调用通道（硬约束）
- AI Agent **只允许通过 MCP** 调用 Nexus 的 8 个工具：status / search / symbol / references / deps / impact / context / refresh
- 禁止调用 \`nex\` / \`anex\` / \`anemia\` / \`npx nex\`；禁止用 shell、grep 或文件搜索代替 MCP 查询；已接入 MCP 时不得混用 CLI
- CLI 只属于人类与 CI（init / build / update / api-diff / postflight / verify），Agent 不得代跑
- MCP 不可用时停止，并声明「本次未使用 Nexus，结论未经索引校验」；不得静默降级为文本搜索

## 每次任务开始
- 第一条工具调用必须是 MCP \`status\`
- 状态为 fresh：直接查询
- 状态为 dirty / stale：回答开头声明索引状态与影响；用户允许且改动范围小时用 \`refresh\`
- 状态为 uninitialized / failed / indexing：停止，原样输出引导信息，不产出结论

## 定位与判定
- 符号用 \`search\` / \`symbol\`；引用全集用 \`references\`；依赖与调用用 \`deps\`；影响面用 \`impact\`；源码上下文用 \`context\`
- 不自行用文件搜索推断引用全集
- heuristic 与 dynamic-unresolved 必须提示人工确认；静态引用数不代表调用频率；未发现引用不等于不存在引用

## 变更
- 动公共 API 前先 \`impact\`
- API 基线差分（api-diff）与 postflight 没有 MCP 工具，属于人类/CI 的终端步骤：提示用户执行，Agent 不得调用 CLI

## 索引
- \`refresh\` 是唯一写工具，只做增量、只写 .nexus/
- 被拒绝（需要全局重建、改动文件过多、锁被占用）时停止并请人类在终端维护索引；不重试、不绕道
- 不改配置格式，不授权执行未确认的配置代码；不把 .nexus/nexus.config.json 改成 .ts

## 格式
- MCP 通道恒为紧凑文本；需要结构化数据时传 format: "json"
- 不要求 pretty / markdown

## 声明
- 未使用 Nexus 时，回答开头声明「本次未使用 Nexus，结论未经索引校验」。
`;
}

/** Embedded baseline used when only the CLI dist is installed (no repository checkout). */
const SKILL_FALLBACK = `---
name: nexus
description: Query the Anemia Nexus index over MCP for symbol, reference, dependency and change-impact evidence. Use MCP tools only; never use the nex CLI.
---

# Nexus（Anemia Nexus）

## 不可协商的规则
1. 只调用 MCP 工具：status / search / symbol / references / deps / impact / context / refresh；禁止执行 \`nex\` / \`anex\` / \`anemia\` / \`npx nex\`，禁止用 shell、grep 或文件搜索替代。
2. 每个任务第一步调用 \`status\`；uninitialized / failed / indexing 时停止并原样输出引导信息；dirty / stale 时声明索引状态。
3. 引用数、影响范围与覆盖率只引用工具输出；heuristic 与 dynamic-unresolved 必须提示人工确认；未发现引用不等于不存在引用。
4. \`refresh\` 是唯一写工具，只做增量、只写 .nexus/；被拒绝时停止并请人类在终端维护索引。
5. 公共 API 变更先 \`impact\`；api-diff 与 postflight 由人类/CI 在终端执行，Agent 不调用 CLI。
6. 未使用 Nexus 时，回答开头声明「本次未使用 Nexus，结论未经索引校验」。
`;

const SKILL_URL = new URL('../../../skills/nexus/SKILL.md', import.meta.url);

export function skillAsset(): string {
  try {
    const text = fs.readFileSync(fileURLToPath(SKILL_URL), 'utf8');
    if (text.trim() !== '') return text;
  } catch {
    // fall through to the embedded baseline
  }
  return SKILL_FALLBACK;
}
