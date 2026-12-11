# npm 发布操作

> 适用版本：1.0.0
> 目标 registry：**https://registry.npmjs.org/**
> 当前状态：4 个包已完成打包与隔离安装验证，**尚未真实发布**。

## 0. 发布前必须确认

1. 有 npm 账号，并已开启 2FA（发布时按提示输入 OTP）。
2. 当前机器的 npm 全局 registry 是镜像（`https://registry.npmmirror.com/`），**发布时必须显式指定官方 registry**，否则会推送到镜像配置并失败。
3. 待发布名称在官方 registry 可用。准备时已检查：

   ```bash
   for n in anemia-core anemia-cli anemia-mcp anemia-adapter-vue; do
     npm view "$n" version --registry=https://registry.npmjs.org/
   done
   ```

   全部返回 `E404 Not found` 表示名称可用。若返回版本号，说明名称已被占用，需要先改包名。

4. 工作区干净，且 1.0.0 的验证记录已更新（`docs/release/1.0.0.md`）。

## 1. 登录官方 registry

```bash
npm login --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/
```

`npm whoami` 必须返回你的 npm 用户名。若使用 token，可设置：

```bash
export NPM_TOKEN=...          # 不要写进仓库
npm config set //registry.npmjs.org/:_authToken "$NPM_TOKEN"
```

CI 发布建议使用 npm Automation token 或 Trusted Publishing（OIDC），不要提交 `.npmrc` 凭据。

## 2. 发布前门禁

从仓库根目录执行：

```bash
npm ci
npm run build
npm run typecheck
npm run lint
npm run format:check
npm test
npm run gate:incremental
npm run gate:dogfood
node tools/release/verify.mjs
```

全部 exit 0 后再继续。至少检查一次 tarball 内容：

```bash
npm pack -w anemia-core --dry-run
npm pack -w anemia-cli --dry-run
```

确认包含 `dist/`、`LICENSE`、`NOTICE`、`README.md`，不包含 `src/`、`test/`、`.nexus/`、`node_modules/`。

## 3. 发布顺序

依赖必须先发布：`anemia-core` → `anemia-mcp` → `anemia-cli` → `anemia-adapter-vue`。`anemia-cli` 依赖前两个包；`anemia-adapter-vue` 独立，可最后发布。

```bash
# 1) 核心
npm publish -w anemia-core --access public --registry=https://registry.npmjs.org/

# 2) MCP 服务
npm publish -w anemia-mcp --access public --registry=https://registry.npmjs.org/

# 3) CLI（nex / anex / anemia）
npm publish -w anemia-cli --access public --registry=https://registry.npmjs.org/

# 4) Vue 占位包（可不发；它不导出 adapter API）
npm publish -w anemia-adapter-vue --access public --registry=https://registry.npmjs.org/
```

说明：

- 包都是非 scoped 包，`--access public` 是默认值，显式写出便于审计。
- 出现 2FA 提示时输入当前 OTP；也可加 `--otp=123456`，但不要把 OTP 写进脚本或历史。
- 若中途失败，已成功的包不会回滚；修复后从失败的那个包继续即可。依赖版本已经固定为 `1.0.0`。
- `anemia-adapter-vue` 目前是明确声明的兼容占位包。如果不希望发布占位实现，跳过第 4 步；这不影响另外三个包。

## 4. 发布后验证

```bash
npm view anemia-cli version --registry=https://registry.npmjs.org/
npm view anemia-core@1.0.0 dist.tarball --registry=https://registry.npmjs.org/

mkdir -p /tmp/nex-smoke && cd /tmp/nex-smoke
npm init -y
npm install anemia-cli@1.0.0 --registry=https://registry.npmjs.org/
npx nex --version
npx nex init --yes
npx nex build
npx nex status
npx nex doctor --mcp
```

再验证一次 MCP 配置生成（在任意项目根目录）：

```bash
npx nex print mcp-config --client claude
npx nex print agents
npx nex print skill
```

确认：

- `nex --version` 输出 `anemia-cli 1.0.0`，无 Node ExperimentalWarning。
- `init → build → status` 成功，`status` 为 ready / fresh。
- `doctor --mcp` 握手成功，tools=8。
- `print mcp-config` 输出可直接使用的 `mcpServers` JSON。

## 5. 打 tag 与 GitHub Release

发布成功后：

```bash
git tag -a v1.0.0 -m "anemia-nexus 1.0.0"
git push origin main --tags
```

在 GitHub 上创建 Release，标题 `v1.0.0`，说明可直接引用 `CHANGELOG.md` 的 1.0.0 段落。若使用 `gh`：

```bash
gh release create v1.0.0 --title "Anemia Nexus 1.0.0" --notes-file docs/release/1.0.0.md
```

## 6. 后续版本

本仓库使用 changesets：

```bash
npx changeset add            # 选择包与语义化级别，写变更说明
npx changeset version        # 更新版本号与 CHANGELOG
npm run build
npm test

# 让 changeset publish 使用官方 registry（Windows PowerShell 用 $env:npm_config_registry=...）
npm_config_registry=https://registry.npmjs.org/ npx changeset publish
```

`changeset publish` 会按依赖顺序发布并创建 tag。发布前确认 `anemia-core`、`anemia-mcp`、`anemia-cli` 的内部依赖版本已经同步更新。根目录的 `npm run release` 只是 `build + changeset publish`，同样需要先设置 `npm_config_registry`。

## 7. 回滚与补救

- 优先使用 `npm deprecate` 提示用户升级，而不是删除版本：

  ```bash
  npm deprecate anemia-cli@1.0.0 "请升级到修复版本" --registry=https://registry.npmjs.org/
  ```

- npm 允许在发布后 72 小时内、且没有依赖方时执行 `npm unpublish <pkg>@<version> --force`；该操作不可逆，不作为常规回滚手段。
- 如果只是 README 或元数据错误，发布一个 patch 版本即可，不要覆盖已发布内容。

## 8. 发布检查清单

- [ ] `npm whoami --registry=https://registry.npmjs.org/` 返回用户名
- [ ] 官方 registry 上 4 个名称可用
- [ ] `npm ci && npm run build && npm test` 通过
- [ ] `node tools/release/verify.mjs` 通过
- [ ] `npm pack --dry-run` 清单正确
- [ ] 按 core → mcp → cli → adapter 顺序发布
- [ ] 临时目录安装 `anemia-cli@1.0.0` 成功，CLI 与 MCP 冒烟通过
- [ ] `git tag v1.0.0` 并推送
- [ ] GitHub Release 已创建
