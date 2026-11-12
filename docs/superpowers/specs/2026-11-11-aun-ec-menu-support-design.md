# AUN 插件支持 `ec menu` 设计

## 背景

当前 AUN 插件已经支持状态、身份、文件、名录、归属修复和 Ability 管理命令，但没有把 EvolCore 的结构化 `menu.*` 协议转发给 AUN 对端。这样远端只能使用已经硬编码的文本命令，不能读取或操作桌面 Agent 的会话、模型、配置和系统菜单。

本设计只修改 `agent_bridge` 的 AUN 插件；`~/dev-lih/evolcore` 仅作为只读协议和鉴权行为参考，不修改其代码，也不把 EvolCore 运行时作为新的必需依赖。

## 目标

1. AUN 对端可以向已绑定的桌面 Agent 发起标准 `ec menu` 请求。
2. 支持 EvolCore 定义的六类请求和统一响应：
   - `menu.token.request`
   - `menu.list`
   - `menu.query`
   - `menu.options`
   - `menu.update`
   - `menu.action`
3. 请求和响应保留 `id`、`name`、`data`、`error`、`processing_ms` 等结构化字段，便于 `ec menu-client` 或其他兼容客户端直接消费。
4. 对需要持续运行的升级或模板任务，转发 `menu.event` 进度和终态事件。
5. 复用 AUN 已有的加密发送、Peer 白名单、Owner/管理身份校验和连接恢复逻辑。

## 非目标

- 不修改 EvolCore 的 `menu` 实现、菜单项、鉴权规则或 CLI。
- 不在 AUN 插件中复制 EvolCore 全部菜单业务；插件只负责协议接收、权限边界、路由和桌面 Agent 适配。
- 不通过 shell 执行任意 `ec` 命令；`menu.action(name="cli", action="exec")` 默认拒绝。
- 不把菜单凭据、远端访问令牌或私钥写入日志、回复正文、配置或提交记录。
- 第一阶段不承诺所有 EvolCore 菜单项都可在没有 EvolCore daemon 的情况下实现；不支持的菜单项返回结构化 `NOT_SUPPORTED`。

## 参考实现

以下文件只读查看，作为协议字段和行为依据：

- `~/dev-lih/evolcore/src/types.ts`：六类 `menu.*` 请求和 `menu.response` 类型。
- `~/dev-lih/evolcore/src/core/command/menu-protocol.ts`：请求类型集合、字段校验、鉴权前置条件和错误码。
- `~/dev-lih/evolcore/src/core/command/menu-handler.ts`：`menu.list/query/options/update/action` 分派及业务错误包装。
- `~/dev-lih/evolcore/src/aun/menu/client.ts`：AUN 传输格式、E2EE 默认策略、请求超时、重试和 `menu.event` 处理。
- `~/dev-lih/evolcore/src/cli/menu-client.ts`：`ec menu-client request` 的输入输出约定。
- `~/dev-lih/ACP-APP/evol/lib/pages/chat_detail/agent_owner_controls.dart`：Owner 控制页的读取、展示和失败状态。
- `~/dev-lih/ACP-APP/evol/lib/services/remote_agent_connect_service.dart`：`Connect` 菜单的 typed facade，以及 `access` 查询和三个开关更新。
- `~/dev-lih/ACP-APP/evol/lib/services/remote_agent_connect_rpc.dart`：实际构造 `menu.query` / `menu.update`，固定 `name="connect"`、`args.view="access"` 和 `args.self`。
- `~/dev-lih/ACP-APP/evol/lib/services/agent_owner_settings_service.dart`：访问策略缓存、24 小时缓存 TTL、强制刷新和个人助理 AID 读取。
- `~/dev-lih/ACP-APP/evol/lib/models/agent_connect_models.dart`：`ConnectAccessSnapshot`、`ConnectAccessPolicy` 和 `accessRevision` 字段校验。

参考实现中的关键约定：

- `menu.response` 与请求使用相同 `id`。
- `menu.query` 和 `menu.options` 可以在传输超时时重试一次；写操作不自动重试。
- 携带 `menu_token` 或远程访问令牌时必须使用 E2EE。
- `menu.action` 的升级、模板作业可能先返回作业信息，再通过 `menu.event` 报告进度和终态。
- `menu.update` 的 `value` 对普通配置项必填；结构化 `events` 更新可放在 `args` 中。

## ACP-APP 对照的首个菜单目标：Owner `access`

本项目首个明确实现目标是兼容 ACP-APP Owner 控制页读取个人助理的私聊准入策略。ACP-APP 的页面打开后并行执行两次读取：

1. `readAccess(force: true)` 通过 `RemoteAgentConnectService.queryAccess()` 发出 `menu.query`，请求固定为 `name="connect"`、`args.view="access"`，并带 `args.self=<当前个人助理 AID>`；底层 Connect RPC 目标是当前助理 AID。
2. `readAssistantAid()` 读取当前 Owner 绑定的个人助理 AID，用于显示“你的个人助理”主体和校验返回数据；它不是访问策略本身的来源。

`menu.response.data` 必须符合以下结构，缺少 `self`、`view`、`policy`、`requestLimit` 或非空 `accessRevision` 时视为协议错误：

```json
{
  "self": "assistant.agentid.cn",
  "view": "access",
  "accessRevision": "access-123",
  "policy": {
    "requestLimit": { "maxTimes": 600, "coolDown": 3600 },
    "allowInternalContacts": true,
    "allowExternalContacts": false,
    "allowAllContacts": false,
    "allowedAids": [],
    "deniedAids": []
  }
}
```

三个开关的语义必须保持 ACP-APP 与 EvolCore 一致：

- `allowInternalContacts`：Owner 名录中归属于当前 Owner 的联系人。
- `allowExternalContacts`：名录中归属于其他 Owner 或 Agent 的联系人，不包括 Owner 和个人助理本身。
- `allowAllContacts`：名录外的联系人也可发起私聊；它是总开关，打开后摘要不再并列显示内部/外部两档。
- Owner（“你”）和当前个人助理（“你的个人助理”）是页面固定主体，始终允许私聊；`deniedAids`/黑名单仍优先拒绝。

AUN 侧的 `menu.query(name="connect", args.view="access")` 应返回同一结构，不把三类联系人转换成文本命令。若不能确认 Owner、个人助理 AID、目标 `self` 或实时策略，应返回 `NOT_ALLOWED`、`AGENT_UNAVAILABLE` 或 `INVALID_RESPONSE`，不得把缓存或默认值包装成已确认状态。ACP-APP 首先独立核验 Owner；核验失败显示“无法确认助理所有权”。Owner 核验成功后的 access 读取失败是独立错误，不能将两者混为同一失败。

后续三个开关的写入使用 `menu.update(name="connect")`，资源名只能是 `allowInternalContacts`、`allowExternalContacts`、`allowAllContacts`，`value` 在传输层是 JSON 编码的布尔字符串（`"true"` / `"false"`），`args.resource` 指定资源，`args.self` 和 `args.expectedAccessRevision` 必须匹配当前快照。写入成功后返回 `self`、`resource`、`policy`、`accessRevision`、`changed`；版本冲突不得覆盖远端新值，应返回冲突错误并要求重新查询。

## 请求流转

```text
AUN message.received
  -> 解析 payload.type 是否为 menu.*
  -> 校验 id、name/cmd、action、args 和 token
  -> 校验 Peer / Owner / 管理身份
  -> 根据绑定关系定位目标 Agent
  -> 调用本地 Agent 菜单适配器
  -> 通过 message.send 回传 menu.response
  -> 若产生异步作业，继续发送 menu.event
```

普通聊天正文仍按现有流程进入 `ChannelIngress.publish`；只有 payload 顶层 `type` 属于 `menu.*` 时进入菜单分支，避免把 JSON 正文误当成控制请求。

## 第一阶段支持范围

### 请求入口

AUN 插件在现有 `message.received` 回调中增加菜单协议识别。请求至少需要：

- `type`：六类请求之一；
- `id`：非空字符串，限制长度；
- `name` 或 `cmd`：由菜单适配器决定；
- `action`：仅 `menu.action` 必填；
- `args`：必须是 JSON 对象；
- `value`：`menu.update` 普通更新必填。

### 菜单能力

优先支持不依赖 EvolCore daemon 的桌面 Agent 通用能力：

| 菜单请求 | 第一阶段行为 |
| --- | --- |
| `menu.token.request` | 使用已认证 Owner/管理身份签发短期、最小权限 token；未配置 Owner 时返回 `NOT_ALLOWED`。 |
| `menu.list` | 返回 AUN 插件和已绑定 Agent 可见的菜单目录；不伪造未实现菜单项。 |
| `menu.query` | 查询会话、Agent 状态、模型来源、连接状态和已公开的 Agent 配置。 |
| `menu.options` | 返回会话切换、模型选择等动态选项；无适配器时返回空列表或 `NOT_SUPPORTED`。 |
| `menu.update` | 只允许明确列出的配置更新，并在写盘前再次校验作用域和身份。 |
| `menu.action` | 支持新建/切换/重命名会话、停止任务等已存在的本地管理动作；升级、模板作业和 CLI 执行先返回 `NOT_SUPPORTED`。 |

具体菜单名称和字段以实现前增加的适配器清单为准；不能把 EvolCore 的全部菜单目录直接复制到 AUN 返回结果中。

## 鉴权与安全边界

1. **传输**：菜单响应沿用 AUN 的加密 `message.send`；菜单请求带 `menu_token` 时禁止降级明文。
2. **来源**：先执行现有 `allow_from` 检查，再执行菜单专用身份校验。
3. **Owner 操作**：`menu.update`、`menu.action` 和 token 签发默认要求已验证 Owner 或本机管理身份；只读查询可按现有白名单策略放行，但敏感查询仍需 token。
4. **作用域**：请求中的 `agent`、`args.context`、session/thread 标识必须与当前 AUN 身份和 Peer 关系重新匹配，不能仅信任远端传入路径。
5. **命令执行**：拒绝 shell 拼接和任意 `command` 执行；若未来支持 `cli.exec`，只接受受限 `argv` 白名单并单独增加审批测试。
6. **日志**：只记录请求类型、id、name、耗时和结构化错误码；对 token、凭据、路径中的敏感值脱敏。
7. **失败策略**：菜单执行失败只返回 `menu.response.error`，不发送普通聊天错误正文，也不影响同一 AUN 身份的其他消息队列。

## 错误与超时

统一返回以下错误类别，并保留可供客户端判断的 `code`：

- `INVALID_ARGUMENT`：字段或参数格式不符合协议。
- `NOT_ALLOWED`：来源、Owner、token 或作用域校验失败。
- `NOT_SUPPORTED`：菜单项在当前 Agent 适配器不可用。
- `NO_ACTIVE_SESSION`：请求依赖的会话不存在。
- `TIMEOUT`：本地 Agent 在限定时间内没有返回结果。
- `AGENT_UNAVAILABLE`：目标插件未就绪或桌面连接不可用。
- `INTERNAL_ERROR`：未分类的内部错误，日志中保留根因，回复只暴露安全文案。

查询类请求可以按 EvolCore 规则进行一次有限重试；更新和动作请求不得因为响应超时而自动重放，避免重复执行停止、删除、重命名或升级操作。

## 异步作业

对升级、模板构建等长任务，适配器返回包含 `jobId`、`status` 的初始 `menu.response`，然后发送：

- `menu.event` + `event="upgrade.progress"` 或 `event="template.job"`；
- 单调递增 `seq`；
- `phase`、`status`、可选 `message`；
- 终态为 `succeeded`、`failed` 或 `cancelled`。

第一阶段如果没有可靠的本地作业状态存储，不实现这些动作，避免返回无法查询或无法恢复的假作业。

## 需要修改的 agent_bridge 位置

- `src-ts/plugins/aun/index.ts`：识别 `menu.*`，执行校验、鉴权、路由和响应发送。
- `src-ts/plugins/aun/`：新增最小菜单协议类型/验证和本地适配器；复用现有 AUN 发送与恢复函数。
- `tests-ts/aun-*.test.ts`：覆盖请求分流、六类协议校验、权限、响应关联、重复请求、超时、禁止明文降级和不支持项。
- `docs/`：记录实现范围、错误码和真机验收证据。

不修改 `~/dev-lih/evolcore`，不修改其他通道插件，除非后续实现发现共享核心接口确实缺失且用户明确扩大范围。

## 验收标准

1. `ec menu-client` 或等价 JSON 客户端能通过 AUN 发送 `menu.list/query/options/update/action` 并收到同 id 的 `menu.response`。
2. 未授权 Peer、错误 token、明文携带 token、错误作用域和未知 action 都被拒绝，且不会调用桌面 Agent。
3. 查询超时最多一次重试；写操作不重放。
4. 普通 AUN 聊天消息、Ability、FS、目录和归属命令行为不变。
5. 异步作业只在具备真实状态源时发送 `menu.event`，客户端能按 `seq` 处理终态。
6. 运行专项测试、完整 `npm test` 和 `git diff --check`；实现涉及 AUN 真机通信时，再完成指定测试主机的真实请求、响应和权限闭环。

## 实施顺序

1. 先补 `menu.*` 解析和统一响应的失败测试。
2. 增加最小协议类型、字段校验和请求分流。
3. 增加本地 Agent 菜单适配器，只实现已有能力。
4. 增加权限、重试、明文降级和重复执行回归测试。
5. 完成构建、专项测试、完整测试和 AUN 真机验收后，再考虑扩展菜单项。

## 本轮实施收敛

第一批只实现 Owner 专用 token、真实 `menu.list` 目录、`connect/access` 查询和三项开关更新。会话、模型、停止、升级等没有现成安全适配器的菜单统一返回 `NOT_SUPPORTED`，不宣告可用。`requestLimit` 沿用协议中的拒绝通知频率字段，本轮不新增任务限流。

未保存 access 策略的旧身份保留现有聊天准入，查询明确返回与现有行为一致的三个开关均为 true；`allow_from` 仍为不可绕过的额外限制。第一次显式更新后启用名录分类准入。策略按 AID 与实时核验的 Owner 绑定，Owner 变化时旧策略停止授权，新 Owner 查询时返回关闭的三项策略并显式更新后生效。查询不落盘；初始 revision 采用内容摘要，保存后采用不透明随机版本，首次更新（即便值相同）持久化新版本。

普通聊天的 access 准入位于 FS、Ability、Owner 控制命令之后，不替代它们各自的管理鉴权。启用策略后先检查 denied/名录屏蔽，再允许 Owner 和个人助理，最后应用全部/内部/外部联系人开关；名录不可确认时普通 Peer 拒绝，Owner 管理通道仍可修复配置。所有菜单均要求直接加密私信、实时 Owner 共识和 token；token idle timeout 与 EvolCore 一致为 30 天，仅在插件内存保存，绑定当前 Agent 关联及 AUN 发送端设备，重启后重新申请。


## 在线手机链路补正（本轮）

此前仅在隔离 AID 上验收，不代表在线 `pa246.agentid.cn` 已具备菜单能力。2026-11-11 核对 `.246` 管理 API 后，实际在线包为 `1.0.54-test.20261110.1`，其入口没有菜单处理器；历史入站日志只有通用忽略原因，不能追认具体菜单类型。

手机在 access 前可能先申请 token、查询 `baseagent` 和 `agent` 核验 Owner。新增这两个只读查询：baseagent 返回当前真实绑定的插件 ID 和 agent 作用域；agent 仅接受本 AID，返回 aid、config/safeConfig 中的实时共识 Owner 与真实 active_baseagent，不复制插件配置或冒充 EvolCore 运行时。菜单目录据此列出 agent、baseagent、connect。

除三个开关外，完整支持 access 的 allowedAids、deniedAids、requestLimit 更新。前两项是唯一有效 AID 数组；requestLimit 仅允许 maxTimes（1–100000）和 coolDown（1–86400）整数。全部复用 JSON 字符串 value、CAS、原子落盘和重复成功请求回放，覆盖手机 Owner/个人助理加入 allowedAids 的初始化链。requestLimit 只保存协议字段，不新增任务限流。

按 EvolCore 的传输契约：已认证 protected_headers.sdk_version >= 0.5.17 时，回复使用 control、TTL 60 和 SDK 顶层 sender_device_id；版本未知或旧版只用 control，不加 TTL 或设备定向。设备 ID 不接受空值、控制字符或超长值，不从 payload 读取，也不在失败时广播重试。

菜单日志分别记录收到、已处理、已发送或发送失败，只包含 AID、Peer、type、id、name、processing_ms 和结构化错误码；响应带 processing_ms。不得记录 token、value、整个 payload 或凭据。

本轮验收必须升级在线 AUN 后，对在线 pa246 发送手机同形加密请求，核对真实回包、日志、版本、六条绑定及健康状态，并恢复测试策略。真实 SDK 请求可证明在线协议链路；手机 UI 的点击效果须单独记录，未观察到则如实注明。
