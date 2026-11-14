# WorkBuddy 权限申请手机通知真机验收

## 结论

**通知中心验收失败。** 用户实际观察：“收到了 卡片”“没有 通知”“卡片 出现在 会话中, 没有在通知里”。审批卡片真实送达会话，只验证了消息投递与卡片渲染，不能据此宣称通知中心接入完成。

本轮没有修改 EvolCore 或 ACP-APP，没有代用户点击审批，没有重新保存永久授权，也没有重复发申请。代码限制见根目录 `AGENTS.md`：“EvolCore 与 Android App（ACP-APP）只能只读参考，不得修改这两个工程的代码或文档”。

## 真实操作与证据

- 测试主机：`molian@192.168.31.246`；脚本提交：`4971c98`，已提交本地 main。
- 调用方：`pa246.agentid.cn`；Provider：`workbuddy246.agentid.cn`；能力：`agent/chat/run`；已验证 Owner：`lihui7.agentid.cn`。
- 原永久授权 `a9ea14d4-c00a-42fc-872a-787e782a190d` 创建于北京时间 11:01:21，已于 11:05:11 撤销。本轮开始时无同范围有效授权，因此未再次撤销。日志不能证明此前撤销的操作者是用户。
- 17:54:02 新发一次真实加密调用，`operationId` 为 `phone-notice-1dbbcf9a-6ebc-4fe3-bfce-6428d623ee2a`；操作键为 `63f9ea13a37a1d3f46f90f4d818a5b19214d92a0ebf3f4b54cf2169bbbff39a2`。
- 17:54:02.246 的 AUN 日志记录“Owner 申请通知已投递”。18:00:12 读回磁盘账本，状态仍为 `pending_confirmation`，没有新增有效授权。
- 测试任务仅要求回复 `WB_PERMISSION_NOTIFY_20261114_OK`，不调用工具、不读写文件、不访问网络；尚待用户审批，不能声称任务执行成功。
- 本次调用 TTL 为一小时，最晚启动时间约为 18:54:01；审批窗口截止次日 05:54:02。审批窗口不延长调用 TTL。
- 发起时在线 AUN 为 `1.0.66-test.20261114.1`，入口 SHA256 为 `4afe0a6660f53db039feadc85c23fc6b3d80724c48add24b76f46cf90358e0ce`。

脚本的 PowerShell 外层因 Node SDK 关闭时输出 `message.v2.pull ... rpc cancelled` 警告而报告退出失败，验收目录没有生成 `result.json`。这里使用正常 API、原 `request.json`、磁盘账本和 AUN 日志独立核对真实申请，未重跑脚本；不能将脚本整体标为通过。机器可读快照见同目录 `2026-11-14-workbuddy-phone-notice-result.json`。

## 原因与只读参考

1. 本工程 `src-ts/plugins/aun/index.ts` 的 `notifyAbilityOwner()` 发送可靠加密 `action_card`。`attention: required` 与 `terminal: false` 标记会话待处理事项，没有调用 App 通知存储。
2. ACP-APP 的 `evol_aun_flutter/lib/src/message_admission.dart` 默认路由为 `conversation`，没有把 `action_card` 分到通知审批控制面；`evol/lib/services/aun_message_adapter.dart` 将它转换为聊天卡片。
3. `evol/lib/models/message_attention.dart` 接受卡片的提醒字段；`models/conversation_attention.dart` 明确说明这是原消息的会话投影。它与 `NotificationStore` 的通知列表是两套入口。
4. `evol/lib/models/notification_item.dart` 与 `pages/notification_list_page.dart` 没有 Ability 审批类型及入口。`pages/chat_page.dart` 中的通知申请投影来自 Ownership 2.1 归属任务，处理的是身份归属变更，不能替代能力调用许可。
5. `services/team_notification_service.dart` 只接受团队成员的团队/工作区通知，点击固定打开团队工作区，也不提供四种能力审批动作。不能把权限申请冒充该类型来通过验收。
6. EvolCore 的 `src/core/permission/approval-gateway.ts` 通过 `sendInteractionPayload()` 发权限交互，`src/channels/aun.ts` 将其编码为同类 `action_card`。参考代码不能证明当前 App 已把工具权限请求接入独立通知中心。

## 最小后续接入范围

服务端现有 `ability` Menu 已提供待审批查询、原键详情、四种决定和撤销授权，接口复用方案见 `src-ts/plugins/aun/APP-ABILITY-APPROVAL.md`。最小修复需要 App 增加实际消费入口；只修改发送字段不能完成。

- 在 App 通知模型、通知页及审批详情中加入 Ability 审批类型，按 Provider 与操作键去重，显示 Caller、能力、参数、影响、期限及持续授权范围。
- 复用 App 的 `HostMenuService`、Owner 验证和 token 请求链，查询本工程 Provider 的 `ability/pending`；启动、重连和打开通知页补同步，按原键查询终态。
- 四个按钮经现有 `menu.action` 决策接口处理，读回账本结果后更新通知。手机声明并验证该能力后，本工程 AUN 停止向该手机发送会话审批卡片；即时通知需双方先约定持久控制协议，不能仅发无人消费的自定义事件。
- 最小验收包括：手机通知列表出现一次且会话不出现申请；永久允许保存后下一次同范围合法调用不再通知；撤销后重新申请；离线重连、重复点击与过期状态正确。

上述 App 修改目前受只读要求限制，尚未实施。用户解除该范围限制后才能继续完成通知中心需求。本轮仅记录测试和修正接入说明，没有发布 npm 或部署新产品代码。
