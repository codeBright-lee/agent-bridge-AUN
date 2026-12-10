# 安装 Owner 请求发送凭证设计

## 目标

让全新安装流程明确证明 Owner 归属请求已经提交，并把“已提交后等待 Owner 批准”和“发送结果未确认”区分开。

## 根因

`@agentunion/fastaun@0.5.47` 的 `AIDStore.register(aid, { owner })` 只创建身份并写入初始 Owner 声明，实际绑定请求由已连接的 AUN 客户端通过 `bindOwneraid(owner)` 发起。现有 AUN 插件把注册后读取到的 `single_sided` 状态直接描述为“关联请求已发送”，安装器也没有保存 SDK 返回的操作号，因此无法证明请求是否真正提交。

## 方案

创建 AID 时按 SDK 要求保留 `register(aid, { type: "agent", owner })`，这一步仅写入初始声明。身份连接成功后，AUN 插件调用当前身份客户端的 `bindOwneraid(owner)`，核对返回状态为 `pending` 或 `completed`，并把 `operation_id` 返回给安装器。安装器在创建结果和维护日志中保存操作号，输出“Owner 请求已提交，等待批准”。如果调用异常、返回状态不受支持或缺少操作号，输出“Owner 请求发送结果未确认”，保留身份和进度，不进入等待轮询，也不自动重发。

续装时若安装进度已有操作号，只查询该身份的新鲜归属状态，不重新提交请求。若后台已有 `single_sided` 身份但安装进度没有操作号，标记为发送凭证缺失并停止等待；提示用户先在 Owner 端核对，不自动重发。

## 验证

在 AUN 创建测试中断言注册后仍须显式发送 Owner 请求、`bindOwneraid` 被调用并返回操作号；失败和缺少操作号均不得报告请求已发送。安装器测试断言 operation_id 被持久化、日志和界面显示，续装复用原操作号而不重复提交。运行相关专项测试、构建、完整 `npm test` 和 `git diff --check`。
