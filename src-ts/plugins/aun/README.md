# AUN 通道插件

`agent-bridge-aun` 为 mu-agent-bridge 提供 AUN 消息通道，支持使用已有 AID 或通过管理 API 注册 AID，并将收到的文本交给指定 Agent 插件处理。

安装后在 ABWeb 的插件管理中启动 AUN 通道。收到的 AID 消息仅投递给用户在 AUN 身份页中明确关联的 Agent；未关联的 AID 消息会被忽略。旧配置中的 `agent_plugin` 字段不再作为默认路由。配置字段 `owner_aid` 是可选字符串，用作默认 Owner。AID 创建接口为 `POST /api/plugins/aun/aid`，请求内容为 `{"aid":"新AID.agentid.cn","owner_aid":"所有者AID.agentid.cn"}`。创建沿用 EvolCore 的 `register(aid)` 普通注册流程，`owner_aid` 保存为本地归属配置；需要远端 Owner 双签时应使用 SDK 的 Owner 关系绑定接口，不由此表单伪造或跳过签名。

创建使用 SDK 的兼容注册流程；Owner AID 会保存为本地归属配置，不代表 AUN 协议 Owner 关系已激活。Gateway 信任根使用随插件提供并校验指纹的 AUN 根证书，不从 Gateway 下载未经验证的 CA 链。

插件命令支持 `mab aun default-owner` 查询默认 Owner，以及 `mab aun default-owner set <owner-aid>` 校验并保存默认值。`mab aun create <aid> [--owner <owner-aid>]` 的显式 `--owner` 优先；省略时读取配置中的 `owner_aid`，没有显式值且没有默认值时返回错误。ABWeb 创建表单读取同一插件配置并显示 `owner_aid`，不另存一份默认值，因此两种入口保持一致。

该插件依赖 `@agentunion/fastaun`，要求 Node.js 22.16 或更高版本。

附件回复沿用 `ec msg` 的标准可公开读取对象上传方式。图片和视频分别发送 `type: "image"`、`type: "video"` 及标准对象引用，由支持媒体预览的对话客户端显示；普通文件发送 `type: "file"`，正文附下载链接。发送失败或状态未确认时仍提供下载链接，不自动重发附件。持有对象地址者可读取新上传的附件，旧私有分享不自动更改权限；插件直接使用 AUN SDK，不依赖 EvolCore 运行。

ABWeb 的 AUN 设置展示插件当前保持连接的全部 AID，归入“本工程 · 已连接”，不再依赖 `ec` 命令。本机未连接身份通过身份接口的 `localAids` 返回。未配置 `aun_path` 时，密钥库默认使用共享 AUN 目录（`AUN_HOME`/`EVOLCORE_HOME` 环境变量或 `~/.evolcore`），沿用 EvolCore 的固定加密种子 `evol`；信任根证书使用内置证书并校验指纹并保存在插件数据目录，因此已注册的 AID 无需迁移即可直接使用。插件启动时只连接用户明确关联的 AID，`ec stop` 后消息收发不受影响。只有明确关联的 AID 才会投递给对应 Agent；未关联 AID 会被忽略。关联和解绑只针对指定 AID，不修改 Agent 全局配置或其它 AID；同一个 Agent 可以关联多个 AID。列表先显示已关联 Agent 的身份，各组按最近成功关联的时间倒序排列，时间相同或旧记录没有时间时按 AID 名称排序。关联时间保存在插件配置的 `binding_times` 中，刷新或重启后保留；旧记录不补造时间，再次关联成功后开始记录。关联时要求 AID 在本地密钥库中，由插件直接建立连接。如果该 AID 同时存在 EvolCore Agent 配置，关联前先通过 `ec agent disable <aid>` 停用原 Agent，再用 `ec agent set` 配置 `baseagents.ecagent` 和 `active_baseagent=ecagent`，最后重载该 AID，避免原 Claude 与 MAB 同时回复。仅存在密钥库中的身份不调用 `ec`；解绑不会自动重新启用原 Agent。

关联时优先使用 EvolCore 的官方命令。`ec` 不存在或命令失败时，仅将本次选择的 AID 配置以临时文件加重命名的方式更新为 `enabled=false`、`active_baseagent=ecagent` 和相应的本地路由，保留其它字段。EvolCore 未运行时，下次启动直接使用新配置；仍有运行实例时必须重载成功，否则关联报告失败，避免原 Agent 继续回复。
