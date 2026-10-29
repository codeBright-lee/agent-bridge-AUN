# 豆包续聊故障分层与恢复实施计划

**目标：** 区分 AUN 收发、CDP 连接与豆包平台错误，在不切换会话、不重复执行已接受任务的前提下恢复通信。

**证据：** `.225` 的 `doubaooa.agentid.cn` 接收 `asst2peterpan.agentid.cn` 同一话题时，2026-10-28 20:42 至 21:07 返回 `718013001：预分配会话位置信息失败`；AUN 记录了接收入站和发送错误回复，故该批故障位于豆包平台响应阶段。21:16 起原话题恢复。不能据此判定 AUN 会话过期。

**参考：** EvolCore 的 `session-renew.ts`、`slash-handler.ts` 在任务活动状态不明时不轮换后台会话。本次复用 bridge 的来源隔离、串行队列、消息去重与豆包会话绑定，不移植新的会话框架。

## 恢复边界

- AUN 入站、Agent 执行和回传回复继续分别记录 AID、peer、thread、messageId。Agent 错误增加故障码与阶段，不能笼统标成 API 不可用。
- CDP 建连失败最多尝试三次；运行中的请求断线后先恢复 WebSocket 并继续读原结果。只有本机 CDP 明确返回 `ECONNREFUSED` 时才调用受控桌面恢复流程，之后继续查原任务标识，不重发任务。
- 豆包 `718013001` 仅在页面流确认没有 ACK、正文、产物或其他执行进展时重试，最多三次，总等待受任务超时约束。复用原会话、原请求标识和附件引用。
- 风控验证、取消、已 ACK、已产生正文、未知错误不自动重发。页面上下文丢失或请求身份不符时明确报告结果未知。
- 不发送对话心跳。任务提交前若 CDP 明确拒绝连接，复用插件已有的受控启动流程，仅恢复桥接持有的进程；人工实例不结束。CDP 在线或任务已经提交时只恢复连接和读取原任务，不重启桌面。
- AUN SDK 已自带断线重连和凭据刷新；不以重放用户任务代替网络恢复。回传结果未确认时不盲目重发，以免重复执行或重复消息。
- AUN `message.send` 只有在 SDK 明确报告尚未连接或写入前取消时，才恢复连接并重试一次；超时、E2EE、HTTP/业务错误和写入结果不明时不重试。

## 实施步骤

- [x] 为 `tests-ts/doubao-plugin.test.ts` 增加真实注入脚本回归：预分配失败后成功、次数耗尽、ACK 后失败不重发、风控不重试、取消停止重试；补充旧 socket 未关闭时的 `Runtime.evaluate` 超时恢复。
- [x] 在 `src-ts/plugins/doubao/cdp-client.ts` 保留流错误码、接收确认及请求标识；加入有限重试和只读 CDP 恢复，复用 `AgentOperationError`。恢复前丢弃仍显示 open 的失效 socket，避免误判为已连接。
- [x] 在 `src-ts/plugins/doubao/index.ts` 将普通任务和模型调用的断线恢复统一到已有受控连接入口；补充端口拒绝后恢复原会话且保护人工进程的失败回归测试。
- [x] 在 `src-ts/plugins/aun/index.ts` 对确定未写出的消息恢复 AUN 连接并重试一次，保留超时和不确定投递不重试的边界。
- [x] 运行最终修改后的 `npm run build:packages`、专项测试、完整 `npm test`、`git diff --check`；完整测试结果为 788 项，784 通过、4 个 Windows 专属测试跳过、0 失败。
- [ ] 将本次构建部署到指定 `.246` 后，完成真实 AUN 往返、同会话续聊和断线恢复验收；任何必要验证失败都停止发布或正式部署。本次只读核对了现有服务，未重载桌面 Agent 插件。
- [x] 将本次代码、测试及验证记录中文提交，保留工作区中其它任务的改动；提交为 `319ccd8`。

## 验证命令

```bash
npm run build:packages
node --test dist/tests-ts/doubao-plugin.test.js dist/tests-ts/aun-plugin.test.js dist/tests-ts/channel-sessions.test.js
npm test
git diff --check
```

真机应检查实际回复正文、服务端会话标识保持一致、日志恢复次数与阶段，不能仅凭 `message.send` 的投递状态宣称成功。
