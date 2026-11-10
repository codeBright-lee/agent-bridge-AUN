# AUN Ability 跨个人助理互通验收

日期：2026-11-10；分支：`feat/personal-assistant-extensions`。

## 版本和主机

- 分支最新提交：`5a33620`（流程文档）；AUN 兼容修复提交：`1999e7a`；资料读取和在线发现修复提交：`b26bf2d`。
- `.246`：AUN `1.0.51-test.20261110.2`、个人助理 `1.0.18-test.20261110.1`，均为 `ready`。
- `.239`：AUN `1.0.51-test.20261110.2`、DSH Chrome `1.0.6-test.20261109.1`，均为 `ready`。
- 未发布 npm；未修改 EvolCore；EvolCore 仅从最新代码编译解析器做兼容性检查。

## 修复内容

1. AUN 公开文件读取查询本地配额，不再把目标 AID 当作本地配额所有者；已公开文件仍按真实 owner 和哈希读取。
2. 在线发现回包补齐 `result.protocol.spec_version`、`release_id`、`plugin_version` 和 `detail_ref`，同时保留旧 MAB 顶层字段兼容。
3. AUN 对 `agent/task/run` 的 `task.pattern` 做共同 Schema 适配；宿主原定义不变，申请入口仍拒绝空白任务。定义 ID 变化后重新发布原来已选的两条能力，没有自动增加其它能力。

## 真实结果

### `.246` 的 pa246

- 发现 `dsh-linux.agentid.cn` 的 `agent/status/readiness` 和 `agent/task/run`；最新 EvolCore 解析器接受两条 L3 契约。
- readiness：`operationId=op-b4c78d23-d167-4cbe-a0fc-091aad95c248`，先收到 `pending`，Owner 申请通知已投递，最终 `completed`，结果 `{"status":"ready"}`。
- task：`operationId=op-c6873682-ee3a-41ea-a33c-b833898b80c1`，先收到 `pending`，Owner 申请通知已投递，最终 `completed`，结果 `{"text":"AUN_ABILITY_TASK_20261110_OK"}`。

### 外部 `pa-7d10fu.agentid.cn`

- 首轮没有请求记录：`ec fs cat/stat` 被托管会话限制在当前 Agent 和当前 AUN 私聊对端；`ec ability targets` 为空；此前“Owner 拒绝”没有审批事件证据，个人助理已撤回该说法。
- 改用已有 `dsh-linux ↔ pa-7d10fu` 话题和 `ec msg send --return required` 后，发现真实送达：
  `call-20261110-pa7d10fu-disc2-0002`，Provider 日志在 `.239` 记录协议响应，返回两个能力及最新 `definition_id`。
- 业务调用真实送达：
  `callId=call-20261110-pa7d10fu-task-0001`，
  `operationId=op-20261110-pa7d10fu-task-0001`，
  `definition_id=73af32150d916610add4293a9da976a7068d7ecf275ab340b439ba1eb0251bc4`。
  `.239` 在北京时间 16:01:54 记录 Owner 申请通知已投递；16:02:46 记录逐次确认完成，结果为 `AUN_ABILITY_EXTERNAL_20261110_OK`。
- 外部助理本端没有看到弹出的本地审批，也没有代 Provider Owner 批准；Provider 端日志证明这次请求曾进入 Owner 通知并已完成。审批由哪一个 Owner 会话完成，以 Provider 操作账本为准，不能用个人助理的模型文字推断。

## 审批语义

- `protocol/discover` 是能力发现，不产生业务调用审批。
- 每个新的业务 `operation_id` 都创建独立的 `pending_confirmation` 记录；需要 Owner 针对该调用确认。Owner 身份验证和能力发布选择不是业务调用授权。
- 确认窗口最长 12 小时，但业务消息 TTL 仍限制最晚启动时间；这不是 12 小时免审批授权。
- 同一 operation 的相同内容重投可以查询或重放已保存结果，不会再次执行；修改参数或 operation 内容必须新建操作并再次确认。
- 本轮没有新增“长期免审批”配置，也没有替 Owner 批准任何未显示的操作。

## 本地验证

- 完整测试：1553 项，1546 通过、7 项 Windows 环境跳过、0 失败。
- AUN/Ability 专项：328 项通过。
- `npm run build:packages`、AUN 发布预检、npm tarball 隔离安装加载和 `git diff --check` 通过。
- `.246`、`.239` 运行文件均与候选 tarball 逐文件摘要一致，AUN 健康状态为 `ready`。
