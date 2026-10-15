# AUN 通道插件

`agent-bridge-aun` 为 mu-agent-bridge 提供 AUN 消息通道，支持使用已有 AID 或通过管理 API 注册 AID，并将收到的文本交给指定 Agent 插件处理。

安装后在 ABWeb 的插件管理中启动 AUN 通道。配置 `aid` 和可选的 `agent_plugin`；默认 Agent 插件为 `qwenwork`。AID 创建接口为 `POST /api/plugins/aun/aid`，请求内容为 `{"aid":"新AID.agentid.cn","owner_aid":"所有者AID.agentid.cn"}`。创建沿用 EvolCore 的 `register(aid)` 普通注册流程，`owner_aid` 保存为本地归属配置；需要远端 Owner 双签时应使用 SDK 的 Owner 关系绑定接口，不由此表单伪造或跳过签名。

创建使用 SDK 的兼容注册流程；Owner AID 会保存为本地归属配置，不代表 AUN 协议 Owner 关系已激活。Gateway 信任根使用随插件提供并校验指纹的 AUN 根证书，不从 Gateway 下载未经验证的 CA 链。

该插件依赖 `@agentunion/fastaun`，要求 Node.js 22.16 或更高版本。

ABWeb 的 AUN 设置只展示已连接 AID，并按来源分组。插件通过 SDK 密钥库的 `store.list()` 枚举 AID，再逐个建立连接；只有连接成功的身份才会显示。EvolCore 来源身份只用于连接状态检测，不订阅消息，避免重复收信；本工程创建的身份负责消息收发。连接状态检测不调用 `ec agent list/show`。将 EvolCore 身份关联到 Agent 时仍使用既有 `ec agent set/reload` 路由配置，该配置不参与连接状态检测。列表先显示已关联 Agent 的身份，各组按最近成功关联的时间倒序排列，时间相同或旧记录没有时间时按 AID 名称排序。关联时间保存在插件配置的 `binding_times` 中，刷新或重启后保留；旧记录不补造时间，再次关联成功后开始记录。
