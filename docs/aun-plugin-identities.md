# AUN 插件与 AID 身份管理

## 快速使用

1. 已安装 WorkBuddy、千问办公客户端后，安装并启动桥接服务：`npm install -g mu-agent-bridge@latest`，然后运行 `mab start`。
2. 在 ABWeb 的“插件”页启动 AUN 通道，并确认要使用的 Agent 插件已就绪（WorkBuddy 为 `workbuddy`，千问办公为 `qwenwork`）。AUN 默认读取 `%USERPROFILE%\.evolcore`（Linux/macOS 为 `~/.evolcore`）；已有 EvolCore AID 无需迁移。自定义目录可设置 `EVOLCORE_HOME` 后重启服务。
3. 已有 AID 时，在 AUN 身份列表选择该身份并关联到一个已就绪的 Agent；命令行可运行 `mab aun bind <aid> <workbuddy|qwenwork>`。AUN 只会处理已连接身份。
4. 没有可用 AID 时，先确定一个新 AID 和默认 Owner AID，再运行 `mab aun create <new-aid> --owner <owner-aid> --agent <workbuddy|qwenwork>`。成功会一次完成注册、连接和 Agent 关联，并保存 Owner AID 供后续创建使用。
5. 用 `mab aun list` 和 `mab status` 确认 AID 已连接且绑定到目标 Agent；让另一端 Peer AID 向此 AID 发送消息，ABWeb 的通信记录可验证请求与回复。

### 交给 Codex 或 Claude 执行

在 Codex 或 Claude Code 中打开本机项目后，可以直接发送下面的一句话。把目标 Agent 和新 AID 按需替换；已保存的默认 Owner AID 会自动复用。若尚未设置 Owner AID，助手应先询问用户，不要猜测。

```text
请检查本机 mab、AUN 和已就绪的 Agent：若已有唯一已连接 AID，就把它关联到 workbuddy（如我指定 qwenwork 则关联到 qwenwork）；若没有可用 AID，先确认默认 Owner AID，创建 <new-aid> 并在同一操作中连接、关联到目标 Agent；最后用 mab aun list 和 mab status 验证，把可供 Peer 联系的 AID 告诉我。不要重复创建已有 AID，也不要读取或输出私钥、种子或令牌。
```

要同时启用 WorkBuddy 和千问办公，请分别给两个 Agent 关联不同的 AID，例如先创建并关联 WorkBuddy AID，再创建并关联千问办公 AID。单个 AID 一次只路由给一个 Agent；Peer 知道对应 AID 后即可通过 AUN 与该 Agent 通信。已有多个 AID 时，助手应先列出并让用户选择，不要擅自覆盖现有关联。

配置与密钥保存在 AUN 插件数据目录及共享 keystore 中。备份或迁移时要一并保留 keystore；不要删除已有 AID 的私钥材料。创建表单里的 Owner AID 传给 SDK 注册流程；Owner 双边共识仍可能待确认，不能仅凭创建成功判断已激活。

## 安装与调用边界

从 ABWeb 的 npm 插件目录安装 `agent-bridge-auncore`，然后启动该通道插件。也可安装本地插件目录。AID 注册、连接和状态检测由 AUN 插件负责；核心只在 AUN 插件未运行时扫描本地密钥文件，用于显示本机身份。

未安装、未启动或旧版本未提供身份管理接口时，创建按钮禁用，接口提示安装并启动 AUN 插件。本机 AID 来自插件密钥库（SDK `store.list()`），不再依赖 `ec` 命令查询 EvolCore；AUN 设置页的“本工程 · 已连接”是插件当前保持连接的身份，未连接身份由接口的 `localAids` 返回。未配置 `aun_path` 时，插件默认使用共享密钥库（`AUN_HOME`/`EVOLCORE_HOME` 或 `~/.evolcore`），沿用 EvolCore 的加密种子并使用插件校验的信任根证书，已注册的 AID 无需迁移。插件启动时自动连接密钥库中的全部 AID。只有已连接的身份才会出现在关联选择中。

## 查询名录与修复原有关联身份

```bash
mab directory show test001.agentid.cn --self agentrouter.agentid.cn --format json
mab directory list --self agentrouter.agentid.cn --page 1 --limit 20 --json
mab aun repair-owner old.agentid.cn --owner owner.agentid.cn --json
mab aun repair-old-aids --json
```

名录查询复用 AUN 真实连接，不调用 ec；多连接时需要 `--self`。旧核心尚无快捷入口时可使用 `mab aun directory show ... --json`。只读查询与显式修复分开，插件启动不自动更换原有 AID 的 Owner。

归属修复使用 SDK 0.5.31 正式流程，已有不同 Owner 时拒绝操作。本地有合法 Owner 私钥时尝试双边修复，否则返回等待确认的 `pending`。`repaired` 代表共识回读已确认，不保证名录写入成功；名录同步状态在 `directorySync` 中单独返回。网络错误后的未知结果会明确报告，避免重新注册或重复更换身份。

`repair-old-aids` 只检查当前已连接且明确关联桌面 Agent 的 AID，逐个执行新鲜签名归属核验。单项失败不会阻断其他 AID；JSON 结果分别统计 `repaired`、`pending`、`skipped`、`failed`，等待 Owner 时保留 SDK 操作号。签名读取失败时不猜 Owner，并提示把 AID 和错误码交给本机 AUN 或主机管理员核查。CLI 连接关闭后不会再启动后续 AID 的修复；已经进入的 SDK 操作不支持取消，仍可能完成当前 AID。旧核心若未提供管理身份接口，只允许此类 AUN 管理 CLI 从 loopback 本机发起；有管理身份接口的新核心仍严格服从其授权结果。

## 创建与成功标准

填写新 AID 和 Owner AID。`POST /api/aids` 调用 AUN 插件的身份创建接口；插件原有 `POST /api/plugins/aun/aid` 共用同一实现，可接收 `ownerAid` 或 `owner_aid`。配置中的 `owner_aid` 是可选的默认 Owner，CLI 可通过 `mab aun default-owner` 查询，或通过 `mab aun default-owner set <owner-aid>` 校验并保存。创建时显式提供 `--owner` 优先；未提供时使用该配置值；两者都为空时拒绝创建并返回错误。ABWeb 创建表单读取同一个 `owner_aid` 配置并显示默认值，不维护独立副本。创建调用 SDK 0.5.31 的 `register(aid, { type: "agent", owner })`，由 SDK 发起 Owner 声明；本地配置仍保存默认 Owner。

SDK 返回注册成功且本地身份可加载后，才返回“已创建”；AUN 客户端连接成功后，返回 `connection: ready` 并列入已连接分组。注册成功但连接失败时显示“已创建，但尚未连接”，插件日志保留错误。Owner 双边共识是独立状态，SDK 可能仍返回 `single_sided/pending`，不得将注册成功或名录同步解释为归属已激活。创建后会尝试将新 AID 加入 Owner 的 `/data/directories/v2/contacts.json`，默认 `allow_pa_use: true`；本地没有 Owner 私钥或 Storage 不可用时保留已创建身份，并通过 `directorySync.status: not_synced` 及具体原因提示。

## 关联与重启

密钥库中的全部 AID 由插件在启动时自动连接并归入“本工程”分组；未连接的本机身份仍由密钥库列表展示。

插件支持多个自己创建的 AID，各身份拥有独立 AUN 客户端和 Agent 关联。关联保存在 AUN 插件数据目录的 `config.json` 中，重启后恢复。来信由指定 Agent 处理，回复通过原 AUN 身份发回来源 Peer；请求、回复和错误进入通信记录。

本地 AID 的连接和状态由 AUN 插件自己负责：插件使用配置的 AUN keystore（默认 `~/.evolcore`，也可用 `aun_path`、`AUN_HOME` 或 `EVOLCORE_HOME` 指定），通过 SDK 密钥库枚举 AID，并为每个身份建立独立 `AUNClient`。只有客户端连接成功的身份才会显示为“已连接”，连接状态不调用 `ec agent list/show`。来源分组按插件创建记录判断：AUN 插件成功注册并保存到 `created_aids` 的 AID，以及旧版 `created-aids.json` 中的 AID，归入“本工程”；共享密钥库中其余 AID 归入“EvolCore”。来源只用于展示，连接和关联仍由 AUN 插件直接管理；显式关联时，如果该 AID 存在 EvolCore Agent 配置，先使用 `ec agent disable` 停用原 Agent，再用 `ec agent set/reload` 配置并重载 `ecagent`，避免双重回复；纯密钥库身份不调用 `ec`。其它未选择的 AID 不受影响。目标 Agent 必须已启动。关联成功或失败，以及插件输出的日志，都进入 ABWeb 运行日志；失败记录包含 AID、插件 ID 和原因。

ABWeb 创建成功后立即刷新；页面可见时每 10 秒刷新身份、插件和通信状态，定时刷新不重复查询 npm 插件目录。创建操作期间暂停定时刷新，提交按钮禁止重复点击。

补充：EvolCore 使用固定的 `evol` keystore 加密种子。AUN 插件默认使用该值，并可通过 `encryption_seed` 覆盖自定义存储。AUN 插件使用随包提供且校验指纹的根证书，并将其保存在插件数据目录的 `CA/root/root.crt`；可通过 `root_ca_path` 指定自定义信任根文件。

关联时优先使用 EvolCore 的官方命令。`ec` 不存在或命令失败时，仅将本次选择的 AID 配置以临时文件加重命名的方式更新为 `enabled=false`、`active_baseagent=ecagent` 和相应的本地路由，保留其它字段。EvolCore 未运行时，下次启动直接使用新配置；仍有运行实例时必须重载成功，否则关联报告失败，避免原 Agent 继续回复。
