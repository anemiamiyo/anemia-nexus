# 发布验证记录 anemia-cli 0.1.3

> 生成时间：2026-12-10T17:36:35.028Z
> 宿主：win32 10.0.19045；Node 22.16.0；npm 10.9.2
> 方式：`node tools/release/verify.mjs`；`npm pack` 产物安装到系统临时目录，不使用仓库 `node_modules`，不修改任何全局配置。
> 结论：**通过**（pass=10，fail=0）。

| # | 检查项 | 命令 | 退出码 | 耗时 | 结果 | 说明 |
|---|---|---|---|---|---|---|
| 1 | workspace build | `npm run build` | 0 | 16857ms | pass | core + mcp + cli + adapter-vue ESM/d.ts |
| 2 | unit tests | `npm test (skipped)` | null | 0ms | skipped | --skip-tests was passed; this record is not a release approval |
| 3 | fixture integration tests | `skipped` | null | 0ms | skipped | --skip-tests |
| 4 | typecheck | `npm run typecheck` | 0 | 3978ms | pass | tsc --noEmit over all packages |
| 5 | public API check | `api-snapshot --yes && api-diff --fail-on breaking` | 0 | 5361ms | pass | first-release self-baseline: no previous published version, so this is not a cross-version comparison |
| 6 | package exports resolve | `import(resolve) each subpackage` | 0 | 997ms | pass | anemia-core / anemia-mcp / anemia-adapter-vue import; anemia-cli resolved through its bin |
| 7 | package.json export conditions | `types + import conditions per package` | 0 | 87ms | pass | ESM-only by design; no CJS condition is declared, so the CJS check is not-applicable |
| 8 | tarball file list | `npm pack -w <pkg> --dry-run --json` | 0 | 0ms | pass | [{"pkg":"anemia-core","files":["dist/index.d.ts","dist/index.js","dist/worker.d.ts","dist/worker.js","package.json"]},{"pkg":"anemia-mcp","files":["dist/index.d.ts","dist/index.js","package.json"]},{"pkg":"anemia-cli","files":["dist/main.d.ts","dist/main.js","package.json"]},{"pkg":"anemia-adapter-vue","files":["dist/index.d.ts","dist/index.js","package.json"]}] |
| 9 | README commands executable | `nex --help/status/print.../doctor --schema` | 0 | 6ms | pass | [{"command":"nex --help","exitCode":0},{"command":"nex status --format json","exitCode":0},{"command":"nex print mcp-config --client dsh","exitCode":0},{"command":"nex print agents","exitCode":0},{"command":"nex print skill","exitCode":0},{"command":"nex doctor --schema","exitCode":0}] |
| 10 | minimum Node version | `node -e "process.versions.node"` | 0 | 68ms | pass | 22.16.0 |
| 11 | installed CLI starts | `npx nex --version / npx anex --version` | 0 | 3126ms | pass | anemia-cli 0.1.3 |
| 12 | MCP server handshake | `nex doctor --mcp` | 0 | 1751ms | pass | protocol=2025-06-18 tools=8 durationMs=915 |

## 说明

- 第 5 项为 **first-release self-baseline**：仓库没有上一发布版，按 D5 以当前基线自洽检查代替跨版本比较，不冒充跨版本结论。
- 第 7 项为 ESM-only 设计：包只声明 `types` 与 `import` 条件，不声明 CJS 条件；这是 3.3 的产物约束，不是遗漏。
- 第 8 项只验证 tarball 清单；具体清单见脚本 `npm pack --dry-run --json` 输出。
- 第 10 项在本机 Node 22.16.0 下执行；Node 24 的 CI 矩阵由 `act` 单独记录。
- 失败项不得通过调整清单放行（3.4）。

## 环境

- Node：22.16.0
- npm：10.9.2
- 平台：win32 10.0.19045 (x64)
