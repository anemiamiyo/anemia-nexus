# skills/

本目录存放 Anemia Nexus 的 Agent Skill，供其他开发者复制到自己的 Agent 平台。

| 目录 | 用途 |
| --- | --- |
| [`nexus/SKILL.md`](nexus/SKILL.md) | 通过 MCP 使用 Anemia Nexus 的唯一流程：8 个工具、MCP-only 纪律、变更审计边界 |

## 安装

Skill 不会被工具自动安装；`nex print skill` 只打印同一份内容，不写文件。

```bash
# dsh（本仓库验证过的路径）
mkdir -p ~/.dsh/skills
cp -r skills/nexus ~/.dsh/skills/nexus

# 其他平台：按平台文档放到其 skills 目录，目录名保持 nexus
```

安装后先确认平台里能看到 `nexus` 技能，再让它调用 MCP `status`。**Skill 与 MCP 必须成对使用**：Skill 只描述流程与纪律，数据只能来自 MCP 工具；不要在该 Agent 中同时允许 `nex` CLI。

## 约定

- 只收录 MCP-only 的流程，不复制错误码表、索引内容或平台配置路径。
- 修改 `nexus/SKILL.md` 后，`nex print skill` 会自动打印新内容（仓库内同源）；`packages/cli` 只在没有仓库副本时使用内置最小版本。
- 不在 Skill 中承诺「完整调用图」「零漏报」等超出索引范围的结论。
