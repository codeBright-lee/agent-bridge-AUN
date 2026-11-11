# AUN 通道插件

`agent-bridge-aun` 为 mu-agent-bridge 提供 AUN 消息通道，支持使用已有 AID 或通过管理 API 注册 AID，并将收到的文本交给指定 Agent 插件处理。

安装后在 ABWeb 的插件管理中启动 AUN 通道。收到的 AID 消息仅投递给用户在 AUN 身份页中明确关联的 Agent；未关联的 AID 消息会被忽略。旧配置中的 `agent_plugin` 字段不再作为默认路由。配置字段 `owner_aid` 是可选字符串，用作默认 Owner。AID 创建接口为 `POST /api/plugins/aun/aid`，请求内容为 `{"aid":"新AID.agentid.cn","owner_aid":"所有者AID.agentid.cn"}`。创建调用 SDK 0.5.31 的 `register(aid, { type: "agent", owner })`，由 SDK 发起 Owner 关系声明，不伪造或跳过 Owner 签名。

创建调用 SDK 0.5.31 的 `register(aid, { type: "agent", owner })`。注册、连接成功与 Owner 双边共识是不同状态；Owner 声明仍可能为 `single_sided/pending`，不能把“已创建”解释为归属已激活。创建后先读取新鲜签名归属；关联请求已送达但 Owner 尚未确认时，接口返回 `202`、`status: "等待 Owner 确认"`，页面和 CLI 仅给普通提醒，日志为 `info`，不重复注册或发送邀请，也不尝试用 Owner 公钥登录。仅共识成立后尝试把新 AID 加入 Owner 名录，默认 `allow_pa_use: true`；只有本地拥有 Owner 私钥且 Storage 可用时才能同步，失败通过 `directorySync` 单独返回。Gateway 信任根使用随插件提供并校验指纹的 AUN 根证书，不从 Gateway 下载未经验证的 CA 链。

插件命令支持 `mab aun default-owner` 查询默认 Owner，以及 `mab aun default-owner set <owner-aid>` 校验并保存默认值。`mab aun create <aid> [--owner <owner-aid>]` 的显式 `--owner` 优先；省略时读取配置中的 `owner_aid`，没有显式值且没有默认值时返回错误。ABWeb 创建表单读取同一插件配置并显示 `owner_aid`，不另存一份默认值，因此两种入口保持一致。

该插件依赖 `@agentunion/fastaun`，要求 Node.js 22.16 或更高版本。

## Owner 名片资料同步

已连接的 Agent 身份在连接前订阅 SDK 的 `owned_agentmd.changed`。子 AID 使用 SDK `AIDStore.uploadAgentMd()` 更新名片后，SDK 自动通知其当前 Owner；插件以 Owner 身份刷新 `/data/directories/v2/contacts.json` 中的资料，保留用户自定义名称、备注、屏蔽项、PA 权限和未知字段。签名时间及 `agent_md_etag` 表示已同步版本；更新后的能力说明仍由对应 AID 的 `agent.md` 提供，不把名片正文混入联系人权限。

Owner 没有关联 Agent 时，可在 AUN 插件配置增加 `"owner_watch_aids": ["owner.agentid.cn"]`，重载 AUN 插件生效。默认空列表；仅能加载本地已有身份，不下载私钥。专用监听使用独立稳定 slot，不注册普通聊天处理器，不出现在 Agent 的已连接 AID 列表。健康详情的 `ownerWatchAids` 显示已连接的监听身份，初次连接失败每 30 秒重试。

变更事件先原子写入插件数据目录的 `owned-profiles.json`，完成名录更新后标记处理成功；重复事件不重复执行。失败每 30 秒重试，重载后恢复未完成项；每次处理读取最新验签名片和归属，归属转移后不再写入旧 Owner 名录。账本损坏时停止资料同步并保留原文件，普通聊天继续运行。日志包含 Owner、子 AID、事件编号、阶段和具体错误；健康详情提供 `ownedProfileSync` 与 `ownedProfilePending`。

名片上传成功仅表示提交成功，不能据此声称 Owner 已收到或名录已刷新。SDK 当前没有公开的未发送通知 flush 接口；插件只能重试已经收到的应用事件，不能保证补发未进入服务端持久消息链路的通知。本轮没有增加名片编辑器。

## 原生文件命令

`mab fs` 与 `mab aun fs` 共用 AUN 插件当前连接，不要求安装或运行 EvolCore。`--as` 只能选择后台已连接的身份；只有一个连接时可省略，多连接时必须指定。远端后端根据经过验证的名片类型选择，不依赖 Owner 名录同步。

```bash
mab fs stat 209530905.agentid.cn:/.well-known/ability/index.json --as devproj.agentid.cn --json
mab fs cat 209530905.agentid.cn:/.well-known/ability/index.json --as devproj.agentid.cn --authoritative --json
mab fs cp ./说明.txt devproj.agentid.cn:/docs/说明.txt --as devproj.agentid.cn
mab fs cp devproj.agentid.cn:/docs/说明.txt ./下载.txt --as devproj.agentid.cn
```

命令包括 `ls`、`stat`、`lstat`、`cat`、`cp`、`mv`、`rm`、`mkdir`、`ln -s`、`chmod`、`setfacl`、`getfacl`、`token`、`find`、`df`、`link`、`mount`、`approve`、`reject` 和 `umount`（也接受 `unmount`）。SDK 后端没有对应能力时返回 `UNSUPPORTED`。群空间当前不支持正文读取、软链、可见性修改、令牌、分享链接或挂载审批；个人空间不支持跨 AID 移动，跨 personal/group 的复制或移动也会拒绝。`stat` 默认不跟随末级软链，`-L` 才跟随。

文本读取最多 256 KiB，二进制摘要输入最多 64 KiB，列表最多 512 项；超限明确失败。普通 Storage 读取按服务内联上限分块，并在读取前后核对大小、版本和已有哈希。本机文件上传和下载使用独立的管理身份校验及二进制传输接口，单文件最多 32 MiB、传输最多 60 秒，不把本机路径交给后台读写。下载先在目标目录暂存，校验大小和 SHA-256 后提交；覆盖已有文件必须显式加 `--overwrite`。`--authoritative` 使用个人 Storage 的权威对象读取，不以缓存参数替代，也不适用于群空间。本机认证管理入口可取得新签发的 token 和分享链接，插件不把这些值写入运行日志。

## AUN 私聊中的兼容入口

私聊可以发送一条完整、单行的 `ec fs cat <AID:/路径>` （可选 `--format json`）。插件直接解析参数，不执行 shell，不安装或替换本机 `ec`。普通聊天提及、引用、代码块和多条命令不会触发执行；消息里的 `--as` 不能选择宿主身份。

兼容入口只读取能够匿名公开访问的文件，不借用宿主对私有对象的权限。公开正文走有大小限制的匿名 HTTPS 读取；`stat`、`lstat`、目录、配额和 ACL 没有可证明的匿名视图，当前返回 `UNSUPPORTED`。私聊兼容入口不接受 `--token` 或 `--authoritative`。文件写入、删除、权限、令牌及挂载变更会提示需要 Owner 在本机明确操作，不接受远端文本自报授权。回复保留原私聊话题。

文件可读只证明 FS 发布可访问。还需核对 L1 的 `publisher`、`capabilities` 和每个精确 `detail_ref` 对应的 L3；在线发现及真实 Ability 调用分别验收，不能以索引可读代替执行成功。

附件回复沿用 `ec msg` 的标准可公开读取对象上传方式。图片和视频分别发送 `type: "image"`、`type: "video"` 及标准对象引用，由支持媒体预览的对话客户端显示；普通文件发送 `type: "file"`，正文附下载链接。发送失败或状态未确认时仍提供下载链接，不自动重发附件。持有对象地址者可读取新上传的附件，旧私有分享不自动更改权限；插件直接使用 AUN SDK，不依赖 EvolCore 运行。

ABWeb 的 AUN 设置展示插件当前保持连接的全部 AID，归入“本工程 · 已连接”，不再依赖 `ec` 命令。本机未连接身份通过身份接口的 `localAids` 返回。未配置 `aun_path` 时，密钥库默认使用共享 AUN 目录（`AUN_HOME`/`EVOLCORE_HOME` 环境变量或 `~/.evolcore`），沿用 EvolCore 的固定加密种子 `evol`；信任根证书使用内置证书并校验指纹并保存在插件数据目录，因此已注册的 AID 无需迁移即可直接使用。插件启动时只连接用户明确关联的 AID，`ec stop` 后消息收发不受影响。只有明确关联的 AID 才会投递给对应 Agent；未关联 AID 会被忽略。关联和解绑只针对指定 AID，不修改 Agent 全局配置或其它 AID；同一个 Agent 可以关联多个 AID。列表先显示已关联 Agent 的身份，各组按最近成功关联的时间倒序排列，时间相同或旧记录没有时间时按 AID 名称排序。关联时间保存在插件配置的 `binding_times` 中，刷新或重启后保留；旧记录不补造时间，再次关联成功后开始记录。关联时要求 AID 在本地密钥库中，由插件直接建立连接。如果该 AID 同时存在 EvolCore Agent 配置，关联前先通过 `ec agent disable <aid>` 停用原 Agent，再用 `ec agent set` 配置 `baseagents.ecagent` 和 `active_baseagent=ecagent`，最后重载该 AID，避免原 Claude 与 MAB 同时回复。仅存在密钥库中的身份不调用 `ec`；解绑不会自动重新启用原 Agent。

关联时优先使用 EvolCore 的官方命令。`ec` 不存在或命令失败时，仅将本次选择的 AID 配置以临时文件加重命名的方式更新为 `enabled=false`、`active_baseagent=ecagent` 和相应的本地路由，保留其它字段。EvolCore 未运行时，下次启动直接使用新配置；仍有运行实例时必须重载成功，否则关联报告失败，避免原 Agent 继续回复。
## Ability Owner 确认

Provider 的能力发布和远程调用审批由配置的 `ability_owners[providerAid]` 对应 Owner 在 AUN 加密私聊中管理。发送 `/ability help` 查看命令；`/ability list` 查看能力，`/ability publish <路径...>` 发布，`/ability revoke` 撤销，`/ability pending` 查看待审批清单。逐项处理使用通知中的 `/ability approve <操作键> <确认指纹>` 或 `/ability reject <操作键> <确认指纹>`。只有一项已送达申请时可直接回复“确认”或“拒绝”；多项需先发送 `/ability pending`，再回复编号（例如 `1,2,4`）只批准选中项，也可用“确认”或“拒绝”处理整张固定清单。新申请不会加入已展示清单，插件重载后需重新发送 `/ability pending`。Owner 首次发送有效管理命令时，AUN 验证其已配置 AID 并持久保存验证记录；远端消息不能设置或认领 Owner。

能力的网页发布、Owner 验证和待审批区域已从 ABWeb 移除；已认证的本机管理 API 保留用于兼容旧管理客户端。
