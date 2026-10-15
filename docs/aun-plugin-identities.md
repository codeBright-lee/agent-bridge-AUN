# AUN 插件与 AID 身份管理

## 安装与调用边界

从 ABWeb 的 npm 插件目录安装 `agent-bridge-aun`，然后启动该通道插件。也可安装本地插件目录。AID 注册、连接和状态检测由 AUN 插件负责；核心只在 AUN 插件未运行时扫描本地密钥文件，用于显示本机身份。

未安装、未启动或旧版本未提供身份管理接口时，创建按钮禁用，接口提示安装并启动 AUN 插件。AUN 插件通过 SDK `store.list()` 枚举密钥库中的 AID，并只把连接成功的身份返回给 ABWeb；未连接身份不显示，也不出现在关联选择中。

## 创建与成功标准

填写新 AID 和 Owner AID。`POST /api/aids` 调用 AUN 插件的身份创建接口；插件原有 `POST /api/plugins/aun/aid` 共用同一实现，可接收 `ownerAid` 或 `owner_aid`。Owner AID 保存为本地归属配置；SDK 的兼容注册流程不创建 AUN 协议 Owner 关系，也不代表该关系已激活。

SDK 返回注册成功且本地身份可加载后，才返回“已创建”；AUN 客户端连接成功后，返回 `connection: ready` 并列入已连接分组。注册成功但连接失败时显示“已创建，但尚未连接”，插件日志保留错误。创建流程沿用 EvolCore 的 `register(aid)` 普通注册语义，表单中的 Owner AID 只保存为本地归属配置；远端 Owner 关系创建需要 SDK 的 `aid_register_*` 或 `bindAid` 流程，并按协议提供 Owner 签名。

## 关联与重启

分组按创建来源判断，不按当前连接进程判断。旧版 ABWeb 创建的身份由 AUN 插件读取状态目录中的 `created-aids.json` 识别，不需要重新注册；密钥库中的其余 AID 归入 EvolCore 组。只有成功连接的身份才会显示。

插件支持多个自己创建的 AID，各身份拥有独立 AUN 客户端和 Agent 关联。关联保存在 AUN 插件数据目录的 `config.json` 中，重启后恢复。来信由指定 Agent 处理，回复通过原 AUN 身份发回来源 Peer；请求、回复和错误进入通信记录。

本地 AID 的连接和状态由 AUN 插件自己负责：插件使用配置的 AUN keystore（默认 `~/.evolcore`，也可用 `aun_path`、`AUN_HOME` 或 `EVOLCORE_HOME` 指定），通过 SDK 密钥库枚举 AID，并为每个身份建立独立 `AUNClient`。只有客户端连接成功的身份才会显示为“已连接”，连接状态不调用 `ec agent list/show`。EvolCore 来源身份只建立连接用于状态检测，不注册消息订阅，避免与 EvolCore 通道重复收信；本工程创建的身份负责消息收发。将 EvolCore 身份关联到 Agent 时，AUN 插件仍执行既有 `ec agent set/reload` 路由配置；该配置用于消息转发，不用于检测连接状态。目标 Agent 必须已启动。关联成功或失败，以及插件输出的日志，都进入 ABWeb 运行日志；失败记录包含 AID、插件 ID 和原因。

ABWeb 创建成功后立即刷新；页面可见时每 10 秒刷新身份、插件和通信状态，定时刷新不重复查询 npm 插件目录。创建操作期间暂停定时刷新，提交按钮禁止重复点击。

补充：EvolCore 使用固定的 `evol` keystore 加密种子。AUN 插件默认使用该值，并可通过 `encryption_seed` 覆盖自定义存储。AUN 插件使用随包提供且校验指纹的根证书，并将其保存在插件数据目录的 `CA/root/root.crt`；可通过 `root_ca_path` 指定自定义信任根文件。
