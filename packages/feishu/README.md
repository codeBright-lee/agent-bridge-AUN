# 飞书通道插件

## 安装与源码

连接飞书机器人消息通道。先准备并配置飞书应用凭据和办公 Agent 关联；凭据不要写入命令行或仓库。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-feishu，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-feishu"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 feishu 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/feishu/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-feishu)；实现源码在 [src-ts/plugins/feishu/](../../src-ts/plugins/feishu/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

在管理页面打开飞书通道的设置页，点击「创建飞书机器人」。页面会显示二维码和创建链接，授权完成后自动保存凭据并连接。随后在「关联 Agent」表单选择本地 Agent。

1. `POST /api/plugins/feishu/setup/begin`，响应中的 `url`（兼容字段 `qr_url`）即飞书授权 URL，`qr_image` 为 PNG 二维码 data URL。
2. 用户打开 URL 完成授权。
3. 按 `interval` 秒间隔轮询 `POST /api/plugins/feishu/setup/poll`，提交第一步返回的 `device_code`；完成后插件会保存 `app_id/app_secret`。凭据不会出现在响应中。
4. 重载飞书插件，插件通过长连接接收文本消息，并将消息转发到已启动的本地 Agent 插件。

也可以直接配置飞书开放平台应用的 `app_id` 和 `app_secret`。通过配置中的 `agent_plugin` 或管理界面的绑定功能指定目标 Agent。

可以保存多个机器人。设置页按 App ID 显示每个机器人的连接状态和关联 Agent；每个机器人独立建立飞书长连接，消息和回复使用收到消息的同一机器人。旧版顶层 `app_id/app_secret` 会作为第一条机器人配置读取。不同机器人和 AUN 身份即使关联同一个 Agent，也使用各自的会话；通道会话列表可在 ABWeb 的「通信记录」中查看。

保存后 App Secret 以密码掩码保留在输入框，刷新或重连无需再次复制。掩码仅代表后台已保存密钥，状态接口不会返回真实密钥。更换 App ID 时需要填写对应的新密钥。扫码授权完成后自动保存两项凭据并连接；连接失败会显示具体原因，不影响已保存的凭据。

飞书应用需要开启机器人能力和接收消息事件权限。插件默认使用飞书中国区 API，可通过 `api_base` 指定其他区域地址。

## CLI

`aba feishu status` 查看通道连接状态，`aba feishu list` 查看机器人及其关联 Agent，`aba feishu agents` 列出当前已启动的 Agent 插件。机器人关联命令为 `aba feishu bind <bot-id> <plugin-id>`，解除关联为 `aba feishu unbind <bot-id>`；解除关联会保留机器人凭据。
