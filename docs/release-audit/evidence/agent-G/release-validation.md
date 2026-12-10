# Agent G — 发布验证证据（0.1.3 / commit 9ae1f7a）

> 本目录为 Agent G（跨包契约 / 构建 / 打包 / 真实发布验证）的原始证据。
> 机器：win32 10.0.19045 x64；Node **22.16.0**（= 声明最低版本）；npm **10.9.2**；基线 `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`。
> 生产源码 / 既有测试 / 既有配置 **零修改**；仅新建本目录。所有临时安装均在 `os.tmpdir()`（`C:\Users\Anemia\AppData\Local\Temp\anx-g`）内，仓库外。

## 文件

| 文件 | 内容 |
|---|---|
| `validation-run.log` | 完整可复跑验证日志（命令 + 输出 + 每条退出码，408 行） |
| `release-verify-0.1.3.md` | 用仓库自带 `node tools/release/verify.mjs --skip-tests` 生成的 12 项发布验证记录（本次为 0.1.3，非文档里的 0.0.0） |
| `build.log` | `npm run build` 原始输出（4 包，exit 0） |
| `dist-hashes.txt` | 构建前后逐文件 sha256（前后逐字节一致） |

## 逐项结果（对应任务书 3.4 / 本次审计强制项）

| # | 检查 | 命令 / 方法 | 结果 |
|---|---|---|---|
| 1 | workspace build | `npm run build` | **exit 0**；4 包 ESM + d.ts；仅常规 tsup 输出，无 TS 警告；`git status --porcelain` 无新增（`dist/` 被 gitignore，无 tracked dist） |
| 2 | typecheck | `npm run typecheck` | **exit 0** |
| 3 | pack dry-run | 各包 `npm pack --dry-run --json` | **exit 0**；清单见下 |
| 4 | pack | 各包 `npm pack --pack-destination <tmp>` | **exit 0**；4 个 tgz |
| 5 | 隔离安装 + 冒烟 | 空目录 `npm install <4 tgz>`（registry 可用） | **exit 0**，48 包；`import('anemia-core')` 124 exports；`anemia-adapter-vue` 0 exports 可导入；`nex/anex/anemia --version` 均 `anemia-cli 0.1.3` |
| 6 | bin | shebang / `.bin` | `#!/usr/bin/env node`；`nex`/`anex`/`anemia` 三个 shim 均生成并指向同一 `dist/main.js` |
| 7 | dogfood | `npm run gate:dogfood` | **exit 0**，8/8 PASS（entries=288、vue-script typed=119/unresolved=0、impact=High、盲区 files=161） |
| 8 | 版本与 d.ts | `--version` / 导出对比 | `0.1.3`；core 125/125、mcp 13/13 导出齐全；**cli 4/0（缺失）**，见 ANX-G01 |
| 9 | 真实 CLI 流程 | scratch：`init --yes` → `build` → `status` | 全部 exit 0；`status.state=ready`、`staleness=fresh`、root 指纹 `bf_gzp2xmlgsiliinvmf6yw` |
| 10 | 多 root 发布产物 | 隔离项目 2 root `nex build` | exit 0；`mode=process-parallel`，`dist/worker.js` 在 tarball 内可被子进程解析（验证 core 内部 worker 入口随包发布可用） |
| 11 | MCP stdio（经 CLI 与经 `anemia-mcp` 包） | 自写 JSON-RPC 探针 `initialize → tools/list → tools/call status` | 均 **PASS**；protocol `2025-06-18`；`serverInfo={anemia-mcp,0.1.3}`；`tools=8`（status/search/symbol/references/deps/impact/context/refresh）；stdout 无协议外内容 |
| 12 | CLI↔MCP 查询契约 | 同一 scratch 的 references/symbol/search | counts/coverage/buildFingerprint 完全一致 |
| 13 | ESM-only 事实 | `require('anemia-core')` | `ERR_PACKAGE_PATH_NOT_EXPORTED`（与 3.3 ESM-only 设计一致，非缺陷） |
| 14 | release 脚本 | `node tools/release/verify.mjs --skip-tests` | 10 pass / 0 fail（2 项按开关跳过）；但第 6/7 项未覆盖 anemia-cli，见 ANX-G04 |
| 15 | changeset | `npx changeset status` | **exit 1**（`baseBranch: master` 不存在），见 ANX-G02 |

## tarball 清单（`npm pack --dry-run --json`）

- `anemia-core@0.1.3`：`dist/index.d.ts` 103,793 B；`dist/index.js` 789,028 B；`dist/worker.d.ts` 13 B；`dist/worker.js` 362,970 B；`package.json` 870 B（5 files，unpacked 1,256,674 B）
- `anemia-cli@0.1.3`：`dist/main.d.ts` 13 B；`dist/main.js` 146,820 B；`package.json` 770 B（3 files）
- `anemia-mcp@0.1.3`：`dist/index.d.ts` 4,576 B；`dist/index.js` 48,308 B；`package.json` 652 B（3 files）
- `anemia-adapter-vue@0.1.3`：`dist/index.d.ts` 13 B；`dist/index.js` **0 B**；`package.json` 618 B（3 files）

**四包均未包含 `LICENSE` / `NOTICE` / `README`**（见 ANX-G03），也未包含 `src/`、`test/`、`.nexus/`、source map（符合 3.4 #8 的排除要求）。

## dist 与 git 状态说明（dist-git-status）

- `git ls-files 'packages/*/dist/*'` = 0：**dist 未被版本控制**（`.gitignore` 第 7 行 `dist/`），不存在“committed dist 漂移”。
- 构建前（12-10 23:20 产物）与 `npm run build` 后（两次构建）所有 dist 文件 sha256 **逐字节一致**（`dist-hashes.txt`），说明 dist 与基线源码同源且构建可复现，无 stale dist。
- 构建后 `git status --porcelain` 仅出现其他 Agent 的审计文件与 `docs/release-audit/`；`git diff --stat` 为空；未执行 commit/reset。
- `packages/cli/dist/main.d.ts`、`packages/core/dist/worker.d.ts`、`packages/adapter-vue/dist/index.d.ts` 均为 13 B 的 `export {  }`；adapter-vue 的 `index.js` 为 0 B（ANX-F15 已记录占位包问题，本文不重复立案）。

## 未复现 / 已知限制

- 本机 registry 可用，因此第 5 项用真实 `npm install <tarballs>`；未使用 `file:` 回退。
- 只单独安装 `anemia-cli` 会失败：`anemia-core@0.1.3` 尚未发布（404）。这是 `private` 预览版的发布顺序约束，不是安装期依赖缺失（四包同装成功；core 单独装成功）。
- 未执行 `npm test` 全量（其他 Agent 并行测试、且非本 Agent 强制项）；用 `--skip-tests` 跑发布脚本并在日志中如实标注 skipped。
- 未在 Node 24 上复跑（CI 矩阵负责）；本机验证为声明最低版 22.16.0。
