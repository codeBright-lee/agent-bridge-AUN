# 大模型任务 Ability 验收记录

## 代码

- 分支：`feat/personal-assistant-extensions`
- 实现提交：`f629c99`；合并 main 后当前提交：`6a2f4c7`
- 共享接口：`agent/task/run`
- 适用插件：WorkBuddy、千问办公、豆包、DSH、DSH Chrome、ZCode、ChatGPT、Claude CLI、Codex CLI

## 本地验证

- 相关专项测试：97/97 通过。
- 完整 `npm test`：1477 项，1471 通过，6 项 Windows 专项跳过，0 失败。
- `npm run build:packages`、全部包发布预检、`git diff --check` 通过。
- 九个插件包实际打包后在隔离目录安装并加载，均发现 `agent/task/run` 并执行最小 handler 验证。

## 真机验证

候选源码提交 `6a2f4c7aa69e1f7d491f360011f0554d8f1b0d4c`，仅使用唯一测试版本，未发布 npm。

| 主机 | 插件 | 候选版本 | 结果 |
|---|---|---|---|
| `.246` | DSH | `1.0.30-verify.20261106.6a2f4c7` | 已加载，19 个文件摘要一致；真实 CDP 回显通过 |
| `.246` | WorkBuddy | `1.1.43-verify.20261106.6a2f4c7` | 已加载，16 个文件摘要一致，真实 CDP 回显通过 |
| `.239` | DSH Chrome | `1.0.5-verify.20261106.6a2f4c7` | 已加载，21 个文件摘要一致，升级阶段核心 PID 与 AUN 配置未改变；真实 CDP 回显通过 |

`.246` 的 DSH Chrome 当时本身处于 CDP `9232` 未连接状态，候选隔离加载返回 `degraded`，未切换该插件；`.239` 的正常连接实例已完成同一测试。

## PA 远端闭环

从 `devproj.agentid.cn` 经 AUN 真实加密消息请求 `.246` 的 `pa246.agentid.cn`：

- `ability_discover(providerAid=dshfor246.agentid.cn)` 返回 `agent/status/readiness` 和 `agent/task/run`。
- `agent/task/run` 的 `definition_id` 为 `4c86224c733ea68dc6f470a5849eef0e6682bfec8aa63cbe980247ad26ccc5fe`，`require_confirm=true`，参数与副作用契约匹配。
- 已提交只回复 `ABILITY_TASK_REMOTE_OK` 的无副作用请求；`.246` Provider 账本真实状态为 `pending_confirmation`，不能把它报告为已执行。
- `dsh-linux.agentid.cn` 发现仍返回空列表，因为 Owner 验证尚未完成；WorkBuddy Owner 验证同样等待真实 Owner 回复。

Owner 回复验证通知后，还需在 ABWeb 选择发布 `agent/task/run`，再对对应 `pending_confirmation` 逐项批准，才能取得最终模型回包。当前没有代 Owner 批准，也没有发布 npm。

升级完成后已通过正常 Owner 挑战入口保存 `dsh-linux` 的 Owner 设置并发送通知，因此此时的 AUN 配置包含本次授权申请。测试调用有执行启动期限；若批准时已过期，应重新提交回显请求，不延长旧请求或跳过检查。
