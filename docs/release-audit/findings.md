# Anemia Nexus 正式版发布前审计 — 统一问题清单

> 基线 `9ae1f7ac6fb3745e0a47eab49899ec4a31a11243`；审计日期 2026-12-11。
> 状态取值：`Open`（确认未修复）、`Fixed`（已修复并有回归证据）、`Deferred`（暂缓，见 `deferred-issues.md`）、`FalsePositive`（经复核否定）。
> 详细证据见 `findings/agent-*.md`；本表为汇总视图。E/G/H 的条目在收到报告后追加。

## Independent Adversarial Testing（Agent H）

| ID | 级别 | 模块 | 摘要 | 状态 |
|---|---|---|---|---|
| ANX-H01 | P2 | Query/Status | 索引缺失/损坏/schema 不匹配时 symbol/references 报 E05「不存在」、search 静默空、status 仍 fresh | Open |
| ANX-H02 | P3 | Discovery | 仅含 `.vue` 的包无法 init/build（E15，误导为 tsconfig 无效） | Open（边界/文档） |
| ANX-H03 | P2 | Core Index | 参数/局部变量引用系统性 `dynamic-unresolved`（与 A08 同机制，合并处理） | Open（并入 A08） |

交叉验证结论：A01/A02/A03/B01a/B01b/B02/C01/C02/D01/D02/D03/D04/D05 共 **13/13 CONFIRMED**，0 REFUTED；修复轮后 A02 仍为 Partially Fixed（见 deferred-issues）。

## 统计（最终）

| 级别 | 数量 |
|---|---|
| P0 | 0 |
| P1 | 16 |
| P2 | 57 |
| P3 | 47 |
| Info | 11 |

> 计数口径：A17 + B13 + C19 + D20 + E26 + F18 + G15 + H3（H03 与 A08 合并计数；E 的 Info 2 项、G 的 Info 2 项、A/C/D/H 的 Info 合计 8）。修复后仍 Open 的 P1：A03、A04、D03、F02。

## Core Index & Symbol Identity（Agent A）

| ID | 级别 | 模块 | 摘要 | 状态 |
|---|---|---|---|---|
| ANX-A01 | P1 | Core Index | `package.json`/锁文件变化不参与失效与构建指纹，`update` 判 fresh 跳过 | Fixed |
| ANX-A02 | P1 | Core Index | 快路径在环境声明不在单文件程序内时写出与全量不等价的索引 | Fixed（含普通 `.ts` declare global 补强） |
| ANX-A03 | P1 | Core Index | 身份迁移证据制置信度（E1–E6/low/E21/successor）未实现，恒为 high | Deferred |
| ANX-A04 | P1 | Core Index | 就地签名修改：增量保留旧 ID、从零全量新建 ID，12.2 门禁不成立 | Deferred |
| ANX-A05 | P2 | Discovery | 嵌套 root 下 ignore/include 路径基准不一致（TS 用 project、Vue/样式用 root 相对） | Open |
| ANX-A06 | P2 | Discovery | `**/` glob 翻译错误，`**/generated/**` 漏掉根级目录 | Fixed |
| ANX-A07 | P2 | Core Index | committed 文件表不可读（DB 缺失/损坏）时 update 判 fresh 跳过 | Fixed |
| ANX-A08 | P2 | Core Index | 枚举成员引用被标 `dynamic-unresolved`（应 certain/heuristic） | Open |
| ANX-A09 | P2 | Core Index | 重载/声明合并多个 identity 只有一个收到引用 | Deferred |
| ANX-A10 | P2 | Core Index | 构建指纹不含 Vue 投影器/SFC 编译器版本 | Open |
| ANX-A11 | P2 | Config | configHash 不含 `experimental`/`workspaces`，与 docs/05 §5.8.1 矛盾 | Fixed |
| ANX-A12 | P2 | Core Index | 构建指纹未记录 `ignoreHash`/内置忽略基线（docs/12 §12.5） | Fixed |
| ANX-A13 | P2 | Core Index | `rootSetHash` 进入指纹但 update 不比较，根集合变化后指纹滞后 | Deferred |
| ANX-A14 | P2 | Core Index | Vue import 绑定使用位置锚定（含路径）symbolId | Deferred |
| ANX-A15 | P3 | Discovery | `readTsconfig`/`computeTsconfigHash` 忽略 `relativePath` 参数 | Open |
| ANX-A16 | P3 | Core Index | `unresolvedReason` 使用文档枚举外码；外部引用无逐条原因 | Open |
| ANX-A17 | Info | Core Index | DB `vue_file_meta.generated_at` 时间戳不在 12.2 确定性覆盖内 | Deferred |

## Graph / Dependency / Vue（Agent B）

| ID | 级别 | 模块 | 摘要 | 状态 |
|---|---|---|---|---|
| ANX-B01 | P1 | Graph | 外部 npm 导入被记为项目依赖/跨包边并污染 crossRootEdges/盲区 | Fixed |
| ANX-B02 | P1 | Vue | 模板 fallback 把按名匹配标为 certain（忽略 v-for/slot 作用域与别名重定向） | Fixed |
| ANX-B03 | P2 | Graph | 盲区清单缺 docs/08 §8.2 多类强制条目（provide/inject、事件总线等） | Deferred |
| ANX-B04 | P2 | Vue | 运行时对象语法/Options API 的 Props/Emits/Slots 静默为空且无降级 | Deferred |
| ANX-B05 | P2 | Graph | `.vue` `<script>` 内 CSS import 不产 style 边 | Fixed |
| ANX-B06 | P2 | Graph | `.vue` 裸导入经 baseUrl 解析时被静默丢弃 | Fixed |
| ANX-B07 | P2 | Core Index | `.nexus/tmp` 无启动清理，崩溃后影子文件长期残留 | Open |
| ANX-B08 | P3 | Vue | `__VLS_` 过滤仅按名字，无 generated-only 双判/E11 守卫 | Deferred |
| ANX-B09 | P3 | Graph | `.vue` script 相对路径上跳跨 root 记 `not-found`，与 ts-ast 不一致 | Open |
| ANX-B10 | P3 | Config | `style.html` / `vue.typeResolver` 被接受但无实现 | Deferred |
| ANX-B11 | P3 | Graph | 样式同名多扩展名提前判 `ignored` | Deferred |
| ANX-B12 | P3 | Vue | `symbol_map.engine/ref` 持久化每次构建随机 shadow token | Deferred |
| ANX-B13 | Info | Vue | capabilities/动态 import/defineModel/全局组件能力边界记录 | Deferred |

## Storage / Transaction / Recovery（Agent C）

| ID | 级别 | 模块 | 摘要 | 状态 |
|---|---|---|---|---|
| ANX-C01 | P1 | Storage | 丢弃 pending build 后 `symbol_id_history` 仍保留其变更 | Fixed |
| ANX-C02 | P1 | Storage | `pruneBuilds` 删除正在被读者使用的 committed build 行，查询静默空/部分 | Fixed |
| ANX-C03 | P2 | Storage | `ensureSchema` 在版本校验前执行 DDL，E06 前已部分改库 | Fixed |
| ANX-C04 | P2 | Storage | `buildWorkspace` 忽略 recovery `invalid`/`corrupt`，继续在 E19 库构建 | Open |
| ANX-C05 | P2 | Storage | recovery 删除同 pid 存活 indexing marker，构建期查询报 fresh | Open |
| ANX-C06 | P2 | Storage | 锁回收依赖 owner.json；取锁与写 owner 间崩溃留下约 10 分钟 E08 | Open |
| ANX-C07 | P2 | Storage | 历史表 PK + insert-or-ignore：内容回退时符号无 active 历史行 | Open |
| ANX-C08 | P3 | Storage | manifest/surface/workspace 原子写临时文件崩溃后永久残留 | Open |
| ANX-C09 | P2 | Storage | `.nexus/tmp` 跨进程全局清空 + 启动不清空，并发构建互删 | Open |
| ANX-C10 | P2 | Storage | recovery 把任意异常（SQLITE_BUSY 等）判 corrupt/E07 | Open |
| ANX-C11 | P3 | Storage | recovery 写路径不持 per-root 锁；seal flip 不校验行数 | Open |
| ANX-C12 | P3 | Storage | `clearStaleIndexingMarker` 删除 >30min 存活构建的 marker | Open |
| ANX-C13 | P3 | Storage | `countFiles`/`sampleFilePaths` 缺 build_id 过滤 | Open |
| ANX-C14 | P3 | Storage | 崩溃注入覆盖不足（worker 无 NEXUS_CRASH_AT、recovery 无注入点） | Open |
| ANX-C15 | P3 | Worker | 子进程 IPC 输出部分未做身份/范围校验 | Open |
| ANX-C16 | P3 | Storage | `history.ts` 的 applyHistory/readActiveHistory 为未使用死代码 | Open |
| ANX-C17 | P3 | Storage | 无 FOREIGN KEY；assertClosure 仅覆盖部分边 | Open |
| ANX-C18 | P3 | Storage | 查询路径把 schema 不匹配折叠为 E01（应 E06） | Open |
| ANX-C19 | Info | Storage | WAL + synchronous=NORMAL 的掉电耐久性边界 | Deferred |

## Audit / Query / Surface / Governance（Agent D）

| ID | 级别 | 模块 | 摘要 | 状态 |
|---|---|---|---|---|
| ANX-D01 | P1 | Surface/Audit | 按 root 受限的 Surface 差分把其它 root 全判 `root-removed` breaking | Fixed |
| ANX-D02 | P1 | Query | `nex search` 静默截断 200/100 且 `truncated=false`、counts 失真 | Fixed（分页游标仍缺，见 deferred） |
| ANX-D03 | P1 | Surface | api-diff 把参数顺序/返回收窄/参数放宽判 ambiguous，默认门禁放行 | Deferred |
| ANX-D04 | P1 | Surface | `api-snapshot --root` 用单 root 覆盖整份基线，丢失其它 root | Fixed |
| ANX-D05 | P1 | Audit | git path quoting 未解码，非 ASCII 路径改动被 postflight 静默丢弃 | Fixed |
| ANX-D06 | P2 | Audit | context 静默截断 tests/docs/similar 且 nextCursor 不可消费 | Deferred |
| ANX-D07 | P2 | Audit | preflight 与 `nex similar` 候选基准不一致（0.55/top10） | Deferred |
| ANX-D08 | P2 | Surface | manual internal 覆盖 package export 时无冲突提示 | Deferred |
| ANX-D09 | P2 | Surface | api-diff 读上次构建 surface，不检查陈旧度 | Deferred |
| ANX-D10 | P2 | Audit | Surface 证据不可用时 impact 风险下调且 per-root note 丢失 | Deferred |
| ANX-D11 | P2 | Audit | postflight 忽略未跟踪文件 | Deferred |
| ANX-D12 | P2 | Query | E05 把 not-covered/analysis-failed 合并为 not-found，无 reason 码 | Deferred |
| ANX-D13 | P2 | Audit | `readDependencies` 20000 上限 + 内存过滤，大仓库静默漏报 | Deferred |
| ANX-D14 | P3 | Audit | test-coverage-missing 固定标 introduced | Open |
| ANX-D15 | P3 | Audit | verify 摘要 4000 字符静默截断 | Open |
| ANX-D16 | P3 | Query | search 命中不带 match/score 标签 | Open |
| ANX-D17 | P3 | Audit | similar/reuse 用 `symbol.isPublic` 而非 Surface 归属 | Open |
| ANX-D18 | Info | Audit | duplicates 名称词干分桶可能漏编辑距离候选（heuristic） | Deferred |
| ANX-D19 | P3 | Audit | 多 root 的 impact/preflight docs 只保留第一个 root | Open |
| ANX-D20 | Info | Audit | 先重建后审计时符号归属 unidentified（规范允许） | Deferred |

## CLI / Rendering / UX（Agent E）

| ID | 级别 | 模块 | 摘要 | 状态 |
|---|---|---|---|---|
| ANX-E01 | P1 | CLI/Surface | 无已建 root 时 `api-snapshot` 写出空基线并退出 0，后续 api-diff 假绿 | Fixed |
| ANX-E02 | P2 | CLI/Status | 0 字节 index.db 时 `status` 报 ready/fresh，查询退化为 E05 | Open |
| ANX-E03 | P2 | CLI | 参数/启动期错误不遵守 `--format json` | Open |
| ANX-E04 | P2 | CLI | broken pipe（EPIPE）未捕获，打印堆栈退出 1 | Open |
| ANX-E05 | P2 | CLI | 全局 `--cursor` 对非 context 命令二次切片，余下数据不可达 | Open |
| ANX-E06 | P2 | CLI | 配置 `defaults.output.format` 读错键，从不生效 | Open |
| ANX-E07 | P2 | CLI | `status --root/--roots` 被忽略，未知 root 不报 E16 | Open |
| ANX-E08 | P2 | CLI | 裸 `nex` / `nex help <未知命令>` 零输出退出 0 | Open |
| ANX-E09 | P2 | CLI | `doctor --repair` 用 stdout TTY 判断交互，stdin 管道时阻塞 | Open |
| ANX-E10 | P2 | CLI | `deps` 对不存在目标退出 0，与 impact/context 的 E05 不一致 | Open |
| ANX-E11 | P2 | CLI | `--output-file` 失败映射为 E23/70 并泄漏绝对路径 | Open |
| ANX-E12 | P2 | CLI | `--width`/`--pager`/`--budget-hint`/`--no-truncate` 解析后无效 | Open |
| ANX-E13 | P2 | CLI | `init --root` 被误判与 `--roots` 互斥 | Open |
| ANX-E14 | P3 | CLI | `nex -v` 在子目录丢失 build 指纹 | Open |
| ANX-E15 | P3 | CLI | `build --budget-mb` 被丢弃、`--rebuild` 未读取 | Open |
| ANX-E16 | P3 | CLI | `references --depth` 被接受但忽略 | Open |
| ANX-E17 | P3 | CLI | 无效枚举/数值被静默接受 | Open |
| ANX-E18 | P3 | CLI | 路径目标未规范化，绝对路径/反斜杠原样回显 | Open |
| ANX-E19 | P3 | CLI | `init` lines 输出丢失排除原因；JSON 含绝对路径 | Open |
| ANX-E20 | P3 | CLI | 每次调用 stderr 打印 SQLite ExperimentalWarning（过滤器被 hoist 破坏） | Open |
| ANX-E21 | P3 | CLI | 兼容别名行为不一致（query/mcp-config） | Open |
| ANX-E22 | P3 | CLI | `--output-file` 对 skipRender 命令被忽略 | Open |
| ANX-E23 | P3 | CLI | tsx 源码入口下 `print mcp-config` 指向 src/cli.ts | Open |
| ANX-E24 | P3 | CLI | 数值参数 parseInt 宽松解析 | Open |
| ANX-E25 | Info | CLI | `--color auto` 不参考 TERM=dumb（规范未承诺） | Deferred |
| ANX-E26 | Info | CLI | build/update counts 混用符号总数与引用解析数 | Deferred |

## Cross-package / Build / Release（Agent G）

| ID | 级别 | 模块 | 摘要 | 状态 |
|---|---|---|---|---|
| ANX-G01 | P2 | CLI/Package | `anemia-cli` exports/types 指向可执行入口，d.ts 为空；`import('anemia-cli')` 会执行 CLI | Open |
| ANX-G02 | P2 | Release | `.changeset/config.json` baseBranch=master 而仓库是 main，`changeset status` 退出 1 | Open |
| ANX-G03 | P2 | Release | 四个 tarball 均缺 LICENSE/NOTICE/README 与 repository/homepage 元数据 | Open |
| ANX-G04 | P2 | Release | `tools/release/verify.mjs` 第 6/7 项漏掉 anemia-cli，G01 可在发布门禁下通过 | Open |
| ANX-G05 | P2 | CLI/MCP | CLI `status` 硬编码 buildFingerprint:null，MCP 同索引输出指纹 | Open |
| ANX-G06 | P2 | Docs/Release | 规范中的聚合包 `anemia-nexus` 不存在，也无推迟记录 | Deferred |
| ANX-G07 | P3 | CLI | SQLite ExperimentalWarning 过滤器被 tsup hoist 破坏，每次调用 stderr 告警 | Open |
| ANX-G08 | P3 | CLI/MCP | 版本字符串硬编码 0.1.3 与 'unknow' typo | Open |
| ANX-G09 | P3 | Docs | docs/runtime-api.md 声称使用 util.styleText，实现未用 | Open |
| ANX-G10 | P3 | Docs | docs/release/0.0.0.md 陈旧（0.0.0/2026-11-13，缺 worker.*，无 0.1.3 归档） | Open |
| ANX-G11 | P3 | Tooling | gate:dogfood 依赖 gitignored fixtures/local/anemia-ui，干净 clone 失败 | Open |
| ANX-G12 | P3 | CI | CI 缺 docs/03:59 承诺的 release smoke | Open |
| ANX-G13 | P3 | Build | 各包 typecheck 耦合到根 tsconfig，无法独立验证 | Open |
| ANX-G14 | Info | Packaging | core tarball 含内部 worker 入口（设计需要） | Deferred |
| ANX-G15 | Info | Release | 首次发布自洽基线，不构成跨版本兼容结论 | Deferred |

## MCP / External Integration（Agent F）

| ID | 级别 | 模块 | 摘要 | 状态 |
|---|---|---|---|---|
| ANX-F01 | P1 | MCP/Query | MCP search 静默截断 200/100，truncated:false、nextCursor:null | Fixed（与 D02 同源修复） |
| ANX-F02 | P1 | MCP | MCP 文本未消毒：源码 ESC 原样输出、换行可伪造 counts/staleness | Open |
| ANX-F03 | P2 | MCP | status 接受任意 root 并回显，吞 E00/E16 | Open |
| ANX-F04 | P2 | MCP | `--watch` 下 stdin EOF 后不退出，watcher 继续可写索引 | Open |
| ANX-F05 | P2 | MCP | noop refresh 仍改写 workspace.json 却声称 "wrote nothing" | Open |
| ANX-F06 | P2 | MCP | `--read-only` 查询仍创建/修改 `-shm/-wal` | Deferred |
| ANX-F07 | P2 | MCP | references 默认排除 heuristic、counts.heuristic=0 无提示，描述称 Complete | Deferred |
| ANX-F08 | P2 | MCP | format Schema 非 enum，与 14.1.5#1 相反 | Open |
| ANX-F09 | P2 | MCP | lines 响应缺 22.2 mode 首行；notReady 缺完整性字段 | Open |
| ANX-F10 | P3 | MCP | 输出 Schema 全 optional | Open |
| ANX-F11 | P3 | MCP | status.coverage 缺 fileCoverage/unresolvedRate | Open |
| ANX-F12 | P3 | MCP | watchError 从不暴露 | Open |
| ANX-F13 | P3 | MCP | refresh 无 roots；roots:[] 放宽为全部 | Open |
| ANX-F14 | P3 | MCP | context counts.certain 与 certain source 条目不一致 | Open |
| ANX-F15 | P3 | Adapter | adapter-vue 空占位；AGENTS §5 称已实现 | Open |
| ANX-F16 | P3 | MCP | 入参无长度上限、大响应无预算 | Open |
| ANX-F17 | Info | MCP | self.packageName/binaryPath/projectRoot 展示值不直观 | Deferred |
| ANX-F18 | Info | MCP | SDK 允许未 initialize 直接 tools/call | Deferred |
