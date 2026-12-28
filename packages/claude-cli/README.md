# Claude Code CLI 插件

## 安装与源码

调用本机已安装、登录的 Claude CLI。先单独安装并登录 Claude Code，配置允许使用的工作目录；不等同于 Claude 交互终端通道。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-claude-cli，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-claude-cli"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 claude-cli 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/claude-cli/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-claude-cli)；实现源码在 [src-ts/plugins/claude-cli/](../../src-ts/plugins/claude-cli/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

通过后台的 npm 插件安装接口或 ABWeb 安装。

先在 daemon 所在用户下安装并登录 `claude`，然后在 abweb 配置已存在的绝对工作目录 `cwd`。可指定 `executablePath`，默认从 PATH 查找；`timeoutMs` 默认 240000。保存并启动后，在 AUN 或飞书通道关联本插件。

使用 CLI 本地默认模型及权限，不传模型覆盖或跳过审批参数。每对通道来源独立续聊，`/new` 开始新会话。停止仅终止本插件启动的任务；不关闭用户手动打开的 CLI。

目前支持文本，不支持附件传输和原生历史浏览。后台与用户终端的运行帐号或环境不一致时，需要为后台用户配置 CLI 登录、PATH 和目录权限。

## 共享技能

个人助理可将技能导出为 `name/SKILL.md` 和可选的 `references/` 目录。需要在 Claude Code 普通聊天中使用时，可由管理员将单个技能目录放入本插件 `cwd` 下的 `.claude/skills/`，或 daemon 运行账户的 `~/.claude/skills/`，再按当前 Claude Code 版本的规则重新发现技能。导出目录默认仅对 daemon 运行用户开放，其他账户访问时需管理员配置相应权限。本插件不负责复制或自动安装技能；技能可用的工具及执行权限由 Claude Code 自身决定。

## 个人助理模型来源

在个人助理的“配置模型”中选择本插件，保存为 `modelProvider: "plugin"` 和相应的 `modelPlugin`。该入口与普通聊天任务分开，不恢复或保存普通 CLI 会话，也不传 `--model`；继续沿用用户默认模型及登录。

Claude 模型调用使用 JSON Schema 和专用系统提示，明确宿主工具只作为待执行决策返回，关闭原生工具、MCP 与 hooks，并禁用会话持久化。CLI 不支持所需参数时明确失败，不回退到普通任务入口。结构化结果由个人助理校验后执行其白名单内的 Bridge 管理工具。此入口中的技能由个人助理读取并传入上下文，不依赖 Claude Code 自动发现。配置的工作目录及用户环境仍须可信。

## 远端任务 Ability

声明 `agent/task/run`，参数为 `{"task":"需要执行的自然语言任务"}`，在独立新会话中调用现有大模型并返回 `text`。需在 AUN 中验证 Provider 的 Owner、勾选发布此能力，并逐次确认执行；升级不会自动公开。任务可能读写文件、使用工具或访问网络，按目标 Agent 的权限执行。当前 Ability 仅交付文字，图片和文件仍使用原有聊天附件入口；后端返回附件时会明确提示尚未交付。
