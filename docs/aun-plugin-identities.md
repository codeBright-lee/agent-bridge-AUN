# AUN 插件与 AID 身份管理

## 快速使用

1. 已安装 WorkBuddy、千问办公客户端后，安装并启动桥接服务：`npm install -g agent-bridge-aun@latest`，然后运行 `mab start`。
2. 在 ABWeb 的“插件”页启动 AUN 通道，并确认要使用的 Agent 插件已就绪（WorkBuddy 为 `workbuddy`，千问办公为 `qwenwork`）。AUN 身份库默认使用 `%USERPROFILE%\agent-bridge\aun`（Linux/macOS 为 `~/agent-bridge/aun`）；可通过 `aun_path` 或 `AUN_HOME` 指定独立目录。旧配置指向 `.evolcore` 时自动切换到默认独立目录，不迁移、加载旧身份或恢复旧关联，需创建新 AID。
3. 已有 AID 时，在 AUN 身份列表选择该身份并关联到一个已就绪的 Agent；命令行可运行 `mab aun bind <aid> <workbuddy|qwenwork>`。AUN 只会处理已连接身份。
4. 没有可用 AID 时，先确定一个新 AID 和默认 Owner AID，再运行 `mab aun create <new-aid> --owner <owner-aid> --agent <workbuddy|qwenwork>`。成功会一次完成注册、连接和 Agent 关联，并保存 Owner AID 供后续创建使用。
5. 用 `mab aun list` 和 `mab status` 确认 AID 已连接且绑定到目标 Agent；让另一端 Peer AID 向此 AID 发送消息，ABWeb 的通信记录可验证请求与回复。

### 交给 Codex 或 Claude 执行

在 Codex 或 Claude Code 中打开本机项目后，可以直接发送下面的一句话。把目标 Agent 和新 AID 按需替换；已保存的默认 Owner AID 会自动复用。若尚未设置 Owner AID，助手应先询问用户，不要猜测。

```text
请检查本机 mab、AUN 和已就绪的 Agent：若已有唯一已连接 AID，就把它关联到 workbuddy（如我指定 qwenwork 则关联到 qwenwork）；若没有可用 AID，先确认默认 Owner AID，创建 <new-aid> 并在同一操作中连接、关联到目标 Agent；最后用 mab aun list 和 mab status 验证，把可供 Peer 联系的 AID 告诉我。不要重复创建已有 AID，也不要读取或输出私钥、种子或令牌。
```

要同时启用 WorkBuddy 和千问办公，请分别给两个 Agent 关联不同的 AID，例如先创建并关联 WorkBuddy AID，再创建并关联千问办公 AID。单个 AID 一次只路由给一个 Agent；Peer 知道对应 AID 后即可通过 AUN 与该 Agent 通信。已有多个 AID 时，助手应先列出并让用户选择，不要擅自覆盖现有关联。

配置保存在 AUN 插件数据目录，身份密钥保存在独立身份库中。备份时应同时保留这两处数据；不要删除已有 AID 的私钥材料。创建表单里的 Owner AID 传给 SDK 注册流程；Owner 双边共识仍可能待确认，不能仅凭创建成功判断已激活。

## 安装与调用边界

从 ABWeb 的 npm 插件目录安装 `agent-bridge-auncore`（插件 ID 为 `aun`），然后启动该通道插件。总包名为 `agent-bridge-aun`，不能作为通道插件安装。也可安装本地插件目录。AID 注册、连接和状态检测由 AUN 插件负责；核心仅使用插件提供的身份接口，不再扫描外部身份目录。

未安装、未启动或旧版本未提供身份管理接口时，创建按钮禁用，接口提示安装并启动 AUN 插件。本机 AID 来自插件独立密钥库（SDK `store.list()`）；AUN 设置页的“本工程 · 已连接”是插件当前保持连接的身份，未连接身份由接口的 `localAids` 返回。路径选择顺序为 `aun_path` → `AUN_HOME` → `~/agent-bridge/aun`，不读取 `EVOLCORE_HOME`。禁止直接或通过符号链接、Windows 目录联接使用 `.evolcore`；独立目录中的别名也不能指向该目录。插件启动时自动连接独立密钥库中的全部 AID。只有已连接的身份才会出现在关联选择中。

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

本地 AID 的连接和状态由 AUN 插件自己负责：通过独立密钥库枚举 AID，并为每个身份建立独立 `AUNClient`。只有客户端连接成功的身份才会显示为“已连接”，全部归入“本工程”。插件不再接管外部 Agent，也不调用 `ec` 或改写外部 Agent 配置。切换旧路径时，插件持久清除旧身份关联、监听和创建记录，再加载独立目录；重启不恢复旧身份。关联只修改所选 AID 在本工程中的路由，目标 Agent 必须已启动。关联成功或失败，以及插件输出的日志，都进入 ABWeb 运行日志；失败记录包含 AID、插件 ID 和原因。

ABWeb 创建成功后立即刷新；页面可见时每 10 秒刷新身份、插件和通信状态，定时刷新不重复查询 npm 插件目录。创建操作期间暂停定时刷新，提交按钮禁止重复点击。

身份数据库位于 `<身份库>/AIDs/<AID>/aun.db`；运行时可能产生 SQLite 附属文件、设备标识、缓存、锁和 SDK 数据，均使用同一独立身份根目录。AUN 插件保留 SDK 的默认 `evol` 加密种子值，可通过 `encryption_seed` 覆盖；该值不决定身份目录。插件使用随包提供且校验指纹的根证书，并将其保存在插件数据目录的 `CA/root/root.crt`；可通过 `root_ca_path` 指定独立的自定义信任根文件。
