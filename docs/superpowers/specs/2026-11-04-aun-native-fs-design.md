# AUN 原生 FS 与 ec 命令兼容设计

日期：2026-11-04

状态：代码实现与本地验收已完成；实现计划见[计划文档](../../superpowers/plans/2026-11-04-aun-native-fs.md)。`.246` 真机、待发布包安装和发布仍需单独验收。

## 目标与结论

MAB 关联 AID 后，由 AUN 插件独立提供 AUN 文件系统访问。正式入口为 `mab fs`，不调用 `ec`，不要求安装或启动 EvolCore。个人助理和命令行共用 AUN 服务；个人技能的文件分享继续使用既有本地目录方式。EvolCore 仅作为命令语法和协议互通的参考。

本期只在 AUN 消息入口兼容明确的 `ec fs ...` 文本，将其转换为同一 FS 请求，但转换不增加权限。对端在其机器运行真正的 `ec` 时，MAB 只能收到该命令产生的 AUN 消息，不能拦截或改变对端进程中的命令、名录检查和访问限制。个人助理或本机模型工具不直接执行字符串形式的 `ec fs`。

本设计对应用户提出的“所有 ec fs 命令在 AUN 插件实现”。远程 Ability 的发现、发送和结果关联也必须去掉个人助理现有的 `ec` 依赖，否则只补 FS 仍不能完成独立调用。

## 实施前核实的基线

- 工作分支：`feat/personal-assistant-extensions`，检查起点为 `6017af6`。
- `src-ts/plugins/aun/index.ts` 已管理 SDK 连接和 AID，支持插件动态 CLI；现有命令为身份、关联及状态管理，没有 FS 命令。
- `src-ts/cli.ts` 支持 `mab <插件 ID> <命令>`；目前没有 `mab fs` 顶层入口。`mab ability` 目前只提供本地能力骨架生成，不是远程调用入口。
- Ability 发布和附件传输已经使用 SDK storage，不执行 `ec fs`。
- `personal-assistant/remote-ability.ts` 仍执行 `ec fs cat`、`ec msg send`、`ec msg request get`。
- `personal-assistant/owner-context.ts` 仍执行 `ec fs cat`；`coordination.ts` 仍使用 `ec thread` 和 `ec msg`。
- Kite 当前 `master_1.0.0` 为 `dfe65520`，SDK 源码版本为 `0.5.30`；本分支的核心及 AUN 包清单仍声明 `0.5.18`，检查参考源码不代表部署已升级。
- EvolCore 参考命令来自已检查的 `d50e57be7d7642b46992eb37a7564b8add8881c1` 源码快照。其群空间后端也存在明确不支持的操作，不能把命令存在等同于所有后端均支持。

## 方案比较

| 方案 | 结果与取舍 |
| --- | --- |
| AUN 插件原生 FS，`mab fs` 作为入口 | 推荐；复用当前连接、身份和生命周期，能够在无 EvolCore 环境运行 |
| 将 `mab fs` 包装为执行 `ec fs` | 仍依赖 EvolCore 的进程、配置及权限模型，不满足独立运行目标 |
| 独立 SDK CLI 每次加载身份并连接 | 不依赖 EvolCore，但重复管理连接，可能与 daemon 的同一 AID 连接发生冲突 |

## 命令入口与调用链

```text
mab fs <子命令> / mab aun fs <子命令>
    → 现有本机控制 API 与插件命令路由
    → AUN 插件 FS 解析、身份检查、后端选择
    → 当前 AID 的 SDK 连接
    → personal storage 或 group.fs

个人助理
    → 同一受限 AUN 服务
    → 同一 FS 执行器

AUN 私聊中的明确 `ec fs ...` 文本
    → AUN 消息命令适配器（不经 shell）
    → 同一受限 AUN 服务
    → 同一 FS 执行器
```

核心只负责将 `mab fs` 路由到 AUN 插件的 `fs` 命令，并更新帮助和保留命令集合。FS 的参数解析、协议行为、权限及 SDK 适配均由 AUN 插件负责；不建立一个名为 fs 的新插件。

个人助理通过现有宿主管理能力接口取得受限的 AUN 操作，直接调用类型化服务，不在插件内部再次启动 `mab` 子进程，也不向个人助理暴露 SDK 对象、任意 RPC 或身份密钥。CLI、个人助理和 AUN 消息适配器复用执行器和结果结构。

`--as <aid>` 在本机管理入口只能选择 daemon 已合法持有且当前可用的 AID 连接。多身份时要求明确选择；只有一个可用身份时可采用该身份。缺少身份或连接不可用时明确报错，不临时启动另一个同 AID 客户端。远端请求不得用 `--as` 选择宿主身份。

## FS 子命令覆盖

实现下表全部命令入口；底层后端不支持时明确返回 `UNSUPPORTED`，不得退回 `ec` 或报告虚假成功。

| 命令 | SDK 对接方向 | 范围与限制 |
| --- | --- | --- |
| `ls` | storage.list / group.fs.ls | 分页与输出预算 |
| `stat`、`lstat` | storage.stat/lstat / group.fs.stat/lstat | 保留参考语义：stat 默认不跟随末级软链，`-L` 跟随 |
| `cat` | storage.readBytes，按内联上限分块 | 文本 256 KiB、二进制摘要输入 64 KiB；群空间 SDK 无直接正文接口，当前返回 `UNSUPPORTED` |
| `cp` | 上传、下载、storage.copy / group.fs.cp | 本机上传下载与同后端远程复制；拒绝未实现的跨后端复制 |
| `mv` | storage.rename / group.fs.mv | 仅同 AID、同后端移动，遵循覆盖约束 |
| `rm` | storage.remove / group.fs.rm | 递归需显式参数 |
| `mkdir` | storage.mkdir / group.fs.mkdir | 支持显式创建父目录 |
| `ln -s` | storage.symlink | 群空间当前不支持 |
| `chmod` | storage.setVisibility | 公开/私有与角色约束；不是本机 POSIX 权限；群空间当前不支持 |
| `setfacl`、`getfacl` | storage.setAcl/removeAcl/listAcl / group.fs ACL | 个人 AID 授权与群角色授权分别校验 |
| `token issue/revoke/ls` | storage.issueToken/revokeToken/listTokens | 个人空间；令牌只返回给有权调用者，不写运行日志 |
| `find` | storage.find / group.fs.find | 过滤条件、分页与输出预算 |
| `df` | storage.df / group.fs.df | 对应身份或群空间配额 |
| `link` | storage.lowlevel 分享链接接口 | 个人空间；生成下载授权属于有权限要求的操作 |
| `mount` | storage.mount/mountVolume / group.fs.mount | 来源、目标、只读与审批参数分别校验 |
| `approve`、`reject` | storage.approveMount/rejectMount | 个人空间挂载审批；群空间当前不支持 |
| `umount` / `unmount` | storage.unmount / group.fs.umount | 两种拼写共用一个实现 |

AID 后端类型依据可信的 AUN 身份/名片信息确定，不依据字符串猜测群身份，也不通过 Owner 名录推断文件公开性。后端类型不能确定时返回明确错误。

对 `cat --authoritative`，个人空间使用 `storage.get_object` 的 `consistency: "authoritative"` 完整对象读取，不把 SDK 的 `noCache` 当作服务端权威读取，也不转为下载票据。该模式的适用对象、上限及错误语义与底层契约一致；群空间不支持时明确拒绝。

## 文件传输与输出

本机 CLI 的本地路径属于调用 CLI 的机器，不能让 daemon 将任意请求中的路径当作自己的文件读取或写入。上传由 CLI 读取文件、通过有上限的传输入口提交字节；下载由 CLI 接收字节并写入本地文件。宿主内部只接收受限字节流或宿主自己创建的暂存句柄。

现有动态 CLI 的 JSON 请求/响应上限为 1 MiB，AUN 命令请求上限为 64 KiB，不能直接把任意文件 base64 塞入该入口。FS 元数据继续复用现有命令路由；文件数据使用单独受认证、有大小及超时限制的传输入口，并计入打包和验证范围。单文件上限 32 MiB、传输上限 60 秒。下载写入临时文件，校验大小及哈希后再提交目标；默认不覆盖，显式 `--overwrite` 才替换，失败保留原目标。Storage 数据按 `getLimits().max_inline_bytes` 分块读取，并核对前后大小、版本和已有哈希。

正式 JSON 输出遵循 MAB 的 `ok/message/data` 结构；FS 业务结果放入 `data`，包含命令、后端、目标路径及对应数据。兼容适配器负责映射旧调用者所需字段，不让原生服务依赖 EvolCore 的 JSON 外壳。原生支持 `--json`，兼容入口可以将 `--format json` 归一化为相同输出模式。

## ec 命令兼容边界

1. **AUN 私聊中的明确命令文本**：仅识别一条完整的 `ec fs ...` 命令（可选 `--format json` 等已允许参数），在加密私聊信封及收发身份一致、来源符合通道允许名单后，转成结构化 FS 请求。当前只执行匿名公开 `cat`；元数据及目录类读取返回 `UNSUPPORTED`，写入/删除/权限变化只回复需要 Owner 在本机明确操作，不在远端文本中审批执行。普通聊天中提及、引用、代码块或多条命令不执行；未知子命令和参数明确拒绝。
2. **本机真正运行的 `ec` 可执行文件**：操作系统仍会执行 EvolCore。本期不安装或覆盖 `ec`，不静默修改 PATH；本机应使用 `mab fs`。
3. **个人助理或模型工具**：不接受字符串形式的 `ec fs` 作为可执行工具参数，只调用类型化 AUN FS 服务。这样可以避免模型生成文本绕过命令入口的授权边界。
4. **对端运行 ec 后发来的协议消息**：AUN 插件按实际载荷和认证信封处理，如 Ability call/discover；无法从协议消息还原或修改对端在发送前发生的 CLI 检查。

远端公开读取只允许返回能证明匿名公开可见的数据；不能因为宿主 AID 能读取某个私有文件，就将它返回给远端 Peer。无法证明调用者对私有目标的授权时拒绝，不以“已关联 AID”代替授权。列目录同样不能泄露私有子项。

远端对宿主文件的写入、删除、可见性修改、ACL、令牌及挂载审批不得自动借用宿主身份执行；需有明确的 Owner 授权与本次操作确认。远端文本中的本机路径不映射到宿主磁盘。原生命令支持完整 FS，不代表所有 Peer 自动获得完整文件管理权。

## 个人助理迁移范围

| 现有实现 | 迁移结果 |
| --- | --- |
| remote-ability 的索引与契约读取 | AUN 原生 FS 服务；保留规范路径优先、明确不存在时才回退旧路径及契约校验 |
| remote-ability 的消息发送与请求查询 | AUN 原生发送与调用账本；保留 call_id、operation_id、definition_id 关联、TTL、pending/unknown 语义及结果 schema 校验 |
| owner-context | AUN 原生读取；保留精确路径、字节预算、TTL、陈旧标记及仅作参考的信任级别 |
| coordination 的 thread、消息与查询 | 单独迁移为 MAB/AUN 任务关联与状态持久化；不能仅将命令前缀改名，也不能把发送成功当成完成 |
| ecPath 配置、ABWeb 与技能示例 | 原生路径不再需要 ecPath；旧配置保留读取兼容并说明弃用，新示例全部使用 mab |

远程消息、请求账本和任务关联由本期 Task 5 独立迁移。SDK 0.5.18 和已审计的 0.5.30 均没有请求查询 API，因此请求与认证回包保存到 MAB 本地账本；查询不能读取对端完整 history。发送回执只表示 pending/unknown，只有匹配身份、设备、call_id、operation_id、path、definition_id 且通过结果 schema 的业务回包才能证明完成。Discover 聚合完整 5 秒窗口，再向唯一匹配设备发送业务调用；业务 TTL 限制最晚启动时间，过期后的精确最终回包仍可记录，查询不自动重发。普通派活文字回复只记历史，不推断 completed。现有显式接管旧 EvolCore 身份的可选兼容代码不属于本次 FS 功能，不要求为了原生 FS 删除它。

## Ability 发布成功的确认

本机原生命令示例（需后台已连接 `devproj.agentid.cn`，并由对应 Storage 服务授权）：

```bash
mab fs stat 209530905.agentid.cn:/.well-known/ability/index.json --as devproj.agentid.cn --json
mab fs cat 209530905.agentid.cn:/.well-known/ability/index.json --as devproj.agentid.cn --authoritative --json
```

检查 L1 的公开性、publisher、schema 和 capabilities；沿精确 `detail_ref` 读取 L3，校验定义及契约一致。独立 Peer 读取并与匿名 HTTPS 正文比对，证明公开发布成功。在线 discover 与真实调用完成分别验证，FS 可读不能代替执行验收。

## 实施顺序与验收

1. 实现原生 FS 执行器、完整命令矩阵与 CLI 入口，包含认证的文件数据传输；未支持的后端组合返回明确错误。
2. 将个人助理的 FS 读取迁到受限 AUN 服务；仅 AUN 消息适配器兼容 `ec fs` 语法，与原生调用复用相同授权。AUN 文本兼容须单独验证调用者身份及授权。
3. 迁移远程 Ability 的发送、发现和结果关联，修正已发现的 discover 结构、设备选择及执行状态兼容差异。
4. 迁移协调任务和文档、配置、分享技能中的 EvolCore 依赖，再验证完整个人助理链路。

每步独立提交并说明完成范围，不把命令注册、模拟测试或 FS 发布当成全部功能完成。相关单元验证覆盖正常命令、错误结果、权限不足、资源上限与失败恢复；不生成攻击性测试载荷。代码完成前运行相关测试及 `git diff --check`。

最终在不安装 ec 的隔离环境验证全部 FS 命令及受限调用，再按项目发布门槛完成专项测试、全量测试、构建、包检查及 `.246` 真机验证。以合法普通 Peer 读取公开 L1/L3，并按实际能力契约执行发现与调用，记录待确认及最终执行结果。既有 915539436 的托管宿主若在发送前拒绝请求，必须如实报告这个独立限制，不能用 MAB 的成功记录替代。

## 源码依据

- [AUN 插件及现有 CLI](../../../src-ts/plugins/aun/index.ts)
- [核心命令分发](../../../src-ts/cli.ts)、[动态插件命令协议](../../../src-ts/cli-commands.ts)
- [原生能力发布](../../../src-ts/plugins/aun/ability-publication.ts)、[附件存储适配](../../../src-ts/plugins/aun/attachments.ts)
- [个人助理远端能力](../../../src-ts/plugins/personal-assistant/remote-ability.ts)、[Owner 上下文](../../../src-ts/plugins/personal-assistant/owner-context.ts)、[协调派活](../../../src-ts/plugins/personal-assistant/coordination.ts)
- [此前真机复查及互通边界](../../verification/2026-11-04-personal-assistant-ability-recheck.md)
