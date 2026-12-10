# 修复计划（Lead 排期，Round 2）

> 依据：Agent A/B/C/D 已确认发现 + H 独立复核结果。原则：最小修复、不弱化保证、先 P1。
> 文件所有权：同一文件同一时间只有一名修复负责人。

## 修复批次 1（可直接安全修复）

| 编号 | 级别 | 文件所有权 | 修复要点 | 回归测试 |
|---|---|---|---|---|
| ANX-A01 | P1 | agent-a: `index/invalidation.ts`, `index/fingerprint.ts`, `index/build.ts`, `store/manifest.ts` | 将 `package.json` + workspace 锁文件内容哈希纳入 `RootChangeInput`、`classifyRootChanges`（变化 → full）与 `BuildFingerprintFields`；manifest 增可选 `packageHash` | 编辑 `package.json` 依赖后 update 必须重建，fingerprint 变化 |
| ANX-A02 | P1 | agent-a: `index/fastpath-runtime.ts` | 单文件 tsconfig 的 `files` 追加 root tsconfig 中的全部 `.d.ts`；守卫若发现变更 document 出现项目定义/未知符号解析失败则回退 | globals.d.ts + body-only 引用，fastpath 结果与 from-scratch 全量等价 |
| ANX-B01 | P1 | agent-b: `graph/dependencies.ts`, `graph/cross-root.ts` | 解析为 `isExternalLibraryImport` 且不是已知 workspace 包（`CrossRootResolver.hasPackage === false`）时直接跳过，不产边/不计数；单 root 的 node_modules 分支同样排除 | 单 root + 外部依赖、monorepo 提升依赖、workspace 包跨 root 三种夹具 |
| ANX-B02 | P1 | agent-b: `vue/template-fallback.ts`（+ 更新 `test/vue-fallback.test.ts` golden） | 名字匹配的 fallback 边一律 `heuristic`（含 required prop），与 docs/08 §8.1.1 和 references.ts 对齐 | v-for 别名遮蔽 required prop 不再产 certain |
| ANX-C02 | P1 | agent-c: `store/read.ts` | `openReadStore` 打开后 `BEGIN` 只读事务并保持到 close，钉住 committed 快照；错误路径 ROLLBACK | 长读者 + 两次后续 build，读者结果不变且完整 |
| ANX-D04 | P1 | lead: `surface/service.ts`, `cli.ts` | `api-snapshot --root` 不得丢弃其他 root：以既有 baseline 其他 root 为底合并，或拒绝。推荐合并并重算 surfaceHash | 两 root baseline → `--root` 更新其一 → 另一 root 不丢失 |
| ANX-D05 | P1 | lead: `audit/git.ts` | 使用 `git diff --name-status -z`（NUL 分隔）解析，正确处理非 ASCII / 特殊文件名；rename 两路径 | `按钮.ts` 变更被 postflight 识别 |
| ANX-D02 | P1 | lead: `query/service.ts` | 截断时 `truncated=true`、counts.total 用截断前总数、nextCursor 语义正确（或按预算返回错误 E10） | 230 文件/大量符号夹具，truncated 与 total 正确 |
| ANX-D01 | P1 | lead: `surface/service.ts` | root 作用域 diff 时把 baseline 裁剪到同一 root，禁止把兄弟 root 报 `root-removed` | 两 root，仅改一个，`postflight --root` 不误报 breaking |

## 批次 2（P2，按风险与收益）

| 编号 | 级别 | 文件所有权 | 修复要点 |
|---|---|---|---|
| ANX-A06 | P2 | agent-a: `discovery/ignore.ts`, `discovery/roots.ts`, `index/invalidation.ts` | 修 `**/` glob 语义（`**/` → `(?:.*/)?`），三处统一 |
| ANX-A07 | P2 | agent-a: `index/invalidation.ts`, `index/build.ts` | committed 文件表不可读（DB 缺失/损坏）时不得判 fresh → full 或 E07/E19 |
| ANX-A11 | P2 | agent-a: `config/merge.ts` | configHash 纳入 `experimental` 与 `workspaces`（与 docs/05 §5.8.1 一致） |
| ANX-A12 | P2 | agent-a: `index/fingerprint.ts`, `index/build.ts` | 指纹记录 ignoreHash（含内置基线摘要） |
| ANX-C03 | P2 | agent-c: `store/db.ts` | 先读 schema_version，不匹配直接 E06；空库才执行 DDL |
| ANX-C01 | P1 | agent-c: `store/commit.ts`, `store/recovery.ts` | 丢弃 pending 时按 committed 符号集合回滚历史（恢复被 retire 的、删除仅 pending 引入的 active 行） |
| ANX-B05 | P2 | agent-b: `graph/dependencies.ts`/`graph/style.ts` | Vue `<script>` 的样式 import 产 style-import 边 |
| ANX-B06 | P2 | agent-b: `graph/dependencies.ts` | `.vue` 解析支持 baseUrl；paths 无 baseUrl 时相对 tsconfig 目录；失败登记 not-found |
| ANX-C04 | P2 | agent-c: `index/build.ts`/`store/recovery.ts` | invalid → E19；corrupt → E07；显式 repair 才重建 |
| ANX-C05 | P2 | agent-c: `store/recovery.ts` | 同 pid 存活 marker 不删除 |
| ANX-B07/ANX-C09 | P2 | agent-b/agent-c 择一 | build/update 启动时清理 `.nexus/tmp` 过期 token；结束只清本次 token |

## 不修复（架构裁定 / 超出安全修复范围）

| 编号 | 级别 | 原因 |
|---|---|---|
| ANX-A03 | P1 | 身份迁移 E1–E6 证据子系统整体缺失，涉及持久化模型与身份语义，须按 docs/20 §20.6 架构裁定 |
| ANX-A04 | P1 | 12.2 与 5.2.5.10 规范冲突（有历史/无历史两条 ID 推导路径），须架构裁定 |
| ANX-A09 | P2 | 重载 identity 1:N 映射需重定义 symbolId canonical |
| ANX-A14/B12 | P2 | import 绑定位置锚定 ID 需重定义边界 canonical |
| ANX-A13 | P2 | 5.8 与 5.11 规范冲突（rootSetHash 是否进入指纹） |
| ANX-B03 | P2 | 盲区清单需按 docs/08 §8.2 建立完整 reason 注册表，属功能补齐 |
| ANX-B04 | P2 | 运行时对象语法/Options API Props 解析属功能补齐（至少应登记 degradation） |
| ANX-B08 | P3 | `__VLS_` 双判 + E11 守卫，需与 Vue 管线一起评审 |
| ANX-D03 | P1 | API diff 语义分级需按 docs/06 §6.4 重写签名比较器（保守当前不误报 additive，但漏报 breaking） |
| ANX-D06–D13 | P2/P3 | 见 findings；按风险排入后续版本 |
| ANX-C06–C18 | P2/P3 | 见 findings；C08/C11 等崩溃边角与测试覆盖 |

## 验证门禁（修复后必须执行）

1. `npm run typecheck` 退出 0。
2. `npm run lint` 退出 0。
3. `npx vitest run packages/core/test/<targeted>.test.ts` 全部通过。
4. `npm test` 全量通过（审计取证用 `asserts current defect` 测试文件在修复后必须移出 vitest glob 或改为断言修复后行为）。
5. `npm run build` 成功；`npm pack --dry-run` 文件清单无回归。
6. 确定性：同一源码两次 build 的 buildFingerprint 与规范化输出一致。
7. 增量：修复涉及的场景（package.json 变更、fastpath、外部依赖）增量 vs 从零全量等价。
