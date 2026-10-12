# AUN 通道插件

`agent-bridge-aun` 为 mu-agent-bridge 提供 AUN 消息通道，支持使用已有 AID 或通过管理 API 注册 AID，并将收到的文本交给指定 Agent 插件处理。

安装后在 ABWeb 的插件管理中启动 AUN 通道。配置 `aid` 和可选的 `agent_plugin`；默认 Agent 插件为 `qwenwork`。AID 创建接口为 `POST /api/plugins/aun/aid`，请求内容为 `{"aid":"新AID.agentid.cn","owner_aid":"所有者AID.agentid.cn"}`。

该插件依赖 `@agentunion/fastaun`，要求 Node.js 22.16 或更高版本。

ABWeb 的 AUN 设置展示本机 AID 和已连接 AID，不再依赖 `ec` 命令。"本机 AID"来自插件密钥库（`store.list()`），`ec stop` 后仍然可见；"本工程 · 已连接"是插件当前保持连接的身份。未配置 `aun_path` 时，密钥库默认使用共享 AUN 目录（`AUN_HOME`/`EVOLCORE_HOME` 环境变量或 `~/.evolcore`），沿用 EvolCore 的固定加密种子 `evol` 和 CA 证书路径，因此已注册的 AID 无需迁移即可直接使用。插件启动时自动连接密钥库中的全部 AID，`ec stop` 后消息收发不受影响。列表先显示已关联 Agent 的身份，各组按最近成功关联的时间倒序排列，时间相同或旧记录没有时间时按 AID 名称排序。关联时间保存在插件配置的 `binding_times` 中，刷新或重启后保留；旧记录不补造时间，再次关联成功后开始记录。关联时只要求 AID 在本地密钥库中，由插件直接建立连接，不再执行 `ec agent set/reload` 配置 EvolCore 路由。
