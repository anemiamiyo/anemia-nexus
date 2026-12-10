# 发布验证（Release Validation）

> 基线 `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`；修复轮后的最终代码；审计日期 2026-12-11。
> 环境：Windows 10.0.19045 x64 / **Node v22.16.0**（= `engines` 最低版本）/ npm 10.9.2。
> 所有命令真实执行；失败或未执行项如实标注。

## 1. 最终验证矩阵

| # | 验证 | 命令 | 结果 |
|---|---|---|---|
| 1 | 全仓类型检查 | `npm run typecheck` | **exit 0** |
| 2 | 生产源码 lint | `npx eslint packages/*/src` | **exit 0** |
| 3 | 全量测试 | `npm test`（vitest run） | 见 §2（最终摘要） |
| 4 | 生产构建 | `npm run build` | **exit 0**（4 包 ESM + d.ts） |
| 5 | nap pack dry-run | 各包 `npm pack --dry-run --json` | **exit 0**；清单见 §3 |
| 6 | 隔离安装 | 4 个 tgz 安装到仓库外临时目录 | **exit 0**（registry 可用；48 包） |
| 7 | CLI 启动 | `nex/anex/anemia --version` | `anemia-cli 0.1.3` |
| 8 | CLI 端到端 | `init → build → status → api-snapshot → api-diff` | 全部 exit 0（§4） |
| 9 | E01 回归（真实 CLI） | `init` 后直接 `api-snapshot` | **exit 1 / E19，且未写 baseline** |
| 10 | MCP 握手 | `nex doctor --mcp` | pass，protocol `2025-06-18`，tools=8 |
| 11 | MCP stdio | `initialize → tools/list → tools/call status`（G/F 探针） | PASS，stdout 无非协议行 |
| 12 | CLI↔MCP 契约 | references/symbol/search 的 counts/coverage/buildFingerprint | 一致（G 报告） |
| 13 | dogfood 门禁 | `npm run gate:dogfood` | **exit 0**（8/8 PASS，修复轮前 G 实测；本轮未重跑，标注） |
| 14 | 发布脚本 | `node tools/release/verify.mjs --skip-tests` | exit 0（10 pass/0 fail；**第 6/7 项漏 cli，见 G04**） |
| 15 | changeset | `npx changeset status` | **exit 1**（baseBranch=master，G02） |
| 16 | 确定性 | 同源码两次 build 指纹 | **一致**：`bf_kyafgemtrq2bsihacziy` == 自身 |
| 17 | A01 增量回归 | 仅改 `package.json` 后 `update` | **mode=full（不再 skipped）** |
| 18 | A02 独立复核 | H 的 XVAL-A02 场景 | 修复后 `verifyIncrementalEquivalence.pass=true`（缺陷不再复现） |

## 2. 全量测试

- 审计开始时：`npm test` → **26 files / 272 tests passed**，633.26s，exit 0。
- 修复后（最终代码）：`npm test` → **31 files / 303 tests passed**，626.81s，**exit 0**（无失败、无跳过）。完整日志：`docs/release-audit/evidence/final-test.log`。
- 新增 5 个回归文件（`audit-fixes-a/b/c/d/e.test.ts`）共 31 项；缺陷取证测试移出 product glob 至 `docs/release-audit/evidence/tests/`（断言基线缺陷，不属于产品测试，不参与发布门禁）。
- 全量测试期间无临时目录/进程残留；`.nexus/test-tmp` 已清理，`.nexus/tmp` 为空。
- `npm run gate:dogfood`（最终代码）→ **exit 0，8/8 PASS**（entries=288、vue-script 119 typed/0 unresolved、impact=High、盲区 files=161）。

## 3. tarball 清单（修复后）

| 包 | 文件 |
|---|---|
| `anemia-core` | `dist/index.d.ts`, `dist/index.js`, `dist/worker.d.ts`, `dist/worker.js`, `package.json` |
| `anemia-cli` | `dist/main.d.ts`, `dist/main.js`, `package.json` |
| `anemia-mcp` | `dist/index.d.ts`, `dist/index.js`, `package.json` |
| `anemia-adapter-vue` | `dist/index.d.ts`, `dist/index.js`（0 B）, `package.json` |

- **四包仍缺 `LICENSE`/`NOTICE`/`README`、repository/homepage 元数据（ANX-G03）**；解除 `private` 正式发布前必须补。
- `anemia-cli` 的 `exports`/`types` 仍指向可执行入口（`dist/main.d.ts` 13 B），**ANX-G01 未修复**。
- dist 构建可复现：G 在基线与修复前实测构建前后 sha256 逐字节一致；本轮 `npm run build` exit 0，未提交 dist。

## 4. CLI 端到端（修复后真实执行）

```text
$ nex init --yes --no-typecheck        # exit 0
$ nex build --format json              # exit 0, files=8 symbols=22 references=27
$ nex status --format json             # exit 0
$ nex api-snapshot --yes --format json # exit 0
$ nex api-diff --fail-on breaking      # exit 0（自洽基线，无 breaking）
$ nex doctor --mcp                     # pass, protocol=2025-06-18, tools=8
```

E01 回归（init 后未 build）：

```text
$ nex api-snapshot --format json
exit 1
{"code":"E19","message":"refusing to write an empty API baseline","reason":"no root has a readable manifest/surface; nothing was indexed", ...}
# nexus.baseline.json 不存在
```

确定性：

```text
build #1 fingerprint = bf_kyafgemtrq2bsihacziy
build --rebuild #2 fingerprint = bf_kyafgemtrq2bsihacziy   (identical)
```

A01 增量：

```text
# 仅修改 package.json dependencies
$ nex update --format json
exit 0; root mode=full（不再是 skipped/fresh）
```

## 5. 未执行 / 不可宣称的验证

1. **未在 Node 24 / Linux / macOS 运行**；本次只验证 Node 22.16.0 / Windows。CI 矩阵未在本次审计中执行。
2. **未真实 `npm publish`**（4 包 private）；只做 `npm pack` + 隔离安装。
3. **未在干净 clone 运行 `gate:dogfood`**（依赖 gitignored `fixtures/local/anemia-ui`，G11）；本条使用 G 在本地工作区的结果。
4. **未做 50k/300k/1M 行性能实测**；`docs/24` 已声明只测到 10k。
5. **未做真实掉电/只读磁盘/权限拒绝的系统性故障注入**；只做进程级 SIGKILL。
6. **未执行 `npm audit` / 依赖许可证扫描**。
7. 未对 MCP 做 fuzz，只做定向恶意输入。

## 6. 发布判定相关结论

- 构建、打包、隔离安装、CLI 启动、MCP stdio、CLI↔MCP 契约在声明最低版本上**真实通过**。
- 但发布产物存在 **G01（cli exports/types 错误）** 与 **G03（缺 LICENSE/README 等）**；这两项在解除 `private` 正式发布前必须修复。
- 由于仍存在未解决 P1（A03/A04/D03/F02），**本次发布判定为 BLOCKED**，与构建是否成功无关。详见 `audit-report.md`。
