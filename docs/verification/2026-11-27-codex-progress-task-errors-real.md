# Codex 工具边界与任务错误回传真机验收

- 日期：2026-11-27
- 源码提交：`78f5838`
- 测试主机：`.246`（`DESKTOP-HANKUMD`）
- 隔离 Provider：`sdk31-246-100932.agentid.cn`
- Peer：`devproj.agentid.cn`
- AUN：`1.0.81-test.20261127.2`
- Codex Tunnel：`1.0.6-test.20261127.3`

使用独立 PluginManager、独立状态目录和新话题完成真实加密通信验收，没有重启 `.246` 在线后台，也没有操作用户已有话题。任务要求先发送一段正文，再执行一次 PowerShell `Start-Sleep -Seconds 20`，完成后返回标记正文。

实际收到顺序如下：

1. `先核对代码`
2. `工具调用中：shell`，参数包含命令和 `cwd`
3. `工具调用完成：shell`，退出码为 `0`
4. `已完成 PROGRESS_TOOL_2ad22fcd`

工具调用耗时约 20.2 秒，工具完成到最终正文约 12.9 秒。隔离原生话题最终为 `idle`，测试终端保留，未关闭用户窗口。

本地 `env TMPDIR=/tmp npm test`：2666 项，2640 通过、0 失败、26 项因既有平台或环境限制跳过。AUN 与 Codex Tunnel 的发布预检及 `git diff --check` 通过。

`.239` 在再次只读确认原生线程全部空闲、队列为 0、目标没有运行后更新。宿主由 `1.0.103` 重载到同版本，AUN `1.0.81-test.20261127.2`、Codex Tunnel `1.0.6-test.20261127.3` 均为 `ready`；旧 PID 为 `234428`、新 PID 为 `315369`。原生进程、话题映射和配置哈希均保留，运行代码与已验收包哈希一致。

错误回传的回归测试确认：AUN 聊天回执和 `task.status=error` 同时携带阶段、错误码、具体错误及 `cause` 链；无底层错误码时使用 `AUN_TASK_FAILED`。工具失败卡片使用 `EXECUTION_FAILED`，并附退出码（如有）。

验收过程出现一次 EvolCore ownership 数据库恢复警告，但不影响 AUN 加密投递、工具卡片顺序或最终回包；该警告属于测试身份环境，未修改外部工程。
