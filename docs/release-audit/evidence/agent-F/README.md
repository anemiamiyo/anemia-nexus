# Agent F 取证脚本（MCP 信任边界）

`mcpProbe.mjs` 是仓库外 stdio 原始 JSON-RPC 探针（无第三方依赖），用于复现 `docs/release-audit/findings/agent-F.md` 的 P1/P2 条目。

## 用法

```bash
node mcpProbe.mjs <projectRoot> <scenario.json> [--watch|--read-only]
# 结果 JSON：环境变量 PROBE_OUT 指定；stdout 同时打印每条 REQ/RES（超长响应截断 12000 字符）
```

- 探针以 `node D:/anemia-nexus/packages/cli/dist/main.js mcp --project <projectRoot>` 拉起被测服务（基线 `dist`；未运行 `npm run build`）。
- `scenario.json` 的 `steps` 支持：`request`、`notification`、`raw`、`sleep`、`appendFile`、`exec`、`hashFile`、`readDirStat`、`closeStdin`、`signal`、`waitExit`。
- 所有临时项目位于 `D:/tmp/auditF-*`（仓库外），不触碰真实项目。

## 关键复现

| 发现 | 步骤概要 |
|---|---|
| ANX-F01 静默截断 | 260 个符号的项目 → `search({"term":"matchSymbol","format":"json"})`；断言 `items=200, counts.total=200, truncated=false, nextCursor=null`，而 `status.roots[0].symbols=260` |
| ANX-F02 内容注入 | `status({"root":"\u001b[31mX\u001b[0m"})`、`status({"root":"fake\ncounts total=999"})`、`symbol({"identifier":"nope\ncounts total=0"})`，以及 `context({"target":"src/payload.ts","contextLines":4})`（源文件注释含 ESC） |
| ANX-F04 watch 不退出 | `--watch` 模式 initialize 后 `closeStdin` + `waitExit`：8000ms 仍存活；plain/`--read-only` 约 20ms 退出 |
| ANX-F05 noop 仍写 | fresh 索引上 `hashFile .nexus/workspace.json` → `refresh` → `hashFile`：哈希变化，响应 `noop:true` + note "refresh wrote nothing" |
| ANX-F06 只读仍写 | 删除 `index.db-shm/-wal` → `--read-only` 运行 `search` → 两文件重现 |
| ANX-F07 heuristic 隐藏 | F05 夹具：`references({"identifier":"Formatter.save"})` 与加 `includeHeuristic:true` 对比 `counts`/`items` |

注：探针内的 CLI 入口路径按本仓库基线写死为 `D:/anemia-nexus/packages/cli/dist/main.js`；`exec` 步骤在 ANX-F01 的 210 文件场景中调用仓库外脚本 `D:/tmp/modify210.mjs`。
