# pa246 持续授权漏存与 App 审批卡片修复

## 现场结论

2026-11-14 检查 `.246` 在线账本与 AUN 日志：AUN 为 `1.0.65-test.20261114.514df11`，PA 为 `1.0.31-recovery.20261114.1`，均 ready；账本没有任何 Provider 为 `pa246.agentid.cn` 的持续授权。没有本次授权被用户取消的证据。

- 截图最新申请键 `bfb802b2cf1175712b3916dceb7c1c9e2181009dbcac2c0034a42df1c6c62f84` 对应 `agent/ability/request`，14:04:19 通知并单次批准完成。
- 用户 14:47 回复“永久允许”时，回执仍指向旧键 `771183c091c13aa2a2876d7c242521595cfd4e31a91fdba646963527ade2fa13`，对应 13:51:55 已单次完成的 `agent/ability/list`。日志没有“持续授权已保存”，账本最后写入仍为 14:04:19。以上均为北京时间。
- 自动通知视图复用了旧对象，新通知投递后没有替换旧操作；账本遇到已完成操作又提前返回 `succeeded`，跳过了持续授权保存。两者叠加造成“永久允许”看似成功、以后继续申请。
- 通知使用 `type: text`，没有 App 识别待处理事项所需的卡片类型及提醒字段。此前 Menu 审批的覆盖不等于通知按钮闭环验证。

## 修改范围与授权含义

只修改本工程 AUN 实现、对应测试及包版本。EvolCore 与 ACP-APP 的代码和文档均只读参考，没有修改。授权仍绑定认证 Peer、Provider、能力路径、契约、Owner、执行插件及版本；它不是仅凭 Peer 放开全部能力。`agent/ability/list`、`agent/ability/call`、`agent/ability/request` 分别授权。

1. 12 小时审批窗口内，成功操作允许补存未来持续授权，不重跑原 handler。重复批准不增加授权或延长有效期；撤销、过期、失败状态明确提示未授权。授权保存原操作键，区分旧申请重复点击和撤销后新申请补授权；旧账本兼容读取。
2. 补授权重新核对当前能力契约、Owner、插件绑定及版本。自动视图更新至新完整通知，显式固定清单仍保留原记录；未完整投递时不能通过短回复批准。
3. 自动申请改为 `action_card`，包含 `attention: required`、`terminal: false`、绝对审批截止时间和四个按钮：仅本次、12 小时、永久允许、拒绝。按钮值携带完整原申请键和指纹，不依赖最新聊天或当前视图。
4. App 的 `action_card_reply` 直接进入既有加密私聊 Owner 审批链，保留 Provider、指纹和会话校验，不进入普通模型任务；重载后仍可处理原卡片。授权回执明确 Peer、Provider、能力及实际保存期限。

只读协议依据：EvolCore `src/channels/aun.ts` 的交互卡片发送及 `src/aun/msg/mention-schema.ts` 的提醒字段；ACP-APP `evol/lib/models/message_attention.dart`、`utils/action_card_payload.dart`、`services/aun_message_adapter.dart` 的提醒解析、卡片回复和原始数据保存。这里适配的是 EvolCore 同款会话待处理提醒/卡片；不伪造系统通知事件，也不宣称已修改 App 的独立通知列表。

## 本地验证

- 四个授权/视图回归及两个 App 卡片回归均先在旧实现失败，再在修复后通过。
- AUN 专项 425 项通过（含 App 卡片解析、原键回调及重载回归）。
- 完整 `npm test` 共 1897 项：1890 通过、0 失败、7 跳过。跳过项为既有 Windows 平台专用测试。
- 完整测试包含 `npm run build:packages`。AUN 发布预检、包清单检查和隔离实际安装加载通过；`.246` 结果在实际执行后补记。
- 候选为 `agent-bridge-aun@1.0.66-test.20261114.1`，高于 npm registry 的 1.0.58、主线及 `.246` 的 1.0.65 测试版本。仅测试部署，不发布 npm。

## 真机验证边界

`tests-ts/aun-ability-grant-246.cjs` 使用既有独立测试身份、独立 SDK slot 和隔离账本，发送真实 AUN 加密卡片及与 App 一致的回调，只调用无副作用的测试就绪查询。检查单次完成后补永久授权、最新卡片批准、重复点击幂等、重载持久化和后续无需再次通知。不会重发用户业务、修改在线授权或使用用户 Owner 身份代点按钮。

手机 App 的实际展示和手指点击需要设备端验收，不能用协议模拟结果冒充。没有连接可自动操作的手机，后续真实用户操作可以继续从 AUN 日志核对。

## 待部署产物

AUN 发布预检、`npm pack --dry-run`、隔离实际安装与加载均通过；包内 41 个文件均与构建结果逐文件一致，仅包含编译代码、包清单、配置 schema 和 README。SHA1：`524f93585a13fc768270082716a14ab8fbb64777`；完整性：`sha512-Qr+Ri/WE0rmbuIdEyB36o67pZeWDv5RQBHfRHGl2XsUqoP3gURXsv2C51mUNi0AvKp1Hi306AdYzvnUkA4xE1g==`。`node --check tests-ts/aun-ability-grant-246.cjs` 和 `git diff --check` 通过。独立代码及真机脚本审查完成，发现的撤销后新申请被旧授权阻断问题已补回归并修复。
