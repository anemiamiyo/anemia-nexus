# 兼容性审计（Compatibility Audit）

> 基线 `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`；审计日期 2026-12-11。
> 证据来源：Agent G（跨包/构建/发布）、Agent A（指纹/版本敏感路径）、Agent B（Vue/TS）、Agent E（CLI 平台）、`docs/02`、`docs/03`、`docs/runtime-api.md`。

## 1. 结论摘要

| 维度 | 结论 | 证据 |
|---|---|---|
| Node.js 最低版本 22.16.0 | **符合**。本机即 22.16.0，构建/测试/CLI/MCP 全部在该版本运行；未发现高于 22.16 的 API 使用 | G：`release-validation.md`；`engines` 四包一致 |
| TypeScript 5.9.3 | **符合**。全仓库 `tsc --noEmit` 退出 0；scip-typescript 固定 0.4.0 | G/A |
| ESM-only | **符合设计**。四包只声明 `types`+`import`；`require()` 返回 `ERR_PACKAGE_PATH_NOT_EXPORTED`（预期） | G 第 13 项 |
| npm workspaces / tsup / Vitest / changesets | 工具链正确，但 changesets `baseBranch` 配置错误（G02） | G |
| Vue 3 / @vue/language-core 3.3.14 | 运行时可用；**投影器/编译器版本未进入构建指纹**（A10），升级不会触发重建 | A |
| Windows 路径/终端 | CLI 主路径可用；git 非 ASCII 路径曾被静默丢弃（D05，已修复）；`__VLS_`/路径基准仍有边界问题 | E/D/A |
| npm pack 发布产物 | **可安装、可启动、MCP 可握手**；但 tarball 缺 LICENSE/NOTICE/README（G03），`anemia-cli` 的 exports/types 指向可执行入口（G01） | G |
| 聚合包 `anemia-nexus` | **不存在**，与 docs/02 §2.1、docs/16 的用户命令不一致（G06） | G |
| 发布状态 | 4 包仍 `private: true`；changesets 未发布；本审计不宣称已完成正式发布 | G/docs/24 |

## 2. 运行时与语言基线

- 本机实际验证版本：**Node v22.16.0、npm 10.9.2、win32 10.0.19045 x64**。审计未在 Node 24 / Linux / macOS 复跑，CI 矩阵未在本次审计中执行——**不得宣称已覆盖多平台**。
- `docs/runtime-api.md` 与实现存在一处文档漂移：声称使用 `util.styleText`，`cli/src/style.ts` 实际故意未使用（G09）。
- ESM 解析、`node:` 内置 external、tsup `target: node20`（仅语法目标）均符合 docs/03。
- 未使用第三方 SQLite 驱动；仅 `node:sqlite`，符合硬约束。

## 3. 跨包契约与发布产物

### 3.1 package.json 与 exports

| 包 | main/types/exports | bin | files | 问题 |
|---|---|---|---|---|
| `anemia-core` | `dist/index.js` + `dist/index.d.ts` | — | dist | tarball 含内部 `dist/worker.*`（设计需要，G14 Info） |
| `anemia-cli` | `dist/main.js` + `dist/main.d.ts`（13 B `export {}`） | nex/anex/anemia 均指 `dist/main.js` | dist | **G01**：exports/types 指向可执行入口；`src/index.ts` 从未构建；外部 `import('anemia-cli')` 会执行 CLI |
| `anemia-mcp` | `dist/index.js` + d.ts | — | dist | 13 exports 齐全 |
| `anemia-adapter-vue` | `dist/index.js`（0 B）+ 13 B d.ts | — | dist | 空占位；AGENTS §5 称“已有产品实现”，文档/实现不一致（F15） |

- 构建可复现：`npm run build` 前后所有 dist 文件 sha256 逐字节一致；`git ls-files packages/*/dist` 为 0（dist 未入库）——**无 stale committed dist**。
- 四包均未包含 `LICENSE`/`NOTICE`/`README`、`repository`/`homepage`/`bugs`/`author`（G03）。若解除 `private` 发布，这是 Apache-2.0 合规与安装体验缺陷。
- `anemia-cli` 单独从 registry 安装会因 `anemia-core@0.1.3` 未发布而 404；四包同装成功。这是 `private` 预览版的发布顺序约束，不是运行期依赖缺失。
- 版本一致性：四包 + 内部依赖 + lock 全部 0.1.3；`nex --version` 输出 `anemia-cli 0.1.3`。但版本号在多处硬编码且有 `'unknow'` typo（G08）。

### 3.2 发布门禁

- `node tools/release/verify.mjs --skip-tests` → **10 pass / 0 fail / 2 skipped**；但第 6/7 项把 `anemia-cli` 排除在 import/exports-types 探针之外（G04），因此 G01 可以在“12 项发布验证通过”的同时存在。
- `npm run gate:dogfood` → 8/8 PASS（entries=288、vue-script 119 typed/0 unresolved）。但该门禁依赖被 gitignore 的 `fixtures/local/anemia-ui`，干净 clone 下不可复现（G11）。
- CI（`.github/workflows/ci.yml`）缺 docs/03 §3.4 承诺的 release smoke（G12）。
- `npx changeset status` → 退出 1：`.changeset/config.json` 的 `baseBranch: "master"` 与仓库 `main` 不一致（G02）。

## 4. Vue / TypeScript 语义兼容

- `@vue/language-core@3.3.14`、`@vue/compiler-sfc@3.5.45`、`vue-tsc@3.3.14`、TypeScript 5.9.3 固定版本可用，未发现版本冲突。
- **A10**：`ANALYZER_VERSION` 五元组不含 `VUE_PROJECTOR_VERSION`/`VUE_COMPILER_SFC_VERSION`，升级投影器不会改变 `buildFingerprint`，旧 `.vue` 投影/坐标会继续被使用。
- **B06**：`.vue` 裸导入只支持相对路径与 `paths`，未实现 `baseUrl`；嵌套 root 下 `paths` 无 `baseUrl` 时以 projectRoot 而非 tsconfig 目录为基准。
- **A15**：`readTsconfig(root, relativePath)` 忽略 `relativePath`，硬编码 `<root>/tsconfig.json`；当前根发现只支持该文件名，未来非标准命名会静默降级。
- **B08**：`__VLS_` 过滤仅按名字，未实现“名字 + generated-only 区间”双判，也无 references 层 E11 守卫。
- 样式、Vue 模板调用、SFC 运行时 Props 的能力边界见 `deferred-issues.md` 与 docs/24 §24.4；未把已声明限制重复计为缺陷。

## 5. 未完成的兼容性验证（必须如实记录）

1. 未在 Node 24 / Linux / macOS 上复跑全量测试与 CLI/MCP 端到端；本机仅 Node 22.16.0。
2. 未执行真实 `npm publish`（4 包仍 private）；只做了 `npm pack` + 隔离安装。
3. 未在干净 clone（无 `fixtures/local/anemia-ui`）运行 dogfood 门禁。
4. 未验证 50k / 300k / 1M 行规模性能。
5. 未验证 `.ts` 配置授权在 CI/非 TTY 的完整交互矩阵（仅审计了实现路径与既有测试）。

## 6. 结论

**兼容性不是本次发布阻断的主因**：Node/TS/ESM/打包/安装/启动的主路径在声明最低版本上通过。阻断项集中在 **发布产物完整性（G01/G03/G04）**、**文档与实现不一致（G06/F15/G09/G10）**、以及 **指纹/路径基准（A10/A15/B06）**。其中 G01/G03 在解除 `private` 正式发布前必须修复。
