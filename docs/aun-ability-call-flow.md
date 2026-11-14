# 个人助理通过 AUN 发现、申请和调用远端能力

本文以 `pa246.agentid.cn`（个人助理）同时调用本机桌面 Agent 和 `dsh-linux.agentid.cn` 为例。PA 的 AID 是逻辑身份，不表示它一定运行在当前电脑；`dsh-linux.agentid.cn` 也可以运行在另一台电脑。AUN 按 Provider AID 路由，调用方不需要知道远端主机地址，也不需要把远端 Agent 绑定到 PA 所在机器。

## 本机与远端 Provider 汇总

“PA246 汇总能力”应理解为 PA 在一次任务中知道可查询的 Provider AID，并分别向每个 Provider 做 Ability 发现，再将实际调用直接发给能力所属方。远端 DSH 不复制到 `.246`，也不借用 `.246` 的插件执行；DSH 能力、Owner 审批和执行都仍由 `dsh-linux.agentid.cn` 对应的远端实例负责。

```mermaid
flowchart LR
    U[用户请求] --> PA[PA 个人助理<br/>AID: pa246]
    PA --> C[Provider 候选来源<br/>本机 AUN 绑定 + 明确配置的远端 AID]
    C -->|本机 Provider AID| A1[AUN 路由]
    C -->|dsh-linux.agentid.cn| A2[AUN 路由]
    A1 --> P1[本机 Provider 插件<br/>豆包 / WorkBuddy / 其他桌面 Agent]
    A2 --> P2[另一台电脑上的 DSH Provider]
    P1 -->|Ability 契约与结果| PA
    P2 -->|Ability 契约与结果| PA
    PA --> U
```

PA 现在提供三个公开 Ability：

| 路径 | 参数 | 返回 |
| --- | --- | --- |
| `agent/ability/list` | `{}` | Provider AID、本机插件 ID、真实能力名称/用途、path、definition_id、参数与结果 schema；单个发现失败单独报告 |
| `agent/ability/call` | `{providerAid,path,definition_id,params}` | 已提交请求的 status、requestId 和实际结果；不自动重复业务调用 |
| `agent/ability/request` | `{providerAid,requestId}` | 原调用最新状态，只允许原认证 Peer 查询，插件重载后仍保留归属 |

本机来源由宿主只读读取 AUN 当前绑定，过滤管理型插件及 PA 自身。跨机来源在 PA 配置的 `abilityProviderAids` 登记，例如 `["dsh-linux.agentid.cn"]`；原 `abilityProviders` 继续作为额外访问白名单，留空不限制。登记只是发现入口，不表示已发布或已获授权。本机 `allowedAgents`、`allowedPeers` 也继续生效。

PA 模型先调用 `ability_list` 取得聚合目录，或对已知 AID 调用 `ability_discover`。调用必须使用目录返回的真实 Provider AID 与精确契约，契约变更时重新发现。外部 Peer 只发现 PA 时，会看到上面三个入口；再调用 list 取得下游契约，而非把下游能力伪装成 PA 的同名能力。

```mermaid
sequenceDiagram
    participant P as 外部 Peer（devproj）
    participant PA as pa246
    participant D as 下游 Provider（本机或跨机）
    P->>PA: discover / agent/ability/list
    PA->>D: 读取公开契约 / 在线发现
    D-->>PA: 真实能力与参数/结果 schema
    PA-->>P: 带原 Provider AID 的聚合目录
    P->>PA: agent/ability/call（精确 definition_id）
    Note over P,PA: PA Owner 对 devproj 的调用授权
    PA->>D: 以 PA 自身 AID 提交下游调用
    Note over PA,D: 下游 Owner 对 PA 的调用授权
    PA-->>P: pending + requestId
    P->>PA: agent/ability/request（原 requestId）
    D-->>PA: 实际结果 + AUN FS 附件引用
    PA-->>P: 验证后的结果（不重发任务）
```

两端授权独立：下游看到的认证调用者是 PA，自身已有的 devproj 授权不能借给 PA。聚合目录不会绕过 Owner 验证、发布选择或持续授权。请求归属按外部 Peer 隔离保存在 PA 原数据目录，查不到归属时拒绝查询，不向其他 Peer 泄露结果。

新增聊天、图片、视频和文档的具体入口复用桌面原任务执行与会话隔离，范围见[桌面 Agent Ability](desktop-agent-ability.md)。任务实际产生的附件在 Provider 侧上传 AUN FS；返回 `owner_aid`、`object_key`、`filename`、`content_type`、`size_bytes`、`sha256`，不把本机路径或附件二进制当作已交付结果。上传失败明确失败，聚合层保留原 Provider 的文件归属。

## 三类权限分别解决什么问题

| 环节 | 作用 | 是否批准后续业务调用 |
| --- | --- | --- |
| 调用方托管会话的发送准入或工具审批 | 允许当前助理向指定 AID 发消息、读取资料 | 否；这是调用方自己的限制 |
| Provider 的 Owner 身份验证与发布选择 | 确认谁能管理 Provider，以及哪些能力公开 | 否；验证身份不等于批准任务 |
| Provider 的业务授权 | 单次批准，或明确授予某 Peer 此项能力12小时或永久 | 按 Owner 选择的范围和期限 |

当前发布的 readiness、task 均声明 `require_confirm: true`，未取得持续授权时，每个新的业务操作都需要 Owner 审批。Owner 可明确选择“允许12小时”或“永久允许”，仅授权所示 Peer 对此 Provider 的此项能力，覆盖该契约的所有合法参数。能力发现无需 Provider 的逐次审批；调用端仍可能对协议发送单独设限。

同一个 `operation_id`、相同内容在账本有效期内重投，只查询或重放原操作，不重新执行；修改内容不能复用原操作。持续授权范围内的新任务仍使用新的 operation_id，先返回 executing 回执，再回传真实结果。批量确认只处理 `/ability pending` 已展示的固定清单，后来收到的新请求不在其中。

通知中的“最长 12 小时”是待确认记录的窗口，不是免审批期限，也不会延长调用 TTL。MAB PA 对需要 Owner 审批的业务请求 TTL 为 3600 秒（1小时），超过最晚启动时间后批准也不会执行。

## 按 Peer 授权限时或永久

Owner 在 App 的待处理审批卡片中点击“仅本次允许”“允许12小时”“永久允许”或“拒绝”。协议采用 `action_card`、`attention: required`、`terminal: false` 和绝对审批截止时间；App 回传 `action_card_reply`，按钮值包含完整操作键和指纹，直接进入 Owner 审批链，不进入普通模型任务。它不依赖最新消息，重载后仍能处理原申请。持续授权仅覆盖所示 Peer 对此 Provider 此项能力的所有合法参数，其他能力分别授权。已成功操作可在原审批窗口内补存未来授权，不重跑旧任务；回执明确授权对象和实际保存期限。

手工管理仍可发送 `/ability approve <操作键> <确认指纹> 12h` 或 `permanent`。多项申请时，可用 `/ability pending` 查看固定清单后按编号或明确期限处理，清单不包含后来新到的申请。短回复仅适用于该话题已完整展示的固定记录；没有完整清单时只重新展示，不猜测目标。

授权精确绑定认证 Peer、Provider、能力路径、definition_id、执行插件及版本、签发 Owner。它覆盖此能力的所有合法参数，应先核对 effects；不跨 Peer、不跨能力。限时到期时间从保存授权时计算，重载不延长；永久授权以 `expiresAt: null` 保存，不因时间到期；每次执行仍检查白名单、当前 Owner、发布、契约、参数和消息 TTL。

- `/ability grants`：查看授权、到期时间及完整撤销命令。
- `/ability revoke-grant <授权ID>`：撤销授权；尚未开始的调用不能再使用，已开始业务不强制中断。
- 取消发布、解绑或更换 Owner 会持久撤销授权；契约或执行插件版本不同的调用不能使用旧授权。
- 原调用 TTL 已过、但仍在12小时审批窗口时，选择持续授权只授权未来新调用，不恢复旧任务。重复确认不续期。

本机已认证管理客户端可在原确认 API 中明确提交 `grantDurationMs: 43200000`（12小时）或 `grantDurationMs: null`（永久）；省略此字段只批准本次。`GET /api/plugins/aun/abilities/grants` 查看，`POST /api/plugins/aun/abilities/grants/revoke` 提交 `{ "aid": "Provider AID", "grantId": "授权ID" }` 撤销。聊天会话没有可验证的远端会话标识，本轮按 Peer 授权。

授权与操作保存在插件私有 `ability-operations.json` 第2版账本，兼容加载第1版。旧插件不能读取第2版账本，回滚前须保留该文件，不能覆盖已发生的撤销；不要将文件恢复成旧快照。

## 正常调用流程

```mermaid
sequenceDiagram
    participant P as 个人助理
    participant A as dsh-linux 的 AUN 插件
    participant O as lihui7（Owner）
    participant D as DSH Chrome
    P->>A: 读取公开索引、L3 契约
    P->>A: 加密 protocol/discover
    A-->>P: 能力摘要与认证设备元数据
    P->>A: 定向业务调用（新 operation_id）
    A-->>P: ack / pending
    A->>O: 加密发送本次调用申请
    O->>A: 确认本次申请
    A->>D: 校验契约、参数、TTL 后执行
    D-->>A: 真实结果
    A-->>P: result / completed / ok / result
```

1. **确认已发布。** Owner 在 `dsh-linux.agentid.cn` 的加密私聊中发送 `/ability list`，按需发送 `/ability publish agent/status/readiness agent/task/run`。发布命令是完整选择，不要覆盖掉原本需要保留的其他能力。
2. **读取主动公开的资料。** 当前 MAB 主入口是 `dsh-linux.agentid.cn:/.well-known/ability/index.json`；按条目的 `detail_ref` 读取 L3，检查 publisher、path、definition_id、参数、影响与确认要求。当前 `/ability/index.json` 在这个 Provider 返回 404，不能只尝试这一条路径便断言“没有能力”。
3. **在线发现。** 向 AID 加密发送 `protocol/discover`，不指定目标设备。检查 `result.protocol.spec_version=aid-ability/2`；收集来自认证传输元数据的设备标识。设备标识不写进业务 payload。
4. **提交业务操作。** 按最新契约生成新 `call_id`、`operation_id`，携带 `definition_id`，通过消息传输选定发现出的设备。先收到 `ack/pending` 只表示申请已登记。
5. **Owner 确认。** 以 `lihui7.agentid.cn` 打开 **dsh-linux 的 AUN 会话**，检查调用者、任务和影响。唯一且完整投递的申请可直接回复“确认”或“拒绝”；多项或不确定时先发 `/ability pending`，核对固定清单后确认，也可使用通知里的完整 `/ability approve ...` 命令。
6. **取得原请求终态。** 查询同一 requestId，要求 Provider、设备、call_id、operation_id 和契约均匹配。只有业务回包 `ok=true`、`execution_state=completed` 和实际 `result` 才代表完成。`delivered`、聊天文字“已完成”、发现响应 `completed` 都不能替代业务结果。

若公开 FS 被调用方的托管会话策略拦截，先查该调用方允许的公开读取或在线发现入口。在线摘要已经包含完整契约时，可在调用方支持并完成协议校验的前提下使用；不要冒充 Owner、换 SDK 绕过托管策略或把权限错误当作空能力列表。

## 外部 EvolCore 个人助理入口

EvolCore 仅作为外部兼容参考，不需要安装在 MAB 主机上。其 `ec ability` 管理本地实例；`ec ability targets` 为空不证明某个远端 AID 没有公开能力。

最新参考代码的托管 `ec fs cat/stat` 限于当前 Agent 和当前私聊对端。Owner 与助理聊天时，第三方 `dsh-linux` 未必属于这个文件读取范围；公开资料、Owner 名录、聊天准入与该限制分别判断。

在已获准的 EvolCore 托管会话内，协议发送入口为：

```sh
ec msg send pa-7d10fu.agentid.cn dsh-linux.agentid.cn --payload-file ./discover.json --return required --timeout 10s --encrypt --format json
ec msg request get pa-7d10fu.agentid.cn <原请求的request_id> --format json
```

`discover.json` 必须在实际发送前生成有效的 JSON，内容形如：

```json
{
  "type": "ability",
  "role": "call",
  "call_id": "c-每次新请求的唯一标识",
  "operation_id": "op-每次新操作的唯一标识",
  "ability_path": "protocol/discover",
  "params": {"spec_version": "aid-ability/2", "window_seconds": 5},
  "sent_at": 0,
  "ttl": 5,
  "async": false
}
```

上例 `sent_at: 0` 是占位值，须换成发送时的 epoch 毫秒；标识也须替换，不能原样重放。发现窗口为 5 秒，CLI 等待 10 秒不会把协议 TTL 改为长期授权。

业务调用同样使用 `--payload-file` 和 `--return required`，另加 `--device-id <刚发现的设备标识>`，payload 改为真实的 path、definition_id、task 和适当 TTL。使用返回的 request_id 查询原请求，不以 message_id 代替。

这些 CLI 参数已对照参考源码，但外部 `pa-7d10fu` 的实际执行结果须单独验收。若本地返回策略拒绝、审批超时或权限错误，应保留完整命令、退出码、stdout/stderr 和审批事件；**没有审批记录不能断言是 Owner 拒绝。** 普通宿主终端也不能假定支持托管会话的等待登记。

## MAB 的 pa246 入口

直接向 `pa246.agentid.cn` 发送：

> 请通过 Ability 发现 dsh-linux.agentid.cn，并调用 agent/task/run，任务是“只回复 AUN_ABILITY_TEST_OK，不调用工具、不读写文件”。需要 Owner 审批时返回原 requestId，之后查询同一请求；不要改用普通聊天派活。

PA 使用宿主工具 `ability_discover`、`ability_call`、`ability_request_get`，通过 MAB 自己的 AUN 文件和消息端口通信，不调用外部 `ec` CLI。远端 AID 无须出现在本机 Agent 列表中。

如需人工检查公开文件，可在运行 MAB 的机器使用：

```sh
mab fs cat dsh-linux.agentid.cn:/.well-known/ability/index.json --as pa246.agentid.cn --json
```

本轮 `.246 → .239` 已验证 readiness 和文字任务的申请、确认、最终结构化结果，见[验收记录](verification/2026-11-10-aun-ability-interop.md)。发现成功不会自动触发任务申请。

## 没有收到申请时按哪一步查

| 证据 | 说明与下一步 |
| --- | --- |
| 调用端 CLI 返回文件会话范围错误 | 尚未完成 FS 读取，核对调用方支持入口；不能归为 Provider 拒绝 |
| 只有 `protocol/discover` | 这是发现，正常情况下不会向 Owner 发业务申请 |
| 只有普通聊天日志 | 没有经过 Ability 协议，不算结构化调用 |
| 发出了业务 payload，但返回 `contract_changed` / `invalid_params` | 在入账前被拒绝，刷新契约或修正参数，不会生成审批 |
| Provider 已回 `pending`，日志有“Owner 申请通知已投递” | 核对 Owner AID、Provider 会话和该操作编号；不以模型叙述代替投递记录 |
| Provider 日志显示通知发送失败 | 待确认记录仍保留，Owner 可用 `/ability pending` 读取 |
| 只有助理说“Owner 拒绝” | 核对真实审批事件和原始工具输出，未证实前记为原因未确认 |

当前 `dsh-linux` 公开的两项能力仅返回状态或文字。`agent/task/run` 不交付图片或文件；模型能生成图片、OCR 或文档，不等于已经存在相应的远端输入与交付契约。扩展方法见[桌面 Agent 能力说明](desktop-agent-ability.md)。
