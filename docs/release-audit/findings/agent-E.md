# Agent E — CLI（真实用户入口）审计发现（ANX-E）

- 审计基线：`9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`（`git status` 仅 `docs/release-audit/` 与其它 Agent 的 `packages/*/test/audit-agent*.test.ts` 为未跟踪新增，`packages/cli/src/**`、配置、docs 技术正文均未改动）
- 环境：Windows 10.0.19045 x64 / Node v22.16.0（= `engines` 最低版）/ npm 10.9.2；Git Bash（`ops_bash`）
- 审计范围：`packages/cli/src/**`（`cli.ts` 1804 行分 6 段通读；`render.ts` 1369 行分 4 段通读；`context.ts`、`main.ts`、`index.ts`、`assets.ts`、`progress.ts`、`style.ts`、`version.ts`、`mcp-probe.ts` 全读）+ `packages/cli/test/**`（`cli.test.ts`/`operations.test.ts`/`presentation.test.ts` 全读，实跑 38 项全过）
- 入口与 dist 时效：真实终端执行使用 **`node D:/anemia-nexus/packages/cli/dist/main.js`**（Agent G 于 2026-12-11 01:26 构建）。`packages/cli/src/cli.ts` 的 mtime 早于 `dist/main.js`，且 `git status --porcelain packages/cli/src` 为空；`dist/main.js` 含本轮源码中的 `prevalidateArgv`、`--trust-config`、`resolveColor` 等最新符号，判定 dist 不陈旧。另用 `node node_modules/tsx/dist/cli.mjs packages/cli/src/main.ts` 验证源码入口（见 ANX-E23）。
- 取证方式：全部场景在 `os.tmpdir()`（Git Bash `/tmp` → `C:\Users\...\AppData\Local\Temp`）下复制夹具或新建最小工程，未触碰仓库 `.nexus/`；未运行 `npm run build` / `npm pack`；未修改既有测试。
- 覆盖命令：`init build update status doctor symbol references search deps impact context api-snapshot api-diff similar audit-duplicates preflight postflight verify print mcp test`、兼容别名 `query/mcp-config/agents/skill`、全部全局参数、`--help`/`-v`/`--json-schema`。
- 覆盖场景：空目录、无 git、无 tsconfig、配置损坏/未知字段、index.db 归零/丢失、unicode 文件名、294 字符深路径、带空格与 unicode 的项目目录、重定向 stdout、broken pipe、SIGINT、stdin 不关闭、TTY 模拟（stdout/stderr `isTTY=true`、`COLUMNS=60`）、`NO_COLOR`/`FORCE_COLOR`/`TERM=dumb`、多 root 分组、`--root/--roots`、`--cursor`、`--output-file`、JSON 逐字节稳定性对比。

## 统计

| 级别 | 数量 | 编号 |
|---|---|---|
| P0 | 0 | — |
| P1 | 1 | ANX-E01 |
| P2 | 12 | ANX-E02–E13 |
| P3 | 11 | ANX-E14–E24 |
| Info | 2 | ANX-E25–E26 |

结论：CLI 主路径（init→build→status→查询→审计）可用，参数解析的**互斥/枚举/数值**总体严格，JSON 查询输出可解析且同参数逐字节稳定，进度不污染 stdout，退出码在“查询/审计/失败 root”场景基本符合 11.5。阻断发布的问题是 **`api-snapshot` 在没有任何已建 root 时仍写出空基线并返回 0**（E01），会让后续 `api-diff` CI 门禁假绿。其余集中在：错误路径的机器格式不一致（E03/E11/E04）、全局参数未接线或未生效（E05/E06/E07/E12）、无输出失败态（E08）、以及若干文档承诺与实现不一致（E14–E24）。

---

## P1

### ANX-E01 无已建 root 时 `api-snapshot` 写出空基线并退出 0，后续 `api-diff` 假绿
- Severity: P1
- Module / File:
  - `packages/cli/src/cli.ts:1063-1105`（`apiSnapshot.action`：只透传 `writeBaselineSnapshot` 的返回值，不校验 `roots` 是否为空）
  - `packages/core/src/surface/service.ts:166-231`（`writeBaselineSnapshot`：空基线守卫在 `186-195` 只遍历 `snapshot.roots`，`roots` 为空时循环不执行）
  - `packages/core/src/surface/service.ts:44-56,73-130`（`createSurfaceSnapshot`/`listRootIds`：`init` 会创建空的 `.nexus/roots/<id>/`，因此 `rootIds.length !== 0`；manifest 缺失只 push `E01` warning 并 `continue`，不抛错）
  - `packages/core/src/surface/service.ts:196-231`（最终把 `roots: {}` 写盘）
- 问题描述: `init` 会创建 `.nexus/roots/<rootId>/` 空目录但不会建库。此时执行 `api-snapshot`（未先 `build`）时，`createSurfaceSnapshot` 把“manifest 缺失”降级为 warning 并返回 `roots: {}`，`writeBaselineSnapshot` 的空基线守卫只看每个 root 的 `entries/opaque/warnings`，对“一个 root 都没有”完全不设防，于是写出 `{"baselineVersion":1,"roots":{}}` 并 `exit 0`。CLI 输出 `counts.roots=0 / entries=0`，但不带任何 warning、notes 或非零退出码。
- 触发条件: 新建/克隆工程 → `nex init --yes` → 未 `nex build`（或所有 root 构建失败）→ `nex api-snapshot`。这是 README 快速开始常见的顺序错误。
- 实际行为（真实执行）:
  ```text
  $ cp -r fixtures/F07-api-surface <tmp>/eb && cd <tmp>/eb
  $ node <repo>/packages/cli/dist/main.js init --yes --no-typecheck   # exit 0，生成 .nexus/roots/fixture-api-surface/（空）
  $ node <repo>/packages/cli/dist/main.js api-snapshot --format json
  exit 0
  {"command":"api-snapshot","path":"nexus.baseline.json","overwritten":false,
   "surfaceHash":"sh_j5j43immfovaya2u",
   "counts":{"total":0,"roots":0,"entries":0,"internal":0,"deprecated":0},"roots":[]}
  $ cat nexus.baseline.json
  {"baselineVersion":1,"surfaceHash":"sh_j5j43immfovaya2u","roots":{}}
  $ node .../main.js build --format json        # exit 0（33 条 public entries）
  $ node .../main.js api-diff --format json
  exit 0
  counts {"total":33,"breaking":0,"additive":33,"internal":0,"ambiguous":0}
  ```
- 预期行为: 无任何已提交 build 时按 docs/11 §0.1.3 与 README（“`nex api-snapshot` 会拒绝写入空基线”）返回 E01/E19、退出 1，且**不写文件**；至少不得在 `counts.roots=0` 时静默成功。
- 影响: CI 门禁失效。README/CHANGELOG 0.1.1 明确修复过“写空基线导致 CI 假绿”，本次仍可从“忘记 build”这一常见操作复现：空基线使全部 33 条现有 API 变成 `additive`、0 条 `breaking`，`api-diff` 默认 `--fail-on breaking` 退出 0。
- 复现/证据: 上述完整命令串；`counts.roots=0` 与 `nexus.baseline.json` 的 `"roots": {}`；`api-diff` 的 `breaking=0/additive=33/exit 0`。补充：`api-snapshot` 返回后 CLI 数据里没有 `warnings` 字段（`writeBaselineSnapshot` 的返回类型 `SnapshotWriteResult` 丢弃了 `createSurfaceSnapshot` 的 warnings）。
- 根因: 空基线防护条件不完整（只覆盖“root 存在但 0 entries”），未覆盖“无 root / 无 manifest”；且 CLI 未把 `snapshot.warnings` 透出或转为失败。
- 修复建议: 在 core `writeBaselineSnapshot` 中对 `Object.keys(snapshot.roots).length === 0`（或 warnings 含 E01）抛 E19 并保持零副作用；CLI 侧在 `data.roots.length === 0` 时至少报错退出 1，并把 `snapshot.warnings` 写入输出；补“init 后未 build 直接 api-snapshot”回归测试。
- 状态: Fixed（core `writeBaselineSnapshot` 现对 0 root 抛 E19 且零副作用；回归 `packages/core/test/audit-fixes-e.test.ts`）
- 复核: P1 必填。复核方式：按上面命令串在干净 tmp 目录复跑，断言 `api-snapshot` 非零退出且 `nexus.baseline.json` 不存在；再补一个仅 `init` 后调用的 CLI 单测。与 ANX-D04（`api-snapshot --root` 覆盖整份基线）同区域但触发条件不同，需一并修但分别复核。

---

## P2

### ANX-E02 索引 DB 为空（0 字节）时 `status` 报 ready/fresh，查询退化为 E05
- Severity: P2
- Module / File:
  - `packages/core/src/status.ts:496-542`（`dbMissing` 只按 `fs.existsSync`，0 字节文件 `openDatabase` 成功、`latestCommittedBuild()` 返回 `null` 时既不置 `dbMismatch` 也不置 `dbCorrupt`，最终 `state='ready'`、`staleness` 仍为 fresh）
  - `packages/cli/src/cli.ts:676-713`（`status` 原样透出 `statusReport`）
  - 查询侧 `packages/core/src/query/service.ts:316-335`（按“无符号”抛 E05，`evidence.covered:true`）
- 问题描述: `index.db` 被截断/清零后（磁盘损坏、外部工具、复制中断等），SQLite 仍可 `open` 空文件，`status` 只检查文件存在与 manifest 一致，未检查 `latestCommittedBuild() === null`，于是顶层 `state=ready`、`staleness=fresh`、`roots[0].state=ready`；随后查询因为库内无行而报 `E05 symbol does not exist`（并宣称 `covered:true`），而不是 E07/E19。CLI 是用户判断“索引是否可用”的唯一入口，此处把不可查询的索引报成健康。
- 触发条件: `: > .nexus/roots/<root>/index.db`（或任何 0 字节/不可读 schema 的 DB）后执行 `nex status` / `nex references`。
- 实际行为（真实执行）:
  ```text
  $ cp -r <indexed-project> c5 && : > c5/.nexus/roots/fixture-api-surface/index.db
  $ node .../main.js status --format json
  exit 0; state=ready, staleness=fresh, roots[0].state=ready, roots[0].files=8 ...
  $ node .../main.js references format --format json
  exit 1
  {"code":"E05","category":"index","message":"symbol does not exist",
   "reason":"no symbol named format in the selected roots","evidence":{"covered":true}}
  $ node .../main.js build --rebuild --format json   # exit 0 之后查询恢复
  ```
- 预期行为: `status` 的 `roots[].state` 应为 `failed`、`staleness='failed'`，并附 `staleReason: ['database-unreadable'|'db-empty']`；查询应报 E07/E19 且不得声称 `covered:true`。docs/16 §16.3 E05 明确要求区分“确认不存在”与“索引未覆盖”。
- 影响: 用户会把“索引坏了”误读为“符号真的不存在”，进而得出错误的漏报结论；`status` 作为 22.2 的引导态工具却给出健康假象。与 ANX-A07（`update` 对缺失 DB 判 fresh）、ANX-C18/D12（查询错误码合并）同区域，本条聚焦 **status/CLI 的可见假健康**。
- 复现/证据: 上述命令；`dbMissing` 分支代码与 `latestCommittedBuild()===null` 未被处理（静态推导）；同场景 `update` 在 0 字节时退出 1（`invalid roots`），说明 core 其它路径能识别异常，status 不能。
- 根因: status 的 DB 完整性检查只有“文件不存在/打开抛异常”两态，缺“库可打开但没有 committed build / schema 与 manifest 不匹配（仅 committed===null 分支）”。
- 修复建议: `latestCommittedBuild(db) === null` 时置 `staleness='failed'`、`state='failed'`、`staleReason=['db-empty']`、warning E19；查询在 `openReadStore` 后找不到 committed 行时抛 E19 而非 E05。补“0 字节 DB”CLI 回归。
- 状态: Open
- 复核: P2；按上述串复跑，断言 status 不返回 fresh。与 A07/D12 一起复核避免重复修复。

### ANX-E03 参数/启动期错误不遵守 `--format json`，stdout 输出人读四行文本
- Severity: P2
- Module / File: `packages/cli/src/cli.ts:73-75`（`fallbackFormat()` 只看 `stdout.isTTY`）、`137-142`（`reportError` 接收显式 format）、`144-151`（`createContext` 失败时用 `fallbackFormat()`）、`1774`（E14）、`1780/1799-1802`（prevalidate/CommanderError/兜底均用 `fallbackFormat()`）
- 问题描述: 只有进入 `execute` 并成功创建 `CliContext` 之后才会采用 `--format`。以下错误在 context 创建前/创建中发生，全部按 `lines` 渲染为四行人读文本，即使显式传了 `--format json`：未知选项/未知命令/多余参数、`--flag=value`、非法 `--color`/`--pager`/`--width`、E14（Node 版本）、`NEXUS_FORMAT` 非法等。机器消费方拿到的不是 16.3 规定的 `{code,category,...}` JSON。
- 触发条件: 任意 usage/启动错误 + `--format json`。
- 实际行为（真实执行，stdout 前两行）:
  ```text
  $ node .../main.js status --format json --nope
  exit 64
  invalid command line — error: unknown option '--nope' (E00)
  Run: Run `nex --help` or `nex <command> --help` for valid arguments.
  # JSON.parse(stdout) => BAD

  $ node .../main.js --format json --quiet=true status      # exit 64，文本
  $ node .../main.js --format json bogus-command             # exit 64，文本
  $ node .../main.js status --format json --color bogus      # exit 64，文本
  $ node <spoof process.versions.node=22.10.0> main.js status --format json  # exit 1，文本
  ```
  对照：进入 context 后的错误（如 `references foo --format json` E01）输出合法 JSON。
- 预期行为: 只要 argv 中出现 `--format json`（含 `--format=json`），错误机器层就应输出 JSON；退出码保持 64/1/70。可像 `colorFromArgv()`（`cli.ts:118-127`）那样在 `run()` 早期扫描 argv 决定错误格式。
- 影响: CI/Agent 以 `--format json` 解析错误码（16.3 要求“必须读 code”）时会在 usage/环境错误上解析失败；这会让自动化把 CLI 错误当成“输出损坏”。
- 复现/证据: 上述 5 条命令的 `exit` 与 `JSON.parse` 失败；代码路径 `run()` 的 4 个 `fallbackFormat()` 调用点。
- 根因: 错误格式的解析与 commander 解析耦合，缺少“早期 argv 探测格式”的通道；`reportError` 本身支持 format，但调用方传的都是 fallback。
- 修复建议: 新增 `formatFromArgv(argv)`（复用 `parseFormat` 的枚举，非法值仍按 E00），`run()` 中所有早期 `reportError` 使用它；`createContext` 失败时也优先 argv。补单测覆盖 5 类早期错误 × `--format json`。
- 状态: Open
- 复核: P2；逐条断言 `JSON.parse(stdout).code` 存在且 exit code 正确。

### ANX-E04 broken pipe（`| head`）未处理：EPIPE 未捕获、打印堆栈、退出 1
- Severity: P2
- Module / File: `packages/cli/src/cli.ts:129-131`（`writeStdout` 直接 `process.stdout.write`，无 `error` 监听/EPIPE 处理）、`:189-205`（整段渲染后一次写出）；`packages/cli/src/main.ts:11-13`（顶层无 `process.stdout.on('error')`）
- 问题描述: 当 stdout 被下游提前关闭（最常见的 `nex search "" | head`），大输出的异步 write 触发 `EPIPE`；Node 对 stdout 的 `error` 事件无监听 → 未捕获异常终止进程，stderr 打印完整堆栈（含安装绝对路径），退出码 1。
- 触发条件: 输出超过管道缓冲区且下游提前退出；实测 293 KB JSON。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js search "" --format json | head -c 1 >/dev/null
  status=${PIPESTATUS[0]}  # 1
  stderr:
  node:events:496  throw er; // Unhandled 'error' event
  Error: EPIPE: broken pipe, write
      at Socket._write ... at writeStdout (file:///D:/anemia-nexus/packages/cli/dist/main.js:2061:18)
      at execute (...:2133:7)
  ```
- 预期行为: 捕获 EPIPE 后安静结束（通常退出 0 或 141），不得打印堆栈；与 shell 管道惯例一致。
- 影响: 任何 `nex ... | head/grep -m1` 都会出现“内部错误”观感；堆栈泄漏内部安装路径（docs/16 §16.4 禁止 pretty 错误出现堆栈/内部路径）；退出码 1 被误读为“有阻断项”。
- 复现/证据: 上述命令；改用 `--format lines` 且输出较小时不触发（管道缓冲内完成），说明是写出阶段 EPIPE。小输出（<64KB）通常不触发。
- 根因: 未安装 stdout `error`/`EPIPE` 处理；一次 `writeStdout(text)` 渲染整段字符串放大触发概率。
- 修复建议: 在 `main.ts` 入口 `process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); throw e; })`；或 `writeStdout` 用回调/流控并在 EPIPE 时返回；补管道回归（POSIX 用 `head -c 1`）。
- 状态: Open
- 复核: P2；用 `search ""` 大结果复跑，断言不再出现 `Unhandled 'error' event` 且退出码为 0/141。

### ANX-E05 全局 `--cursor` 对非 context 命令做二次切片，强制 `truncated=true`/`nextCursor=null`，余下数据不可达
- Severity: P2
- Module / File: `packages/cli/src/cli.ts:160-182`（`execute` 内：对任意 `data.items` 做 `slice(cursorOffset)`，随后硬编码 `nextCursor: null`）
- 问题描述: 只有 `context` 把 `--cursor` 传给 core（`cli.ts:1470`）。其它列表命令（`references`/`search`/`deps`/`impact`/`symbol`）由 `execute` 自行对已返回的 `items` 切片：`truncated` 置 true、`nextCursor` 置 null，且 `notes` 只写 “cursor offset N applied”。于是：
  1. 用户从第一条游标开始只能“跳过一次”，无法继续读取剩余部分（因为再没有可用的 nextCursor）；
  2. 返回 `truncated=true` + `nextCursor=null`，违反 docs/15 §15.2 规则 1（任何裁剪必须提供 `nextCursor`）；
  3. 实际未做分页：core 已经完整取回全部条目，CLI 丢弃前缀后再声称被截断。
- 触发条件: `nex references <sym> --cursor <base64url({"o":1})>`（或任何 items 命令的非零 offset）。
- 实际行为（真实执行）:
  ```text
  $ tok=$(node -e 'console.log(Buffer.from(JSON.stringify({o:1})).toString("base64url"))')  # eyJvIjoxfQ
  $ node .../main.js references format --format json --cursor "$tok"
  exit 0
  items 1, truncated true, nextCursor null, counts.total 2, counts.returned 1,
  notes ["cursor offset 1 applied"]
  ```
- 预期行为: 游标分页必须在查询层实现（core 返回 `nextCursor`），CLI 不得对已完整结果二次裁剪；未分页命令传 `--cursor` 应报 E00（“该命令不支持游标”）或返回真实 `nextCursor`。
- 影响: 机器消费者按 15.2 依赖 `truncated/nextCursor`：看到 `truncated=true` 却拿不到续读 token，数据永久丢失；同时 `--cursor` 被错误地当成“跳过前 N 条”的全局参数。
- 复现/证据: 上述命令；静态确认 `context` 之外的 action 均未传 `options.cursor`（grep：仅 `cli.ts:1470`）；`packages/core/src/audit/context-service.ts:28-31` 与 CLI 的 `decodeCursor`（`context.ts:94-110`）共享 `{o:offset}` 编码，说明本应走 core 分页。
- 根因: 把“游标续读”实现为渲染层切片，未与 core 的分页协议统一；`nextCursor` 被写死 null。
- 修复建议: 删除 `execute` 中的通用切片；对未实现分页的命令在参数校验阶段拒绝 `--cursor`（E00/64）；`context` 保持现状（已有 nextCursor）。补 `references --cursor` 回归。
- 状态: Open
- 复核: P2；与 ANX-D06（context 截断/游标）相邻但代码路径不同，需分别复核。

### ANX-E06 配置 `defaults.output.format` 从不生效（读错键），文档 11.4 的格式优先级断裂
- Severity: P2
- Module / File: `packages/cli/src/context.ts:118-145`（`configFormat`/`loadConfigSync` 读取 `raw.output.format`）；对照 `packages/core/src/config/schema.ts:57-67,163`（合法位置是顶层 `defaults.output`，顶层 `output` 属未知字段会被 strict 拒绝）；优先级实现 `context.ts:181-184`
- 问题描述: docs/11 §11.4 规定 CLI 格式优先级 `--format` → `NEXUS_FORMAT` → `output.format` 配置 → TTY 默认。但实现只读 `.nexus/nexus.config.json` 的**顶层** `output.format`，而 `nex init` 生成/文档示例的是 `defaults.output.format`。因此配置文件里的 `format/color/width/pager` 全部被静默忽略（color/width/pager 在 `createContext` 中也没有读取配置的分支）。
- 触发条件: `defaults.output.format = "json"`（或 any 合法值）后用 `nex status`（非 TTY，未传 `--format`）。
- 实际行为（真实执行）:
  ```text
  # 将 defaults.output.format 改为 json
  $ node .../main.js status            # 非 TTY
  exit 0，首行 "state ready"（lines），不是 "{"
  $ node <tty-wrapper> status          # stdout isTTY=true，COLUMNS=60
  exit 0，首行 "Index state: ready (fresh)"（pretty），不是 JSON
  ```
  另外把顶层写成 `"output": {"format":"json"}`（schema 会判 E17 的非法配置）时，格式解析同样失效但命令不报错。
- 预期行为: 非 TTY 且配置 `defaults.output.format=json` 时输出 JSON；TTY 且配置为 json 时也输出 JSON（配置优先于 TTY 默认）；`--format`/`NEXUS_FORMAT` 仍可覆盖。
- 影响: CI 在仓库配置里声明 JSON 后仍得到 lines，脚本按 JSON 解析会失败；`--format` 是唯一可靠手段，文档承诺的配置层成为摆设。属“契约实质性误导”。
- 复现/证据: 上述两次运行；`context.ts:131-141` 逐行读取 `raw.output` 的代码；`nex init` 生成文件（`defaults.output`）对照。
- 根因: 格式解析手写 JSON 读取，未复用 core `loadConfig`（还规避了执行 TS 配置——这是对的），但键路径写错；且只实现 format，未实现 color/width/pager 的配置回退。
- 修复建议: 改为读 `raw.defaults?.output?.format`（及 `roots` 覆盖不需要用于全局格式）；或调用 core 的纯 JSON 配置解析函数；同时把 color/width/pager 的配置回退补齐（见 ANX-E12）。补单测：配置文件 json + 无 flag。
- 状态: Open
- 复核: P2；配置 json 与 `NEXUS_FORMAT=lines` 的优先级矩阵都要断言。

### ANX-E07 `status --root/--roots` 被静默忽略；显式未知 root 不报 E16 而返回 0 + 全部 root
- Severity: P2
- Module / File: `packages/cli/src/cli.ts:676-713`（`status.action` 只向 `statusReport` 传 `projectRoot/cwd/trustConfig/self`，从不使用 `context.root/roots`；`status` 也未定义专属 `--roots`）
- 问题描述: docs/11 §11.2 规定 `--root` 为全局参数，§11.3 给 `status` 列出 `--roots <sel>`；docs/16 §16.3 规定查询期显式指定不存在的 root 返回 E16（退出 64）。实际 `nex status --root nope` / `--roots nope` 退出 0，输出全部 root，既不过滤也不报错。对照 `references/deps/build/update --root nope` 均正确 E16/64。
- 触发条件: 任意有索引工程执行 `nex status --root <不存在>` 或 `--roots <不存在>`。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js status --root nope --format json
  exit 0; state=ready; roots=[fixture-api-surface]      # 过滤未生效
  $ node .../main.js status --roots nope --format json
  exit 0; roots=[fixture-api-surface]
  $ node .../main.js references format --root nope --format json
  exit 64; {"code":"E16",...}                            # 对照
  ```
- 预期行为: root 过滤生效；显式未知 root 直接 E16/64。若产品决定 status 永不受 root 限制，应在 help/文档中删掉 `status --roots` 并拒绝该参数（E00），而不是静默忽略。
- 影响: 用户以为在看单个 root 的状态，实际看到全部 root；CI 把 `status --root x` 的退出 0 当成“x 健康”，而 x 可能根本不存在。与 ANX-F03（MCP status 吞 E16）同源，CLI 侧独立立案。
- 复现/证据: 上述三条命令；`status.action` 的 `statusReport({...})` 参数列表无 root 字段。
- 根因: status 未接入 scope 选择；全局参数在 CLI 层只对显式使用它的命令生效，缺少统一的“声明/消费”校验。
- 修复建议: 把 `root/roots` 传入 `statusReport`（core 已支持 root 过滤）或从 status 的 options 中删除并在 `createContext` 层拒绝；补 `status --root unknown` → 64 回归。
- 状态: Open
- 复核: P2；注意与 ANX-F03 的一致性：CLI 与 MCP status 应同口径。

### ANX-E08 裸 `nex` 与 `nex help <未知命令>` 零输出、退出 0
- Severity: P2
- Module / File:
  - `packages/cli/src/cli.ts:1738-1742`（`applyCommandOverrides` 对所有节点 `configureOutput({ writeErr: () => {} })`，commander 的“无命令/帮助错误”写 stderr 被整体吞掉）
  - `packages/cli/src/cli.ts:1787-1796`（`CommanderError` 的 `commander.help*` 一律 return 0）
- 问题描述: commander 在“没有给子命令”时默认把帮助写到 stderr 并以非 0 退出；`help <unknown>` 也应给错误/帮助。本实现为“消除重复错误输出”把**所有节点**的 `writeErr` 置空，又对 `commander.help` 返回 0，结果这两条最常见的发现路径完全静默。
- 触发条件: 直接运行 `nex`（含 TTY），或 `nex help does-not-exist`。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js
  exit 0; stdout 0 bytes; stderr 仅 SQLite ExperimentalWarning（169 B）
  $ node .../main.js help bogus
  exit 0; stdout 0 bytes; stderr 仅 SQLite warning
  $ node .../main.js --help
  exit 0; stdout 4935 bytes（正常）
  ```
- 预期行为: 裸 `nex` 打印分组帮助（或明确提示 `nex --help`）并给出非 0 的“缺少命令”退出码；`help <unknown>` 至少输出错误 + 建议，不能 0 字节 + 0。
- 影响: 首次使用者运行 `nex` 得不到任何指引，docs/22 §22.2 “全过程不得出现没有任何下一步的失败态”直接落空；脚本误判“命令成功”。
- 复现/证据: 上述三行；`configureOutput` 代码；`showSuggestionAfterError(true)` 的建议也被吞。
- 根因: 为修复“子命令 usage 错误被 commander 打两份”而全局禁用 writeErr，未为根命令/help 子命令保留正常输出通道。
- 修复建议: 只对真正会自行渲染错误的子命令路径禁用 commander 输出；或在 `run()` 捕获 `commander.helpDisplayed` 时手动 `program.outputHelp()`；裸 `nex` 检测到无子命令时打印 `program.help()` 到 stdout 并返回 64。补两个快照测试。
- 状态: Open
- 复核: P2；断言裸 `nex` stdout 含 “Usage: nex” 且退出非 0（或产品明确选择 0 但必须有输出）。

### ANX-E09 `doctor --repair` 用 stdout TTY 判断交互性，stdin 为重定向管道时会永久阻塞
- Severity: P2
- Module / File:
  - `packages/cli/src/cli.ts:794-802`（`if (!context.yes) { if (!context.isTTY || context.nonInteractive) throw E00; const confirmed = await confirmRepair(); }`）
  - `packages/cli/src/context.ts:174`（`isTTY = process.stdout.isTTY === true`）
  - `packages/cli/src/cli.ts:297-305`（`confirmRepair` 无超时）
- 问题描述: docs/11 §11.6 的硬规则是“任何命令在非 TTY 下都不得因等待输入而阻塞”，判定交互能力应看 **stdin**。实现只看 stdout：当 stdout 是 TTY（或被包装器伪装）而 stdin 是重定向/管道时，`--repair` 不报 E00，直接 `readline.question` 等待，stdin 不关闭就永久卡住。`init` 的非交互判定用的是 `process.stdin.isTTY !== true`（`cli.ts:433`），两者不一致。
- 触发条件: `sleep 1000 | nex doctor --repair`，或 MCP/IDE 等 stdout 为 TTY、stdin 为长连接管道的宿主。
- 实际行为（真实执行，stdout/stderr 伪装 isTTY=true，stdin 为 `sleep 30` 管道）:
  ```text
  $ (sleep 30 | timeout 10 node <tty-wrapper> doctor --repair)
  Repair .nexus/ derived data only? [y/N]
  exit 124（timeout；命令一直在等 stdin）
  ```
  对照 `nex doctor --repair < /dev/null`（stdin 立即 EOF）会快速返回 skip/0，说明触发条件是“stdin 打开但非 TTY”。
- 预期行为: stdin 非 TTY 且无 `--yes` 时立即 E00/64，并打印 `nex doctor --repair --yes`；不得在等待输入上阻塞。
- 影响: 自动化/宿主可能在一条本应快速失败的诊断命令上挂死；违反 11.6 硬规则。
- 复现/证据: 上述命令与 exit 124；代码 `context.isTTY` 只看 stdout；init 的对照判定。
- 根因: 交互性判定字段语义错误（`isTTY` 代表 stdout），`confirmRepair` 无超时。
- 修复建议: `doctor --repair` 改为 `process.stdin.isTTY === true && !context.nonInteractive`；或在 `confirmRepair` 上 `AbortSignal.timeout`/检测 stdin `end`。补“stdout TTY + stdin pipe”单测。
- 状态: Open
- 复核: P2；用 `sleep | timeout` 复跑断言非零快速退出。

### ANX-E10 `deps` 对不存在/未覆盖目标退出 0 + note，而同参数的 impact/context/preflight 报 E05
- Severity: P2
- Module / File: `packages/cli/src/cli.ts:1177-1215`（`deps.action` 无论 `result` 是什么都 `exitCode: 0`；不检查 target 覆盖状态）；对照 `impact/context/preflight` 的 action 会抛 E05
- 问题描述: docs/11 §0.1.3（0.1.3 实现补充）规定接受文件路径的命令（`deps、impact、preflight、postflight 的目标路径`）在项目根/cwd/绝对路径三个候选都不命中时要报错，并在 `evidence.candidates[]` 给出 `path` 与 `basis`。`impact`/`context`/`preflight` 已按此返回 E05/1；`deps` 却返回 `counts.total=0`、`notes: ["not-covered: ..."]`、exit 0。
- 触发条件: `nex deps does-not-exist.ts --format json`（或目标文件不在索引范围）。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js deps does-not-exist.ts --format json
  exit 0; {"target":"does-not-exist.ts","counts":{"total":0,...},
           "notes":["not-covered: does-not-exist.ts is not in this index"]}
  $ node .../main.js impact does-not-exist.ts --format json        # exit 1
  $ node .../main.js context does-not-exist.ts --format json       # exit 1
  $ node .../main.js preflight does-not-exist.ts --format json     # exit 1
  # 以上三者均为 {"code":"E05","message":"impact target does not exist",...}
  ```
- 预期行为: 四个路径命令行为一致：不命中 → E05/1（E05 的 reason 区分 not-covered 与 not-exist，docs/16 §16.3）；或至少 `deps` 用退出 2/警告并在文档中声明差异。
- 影响: 在 CI/影响面脚本中，`deps` 的 0 会被当作“该文件无依赖、无需担心”，而真实情况是“文件根本不在索引里”；与 impact 的强错误相比极易被忽略。
- 复现/证据: 上述四条命令；`deps.action` 无 E05 分支；core `queryDependencies` 返回 note 而非错误（`packages/core/src/query/service.ts` 相关 deps 分支）。
- 根因: deps 查询把“目标未覆盖”设计为软 note，未与 0.1.3 的统一路径错误契约对齐；CLI 又固定 exit 0。
- 修复建议: core 在三个候选都不命中时抛 E05（带 candidates/basis），CLI 透传退出码；若保留 note 语义，至少在 `counts.total===0 && target not covered` 时退出 1/2 并在 help 中说明。补四命令一致性测试。
- 状态: Open
- 复核: P2；与 ANX-D12（E05 语义合并）相邻但不重复：本条是“该报错却成功”。

### ANX-E11 `--output-file` 写出失败被映射为 E23 内部错误/70，并泄漏绝对路径，建议不可操作
- Severity: P2
- Module / File: `packages/cli/src/cli.ts:198-204`（`fs.writeFileSync` 在 `execute` 的 try 中，无本地 catch）；`packages/core/src/errors.ts:150-156`（`mapUnknownError` 把任意 Error 包成 E23 + “Include the build fingerprint…”）
- 问题描述: 用户显式给出的 `--output-file` 路径无效（目录不存在、目标是目录、权限不足）属于用法/路径错误，应按 E00/E22/64 处理；实际被 `mapUnknownError` 统一成 `E23 internal`、退出 70，`reason` 带操作系统绝对路径，`suggestion` 是“报告 build fingerprint”，对“补目录”毫无帮助。docs/11 §11.5 定义 70 为“未捕获异常/断言失败”，这里是已捕获的用户输入错误，误用退出码。
- 触发条件: `nex status --format json --output-file missing-dir/x.json`。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js status --format json --output-file missing-dir/x.json
  exit 70
  {"code":"E23","category":"internal","severity":"error","message":"internal error",
   "reason":"ENOENT: no such file or directory, open 'C:\\Users\\...\\missing-dir\\x.json'",
   "suggestion":"Include the build fingerprint and reproduction steps in the report.",
   "exitCode":70}
  ```
  `--output-file .`（目录）同 exit 70。
- 预期行为: 映射为 E00（参数/路径）或 E22（权限）并退出 64/1，`reason` 说明无法写入哪个相对路径，`suggestion` 给出可创建目录或改用 stdout。
- 影响: 退出码语义被破坏（CI 以 70 判定“工具内部 bug”）；错误信息泄漏宿主机绝对路径（docs/15 §15.5 / 16 §16.4）；用户无法从建议得到动作。
- 复现/证据: 上述命令；`writeFileSync` 无 catch 的代码路径；E23 的通用 suggestion。
- 根因: CLI 未对显式落盘做本地错误分类；`mapUnknownError` 是为未知异常兜底，不该承接已知用户路径错误。
- 修复建议: 在 `execute` 中对 `writeFileSync` 单独 try/catch，`ENOENT/ENOTDIR/EISDIR/EACCES` 映射 E00/E22、相对路径入 `reason`、suggestion 给 `mkdir -p`/改用 stdout；补三类失败回归。
- 状态: Open
- 复核: P2；断言 exit 64/1 且 `code` 非 E23、输出无绝对路径。

### ANX-E12 多个全局输出控制参数被解析后完全不生效（`--width`/`--pager`/`--budget-hint`/`--no-truncate`）
- Severity: P2
- Module / File:
  - `packages/cli/src/context.ts:197-202`（`--width` 只算进 `context.width`）、`:204-211`（`--pager` 只做合法性校验）、`:213`（`--budget-hint` 只 parse）、`:227`（`--no-truncate` 只存 bool）
  - `packages/cli/src/render.ts:830-833`（`validateLineLength` 空实现）、`:1289`（`void options.width`）
  - `packages/cli/src/cli.ts:1471`（只有 `context` 把 `noTruncate` 传给 core）
  - 对照 docs/11 §11.2、docs/15 §15.3/§15.7
- 问题描述: 四个文档化的全局参数在 CLI 内被解析后无人消费：
  - `--width 20` 不换行/不折叠：`nex status --format pretty --width 20` 的最长行 403 字符；
  - `--pager auto|off` 从不启动分页器（`pager` 字段无引用）；
  - `--budget-hint 5` 不传给任何查询（core 的 `budget` 仍按配置/默认）；
  - `--no-truncate` 只有 `context` 使用；对 `search/references/deps` 等被 core 截断的命令无效（与 ANX-D02 的 200/100 截断叠加，用户无法请求完整结果）。
- 触发条件: 任意命令携带上述参数。
- 实际行为（真实执行/静态）:
  ```text
  $ node .../main.js status --format pretty --width 20
  # 最长输出行 403 字符（awk length 排序）
  $ node .../main.js references format --format json --budget-hint 5   # 输出与未传完全一致（cmp 相同）
  $ grep -n "pager|budgetHint|noTruncate" packages/cli/src/*.ts
  # 除 option 声明与 context 赋值外，仅 cli.ts:1471 一处 noTruncate 消费
  ```
- 预期行为: 与文档一致：pretty 按 `min(COLUMNS,120)`/`--width` 折叠；非 TTY 强制 pager off、TTY 按配置分页；`--budget-hint` 传入 core 的 budget 层；`--no-truncate` 对所有列表型查询生效（core 需提供完整结果或显式游标）。
- 影响: 参数存在但无效比不存在更糟：用户/CI 以为设置了宽度或完整输出，实际输出未变；在 200 条截断场景（D02）`--no-truncate` 无法自救。
- 复现/证据: 上述命令与 grep；`render.ts:830` 空函数。
- 根因: 渲染层宽折叠/分页功能未实现（`validateLineLength` 是占位），参数先行；budget/no-truncate 未贯通到 core 查询选项。
- 修复建议: 要么实现宽度折行/分页与 core 参数贯通，要么在 help/文档中标注“0.1.x 未实现”并拒绝这些参数（E24/E00）；`--no-truncate` 至少传给 `querySearch/queryReferences/queryDependencies` 并在 core 放宽上限。
- 状态: Open
- 复核: P2；与 ANX-D02 一起复核 `--no-truncate`，其余三项按 docs/15 渲染 golden 复核。

### ANX-E13 `init --root <id>` 被误判为“与 --roots 互斥”（init 的 --roots 默认值 'all' 泄漏进全局互斥检查）
- Severity: P2
- Module / File:
  - `packages/cli/src/cli.ts:410-423`（init 定义 `.option('--roots <sel>', ..., 'all')`，默认值 'all'）
  - `packages/cli/src/context.ts:175-180`（`createContext` 只要 `options.root !== undefined && options.roots !== undefined` 就抛 E00）
  - `packages/cli/src/cli.ts:424-435`（init 只把 `opts.roots` 传给 core，未处理 `opts.root`）
- 问题描述: docs/11 §11.2 把 `--root` 定义为全局参数（所有命令通用）。init 自己声明了同名 `--roots` 且带默认值 `'all'`，于是 `optsWithGlobals()` 永远含 `roots='all'`；用户仅传 `--root ui` 时，`createContext` 看到 `root` 与 `roots` 均存在，抛“--root and --roots are mutually exclusive”。用户从未同时传两个选择器，错误信息与事实不符，且 init 无法使用文档化的 `--root`。
- 触发条件: 任意工程执行 `nex init --root <id>`（或 `--root` 出现在任意位置）。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js init --root ui                     # exit 64，假互斥
  $ node .../main.js --root ui init --no-write-config   # exit 64，同样假互斥（位置无关）
  $ node .../main.js init --roots ui --no-write-config   # exit 0，正常
  ```
  （对照非 init 命令 `build --root ui` 正常；说明是 init 默认值导致。）
- 预期行为: init 的 `--roots` 默认值不应参与全局互斥判定；`init --root ui` 应等价 `--roots ui`（或明确报“init 请用 --roots”的 E00，但错误文案要准确）。
- 影响: 文档化全局参数在生命周期第一条命令上不可用；误导性 E00 让用户以为接口冲突，降低首次接入成功率（22.3 T1→T2 体验指标）。
- 复现/证据: 上述命令；`cli.ts:415` 的默认值 `'all'` 与 `context.ts:175` 的判定。
- 根因: commander 子命令同名 option 默认值覆盖/补全全局 option，互斥检查只看“是否有值”，未区分“用户显式提供”与“命令默认值”。
- 修复建议: 去掉 init `--roots` 的默认值，在 action 内 `opts.roots ?? 'all'`；或用 `command.getOptionValueSource('roots') === 'cli'` 判定显式提供后再做互斥。补 `init --root` 与 `init --roots` 两用例。
- 状态: Open
- 复核: P2；断言 init --root 可用（或给出准确文案）且 `--root + --roots` 仍 64。

---

## P3

### ANX-E14 `nex -v` 只在 cwd 是项目根时显示 build 指纹；在子目录丢失
- Severity: P3
- Module / File: `packages/cli/src/cli.ts:339-343`（`versionString({ projectRoot: process.cwd() })`）、`:307-330`（直接从 `projectRoot/.nexus/roots/*/manifest.json` 读指纹）
- 问题描述: docs/11 §11.2 规定 `--version` 打印“版本、包名、Node 版本、构建指纹（若在项目内）”。`buildProgram()` 用的是 `process.cwd()` 而非 `findProjectRoot(cwd)`，所以从 `packages/ui` 等子目录运行 `nex -v` 时虽然“在项目内”，指纹却缺失；同一 shell 的 `nex status` 又能通过向上发现找到项目。
- 触发条件: 在已建索引工程的任意子目录执行 `nex -v`。
- 实际行为（真实执行）:
  ```text
  $ cd <project> && node .../main.js -v
  anemia-cli 0.1.3
  node 22.16.0
  build bf_d6c6av2tb
  $ cd src && node .../main.js -v
  anemia-cli 0.1.3
  node 22.16.0
  ```
- 预期行为: 子目录同样显示 build 指纹（用 `findProjectRoot`）。
- 影响: 二进制自证/可复现信息在 monorepo 子目录缺失；用户可能误判为未建索引。
- 复现/证据: 上述两次 `-v`；`versionString` 调用点。
- 根因: 版本输出早于 context 创建，未复用项目根发现逻辑。
- 修复建议: `versionString({ projectRoot: findProjectRoot(process.cwd()) })`；补子目录 -v 测试。
- 状态: Open
- 复核: P3；静态+实测。

### ANX-E15 `build --budget-mb` 校验后被丢弃、`--rebuild` 从未读取
- Severity: P3
- Module / File: `packages/cli/src/cli.ts:487-495`（解析并校验 `budgetMb`，但从不赋值/传参）；`:503-511`（`buildWorkspace` 调用参数无 `budgetMB`）；`:478`（`--rebuild` 声明）、`:484-511`（action 从不读 `opts.rebuild`）；对照 `update` 在 `:577-587,604` 正确传 `budgetMB`
- 问题描述: docs/11 §11.3 给 `build` 列出 `--budget-mb` 与 `--rebuild`。实现中 `build --budget-mb 100` 只做合法性校验，值被丢弃；`--rebuild` 是死参数（build 本身即全量，但参数完全无效果）。`update` 的同名参数接线正确，形成同语义参数行为不一致。
- 触发条件: `nex build --budget-mb 1` / `nex build --rebuild`。
- 实际行为（静态推导 + 实测无差异）: 传入的预算不影响 `resources.budgetMB`/`estimatedPeakMB`（`buildWorkspace` 的 `budgetMB` 选项未被 CLI 设置）；`--rebuild` 与不带时输出结构相同。
- 预期行为: `--budget-mb` 传入 `buildWorkspace({budgetMB})`；`--rebuild` 若保留应显式说明“build 恒为全量”，否则删除。
- 影响: 资源受限环境无法用文档化参数限制单 root 预算；用户以为已限制。
- 复现/证据: 行号静态链；`buildWorkspace` 的 `BuildOptions.budgetMB` 存在（`packages/core/src/index/build.ts:240`）但 CLI 未用。
- 根因: build 与 update 的选项装配重复且不同步（copy-paste 漂移）。
- 修复建议: 统一两者 options 装配；build 传 `budgetMB`；删除 `--rebuild` 或映射到 `forceFull`（core 现仅用于 update）。
- 状态: Open
- 复核: P3；静态分析发现，修复后以 JSON `resources.budgetMB` 断言。

### ANX-E16 `references --depth <n>` 被接受但完全忽略
- Severity: P3
- Module / File: `packages/cli/src/cli.ts:937-946`（声明 `--depth <n>`）；`:947-970`（action 从不读取 `opts.depth`，也不传给 `queryReferences`）
- 问题描述: docs/11 §11.3 给 `references` 列出 `--depth <n>`。实现声明了该选项但查询/输出完全不使用，任何值（含非法值）都被静默接受。`impact/context` 的 `--depth` 有实际效果，`references` 成为空转参数。
- 触发条件: `nex references <sym> --depth 5` / `--depth abc`。
- 实际行为（真实执行）: `references format --depth abc --format json` exit 0，输出与不带 `--depth` 逐字节一致（同一 JSON）。
- 预期行为: 传入 core 的深度展开参数，或删除该选项并从 help/文档移除。
- 影响: 用户以为扩大了引用深度，实际结果不变；属帮助/契约误导。
- 复现/证据: 两次查询 cmp 相同；action 代码无 `depth` 引用。
- 根因: 选项声明与实现脱节（可能从 impact 复制）。
- 修复建议: 在 `queryReferences` options 中接入 depth（core 需支持）或在 CLI 删除；非法值按 E00。
- 状态: Open
- 复核: P3；静态分析发现。

### ANX-E17 无效枚举/数值在 `search --type`、`preflight --fail-on`、`impact --depth` 上被静默接受
- Severity: P3
- Module / File:
  - `packages/cli/src/cli.ts:978-981`（`--type <kind>`）与 `:991-1014`（不校验，原样传 core）
  - `packages/cli/src/cli.ts:1278`（preflight `--fail-on <level>` 声明）与 `:1287-1308`（从不读取/校验）
  - `packages/cli/src/cli.ts:1243`（impact `Number.parseInt(opts.depth)` 直接传，无范围/NaN 校验；对照 `:1448-1458` context 的 0..10 校验）
- 问题描述: 同为“枚举/数值参数”，`deps --type`、`api-diff/postflight --fail-on`、`similar/audit-duplicates --scope`、`context --depth/--context-lines` 都有 E00/64 校验，以上三处缺失：
  - `search --type bogus` 返回 0 条结果、exit 0（用户误以为真没有匹配）；
  - `preflight --fail-on bogus` 被完全忽略（preflight 说明写“accepted for symmetry; preflight is read-only”，但连值合法性都不校验）；
  - `impact --depth abc` → `NaN` → core 输出 `indirect.depth: null`（字段类型从 number 变 null），exit 0；`--depth 999` 被静默钳到 10。
- 触发条件: 上述非法值。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js search format --type bogus --format json   # exit 0, counts.total=0
  $ node .../main.js preflight src/index.ts --fail-on bogus      # exit 0
  $ node .../main.js impact src/index.ts --depth abc --format json
  exit 0; ... "indirect":{"count":0,"depth":null}
  ```
- 预期行为: 非法枚举/非整数 → E00/64 并列出合法值（与 deps/similar 等一致）；超出范围按文档报错或显式钳制并在输出中声明。
- 影响: 参数错误被伪装成“空结果”，尤其 `--type` 会让用户误判搜索无命中；JSON 字段类型不稳定。
- 复现/证据: 上述命令；`impact` 对 `--depth abc` 与默认输出对比（`depth:null` vs `3`）。
- 根因: 参数校验分散在各 action，未抽公共枚举/整数校验；部分选项是历史占位。
- 修复建议: 统一 `parseEnum/parseIntRange` 工具并用于所有命令；`preflight --fail-on` 要么实现要么删除。
- 状态: Open
- 复核: P3；静态+实测。

### ANX-E18 路径目标未规范化：绝对路径与反斜杠原样回显，违反 15.5
- Severity: P3
- Module / File: `packages/cli/src/cli.ts:1200-1213`（`deps` 输出 `target: result.target`）；core 返回用户输入原串；`packages/cli/src/render.ts:115-121`（locations 不做分隔符归一）
- 问题描述: docs/15 §15.5 要求“路径分隔符统一为 `/`、禁止输出绝对路径”。`nex deps <绝对路径>` 的 JSON `target` 原样保留 `C:/Users/.../src/index.ts`；`nex deps "src\\index.ts"` 原样保留反斜杠。同一次查询用正斜杠传入时 `target` 又是 `src/index.ts`，同一语义的字段值不唯一。
- 触发条件: 以绝对路径或 Windows 反斜杠路径作为 deps/impact/preflight 目标。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js deps "C:/Users/.../p1/src/index.ts" --format json
  {"target":"C:/Users/Anemia/AppData/Local/Temp/nex-E-audit/p1/src/index.ts","counts":{"total":4,...}}
  $ node .../main.js deps "src\\index.ts" --format json
  {"target":"src\\index.ts","counts":{"total":4,...}}
  ```
- 预期行为: 输出项目相对、正斜杠、与命中候选一致的 `target`（docs/11 §0.1.3 的 path-basis note 已能表达 cwd 解析，无需回显绝对输入）。
- 影响: 输出不可逐字节复现（同一文件不同写法不同输出）、泄漏机器绝对路径、下游按 target 做 key 时不一致。
- 复现/证据: 上述两条命令；`deps` 的 target 来自 core 的原始输入。
- 根因: 路径解析候选与输出字段没有分层（解析用规范化候选，输出回显原输入）。
- 修复建议: CLI/core 在结果中输出命中的规范化相对路径；对绝对输入保留解析证据到 `evidence.candidates[]` 而非 `target`。
- 状态: Open
- 复核: P3；实测+docs/15.5 对照。

### ANX-E19 `init` 的 lines 输出丢失候选排除原因；JSON 原因含绝对路径与 TS “Debug Failure”
- Severity: P3
- Module / File: `packages/cli/src/render.ts:276-290`（`initLines` 只渲染 rootId/rootPath/indexable/typecheck，不渲染 `reasons`）；`packages/cli/src/cli.ts:448-456`（原样透传 candidates 的 `reasons`）
- 问题描述: docs/22 §22.2 要求引导态列出候选根并说明“是否已建索引/可选择”；当某个 package 的 tsconfig 无效时，init 会把它从 `selected` 静默排除。JSON 候选里有 `reasons`，但默认非 TTY 输出（lines）不显示原因；JSON 的原因文本本身包含宿主机绝对路径与 TypeScript 内部 `Debug Failure. Expected ... === ...` 文案。
- 触发条件: `F14-multi-root` 中把 `packages/lib/tsconfig.json` 改成非法 JSON 后 `nex init --yes --no-typecheck`。
- 实际行为（真实执行）:
  ```text
  lines（默认非 TTY）:
  candidate f14-app ... indexable=true
  candidate f14-lib ... indexable=false        # 无原因
  candidate f14-ui ...  indexable=true
  selected f14-app, f14-ui
  JSON --no-write-config:
  {"rootId":"f14-lib",...,"reasons":[
    "Debug Failure. Expected C:/Users/Anemia/AppData/Local/Temp/.../tsconfig.json === C:\\Users\\...\\tsconfig.json. "
  ]}
  ```
- 预期行为: lines/pretty 也显示一句可操作原因（如 “tsconfig 解析失败: ...”，相对路径）；错误文本不得包含绝对路径或 TS 内部断言文案。
- 影响: 默认输出下用户不知道为什么某个 root 没被选中，容易误以为工具漏发现；JSON 原因泄漏路径且不可读。
- 复现/证据: 上述 init 两种输出；`initLines` 缺少 reasons 字段。
- 根因: renderer 未覆盖 `candidates[].reasons`；core discovery 把 TS 原始错误直接放入 reasons。
- 修复建议: renderer 增加 reasons（首条，截断）；discovery 对 tsconfig 错误做 E03 包装（相对路径+位置），不要透传 TS Debug Failure。
- 状态: Open
- 复核: P3；实测。

### ANX-E20 每次调用都在 stderr 打印 SQLite ExperimentalWarning，`main.ts` 的过滤器因打包 hoist 失效
- Severity: P3
- Module / File: `packages/cli/src/main.ts:5-9`（先 `removeAllListeners('warning')` 再动态 `import('./cli.js')`，本意过滤 SQLite 警告）；`packages/cli/dist/main.js:3`（打包后 `import {...} from 'anemia-core'` 被静态 hoist 到文件顶部）、`:3490`（`process.removeAllListeners("warning")` 在 core 已加载之后才执行）
- 问题描述: 源码用“先注册 warning 过滤器、再动态 import core”的顺序规避 `node:sqlite` 实验警告；tsup 单文件打包把 core 静态 import 提升到入口顶部，导致 `node:sqlite` 在过滤器执行前加载。结果每次 `nex` 调用 stderr 都出现 `ExperimentalWarning: SQLite ...`（`--quiet` 也无法抑制），并且 `process.removeAllListeners('warning')` 会清掉宿主/嵌入方（`packages/cli/src/index.ts` 导出 `run`）安装的 warning 监听。
- 触发条件: 任意命令（实测含 `--version`、`status`、`--quiet`）。
- 实际行为:
  ```text
  $ node .../main.js --version 1>/dev/null
  (node:62024) ExperimentalWarning: SQLite is an experimental feature and might change at any time
  (Use `node --trace-warnings ...` to show where the warning was created)
  ```
  stderr 每命令固定 2 行；stdout 不受污染（JSON 仍合法）。
- 预期行为: 与 `main.ts` 注释一致——SQLite 警告不出现；`--quiet` 下 stderr 干净；不得 `removeAllListeners('warning')` 影响宿主。
- 影响: 所有 CLI/new MCP stderr 日志被噪声污染；某些 MCP 客户端把 stderr 当错误日志，会造成“每次启动都有错误”的观感；embedding 场景行为不可控。
- 复现/证据: 上述命令；dist 源码行位置（3 vs 3490）。
- 根因: 打包入口顺序与源码意图不一致；过滤策略用全局 removeAllListeners 而非针对性过滤。
- 修复建议: 在 tsup 配置把 `node:sqlite` 相关 core 保持动态导入，或在 `bin` 入口最前面用 `process.on('warning')` + `process.noDeprecation`/`--no-warnings`（不可控）之外的方式；更稳妥：不用 `removeAllListeners`，改为只忽略 SQLite warning 且不影响其它监听（Node 默认打印仍会出现——需在 `package.json` bin 脚本加 `--no-warnings=ExperimentalWarning` 或构建两个入口，先 import 一个 warning-filter 模块）。补“stderr 不含 ExperimentalWarning”测试。
- 状态: Open
- 复核: P3；`node main.js --version 2>err` 断言 err 为空；同时验证不误删宿主监听。

### ANX-E21 兼容别名行为不一致：`query` 缺 search 专有参数；`mcp-config` 吞未知参数
- Severity: P3
- Module / File:
  - `packages/cli/src/cli.ts:1027-1053`（`query` 别名只声明 `[term]`，无 `--type/--path/--public/--internal`）
  - `packages/cli/src/cli.ts:1695-1712`（`mcp-config/agents/skill` 别名 `.allowUnknownOption(true).allowExcessArguments(true)`）
- 问题描述: docs/11 §11.1 规定兼容别名 `query → search`、`mcp-config → print mcp-config` 等；别名应等价。实际：
  - `nex query <term> --type fn` / `--path` / `--public` → E00 unknown option（search 均支持）；
  - `nex mcp-config --bogus` 静默忽略并 exit 0，而 `nex print mcp-config --bogus` 正确 E00/64。
- 触发条件: 按 search/print 的参数习惯调用别名。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js query format --type fn        # exit 64: unknown option '--type'
  $ node .../main.js mcp-config --bogus            # exit 0，输出正常配置
  $ node .../main.js print mcp-config --bogus      # exit 64: unknown option '--bogus'
  ```
- 预期行为: 别名复用同一 Command 定义/选项集；未知参数一致报错。
- 影响: 兼容承诺不成立；用户迁移脚本在别名下行为不同。
- 复现/证据: 上述命令；别名定义缺 options。
- 根因: 别名为简化实现单独 `program.command()` 创建，未共享 search/print 的 Option 定义。
- 修复建议: 用 `search` 的 options 数组/工厂生成 query；别名移除 `allowUnknownOption`（仅保留 `allowExcessArguments` 必要时）。
- 状态: Open
- 复核: P3；对比两组参数矩阵。

### ANX-E22 `--output-file` 对 `skipRender` 命令被静默忽略（status --json-schema / doctor --schema / --dump-vue-map）
- Severity: P3
- Module / File: `packages/cli/src/cli.ts:679-682`（status --json-schema 直接 `writeStdout`）、`:786-792`（dump-vue-map）、`:856-859`（doctor --schema）；`execute` 的 `skipRender` 分支 `:183-186` 直接返回，绕开 `:198-204` 的 outputFile 写盘
- 问题描述: docs/11 §11.2 全局 `--output-file <path>` 语义为“显式落盘；默认不写任何文件”。status/doctor 的 schema/vue-map 模式返回 `skipRender: true` 并在 action 内直接写 stdout，`--output-file` 被静默忽略：既不写文件也不报错。
- 触发条件: `nex status --json-schema --output-file out.json`、`nex doctor --schema --output-file cfg.json`。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js status --json-schema --output-file sch.json
  exit 0; stdout 7748 bytes; sch.json 不存在
  ```
- 预期行为: 写文件且 stdout 为空；或对这些模式明确支持/拒绝 `--output-file`（E00）。`print` 已有“禁止写文件”的显式 E00（`cli.ts:371-377`），可参照。
- 影响: 用户以为已落盘，文件不存在；CI 找不到产物。
- 复现/证据: 上述命令 `file_exists=no`；`skipRender` 早退分支。
- 根因: 直接写 stdout 的 action 与统一渲染层/落盘层分离，skipRender 绕开 output-file。
- 修复建议: 将 schema/vue-map 文本作为 `data` 走 renderOutput+outputFile（或用 format text），或在 `execute` 中对 `context.outputFile !== null && skipRender` 报 E00。
- 状态: Open
- 复核: P3；断言文件存在或明确错误。

### ANX-E23 源码入口（tsx）下 `print mcp-config` 指向 `src/cli.ts`，MCP 客户端无法用 node 启动
- Severity: P3
- Module / File: `packages/cli/src/cli.ts:284-288`（`entryScriptPath`：argv[1] 以 `.js/.cjs/.mjs` 结尾才用，否则回退 `import.meta.url`，即 `cli.js`/`cli.ts`，而不是 `main.ts`）
- 问题描述: 审计/开发常按任务说明用 `npx tsx packages/cli/src/main.ts` 运行源码。此时 `process.argv[1]` 是 `main.ts`（不匹配 `\.[cm]?js$`），`entryScriptPath()` 回退到 `import.meta.url` = `src/cli.ts`；`nex print mcp-config` 生成的 args 是 `[...,"src/cli.ts","mcp",...]`，`node src/cli.ts` 无法执行 TS（除非再带 tsx loader）。`doctor --mcp` 同样用 `process.argv[1]`（`cli.ts:743-746`）在源码模式会 spawn 失败。
- 触发条件: 从源码运行（tsx/ts-node）后执行 `nex print mcp-config` 或 `nex doctor --mcp`。
- 实际行为（真实执行，tsx）:
  ```text
  $ node node_modules/tsx/dist/cli.mjs packages/cli/src/main.ts print mcp-config --quiet
  args: ["D:/anemia-nexus/packages/cli/src/cli.ts","mcp","--project",...]
  ```
- 预期行为: 源码模式应指向实际入口（`argv[1]` 原样，或 `main.ts`），保证生成的配置可启动；至少不应把内部模块 `cli.ts` 当 entry。
- 影响: 开发/审计期 MCP 接入片段不可用；dist 用户不受影响，故 P3。
- 复现/证据: 上述输出；`entryScriptPath` 正则与回退；`probeMcpServer` 的 args `[options.entry,'mcp']`。
- 根因: 以扩展名猜测“可执行入口”，没有区分 bin shim 与源码入口；`main.ts` 的模块 URL 未暴露。
- 修复建议: 在入口模块设置 `process.env.NEXUS_ENTRY` 或用 `fileURLToPath(new URL('./main.js', import.meta.url))`（构建后即 dist/main.js）；源码模式允许 `.ts` 时返回 argv[1]。补 tsx 冒烟测试。
- 状态: Open
- 复核: P3；tsx 下实测。

### ANX-E24 数值参数用 `parseInt` 宽松解析，接受尾随垃圾/小数（`--width 12abc`、`--concurrency 2.9`）
- Severity: P3
- Module / File: `packages/cli/src/context.ts:82-92`（`parsePositiveInt` 用 `Number.parseInt(value,10)`）；`packages/cli/src/cli.ts:105-115`（`parseConcurrency` 同）、`:487-495`、`:578-587`、`:1503-1511`、`:1448-1458` 等
- 问题描述: docs/11 §11.2 要求 `--width` 为正整数、`--concurrency` 为 1..32 整数、`--top` 为 1..50 整数等。实现用 `parseInt`/`parseFloat` 前缀解析，`"12abc"→12`、`"2.9"→2`、`"10abc"→10` 均被接受，不报 E00；只有完全无法解析时才失败。
- 触发条件: `nex status --width 12abc`、`nex build --concurrency 2.9`、`nex context ... --context-lines 10abc`。
- 实际行为（真实执行）:
  ```text
  $ node .../main.js status --width 12abc        # exit 0
  $ node .../main.js build --concurrency 2.9     # exit 0，按 2 并发
  $ node .../main.js similar format --top 3abc   # exit 0
  ```
- 预期行为: 严格整数解析（`/^\d+$/` 或 `Number(...)` + `Number.isInteger`），非法值 E00/64。
- 影响: CI 变量拼接出错（如 `--concurrency ${N}ms`）被静默截断而非报错；与“非法值严格报错”的 11.4 精神不一致。
- 复现/证据: 上述命令；`parseInt` 代码。
- 根因: 复用 JS 宽松解析，未做格式校验。
- 修复建议: 抽公共 `parseStrictInt`（正则 + 范围）并替换；补非法格式用例。
- 状态: Open
- 复核: P3；实测。

---

## Info

### ANX-E25 `--color auto` 不参考 `TERM=dumb`（规范只承诺 TTY+NO_COLOR，故不判缺陷）
- Severity: Info
- Module / File: `packages/cli/src/context.ts:60-71`（`resolveColor` 仅看 NO_COLOR/FORCE_COLOR/isTTY）
- 说明: 在 `NO_COLOR` 未设置、`TERM=dumb` 且 stdout 为 TTY 时，pretty 仍输出 ANSI（实测 `env -u NO_COLOR TERM=dumb <tty-wrapper> status` ESC 计数 17）。docs/15 §15.7 只定义“TTY 且未设置 NO_COLOR”，因此实现与冻结规范一致；但常见惯例是把 `TERM=dumb` 视为无色终端，建议后续增强并在文档登记，不计为缺陷。
- 状态: Deferred/Info
- 复核: 无需修复。

### ANX-E26 `build/update` 的 `counts` 混用符号总数与引用解析数，`partial` 语义与 15.2 不同
- Severity: Info
- Module / File: `packages/cli/src/cli.ts:541-548`（build）、`:647-654`（update）
- 说明: `counts.total = symbols`（符号数）、`counts.certain = Σ coverage.resolved`（引用解析数）、`counts.partial = unresolved`（未解析引用数），三者单位不同；docs/15 §15.2 的 `counts.partial` 表示“部分结果”。机器消费者若按统一 envelope 解读会得到错误比例。属设计/口径问题，建议文档明确 build/update envelope 为独立形状，或输出 `symbols`/`references` 独立字段。
- 状态: Info（建议文档澄清或统一）
- 复核: 静态+JSON 对照（build：total 22 / certain 14 / partial 13）。

---

## 交叉引用（避免重复立案，供汇总时合并）

- `nex search` 200/100 条静默截断、`truncated=false`：**ANX-D02**（core），本轮实测复现（1200 函数工程返回 200，`counts.total=200`）；CLI 侧唯一增量是 ANX-E12（`--no-truncate` 未接线）。
- `nex mcp --watch` 在 stdin EOF 后不退出：**ANX-F04**（MCP）；本轮实测 `node main.js mcp --watch </dev/null` 2s 后仍存活，普通 `mcp` 正常退出。CLI 只是启动方（`cli.ts:1602-1648`），未单独编号。
- `status.buildFingerprint` CLI 恒为 null 而 MCP 有值：**ANX-G05**（跨包契约），不重复。
- `api-snapshot --root` 覆盖整份基线、丢其它 root：**ANX-D04**；与本条 ANX-E01（无任何 root 时空基线）不同触发条件，建议同区域一起修。
- `update` 在 committed 文件表不可读时判 fresh：**ANX-A07**；与 ANX-E02 的 status 假健康相关但代码路径不同。
- E05 把 not-covered/analysis-failed 合并：**ANX-D12**；ANX-E02/E10 引用其结论。
- context 游标不可消费：**ANX-D06**；与 ANX-E05（非 context 命令的伪游标）代码路径不同。

## 覆盖但未发现问题的负面结论（供复核）

| 检查项 | 结论 | 证据 |
|---|---|---|
| 参数互斥（`--root/--roots`、`search --public/--internal`、doctor 四模式、mcp `--read-only`+`--watch/--auto-bootstrap`、`init --force` 缺 `--yes`） | 均 E00/64，无漏判（除 ANX-E13 的 init 默认值假阳性） | 实跑矩阵 |
| 非法枚举 `--format/--color/--pager/--fail-on(postflight,api-diff)/--scope/--type(deps)/--threshold/--concurrency/--top/--report` | 均 E00/64，错误列出合法值 | 实跑矩阵 |
| 全局参数位置（命令前/后、`--format=json`、布尔 `--flag=value`） | 位置无关；布尔等号被 E00 拒绝；值型等号可用 | 实跑 |
| JSON 稳定性 | 同参数两次运行：status/search/references/deps/impact/context/preflight/api-diff/similar/audit-duplicates 及 lines 输出均逐字节一致 | `cmp` 全部 identical |
| 四格式无 ANSI（成功路径） | pretty/lines/json/markdown 成功率输出 ESC=0；`NO_COLOR=1` 与 `--color never` 生效、`--color always` 覆盖 NO_COLOR | 实跑 |
| 进度/诊断不污染 stdout | build/update 的进度、执行模式、git 提示全在 stderr；TTY 下 JSON stdout 可解析；`--quiet` 抑制进度（除 git 子进程 stderr 提示） | 实跑 |
| JSON 可解析（成功路径） | 实测 status/search/references/symbol/deps/impact/context/preflight/api-snapshot/api-diff/similar/audit-duplicates/verify/build/update 的 `--format json` 全部 `JSON.parse` 通过；错误路径在进入 context 后也是 JSON（早期错误例外见 ANX-E03）；`status --json-schema` 合法且与 `status --format json` 经 ajv 校验一致（去掉 2020-12 meta 后） | 实跑 + ajv v6 |
| 退出码 | 0 成功、1 阻断/索引错误、2 告警（impact/context/api-diff/audit-duplicates/postflight）、64 用法、70 内部（仅 ANX-E11 误用） | 实跑 |
| TTY vs 非 TTY | 默认格式 pretty vs lines 正确；`--width` 无效见 ANX-E12；`COLUMNS=60` 不改变输出（同一问题） | 实跑 |
| Windows 路径/unicode | 反斜杠目标可解析（但回显问题见 ANX-E18）；294 字符深路径、中文/日文/重音文件名、带空格与 unicode 的项目目录均正常 build/query/JSON | 实跑 |
| stdin 不挂起 | status/build/doctor（无 repair）/mcp（非 watch）在 stdin 打开不关闭或 EOF 时均不阻塞；仅 doctor --repair 见 ANX-E09、mcp --watch 见 ANX-F04 | 实跑 |
| 无残留进程/句柄 | build 后正常退出；doctor --mcp 子进程被回收；一次 Windows 下 SIGINT 投递实测未观察到遗留 node（MSYS `kill -INT` 投递时机不可靠，该结论强度弱；Linux/macOS 需 CI 复核） | 实跑（`tasklist` 与父 PID 核对；其它 node 为并发 Agent H 的 vitest） |
| 兼容别名等价 data | `query` 与 `search` 的 JSON 数据一致；`mcp-config/agents/skill` 与 `print ...` stdout 逐字节一致（选项集差异见 ANX-E21） | `cmp` |
| 空目录/无 tsconfig/无配置 | status 引导态、build/update E17+下一步、doctor 失败项、查询 E01/E17 均给出可复制命令 | 实跑 |
| 损坏 manifest | status exit 0、root=failed/staleness=failed，查询 E19，不返回旧数据 | 实跑（`{bad manifest`） |
| 多 root | 默认全 root 分组（`byRoot`/`[rootId]` 前缀）、`--root`/`--roots` 收窄、`--serial/--concurrency` 生效；query 默认 scope=all | F14 实跑 |
| `nex test` | 固定 E24/1、不伪造结果；`--help` 列出 [not implemented] | 实跑 |
| `print` 永不写文件 | `--output-file` 被 E00 拒绝；stdout 为唯一通道 | 实跑 + 既有测试 |

## 未覆盖/限制

- 未做真实 macOS/Linux 运行（仅 Windows 10 + Git Bash）；跨平台结论以文档能力与既有 CI 为准，建议 Agent G/CI 在 Linux 复核 ANX-E04（EPIPE）与 ANX-E09（stdin）两项与平台强相关的行为。
- 未构造 >10 万条引用/超大 Markdown 的渲染内存对照（`impact`/`preflight` 的 100/500 条渲染截断已由 docs/15 检查发现，归 core/审计域；CLI 侧只报参数不生效）。
- 未实跑 `api-diff` breaking/additive 门禁的完整矩阵（D01/D03 已由 Agent D 覆盖）；E01 只覆盖“空基线导致假绿”。
- 未测试真实交互 TTY（按键、Ctrl+C 于 mcp），mcp 生命周期归 Agent F。
- `nex` 版本号 0.1.3 与 `package.json`/根 workspace 一致（实测 `nex -v` = `anemia-cli 0.1.3`）。
