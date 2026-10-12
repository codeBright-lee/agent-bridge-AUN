# AUN 插件与 AID 身份管理

## 安装与调用边界

从 ABWeb 的 npm 插件目录安装 `agent-bridge-aun`，然后启动该通道插件。也可安装本地插件目录。核心不创建 AUN 身份、不连接 AUN、不执行 `ec agent new/set/reload`；注册、连接、状态查询、关联和消息收发由 AUN 插件负责。

未安装、未启动或旧版本未提供身份管理接口时，创建按钮禁用，接口提示安装并启动 AUN 插件。核心仍只读扫描 `EVOLCORE_HOME/AIDs`，默认 `~/.evolcore/AIDs`，仅检查私钥文件是否存在，不读取或返回私钥。ABWeb 只展示已连接身份，按 EvolCore 与 mu-agent-bridge 分组；本地扫描或未连接的身份不在页面显示，也不出现在关联选择中。

## 创建与成功标准

填写新 AID 和 Owner AID。`POST /api/aids` 调用 AUN 插件的身份创建接口；插件原有 `POST /api/plugins/aun/aid` 共用同一实现，可接收 `ownerAid` 或 `owner_aid`。

SDK 返回注册成功且本地身份可加载后，才返回“已创建”；AUN 客户端连接成功后，返回 `connection: ready` 并列入已连接分组。注册成功但连接失败时显示“已创建，但尚未连接”，插件日志保留错误。明确返回待确认的 `ownership_status`、`state` 或 `operation_state` 时返回 HTTP 202 和操作编号，页面不会误报已创建或已连接。当前 SDK 如要求 Owner 确认，插件不会绕过服务端规则。

## 关联与重启

分组按创建来源判断，不按当前连接进程判断。旧版 ABWeb 创建的身份由 AUN 插件读取状态目录中的 `created-aids.json` 识别；即使仍由 EvolCore 连接，也归入 mu-agent-bridge 组，不需要重新注册。旧记录中的未连接身份仍不显示。

插件支持多个自己创建的 AID，各身份拥有独立 AUN 客户端和 Agent 关联。关联保存在 AUN 插件数据目录的 `config.json` 中，重启后恢复。来信由指定 Agent 处理，回复通过原 AUN 身份发回来源 Peer；请求、回复和错误进入通信记录。

本地 AID 的连接和状态由 AUN 插件自己负责：插件使用配置的 AUN keystore（默认 `~/.evolcore`，也可用 `aun_path`、`AUN_HOME` 或 `EVOLCORE_HOME` 指定）加载 `AIDs/<aid>`，为每个本地身份建立独立 `AUNClient`。只有客户端连接成功的身份才会显示为“已连接”，不依赖 EvolCore 进程，也不调用 `ec agent list/show`。DSH、千问办公关联兼容既有 ecagent HTTP 路由；豆包、WorkBuddy 等 Agent 使用 `/api/agents/<插件 ID>/v1` 通用路由，支持现有 OpenAI 请求与流式回复。本地未连接身份不会混入已连接列表，目标 Agent 必须已启动。关联成功或失败，以及插件输出的日志，都进入 ABWeb 运行日志；失败记录包含 AID、插件 ID 和原因。

ABWeb 创建成功后立即刷新；页面可见时每 10 秒刷新身份、插件和通信状态，定时刷新不重复查询 npm 插件目录。创建操作期间暂停定时刷新，提交按钮禁止重复点击。

补充：EvolCore 使用固定的 `evol` keystore 加密种子。AUN 插件默认使用该值，并可通过 `encryption_seed` 覆盖自定义存储。
EvolCore 的默认信任根证书 `CA/root/root.crt` 也会由 AUN 插件自动传给 SDK。
对 EvolCore 来源的身份，AUN 插件只建立连接用于状态检测，不注册消息订阅，避免与仍在运行的 EvolCore 通道重复收信；本工程创建的身份仍由 AUN 插件负责收发。
