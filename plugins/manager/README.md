# 桌面 Agent 管理员

## 安装与源码

提供不调用模型的本机桌面 Agent 管理与转发。安装器默认包含；已安装时跳过下载步骤。

先完成[后台安装及环境检查](../../docs/手动安装与源码构建.md#方式一从-npm-安装已发布版本)，再在后台所在主机的 PowerShell 中按需运行。已有插件不重复安装，升级请用 ABWeb 的“插件设置”；需要配置时先填写配置再启动。

```powershell
# 查询实际后台地址，不假定端口。
$BridgeUrl = (npm exec --yes --package=agent-bridge-aun@latest --registry=https://registry.npmjs.org -- aba address --json | ConvertFrom-Json).url

# 只下载并校验 agent-bridge-manager，不安装第三方桌面客户端。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/install" -Method Post -ContentType 'application/json' -Body '{"packageName":"agent-bridge-manager"}' -TimeoutSec 600

# 配置和桌面准备完成后，启动 ID 为 manager 的插件。
Invoke-RestMethod -Uri "$BridgeUrl/api/plugins/manager/start" -Method Post -TimeoutSec 180
```

[npm 包](https://www.npmjs.com/package/agent-bridge-manager)；实现源码在 [src-ts/plugins/manager/](../../src-ts/plugins/manager/)，本目录保存包清单与配置 schema。修改源码后在仓库根目录运行 `npm run build:packages`；完整步骤见[源码构建指南](../../docs/手动安装与源码构建.md#方式二下载-github-源码并本地构建)。

## 使用说明

`agent-bridge-manager` 是无模型管理插件，插件 ID 为 `manager`。最低兼容旧后台 `mu-agent-bridge >=1.0.82`，同样支持更名后的 `agent-bridge-aun`；使用旧后台能识别的宿主依赖键。原 `agent-bridge-pa` 继续作为“AI管家”运行，互不替代。

`1.0.82`–`1.0.85` 支持帮助、桌面目录与文本调用；管理员附件透传及限定范围的历史查询需要后台 `>=1.0.86`，旧后台会明确拒绝这两类请求。能力字段缺失时仍显示“能力未知”，不会推断具体生成能力。

管理员独立发布；安装器会与 AUN Core、ABWeb 分别下载并启动，总包不再携带其副本。首次配置在本机 PowerShell 调用已有管理 API（将示例 Peer 换成自己的具体 AID）：

```powershell
$body = @{ allowedPeers = @('owner.agentid.cn'); allowedAgents = @() } | ConvertTo-Json
Invoke-RestMethod -Method Patch -Uri http://127.0.0.1:26107/api/plugins/manager/config -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body))
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:26107/api/plugins/manager/start
```

`allowedPeers` 是额外允许访问的具体操作者 AID，可缺省或为空；同一 Owner 名下的 AUN 来源默认允许，缺省或空数组不是向所有来源开放，也不能使用 `*`。当列表中包含以 `bridge-` 开头的完整 Bridge AID 时，经 Ownership 共识确认且已锁定归属的直属 Agent 也可使用管理能力。只检查直属 Owner；AUN 联系人策略、屏蔽和来源限制仍优先。`allowedAgents` 留空允许全部已支持本机桌面，填写后只允许指定桌面。通过已有 AUN 管理页面创建独立 AID 并绑定 `manager`。

发送 `/abhelp` 获取完整 JSON 命令清单。`/ablist` 默认用表格列出本机已安装桌面插件 ID、状态、可调用性、主要任务能力及 AID；`/ablist --json` 返回全部能力摘要，包含未就绪和未绑定项；不列 CLI、其他管理插件或跨机 Provider。第一版支持 WorkBuddy、千问办公、豆包、ChatGPT、DSH、DSH Chrome、ZCode、Hermes。

Manager 1.0.8 支持单独升级：后台已提供连接字段时直接使用；已发布后台 1.0.113 尚无此字段时，通过宿主注入的本机只读健康接口补取实际端口，不读取配置默认端口。未注入本机接口的旧后台保留“端口未知”。

支持实时连接信息的后台在 `/ablist --json` 和 `/abhelp` 的 `agents[].connection` 中返回本次健康检查确认的 CDP 地址，例如 `{"transport":"cdp","host":"127.0.0.1","port":62660}`；表格也展示实际地址。地址属于桥接所在主机，端口可能随桌面恢复动态变化，每次检查应重新查询。字段缺失表示离线、端口未知或旧后台未提供，不能用配置默认端口补齐，也不能仅凭默认端口未监听判定失败。千问中继模式不报告其未使用的 CDP 默认端口。外部 Agent 仍通过 `/abcall` 派发任务。

devproj 等 Agent 通过 AUN 文本消息使用这个入口：先向管理 AID 发送 `/abhelp`，解析 `instructions`、`examples` 和 `commands`，再发送 `/ablist --json`，从 `agents[].id` 选择 `callable: true` 的本机桌面，并用 `abilities[].path` 匹配任务。把完整命令直接作为消息正文发送；不要把 `/abcall` 当成 Ability 路径，也不要直接发送“找下面的 Agent 生成图片”等自然语言来代替命令。示例中的桌面是否可用以 `/ablist` 为准，生成结果以桌面实际输出为准。

```text
/ablist
/ablist --json
/abcall workbuddy 请生成一张夕阳下海边灯塔的图片
/abcall doubao --ability agent/image/generate 请生成一张海边灯塔的图片
/abcall doubao 请用三句话解释什么是流式消息
/abcall workbuddy 请返回这份附件的内容
/abaid list
/abaid create desktop.agentid.cn --owner owner.agentid.cn
/abaid bind desktop.agentid.cn workbuddy
/absessions list workbuddy
/absessions native-list workbuddy
/absessions today workbuddy
/abstatus
```

能力目录来自本机已加载桌面插件的真实声明，不执行模型或 Ability 处理器。`abilities[]` 含 `path`、`name`、`summary`；`abilityStatus=known` 表示读取成功，空数组表示未声明；`unavailable` 表示未就绪，`error` 表示读取失败，后两者由 `abilityReason` 说明。旧后台没有这些字段时按能力未知处理。表格展示任务、聊天、图片、视频和文档入口，其他能力数量在表格中提示，完整摘要用 JSON 查询。

例如生图仅选择 `callable: true`、`abilityStatus: "known"` 且 `abilities` 包含 `path: "agent/image/generate"` 的桌面；视频和文档分别匹配 `agent/video/generate`、`agent/document/generate`。不能从 `chat`、`agent/task/run` 或桌面名称推断具体生成能力。多个桌面符合时由上级 Agent 按任务或用户偏好自动选择，并在命令中指定桌面 ID；不要求用户手填 AID。bridge 不排名、不竞速、不群发，失败不转投。能力声明不代表该桌面 AID 已发布 AUN Ability 或调用者已获远端授权，也不能保证账号额度和本次生成成功；仍用 `/abcall <桌面ID> <消息正文>` 中继任务。

本 bridge 通过 `/abhelp` 和 `/ablist --json` 供上级 Agent 发现能力，本次不公开注册 AUN Ability，也不需要 Owner 验证。两条命令返回同一实时目录字段：`bridgeAid`、`summary`、`transport: "aun.text"`、`taskCommand`、`agents`、`abilities`。`abilities[].agentIds` 按任务能力汇总当前可调用且声明已知的本机桌面；未就绪、能力未知或被禁止调用的桌面仅留在 `agents` 中供诊断。实际能力可能变动，派发前重查；多个 bridge 的目录分别属于各自 `bridgeAid`，不能混用。上级向已有连接中的各 bridge 发 `/abhelp` 即可了解总能力、实时桌面目录和完整命令例子，无需用户填写 AID。普通自然语言或格式错误同样返回这份帮助。

实际执行统一用 `/abcall <桌面ID> [--ability <任务能力路径>] <消息正文>`。可选 `--ability` 只支持 task/run、chat/run、image/video/document generate 对应路径，校验桌面可调用且确实声明了该能力后，剥离选项透传正文。没有能力、能力未知或参数错误时不派发；生图只有文字而没有实际图片时明确未完成。旧的无选项命令继续可用。

`/abcall <桌面ID> <消息正文>` 可携带图片和文件，分隔符后正文保持原样，结果和附件直接回传到当前 Peer 原话题。管理层不选择模型、改写任务或总结结果；目标桌面自身可以使用模型。普通正文、缺少参数、不支持的命令或单独附件返回与 `/abhelp` 相同的完整 JSON 帮助，另带 `error` 说明原因；不会猜测目标或执行任务。`examples[].command` 是可直接发送的完整例子，`commands[].args` 是参数格式说明。现有桌面不支持某种附件或会话操作时会明确失败，不降级丢弃。

仅 WorkBuddy 已验证管理逻辑会话关联，其他桌面沿用已有调用路径，不保证独立管理会话；不能据此推断不同 Peer 的桌面上下文已经隔离。取消会传入目标请求，但不保证已经执行的桌面操作可以撤销。写操作响应失败时先查询，不自动重放。

`/absessions` 只接受帮助中的无模型查询，沿用后台历史授权和五分钟快照；不接受 `--summary` 或 `summary`。AID 创建和绑定沿用宿主校验，管理员自身不能远程改绑。后台升级、重启、任意 Shell、跨机派活、模型配置和技能学习不由本插件提供。
