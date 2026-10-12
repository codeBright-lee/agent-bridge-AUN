# AUN 插件与 AID 身份管理

## 安装与调用边界

从 ABWeb 的 npm 插件目录安装 `agent-bridge-aun`，然后启动该通道插件。也可安装本地插件目录。核心不创建 AUN 身份、不连接 AUN、不执行 `ec agent new/set/reload`；注册、连接、状态查询、关联和消息收发由 AUN 插件负责。

未安装、未启动或旧版本未提供身份管理接口时，创建按钮禁用，接口提示安装并启动 AUN 插件。AUN 设置页的"本机 AID"来自插件密钥库（SDK `store.list()`），不再依赖 `ec` 命令查询 EvolCore，`ec stop` 后仍然可见；"本工程 · 已连接"是插件当前保持连接的身份。未配置 `aun_path` 时，插件默认使用共享密钥库（`AUN_HOME`/`EVOLCORE_HOME` 或 `~/.evolcore`），沿用 EvolCore 的加密种子和 CA 证书，已注册的 AID 无需迁移。插件启动时自动连接密钥库中的全部 AID。只有已连接的身份才会出现在关联选择中。

## 创建与成功标准

填写新 AID 和 Owner AID。`POST /api/aids` 调用 AUN 插件的身份创建接口；插件原有 `POST /api/plugins/aun/aid` 共用同一实现，可接收 `ownerAid` 或 `owner_aid`。

SDK 返回注册成功且本地身份可加载后，才返回“已创建”；AUN 客户端连接成功后，返回 `connection: ready` 并列入已连接分组。注册成功但连接失败时显示“已创建，但尚未连接”，插件日志保留错误。明确返回待确认的 `ownership_status`、`state` 或 `operation_state` 时返回 HTTP 202 和操作编号，页面不会误报已创建或已连接。当前 SDK 如要求 Owner 确认，插件不会绕过服务端规则。

## 关联与重启

分组按创建来源判断，不按当前连接进程判断。密钥库中的全部 AID 由插件在启动时自动连接并归入"本工程"分组；本机密钥库分组始终完整展示所有 AID。

插件支持多个自己创建的 AID，各身份拥有独立 AUN 客户端和 Agent 关联。关联保存在 AUN 插件数据目录的 `config.json` 中，重启后恢复。来信由指定 Agent 处理，回复通过原 AUN 身份发回来源 Peer；请求、回复和错误进入通信记录。

关联和连接全部由 AUN 插件完成，不再执行 `ec agent set/reload`，也不区分 EvolCore 路由。关联时只要求 AID 在本地密钥库中；目标 Agent 必须已启动。关联成功或失败，以及插件输出的日志，都进入 ABWeb 运行日志；失败记录包含 AID、插件 ID 和原因。

ABWeb 创建成功后立即刷新；页面可见时每 10 秒刷新身份、插件和通信状态，定时刷新不重复查询 npm 插件目录。创建操作期间暂停定时刷新，提交按钮禁止重复点击。
