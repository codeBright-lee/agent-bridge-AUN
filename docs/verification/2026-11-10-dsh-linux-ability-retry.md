# dsh-linux 能力调用重试验收

日期：2026-11-10（北京时间）。源码提交：`b074968`，分支：`main`。未发布 npm。

## 故障原因

- 17:33，Owner 发出“永久允许该 Peer 使用此能力”。当时的 AUN 插件没有识别这条完整措辞，将它作为普通聊天转给 DSH。
- DSH 将该文本理解为需要澄清的请求，并打开“你希望我做什么？”选项。原生会话日志记录了 `ask_user_question` 工具调用，但没有结果，任务保持未完成。
- 17:37，桥接等待 247 秒后超时，返回“DSH 桌面回复超时”。这不是 AUN 未收到消息，也不是桌面连接断开。
- 18:02 的新任务发现 DSH 仍忙，等待 240 秒后以“DSH 当前回复未完成，等待超时，未新建会话”结束。因此单纯提高任务 TTL 不会解决桌面确认框未处理的问题。

## 修复与真实验证

- AUN 控制器识别通知中展示的完整授权措辞。若有多条待审批或当前会话没有唯一固定清单，会重新展示清单，不会猜测并授权。
- 桌面 AI 管理待审批调用的 TTL 从 300 秒增加至协议允许的 3600 秒；这只影响新调用，不延长已经过期的请求。
- 对话框中的唯一选项是“这是误发的消息，忽略即可”。已在原会话 `session-b73fee51-d623-4760-a5b1-f8690dd84443` 选择该项并提交；DSH 随后记录工具结果及 `turn/end: completed`。没有重启 DSH 或 daemon。
- 目标明确为 `dsh-linux.agentid.cn`。此前 `.246` 的 `dshfor246.agentid.cn` 和 `doubao246.agentid.cn` 测试通知属于不同 AID，不能作为此目标的审批证据。
- `devproj.agentid.cn` 对 `dsh-linux.agentid.cn` 的 `agent/status/readiness` 收到 Owner 通知。用户确认收到并回复后，使用本机已认证管理接口单次批准该只读操作；结果为 `status: ready`。此次没有新增该能力的持续授权。
- 随后使用 `devproj.agentid.cn` 发起 `agent/task/run`，AUN 返回 `ack/executing`，DSH 新建会话并完成任务。实际加密回包 `ok: true`、`execution_state: completed`，正文与请求中的随机验收文本 `DSH_REPLY_AFTER_APPROVAL_220cf7f9-0326-432a-a225-b8dfc10a0898` 完全一致。
- 截图中明确选择的永久授权保留为 `devproj.agentid.cn` → `dsh-linux.agentid.cn` → `agent/task/run`，授权 ID `05089998-f49d-4e83-9fac-1c3f539a6509`。它不会批准其他 Peer、Provider 或能力，可通过 `/ability grants` 查看并撤销。
- 用户随后对包含 6 项的固定清单回复“永久允许”：1 项 `agent/status/readiness` 已单次成功；其余 5 个旧调用（`agent/task/recent`、`agent/task/read`、`agent/task/switch`、`agent/task/new`、`agent/task/run`）均因原 300 秒 TTL 已过而 `message_expired / not_executed`，没有执行。按明确选择，5 项的未来调用均已永久授权；其中 `agent/task/run` 随后又以新操作真实成功。没有撤销用户刚刚选择的授权。

## 版本和测试

- 本机实际 AUN：`1.0.53 / ready`，29 个安装文件与候选包逐文件摘要一致；包 SHA256：`17bd2e601e32b73145ce8753363526e78fa6df2783c0c479a9ed434b52d75071`。
- `.246` 已验证 AUN `1.0.53`、个人助理 `1.0.19`，逐文件摘要分别匹配候选包；PA 包 SHA256：`742b6de7406959b9497fe170a1c8ee2fc0dba405e798dd660cbd8ac5ce465a05`。真实 Peer 的持续授权、撤销及拒绝路径测试通过。
- DSH 实际目标插件为运行中的 `dsh-chrome 1.0.7-test.20261110.1 / ready`。未升级或重启 DSH 桌面进程。
- 专项测试 126 项通过；完整 `npm test` 共 1569 项，1562 通过、7 项 Windows 专项跳过、0 失败。构建、包预检、隔离安装加载、`git diff --check` 均通过。
- 本次没有发布 npm，也没有重启 daemon、AUN 通道或桌面进程。

因此，截图中的“确认处理完成”不代表 6 个旧任务都执行成功：一项就绪检查成功，五项旧任务失败且未执行；五项未来授权则已保存。较长回复是逐项汇总这 6 条固定申请。

证据文件保存在本机临时目录：`/tmp/mab-grant-retry-task.json`、`/tmp/mab-dsh-linux-owner-notice.json`、`/tmp/mab-dsh-linux-task-retry.json`、`/tmp/mab-dsh-old-question-cleared.json`。它们用于此次本地验收，不包含私钥。
