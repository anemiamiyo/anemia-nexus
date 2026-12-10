# Agent G — 跨包契约 / 构建 / 打包 / 真实发布验证审计（ANX-G）

- 审计基线：`9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（main，clean tree；本次仅新建 `docs/release-audit/` 证据与测试，未改生产代码/既有配置）
- 环境：win32 10.0.19045 x64；Node **22.16.0**（= `engines` 最低版）；npm **10.9.2**；TS **5.9.3**
- 审计范围：根 `package.json` / `package-lock.json` / `tsconfig.base.json` / `tsconfig.typecheck.json` / `vitest.config.ts` / `eslint.config.js` / `.npmrc` / `.nvmrc` / `.changeset/config.json` / `.github/workflows/ci.yml`；`packages/{core,cli,mcp,adapter-vue}` 的 `package.json`、`tsconfig.json`、`tsup.config.ts`、入口与 `dist`；`tools/release/verify.mjs`、`tools/dogfood/verify.mjs`。文档：charter、docs/02、03、05、15、16、19、24、docs/release/0.0.0.md、README、CHANGELOG、`.dsh/AGENTS.md`、`docs/runtime-api.md`。
- 方法：逐文件静态核对 + **实际执行**（本 Agent 独占 `npm run build` / `npm pack` / 仓库外隔离安装）；证据见 `docs/release-audit/evidence/agent-G/`（`release-validation.md`、`validation-run.log`、`release-verify-0.1.3.md`、`build.log`、`dist-hashes.txt`）。
- 与其它 Agent 的边界：`packages/*/src` 内部逻辑缺陷归 A/B/C/D/E/F；本文只报跨包契约、构建/打包/发布链路。adapter-vue 空占位已被 **ANX-F15** 立案，本文只补充打包证据、不重复立案。

## 统计

| 级别 | 数量 | 编号 |
|---|---|---|
| P0 | 0 | — |
| P1 | 0 | — |
| P2 | 6 | ANX-G01–G06 |
| P3 | 7 | ANX-G07–G13 |
| Info | 2 | ANX-G14–G15 |

> P0/P1 为 0：在 22.16.0 下四包可构建、可打包、可隔离安装、CLI/MCP 可真实握手；核心链路未发现发布级阻断。P2 中有 3 条（G01/G02/G03）是“一旦解除 `private` 即会阻断发布/合规”的问题，建议按发布阻断项排期。

## 覆盖与“已验证无缺陷”的负面结论

| 检查项 | 结论 | 证据 |
|---|---|---|
| 循环依赖 | **无**：`core` 不依赖任何 `anemia-*`；`mcp → core`；`cli → core + mcp`；`adapter-vue → 无`（有向无环） | `grep` 全量 import + 各 `package.json` dependencies |
| 跨包内部路径 import | **无**：`src` 内只 import 包名（`anemia-core`/`anemia-mcp`）；仅 `packages/{cli,mcp}/test` 以相对路径引用 `../../core/test/helpers.js`（测试期、不随包发布） | `grep -rn "anemia-" packages/*/src`；`grep -rn "../core" packages` |
| 包导出/条件 | core/mcp/adapter-vue 的 `exports.types + import` 与 `main`/`types` 一致且可解析；`anemia-cli` 例外 → G01 | 隔离安装后 `import()` + consumer `tsc` |
| d.ts 完整性 | core `src/index.ts` 125 个导出 → `dist/index.d.ts` 125/125；mcp 13/13；adapter-vue 0/0（占位）；**cli 4/0** → G01 | 导出对比脚本（见 validation-run.log 第 8 项） |
| ESM 运行时解析 | 四包均为 `type: module` + ESM-only；`node --input-type=module` 实导入全部成功；`require('anemia-core')` 按设计报 `ERR_PACKAGE_PATH_NOT_EXPORTED` | validation-run.log |
| `node:` externals / 无第三方 SQLite | core `dist` 保留 `import { DatabaseSync } from 'node:sqlite'`；全仓库无 `better-sqlite3` 等 | `grep` dist + src |
| 安装期运行时依赖 | 四包 `dist` 的 bare import 全部出现在各自 `dependencies`，无 devDependency 泄漏；隔离目录 `npm install <4 tgz>` 后无 UNMET/peer 缺失 | `check-deps` 脚本 + `npm ls --all` |
| Node 最低版本 | `engines` 四包 + 根一致 `>=22.16.0`；在本机 22.16.0 完成 build/install/CLI/MCP/多 root 子进程；`eslint-plugin-n` 以 22.16.0 为基准对 `src/**/*.ts` 通过（唯一失败是其他 Agent 新增的 `audit-agentD.test.ts` 未使用 import，非基线） | validation-run.log；`npx eslint .` |
| TypeScript 5.9.3 | 根/核心依赖、lockfile 均 `5.9.3`；`npm run typecheck` exit 0；隔离 consumer 用 5.9.3 解析 core/mcp 类型成功 | validation-run.log |
| 版本一致性 | 根 + 4 包 + 内部依赖（`anemia-core/mcp: 0.1.3`）+ lockfile 全部 `0.1.3`；`nex/anex/anemia --version` = `anemia-cli 0.1.3` | validation-run.log |
| dist 与源码一致性 | 构建前产物与两次 `npm run build` 后产物 sha256 逐字节一致；`git ls-files packages/*/dist` = 0（dist 未入库，无 committed drift） | `dist-hashes.txt`、`build.log`、`git status` |
| optional / dev vs prod | 无 `optionalDependencies`；无“optional 被强制要求”；vitest/tsup 仅根 devDeps，运行产物未引用 | 各 package.json |
| CLI↔MCP 契约 | 同一 scratch 上 `references/symbol/search` 的 counts/coverage/buildFingerprint 完全一致；MCP 8 工具与 CLI 命令语义同源 core | validation-run.log 第 12 项 |

---

## P2

### ANX-G01 `anemia-cli` 的 `exports`/`types` 指向可执行入口：d.ts 为空、import 包会执行 CLI
- Severity: P2
- Module / File: `packages/cli/package.json:11-22`（`exports`/`main`/`types`/`sideEffects`）、`packages/cli/src/main.ts:11-13`（顶层 `run(process.argv)`）、`packages/cli/src/index.ts:1-2`（声明了 `run/buildProgram/PACKAGE_*`，但未被构建）、`packages/cli/tsup.config.ts:8`（唯一 entry `src/main.ts`）
- 问题描述: `anemia-cli` 同时声明 `bin`（3 个别名）与库入口 `exports["."] = {types: ./dist/main.d.ts, import: ./dist/main.js}`；但构建入口只有脚本 `src/main.ts`，`dist/main.d.ts` 只有 13 B（`export {  }`），`dist/main.js` 在模块求值时执行 `run(process.argv)`。包把“可执行入口”当成“库入口”发布。
- 触发条件: 外部 ESM/TS 代码 `import { run } from 'anemia-cli'`，或 `import 'anemia-cli'`。
- 实际行为:
  - TS 消费方：`consumer.ts(2,10): error TS2305: Module '"anemia-cli"' has no exported member 'run'`（`buildProgram` 同样），`tsc` exit 2；
  - 运行时：`import 'anemia-cli'` 会以宿主进程的 `argv` 执行 CLI（实测 `node consumer-run.mjs --version` 打印 `anemia-cli 0.1.3 / node 22.16.0`，然后才 `AFTER_IMPORT`），并 `process.exitCode = exitCode`、`removeAllListeners('warning')`。
- 预期行为: 若声明 `exports`/`types`，应暴露 `src/index.ts` 的库 API（`run`/`buildProgram`/版本常量）且无顶层副作用；纯 CLI 包则不应声明库入口，只保留 `bin`。
- 影响: 可发布包的公开 API 契约是错的：类型解析失败、导入不可预测地执行 CLI 并污染宿主进程状态。发布验证脚本因不 import cli 而漏检（G04）。
- 复现/证据: `docs/release-audit/evidence/agent-G/validation-run.log`「external consumer typecheck」段（exit 2）、「import('anemia-cli') side effect」段（打印版本）、`cat packages/cli/dist/main.d.ts` → `export {  }`；导出对比：src 4 / dist 0。
- 根因: tsup 只以 `src/main.ts` 为 entry 且 `dts: true`，`src/index.ts` 未进入构建；`package.json` 把 `main.js` 同时当 bin 与库入口。
- 修复建议: 增加第二个构建入口 `index: 'src/index.ts'`（dts 输出 `dist/index.d.ts`），`exports["."]`/`main`/`types` 改指 `dist/index.*`，`bin` 继续指 `dist/main.js`；或删除 cli 的 `exports`/`types`/`sideEffects`，明确其为 bin-only 包。补“导入无副作用 + 具名导出可解析”的发布回归。
- 状态: Open
- 复核: P2，但解除 `private` 前必须复核；复核方式：隔离目录 `npm i anemia-cli.tgz` 后跑上述 consumer tsc 与 import 探针。

### ANX-G02 `.changeset/config.json` 的 `baseBranch` 为 `master`，仓库实际分支 `main`，changesets 命令失败
- Severity: P2
- Module / File: `.changeset/config.json:7`；分支 `main`（`git branch --show-current`）；根 `package.json:28`（`release: npm run build && changeset publish`）
- 问题描述: changesets 配置指向不存在的 `master`。仓库从基线起只有 `main`，无本地/远程 `master`。
- 触发条件: `npx changeset status`、任何依赖 `baseBranch` 的 `changeset version/status` 流程；或按 docs/03 §3.3 “版本与发布用 changesets”执行发布。
- 实际行为: `npx changeset status` **exit 1**：`Failed to find where HEAD diverged from "master". Does "master" exist and it's synced with remote?`（validation-run.log）。
- 预期行为: `baseBranch` 与仓库集成分支一致（`main`），`changeset status/version` 可正常计算变更包。
- 影响: 发布版本编排链路不可用；release 记录/CHANGELOG 生成无法按既定工具执行。当前包都是 `private`，尚未造成线上影响，但属于发版前置阻断。
- 复现/证据: `npx changeset status`（exit 1，见 validation-run.log「changeset release config」）；`.changeset/config.json:7`；`git branch --show-current` → `main`。
- 根因: 仓库默认分支改名后未同步 changesets 配置（`baseBranch` 仍为脚手架默认值）。
- 修复建议: 改 `"baseBranch": "main"`；同时在 CI 增加 `changeset status` 步骤；另见 G15：`access: "public"` + 全 `private: true` 时 `changeset publish` 不会发布任何包，需与发布策略一起确认。
- 状态: Open
- 复核: 修改后 `npx changeset status` 必须 exit 0；由 Lead 复核。

### ANX-G03 四个 tarball 均缺 `LICENSE` / `NOTICE` / `README`，但 package.json 声明 Apache-2.0
- Severity: P2
- Module / File: `packages/core/package.json:7,19-21`、`packages/cli/package.json:7,19-21`、`packages/mcp/package.json:7,19-21`、`packages/adapter-vue/package.json:7,19-21`（均 `license: Apache-2.0` + `files: ["dist"]`）；仓库根有 `LICENSE`、`NOTICE`，但四个包目录内没有
- 问题描述: `npm pack` 只打包各包目录内 `files`/自动包含文件；由于包目录没有 README/LICENSE/NOTICE，四个 tgz 只含 `package.json + dist/*`（3–5 个文件）。`license` 字段声明 Apache-2.0，但分发物不含许可证正文/NOTICE（Apache-2.0 §4 要求随分发提供副本），npm 页面也没有 README。另四包均缺 `repository`/`homepage`/`bugs`/`author`。
- 触发条件: `npm pack` / `npm publish` 任一包。
- 实际行为: tarball 清单（`npm pack --dry-run --json` 与 `tar -tzf` 双重确认）无 `LICENSE`/`NOTICE`/`README`；见 release-validation.md「tarball 清单」。
- 预期行为: 每个可发布包内至少包含 `LICENSE`（Apache-2.0 正文）、`NOTICE`、`README.md`；元数据补 `repository`/`homepage`/`bugs`。
- 影响: 许可合规风险（Apache-2.0 再分发要求）；npm 包页面信息缺失；`docs/03 §3.4 #8` 的“清单正确”只在“不泄漏内部文件”维度成立，未覆盖“必须包含许可证”。
- 复现/证据: `for p in core cli mcp adapter-vue; do (cd packages/$p && npm pack --dry-run --json); done`；`tar -tzf <tgz>`（validation-run.log「packed tarball file lists」）。
- 根因: `files: ["dist"]` 且包目录未放置 README/LICENSE/NOTICE；npm 不会从 monorepo 根复制。
- 修复建议: 在 `packages/*/` 放置（或在 build/prepack 中复制）`README.md`、`LICENSE`、`NOTICE`；添加 `repository`/`homepage`/`bugs`/`author` 字段；在 `tools/release/verify.mjs` 第 8 项增加“必须包含 LICENSE/NOTICE”的断言。
- 状态: Open
- 复核: P2，解除 `private` 前必须复核；重跑 pack 清单检查四个 tgz 均含三件套。

### ANX-G04 发布验证脚本把 `anemia-cli` 排除在 import / exports 条件检查之外，导致 G01 不会被门禁发现
- Severity: P2
- Module / File: `tools/release/verify.mjs:184`（`const packages = ['anemia-core','anemia-mcp','anemia-adapter-vue']`，第 6 项 import 探针）、`:205`（detail 明说 “anemia-cli resolved through its bin”）、`:403`（第 7 项 conditions 探针同样只有 3 包）；对照 `docs/03-tech-stack-and-build.md:84-85`（3.4 #6/#7 要求“每个子包的 exports 逐条 import 实测可解析”“types 条件逐项验证”）
- 问题描述: 文档要求逐包验证 exports/types，脚本却把 cli 降级为“bin 能解析”，且 conditions 脚本完全不含 cli。于是 `dist/main.d.ts` 为空、`exports` 指向可执行入口这两点都不会让发布门禁失败。
- 触发条件: 运行 `node tools/release/verify.mjs`（或按 3.4 做发布判定）。
- 实际行为: 本次实跑 `--skip-tests` 得 10 pass / 0 fail（第 6/7 项均 pass），而同一产物在隔离 consumer 中 `import { run } from 'anemia-cli'` TS2305、import 触发 CLI 执行（G01）。
- 预期行为: 第 6 项对四个包逐一 `import()` 并断言具名导出/无副作用；第 7 项对四个包断言 `exports["."].types` 文件存在且非空、`import` 条件可解析、无 CJS 条件。
- 影响: 发布验证给出“通过”的假阴性；冻结的 12 项发布门禁失去对 cli 包契约的约束。
- 复现/证据: `node tools/release/verify.mjs --skip-tests --output <tmp>` exit 0，报告见 `docs/release-audit/evidence/agent-G/release-verify-0.1.3.md`；对照 G01 的 consumer tsc exit 2。
- 根因: 脚本早期假设“cli 只能通过 bin 使用”，与 package.json 后来声明的库入口不一致；文档与脚本未同步。
- 修复建议: 将 cli 纳入两个探针（按修复后的库入口断言具名导出；或在 cli 改为 bin-only 后从 package.json 删除 exports/types 并让脚本显式断言“无库入口”）；补“types 文件非空”检查（`statSync(types).size > 0`）。
- 状态: Open
- 复核: P2，发布前以修复后的 `verify.mjs` 实跑 12 项全通过为复核标准。

### ANX-G05 同一索引的 `status.buildFingerprint`：CLI 恒为 `null`，MCP 输出 root 指纹
- Severity: P2
- Module / File: `packages/cli/src/cli.ts:707`（`counts/coverage/.../buildFingerprint: null` 硬编码）、`packages/mcp/src/runtime.ts:211-212`（MCP 从 activeRoot 取指纹并截 12 位）、`docs/15-output-contract.md:48`（完整性字段必须含 `buildFingerprint`）
- 问题描述: 同为 `status` 契约，CLI 通道把 `buildFingerprint` 写成 `null`，MCP 通道从 active root 派生真实指纹；文档 15.2 把 `buildFingerprint` 列为强制完整性字段。两个通道对同一项目、同一索引给出不同的契约值。
- 触发条件: 已建索引（`state=ready`、`staleness=fresh`）后执行 `nex status --format json` 与 MCP `status` 工具。
- 实际行为:
  - CLI：`topBuildFingerprint: null`，但 `roots[0].buildFingerprint: "bf_gzp2xmlgsiliinvmf6yw"`；
  - MCP：`buildFingerprint bf_gzp2xmlgs`（首行 compact 与 structuredContent 均给出）。
- 预期行为: 两通道同源同字段；单 root/activeRoot 明确时应给出该 root 指纹（摘要按 15.5 用 12 位），多 root 不应输出误导性的 `null` 而不带说明。
- 影响: 按 15.2 做完整性校验的下游（CI、Agent）会把 CLI status 判为缺字段；CLI 与 MCP 的“数据新鲜度/可复现指纹”证据不一致。
- 复现/证据: validation-run.log「scratch project: nex status」段与「MCP stdio … status」段；代码 `cli.ts:707` vs `runtime.ts:211-212`。
- 根因: CLI status 动作手工拼装 envelope 时对 `buildFingerprint` 直接填 `null`（其余命令如 build 会填 root 指纹），MCP 的 `runtimeStatusView` 另行派生；缺少共享的 status envelope 构造器。
- 修复建议: 从 `report.activeRoot ?? report.roots[0]` 派生指纹（与 MCP 相同口径），或把状态 envelope 抽到 core 的单一构造函数供 CLI/MCP 共用；补 CLI↔MCP status 字段一致性 golden。
- 状态: Open
- 复核: P2；修复后同一夹具上 CLI 与 MCP status 的 buildFingerprint 必须一致（或按文档显式声明例外）。

### ANX-G06 技术基线里的主包 `anemia-nexus` 不存在；docs/16 仍指示运行 `npx anemia-nexus`
- Severity: P2
- Module / File: `docs/02-technical-baseline.md:28`（“主包（聚合）`anemia-nexus` 对外发布入口包，暴露 CLI 与库 API”）、`:29`（4 个子包“按职责拆分发布”）；`docs/16-nfr-and-errors.md:132,147`（人读错误示例 `npx anemia-nexus init --yes && npx anemia-nexus build`）；仓库实际只有 `packages/{core,cli,mcp,adapter-vue}`，根包名 `anemia-nexus-workspace` 且 `private`
- 问题描述: 规范定义了一个聚合主包作为对外入口，但仓库没有该 workspace，也没有任何文档记录“首版不提供聚合包”的裁定；`docs/24` 只记录“4 个包仍 private”。docs/16 的错误文案示例仍把 `npx anemia-nexus` 当作可执行命令。
- 触发条件: 读者按 docs/02/docs/16 安装/执行 `npx anemia-nexus`；或发布时按“主包+子包”结构预期发布。
- 实际行为: `npm view anemia-nexus` 无此包（当前 registry 无该名，且仓库无此 workspace）；`packages/` 仅 4 个目录；`npm pack` 只有 4 个 tgz。
- 预期行为: 要么提供 `anemia-nexus` 聚合包（依赖 cli/mcp 并 re-export core 库 API），要么在 docs/02 与 docs/16 改为当前 4 包子包结构并在 docs/24 记录裁定。
- 影响: 对外“安装入口”与错误文案承诺了不存在的包；发布清单与规范不一致，属于契约性误导。若 0.1.3 计划作为首个公开版本，此项按发布范围实为阻断项（建议 Lead 重新定级）。
- 复现/证据: `ls packages`（4 包）；`node -p "require('./package.json').name"` → `anemia-nexus-workspace`；`.dsh/AGENTS.md:93` 目录约定也无聚合包；docs/24:11/79 只列 4 包。
- 根因: 规范 v1.24 的聚合包设计未落地，且未按 20.6 记录架构裁定；文档正文未同步实现边界。
- 修复建议: 新增 `packages/nexus`（`anemia-nexus`，`bin` 转发 cli，`exports` re-export core 库 API）或在 docs/02 §2.1、docs/16 §16.4、docs/24 明确“0.1.x 不提供聚合包，安装用贫血子包/`nex` 命令”，并将 docs/16 示例改为可执行形式。
- 状态: Open
- 复核: P2；由 Lead 决定“补包”还是“改文档”，两者任选其一后复核文档/清单一致。

---

## P3

### ANX-G07 `main.ts` 的 ExperimentalWarning 过滤器在 tsup 产物中被静态 import 抢先，CLI/MCP 每次启动仍向 stderr 打印 SQLite 警告
- Severity: P3
- Module / File: `packages/cli/src/main.ts:5-9`（注释声明“必须在 anemia-core 导入 node:sqlite 之前安装过滤器”）、`packages/cli/tsup.config.ts:8,15,29`（单 entry、`splitting:false`、`anemia-core` external）、构建产物 `packages/cli/dist/main.js:4`（静态 `from 'anemia-core'`）vs `:3490-3496`（过滤器与动态 import 在文件末尾）
- 问题描述: 源码用“先装 warning 过滤器、再动态 import('./cli.js')”的顺序规避 `node:sqlite` 的 ExperimentalWarning；但 `splitting:false` 使 tsup 把 cli 依赖的 external import 提升为文件顶部静态 import，ESM 语义下所有依赖先于模块体求值，过滤器执行时警告已发出。该抑制在发布产物中实际失效。
- 触发条件: 任意 `nex <command>`（含 `--version`、`doctor --mcp`、MCP stdio 启动）。
- 实际行为: 每次调用 stderr 出现 `(node:xxxxx) ExperimentalWarning: SQLite is an experimental feature and might change at any time`（validation-run.log 全篇可见）；stdout 保持纯净（MCP 协议不受影响）。另 `process.removeAllListeners('warning')` 会移除宿主进程已注册的 warning 监听器（在 G01 的 import 场景下尤其明显）。
- 预期行为: 源码注释声明的意图成立——CLI 自身调用不输出该实验警告；库消费者不受影响。
- 影响: CI/Agent stderr 噪声；错误排查时出现与本次命令无关的警告；源码注释与产物行为不一致。
- 复现/证据: `grep -n "removeAllListeners\|\"warning\"" packages/cli/dist/main.js` → 3490；`sed -n '1,5p' packages/cli/dist/main.js` → 第 4 行静态 import；`node node_modules/anemia-cli/dist/main.js --version 2>&1`。
- 根因: 单 chunk 构建把外部依赖的静态 import 提到模块顶部；ESM 的依赖求值先于 any 语句，banner/顺序技巧无法解决。
- 修复建议: 将 CLI 拆成 bootstrap chunk（`splitting: true` 或独立 entry），bootstrap 只安装过滤器后 `await import('./cli.js')`，核心 chunk 才静态 import anemia-core；或改用 `process.on('warning')` 前不移除他人监听器、仅过滤 SQLite 文本。
- 状态: Open
- 复核: 修复后 `node dist/main.js --version 2>err.log` 的 err.log 为空，且 MCP stdout 仍纯净。

### ANX-G08 版本号在多处硬编码/有拼写错误，发布时需要人工同步多点
- Severity: P3
- Module / File: `packages/cli/src/version.ts:22`（`version: 'unknow'` 拼写错误，应为 `unknown`）；`packages/cli/src/cli.ts:337`（帮助文本 `(0.1.3 preview)`）、`:1723`（`0.1.3 provides: ...`）；`packages/mcp/src/package-info.ts:26`（fallback `version: '0.1.3'`）
- 问题描述: 包版本真实来源是各自 `package.json`，但帮助文本、命令清单说明与 MCP fallback 又硬编码了 `0.1.3`；`AGENTS.md` 要求版本变更时同步 CLI 版本输出，这些字面量容易被漏改。另版本读取失败时 CLI 的 fallback 版本拼写为 `unknow`。
- 触发条件: 升版本（如 0.1.4）只改 package.json/changesets；或 package.json 读取失败的异常路径。
- 实际行为: `nex --help`/`nex --version` 可能分别显示新版本与旧的 `0.1.3 preview` 文案；fallback 路径输出 `anemia-cli unknow`。
- 预期行为: 所有版本文案来自单一来源（package.json 或构建期常量），fallback 拼写正确。
- 影响: 发布版本信息不一致；低概率下的错误文案。
- 复现/证据: `grep -rn "0\.1\.3\|unknow" packages/*/src`；`node packages/cli/dist/main.js --help | head`。
- 根因: 缺少统一的 `VERSION` 注入（tsup `define`/环境变量），文案与包元数据各自维护。
- 修复建议: 构建期用 `tsup` 的 `define` 注入 `__NEXUS_VERSION__`，帮助文案引用该常量；MCP fallback 也从注入值或 package.json 读取；修正 `unknow`。
- 状态: Open
- 复核: 升版本演练时检查 `--version`、`--help`、MCP `status.self.serverVersion` 三处一致。

### ANX-G09 `docs/runtime-api.md` 登记 `util.styleText` 为已使用 API，但实现明确不使用
- Severity: P3
- Module / File: `docs/runtime-api.md:18`（`util.styleText` 标记“已验证：Phase 00 G6；Phase 01 CLI 使用”）、`docs/02-technical-baseline.md:53`（把 `util.styleText` 列入实际运行时 API 依赖）；实现 `packages/cli/src/style.ts:6-9`（注释明确“We emit ANSI directly instead of `util.styleText` …”）
- 问题描述: 环境基线要求“新增/使用的 Node 内置 API 必须登记”，但登记表反向记录了未使用的 `util.styleText`，且 `docs/02` 用它作为最低版本论证的一部分。
- 触发条件: 审计 Node 最低版本证据链 / 后续决定是否使用该 API。
- 实际行为: 代码全仓库无 `util.styleText` 调用（`grep` 仅注释命中）；文档仍称“Phase 01 CLI 使用”。
- 预期行为: 登记表只列真实使用的 API；若已弃用应从表中移除并在版本说明记录。
- 影响: Node API 依赖清单失真；未来按登记表做兼容性判断时被误导。不影响运行时。
- 复现/证据: `grep -rn "styleText" packages/*/src docs/runtime-api.md docs/02-technical-baseline.md`。
- 根因: 实现从 `util.styleText` 改为直接 ANSI 后未同步文档。
- 修复建议: 更新 docs/runtime-api.md（标记 superseded/移除）与 docs/02 §2.2 行；若仍希望零依赖装饰，可保留说明“未使用 styleText，直接 ANSI”。
- 状态: Open
- 复核: 文档改动由 Lead 排期（本轮不改 docs 技术正文）。

### ANX-G10 唯一的发布验证记录 `docs/release/0.0.0.md` 已过期：版本 0.0.0、生成于 2026-11-13，tarball 清单也缺 core worker 文件
- Severity: P3
- Module / File: `docs/release/0.0.0.md:1`（标题 `anemia-cli 0.0.0`）、`:3`（生成时间 2026-11-13）、`:17`（core 清单只有 `dist/index.d.ts,dist/index.js`）；`docs/03-tech-stack-and-build.md:97`（要求归档 `docs/release/<version>.md`）；当前版本 0.1.3
- 问题描述: 3.4 要求每次发布验证归档到 `docs/release/<version>.md`；仓库只有 0.0.0 记录，且其第 8 项清单与当前打包结果不一致（当前 core 还包含 `dist/worker.js`、`dist/worker.d.ts`，是 0.1.2 多 root 子进程所需）。0.1.3 没有对应归档。
- 触发条件: 以 docs/release 作为发布证据复核；或下一次发布沿用旧记录。
- 实际行为: `docs/release/` 仅 `0.0.0.md`；本次用 `tools/release/verify.mjs --skip-tests` 实跑得到 0.1.3 的 10 项通过记录（含新 worker 文件清单），已存 `docs/release-audit/evidence/agent-G/release-verify-0.1.3.md`。
- 预期行为: `docs/release/0.1.3.md` 存在且清单与当前 tarball 一致。
- 影响: 发布证据链陈旧；按旧记录复核会误以为 core 只有 2 个文件。
- 复现/证据: `ls docs/release` → 仅 `0.0.0.md`；对比本次 pack 清单（release-validation.md）。
- 根因: 0.1.1–0.1.3 预览版未重新执行/归档 3.4 记录。
- 修复建议: 用 `node tools/release/verify.mjs --output docs/release/0.1.3.md`（全量测试通过后）归档；旧 0.0.0 保留但标注 superseded。
- 状态: Open
- 复核: 归档文件与实际 pack 清单逐项核对。

### ANX-G11 `npm run gate:dogfood` 依赖被 gitignore 的本地夹具 `fixtures/local/anemia-ui`，干净克隆无法复跑
- Severity: P3
- Module / File: `tools/dogfood/verify.mjs:29`（`SOURCE = fixtures/local/anemia-ui`）、`:46-49`（缺失时 `exit 2`）；`.gitignore:15`（`fixtures/local/` 不入库）；`README.md:165`（把 `npm run gate:dogfood` 列为开发/发布门禁命令）
- 问题描述: dogfood 门禁使用真实组件库夹具，但该夹具被 gitignore、不在仓库中；本机验证通过（8/8 PASS）仅因审计机恰好存在该本地夹具。其他发布工程师/CI 克隆后运行会直接 `exit 2`。
- 触发条件: 干净克隆（无 `fixtures/local/anemia-ui`）后执行 `npm run gate:dogfood`。
- 实际行为: 本地存在夹具时 8/8 PASS（entries=288 等）；缺失时脚本打印 `dogfood fixture is missing` 并 exit 2。
- 预期行为: 发布门禁应可重复：要么提供可入库的合成夹具，要么脚本在缺失时给出明确的“需先准备本地夹具”说明并让 CI 不把它当门禁，或将该步骤从 release 门禁清单移除。
- 影响: 门禁可移植性差，发布判定依赖机器状态；CI 未运行该门禁（见 G12）。
- 复现/证据: validation-run.log「dogfood gate」段（PASS）；`.gitignore:15`；`ls fixtures/local` 存在 but `git ls-files fixtures/local` 为空。
- 根因: dogfood 使用真实项目副本（体积/隐私原因不入库），但文档称其为发布门禁。
- 修复建议: 将 `F23/F24/F25` 类合成夹具扩展为 dogfood 门禁输入（可入库），或把 `gate:dogfood` 标注为“需本地真实夹具的手动门禁”并在 CI 跳过。
- 状态: Open
- 复核: 干净克隆 + CI 中执行结果可复现。

### ANX-G12 CI 只跑 build/test/lint，没有 docs/03 §3.3 承诺的“发布冒烟”，也未跑 dogfood 门禁
- Severity: P3
- Module / File: `.github/workflows/ci.yml:22-27`（`npm ci` → typecheck → lint → format:check → build → test）；`docs/03-tech-stack-and-build.md:59`（CI 环节写明 `npm ci → build → test → 发布冒烟（3.4）`）、`:92-97`（发布冒烟约束）
- 问题描述: 文档承诺 CI 包含发布冒烟，实际 workflow 没有 `npm pack` / 隔离安装 / CLI 启动 / MCP 握手步骤，也没有 `npm run gate:dogfood`；`tools/release/verify.mjs` 只在人工执行时运行。
- 触发条件: push/PR（CI 通过不代表包可安装可用）。
- 实际行为: CI 绿色只证明 typecheck/lint/format/build/test；本次 G01/G03 这类打包契约问题不会被 CI 拦截。
- 预期行为: CI 增加独立 job（矩阵最低 Node 22.16.0 上）执行 `node tools/release/verify.mjs --skip-tests` 或等价的 pack+install+CLI/MCP 冒烟，并把 `docs/release/<version>.md` 作为 artifact。
- 影响: “发布验证独立于开发工作区”（3.1 #12、3.4）在持续集成层缺失，回归发现滞后。
- 复现/证据: `cat .github/workflows/ci.yml`；`node tools/release/verify.mjs --skip-tests` 可本地跑通（本次 10 pass）。
- 根因: CI 与 3.4 发布验证脚本未接线。
- 修复建议: 新增 `release-smoke` job；注意 `verify.mjs` 依赖 registry（`npm install <tarballs>` 需要发布/本地 file 回退），CI 可先用 `file:` 安装或 `npm pack` + `npm install ./packs/*.tgz`。
- 状态: Open
- 复核: PR 上能看到 pack/install 步骤且失败可阻断。

### ANX-G13 per-package `typecheck` 语义不一致：mcp 依赖已构建的 core `dist`，cli 指向根 config
- Severity: P3
- Module / File: `packages/mcp/package.json:30`（`tsc --noEmit -p tsconfig.json`）、`packages/mcp/tsconfig.json`（未配置 `paths`，经 node_modules → `anemia-core` 的 `types: ./dist/index.d.ts` 解析）、`packages/cli/package.json:35`（`tsc -p ../../tsconfig.typecheck.json`，即全仓库源码 typecheck）；对照 `tsconfig.typecheck.json:5-8` 的 `paths` 映射
- 问题描述: 根 `npm run typecheck` 用 `tsconfig.typecheck.json` 的 paths 覆盖全部 4 包源码，能通过；但 `npm run typecheck -w anemia-mcp` 走自己的 tsconfig，没有 paths，必须存在 `packages/core/dist/index.d.ts` 才能解析 `anemia-core`。在干净克隆上“先 typecheck 后 build”会因缺 dist 失败（root 的 typecheck 不受影响，因为 paths 指向 src）。cli 的 per-package 脚本又指回根 config，两个包 script 语义不一致。
- 触发条件: 干净克隆未 build 时执行 `npm run typecheck -w anemia-mcp`；或单独调试某包类型。
- 实际行为: 依赖构建顺序（core 先 build）才能单包 typecheck；根脚本与单包脚本检查范围不同。
- 预期行为: 单包 typecheck 与根 typecheck 使用同一源码路径映射（paths 或 project references），不依赖 dist。
- 影响: 开发者/CI 单包检查行为随 dist 状态漂移；不影响根 CI（`npm run build` 在 `npm test`/typecheck 之后？当前 CI 顺序 typecheck 在 build 前，但用根 config 所以不受影响）。
- 复现/证据: 对比三个 tsconfig/package script；可用临时目录模拟“无 core dist”复现（本轮未删除仓库 dist，静态分析发现）。
- 根因: `tsconfig.typecheck.json` 的 paths 只服务根脚本；各包 tsconfig 未继承该映射。
- 修复建议: 为每个包 tsconfig 增加 `paths`（指向 `../../core/src/index.ts` 等）或改用 TS project references + `tsc -b`；统一四包 typecheck script。
- 状态: Open（静态分析发现）
- 复核: 在无 `dist/` 的干净检出上跑 `npm run typecheck -w anemia-mcp` 应 exit 0。

---

## Info

### ANX-G14 `.nvmrc`=24 与 `engines >=22.16.0` 的关系（非缺陷）
- Severity: Info
- Module / File: `.nvmrc:1`（`24`）、根/四包 `package.json` 的 `engines.node: ">=22.16.0"`、`docs/02-technical-baseline.md:49-51`（开发环境 Node 24 LTS、最低 22.16.0、CI 双矩阵）
- 说明: `.nvmrc` 指向开发主力 24，符合 docs/02 的五概念拆分；它不构成“最低版本被提高”的证据。风险仅在流程：`nvm use` 会得到 24，发布最低版验证必须显式用 22.16.0（CI matrix `22.16.0` 已覆盖，本次实跑也在 22.16.0）。无需修改；建议在发布验证文档中显式写“最低版验证必须 `nvm install 22.16.0 && nvm use 22.16.0`”。

### ANX-G15 `private: true` 的发布就绪度（与文档一致，但 release 脚本当前是 no-op）
- Severity: Info
- Module / File: 四个 `packages/*/package.json:4`（均 `private: true`）；`README.md:5,153`、`docs/24-implementation-status.md:11,79`、`CHANGELOG.md:106` 均声明“4 包仍 private、发布流程未启用”；`.changeset/config.json:6`（`access: "public"`）；`.changeset/` 无 pending changeset 文件；根 `package.json:28`（`release`)
- 说明: “私有预览、未正式发布”的对外表述与实现一致，不算误导；但 `changeset publish` 会跳过 `private` 包，因此当前 `npm run release` 实际不会发布任何包（静默 no-op），且 “Unreleased” 段没有对应 changeset。解除 `private` 前应：删除 4 个 `private`、确认 `access`/`publishConfig`、为变更补 changeset、修 G02、补 G03，然后按 3.4 归档 `docs/release/0.1.3.md`。

---

## 发布验证证据（摘要，完整见 `docs/release-audit/evidence/agent-G/`）

| 命令 | 退出码 | 结果摘要 |
|---|---|---|
| `npm run build` | 0 | 4 包 ESM+d.ts；dist 与构建前 sha256 逐字节一致；无 tracked dist |
| `npm run typecheck` | 0 | 全包 |
| `npx eslint .` | 1（非基线） | 唯一 error 来自其他 Agent 新增的 `packages/core/test/audit-agentD.test.ts:11` 未使用 import；`src/**` 无 `n/no-unsupported-features` 违规 |
| `npm pack --dry-run --json` ×4 | 0 | 清单见 release-validation.md；缺 LICENSE/NOTICE/README（G03） |
| `npm pack` ×4 → 隔离目录 `npm install <4 tgz>` | 0 | 48 包安装成功；core import 124 exports；adapter import 0 exports 可导入；`nex/anex/anemia --version` = `anemia-cli 0.1.3` |
| `nex --version` | 0 | `anemia-cli 0.1.3` + `node 22.16.0` |
| scratch `nex status/init/build` | 0 | state ready / fresh；root 指纹 `bf_gzp2xmlgsiliinvmf6yw`；top-level 指纹 null（G05） |
| 2-root `nex build --concurrency 2` | 0 | `process-parallel`；tarball 内 `dist/worker.js` 被子进程成功解析 |
| MCP stdio（`nex mcp` 与 `anemia-mcp` 包入口） | 0 | initialize OK（protocol 2025-06-18）、tools/list = 8、status 工具 OK、stdout 纯净 |
| `nex doctor --mcp` | 0 | `protocol=2025-06-18 tools=8` |
| `npm run gate:dogfood` | 0 | 8/8 PASS（依赖本地夹具，见 G11） |
| `node tools/release/verify.mjs --skip-tests` | 0 | 10 pass / 0 fail（2 项 skipped；cli 未参与 import/conditions，见 G04） |
| `npx changeset status` | **1** | `baseBranch: master` 不存在（G02） |
| `require('anemia-core')` | —（预期） | `ERR_PACKAGE_PATH_NOT_EXPORTED`，ESM-only 设计 |
| consumer `tsc`（四包一起导入） | **2** | 仅 `anemia-cli` 两行 TS2305（`run`/`buildProgram`，G01）；core/mcp/adapter 类型解析正常 |
| `git status --porcelain` / `git diff --stat` | — | 仅其他 Agent 的文件 + `docs/release-audit/`；无生产源码/配置改动 |

## dist-git-status 备注

- `dist/` 在 `.gitignore`（第 7 行），`git ls-files 'packages/*/dist/*'` = 0：**没有 committed dist**，因此不存在“提交的 dist 与源码漂移”问题。
- 构建前已有 dist（2026-12-10 23:20 生成）与本次两次 `npm run build` 后的 dist sha256 完全一致 → dist 与当前 HEAD 源码同源，构建确定性/可复现性通过；构建不会产生 git 可见差异。
- 审计期间未执行 `git commit`/`reset`/`clean`；仓库 `dist/` 内容未删除。
