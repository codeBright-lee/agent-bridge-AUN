# AUN 工具调用卡片实现计划

目标：真实工具开始和完成时立即在原 AUN 话题显示只读卡片，保留最终正文聚合。

采用当前会话内顺序实施；已获用户方案确认，不再重复请求设计审批。

- [x] 在 `tests-ts/codex-tunnel-client.test.ts` 增加真实本地 WebSocket 事件回归：任务完成前可收到工具开始、完成、失败，忽略其它线程和思考内容；Goal 事件页也保留工具状态。
- [x] 在 `tests-ts/aun-native-contract.test.ts` 增加原生话题和 Goal 卡片回归：加密、原话题路由、正文完整聚合、重复状态去重、卡片发送失败不终止正文。
- [x] 运行 `npm run build` 及上述两项专项测试，确认新增行为测试失败。
- [x] 为 `src-ts/agent.ts` 的 `onMessage` 增加可选 `toolCall` 状态元数据；不改变原有正文回调。
- [x] 在 `src-ts/plugins/codex-tunnel/tool-events.ts` 提取真实工具事件的稳定编号、工具名、状态与安全短摘要。仅发送操作类别、退出码，不发送命令参数、文件路径及工具输出原文。
- [x] 更新 Codex Tunnel 的普通回调及 `agent/session/events` 契约；复用同一事件映射，保留线程/轮次隔离。
- [x] 在 `src-ts/plugins/aun/tool-call.ts` 校验并生成原生 `tool_call` / `tool_result`。所有工具卡片保持 `terminal: false`，避免单个工具完成使整个任务被客户端误判结束。
- [x] 在 AUN 普通原生话题及 Goal 监听中独立顺序发送卡片，保持正文缓存和审批逻辑；单次发送最多等 5 秒，队列上限 1000，失败后停止该任务的卡片并只记录日志，不重试不确定的投递，不中断原任务。
- [x] 运行专项测试、完整 `npm test`、包预检和 `git diff --check`，仅提交本轮相关文件。
- [x] 从已提交源码构建 test 包，隔离安装加载，并在 `.246` 用真实 AUN Peer、Codex 工具调用验收；无法完成真实闭环则记录阻塞，不发布正式 npm 或升级其它主机。

本地验证：`TMPDIR=/tmp npm test` 共 2620 项，2594 通过、0 失败、26 跳过；跳过均为平台或专用环境用例。首轮全量因既有用例依赖 `TMPDIR` 失败，补齐环境变量后完整重跑通过。打包预检检查清单、入口和版本一致，`git diff --check` 通过。

真机验收：`.246` 的普通工具成功、非零退出码失败及 Goal 后台调用全部通过；卡片配对且先于最终正文，每轮正文仅一条。已通过后台升级接口加载 test 包并逐文件核验，详见 `docs/verification/2026-11-26-aun-tool-call-cards.md`。
