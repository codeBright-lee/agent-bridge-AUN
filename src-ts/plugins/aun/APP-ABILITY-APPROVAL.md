# App 通知中心接入 Ability 审批

## 当前行为与范围

Agent Bridge 已实现 AUN 审批 Menu；ACP-APP 与 EvolCore 保持只读。2026-11-14 的修复将 `notifyAbilityOwner()` 从加密 `type: text` 申请改为 `action_card`，附带 `attention: required`、`terminal: false` 和四个审批按钮。它仍属于会话消息，不会写入 App 的通知中心。不能根据 SDK 存在 `notify()` 方法判断手机已经支持审批通知，也不能用在线事件的发送成功代替持久通知及处理结果。

参考 App 中，`services/team_notification_service.dart` 接受团队成员的 `team.notification/workspace.notification`，但固定跳转团队文件工作区；它不解析审批按钮。`models/notification_item.dart` 和 `pages/notification_list_page.dart` 尚无 Ability 审批类型和处理入口。`evol_aun_flutter/lib/src/message_admission.dart` 将 Menu、Ability 分流到控制面；普通团队通知仍走会话路由。仅把申请文本改成团队通知，会同时留下会话消息，且点击后不能审批。

EvolCore 的 `src/ability/application-service.ts` 将待审批记录写入宿主账本，授权动作复用该账本；它不是 App 的通用通知发布接口。工具权限请求经 `src/core/permission/approval-gateway.ts` 构造交互请求，再由 `src/channels/aun.ts` 转成 `action_card`，也不能作为通知中心审批已支持的证据。本工程同样复用 `ability-operations.json`，不修改 EvolCore，也不把这套扩展声明为 EvolCore 已支持的标准协议。

2026-11-14 17:54 的 `.246` 在线实测已证实：`pa246.agentid.cn → workbuddy246.agentid.cn / agent/chat/run` 申请进入待审批，用户在手机会话中收到卡片，但明确确认没有进入“通知”。通知中心验收失败；不能将此前协议测试或卡片收到写成这项需求已完成。完整证据见 `docs/verification/2026-11-14-workbuddy-phone-notice.md`。

## 已实现的 Menu 接口

经现有 `menu.token.request` 获取 token，再以加密直接私信发送到 Provider AID。token 绑定当前 Owner、Provider、关联 Agent 和发送设备/slot；每次请求验证 Owner 新鲜共识。请求的 `name` 为 `ability`，`args.self` 必须为目标 Provider。响应统一为关联原请求 `id` 的 `menu.response`，从控制面消费，不写入普通聊天。

| 请求 | 参数 | 响应 data |
| --- | --- | --- |
| `menu.query` | `view: pending` | `schemaVersion: 1, self, view, operations` |
| `menu.query` | `view: operation, key` | `schemaVersion: 1, self, view, operation` |
| `menu.query` | `view: grants` | `schemaVersion: 1, self, view, grants` |
| `menu.action`, `action: decide` | `key, confirmationFingerprint, approved`；可选 `grantDurationMs` | `schemaVersion: 1, self, ok, state, result, delivered`；授权成功时另有 `grant` |
| `menu.action`, `action: revoke-grant` | `grantId` | `schemaVersion: 1, self, ok, grant` |

所有行的参数都在 `args` 中，且都需 `args.self`。四个按钮的决定分别为：

| 按钮 | approved | grantDurationMs |
| --- | --- | --- |
| 确认本次 | `true` | 省略 |
| 拒绝本次 | `false` | 省略 |
| 允许12小时 | `true` | `43200000` |
| 永久允许 | `true` | `null` |

持续授权覆盖同一 Caller 对同一 Provider、能力契约和执行目标的所有合法参数，必须向用户明确展示该范围。`null` 表示永久，不能省略后再当作永久。

```json
{
  "type": "menu.action",
  "id": "手机生成且同一动作重试不变的ID",
  "name": "ability",
  "action": "decide",
  "menu_token": "已取得的token",
  "args": {
    "self": "目标Provider的AID",
    "key": "从查询取得的完整操作键",
    "confirmationFingerprint": "从查询取得的完整确认指纹",
    "approved": true,
    "grantDurationMs": null
  }
}
```

`operations/operation` 包含调用方 `authenticatedCaller`、能力 `path/definitionId`、原始 `params`、影响 `effects`、执行目标 `executionTarget`、`confirmationExpiresAt` 和协议最晚启动 `expiresAt`。查询终态仍用原 `key`，过了协议 TTL 不得再声称本次会执行；审批窗口和未来授权不延长原调用 TTL。授权列表保留过期/已撤销记录，App 根据 `expiresAt/revokedAt` 标注状态。

action 重试保留原 `id` 与完整请求内容，服务端缓存同一动作的响应；同 ID 改决定会拒绝。插件重载后缓存清空，但持久操作仍只执行一次。`delivered` 只表示结果向原 Caller 的投递情况，能力执行结果以 `state/result` 为准。返回丢失时先 query 原操作，不新建 Ability 调用。

错误通过 `error.code/message` 返回：`MENU_TOKEN_REQUIRED` 需重新申请 token；`NOT_ALLOWED` 表示 Owner、设备或目标不匹配；`INVALID_ARGUMENT` 表示缺少明确决定等参数问题；`NOT_FOUND` 表示当前 Provider 没有该记录；`CONFLICT` 表示指纹或契约/执行目标已变化；`UNAVAILABLE` 表示账本不可用。此入口不会接受一个未在插件配置中登记的 Owner。

## App 侧待改清单（本次不修改）

1. 在 `models/notification_item.dart` 增加本地 `ability.approval` 通知类型与 `open_ability_approval` 操作类型，在通知页加入对应卡片与详情页。使用 Provider AID 与操作键作为稳定去重键，不能只按 Caller 去重。
2. 新增 Owner 作用域的审批服务，复用 `HostMenuService` 与现有 token/控制面请求协调器。App 启动、重连、进入通知中心时，对经验证归属的本工程 Provider 查询 `pending`，将记录 upsert 到通知存储，离线后恢复靠查询账本。需限制轮询并发、分页展示，切换帐号时清空旧请求。`pending` 当前返回该 Provider 的全部待办；大列表或大参数时后续应补分页与按键详情的精简投影。
3. 点击卡片后重新 `operation` 查询，展示 Caller、能力、参数、影响、执行目标、有效期和授权范围。四个按钮按上表提交结构化 action。批准前确认身份和有效期；操作完成后重新查询并更新卡片，不能只根据消息 ACK 标为已批准。
4. `operation` 的 `state` 为 `succeeded/failed/unknown` 时显示实际结果；`unknown` 需先核对，不能自动重做。`pending` 不再包含某条记录时，对已缓存键分别查询终态，不能一律推断为批准。
5. 增加持续授权列表及撤销按钮，撤销后查询 grant 确认。联系人准入、Ownership 绑定与 Ability 调用是三种不同授权，不复用联系人申请卡片或所有权按钮。
6. 如需即时推送，再双方约定持久控制通知及消费回执；当前没有发布一个手机尚未消费的自定义 `event/app.ability.approval`。待 App 声明并实际验证通知处理能力后，才可对该客户端停发会话审批卡片。当前聊天命令保留，避免旧手机丢失审批入口。

手机验收应覆盖：通知中心出现并去重、四种决定、重启与帐号切换、授权撤销、过期显示、重复点击、结果回流。当前完成的是服务端接口和回归验证；不能称为手机通知审批已经可用。

## 本次验证与部署记录

2026 年 11 月 12 日已将源码提交 `6d1cb653af92ff34b28c38cdf9c86dbac1ad0bf8` 构建的 `agent-bridge-aun@1.0.61-test.20261112.1` 候选包部署到 `.246`。未发布 npm 正式版本。部署后 `/api/health` 返回 `status: ok`，运行中的 AUN 版本与候选一致，状态为 `ready`；PA、豆包、千问和 WorkBuddy 也为 `ready`。

- 完整 `npm test`：1841 项，1834 通过、0 失败、7 项因非 Windows 环境跳过。
- AUN 专项：395 项全部通过，覆盖单次批准、拒绝、12 小时和永久授权、重载查询与撤销、重复动作以及授权变化期间的处理。
- 包构建、发布预检、隔离安装与实际模块加载均通过，`git diff --check` 通过。
- `.246` 真实加密 AUN 通道：使用独立测试 Provider 与 Owner、隔离账本，完成 token 获取、待办查询、拒绝、重复动作回放、原键终态查询及授权撤销。本轮普通聊天入站为 0；没有调用桌面任务。

真机脚本为 `tests-ts/aun-ability-approval-246.cjs`。成功结果保存于远端 `%APPDATA%\agent-bridge\state\verification\ability-approval-6d1cb65-r2\result.json`，完成时间为北京时间 17:04:56。第一次验收虽通过业务检查，但聊天入站计数为 4，整体结果为失败；当时未记录类型，不能确定收件来源。脚本增加入站类型记录后，在新的隔离目录重跑通过，计数为 0。真机批准执行、四按钮手机界面及通知投影尚未验收，不能由拒绝和撤销的结果替代。

候选 tarball 的 SHA-512 为 `7982a7c7986025a3f1fb803a31f55d0858a7ceaf2eafefd8c9f3a809d0ede8044f3eaaa2eb2fcb86df5569b7efe909542f230fc310b1b4b4120c9d1e601c52a4`，上传后复核一致。部署前的 `1.0.60` 安装目录备份在 `.246` 的 `%USERPROFILE%\mab-ability-approval-backup-20261112`；本次没有改动 daemon 或参考仓库。
