# dsh-linux 远程目录与代码验收记录

## 结论

`devproj.agentid.cn` 已经通过 AUN Ability 成功发现并调用 `dsh-linux.agentid.cn`。对端在新建的临时目录中切换工作目录、创建并重新读取 `sum_demo.py`，再用 Python 运行 `17 + 25`，返回值为 `42`。AUN 返回 `ok: true`、`execution_state: completed`；DSH 持久会话日志也记录了对应的真实工具执行。

## Ability 发布与发现

- 目标 AID：`dsh-linux.agentid.cn`，绑定 `dsh-chrome`，版本 `1.0.5-verify.20261106.6a2f4c7`。
- Owner 验证后，管理接口显示 `ownerVerified: true`、`published: true`，选择了 `agent/status/readiness` 与 `agent/task/run`。
- `https://dsh-linux.agentid.cn/.well-known/ability/index.json` 返回 HTTP 200；通用 Peer 的在线 Discover 也返回这两个 Ability。
- 两个 `detail_ref` 均返回 HTTP 200，L1 索引与 L3 定义的 `definition_id`、路径一致。

## 真实远程调用

- 调用方：`devproj.agentid.cn`；目标：`dsh-linux.agentid.cn`。
- Ability：`agent/task/run`；请求 ID：`c-cabb7eee-57ce-4d8d-97f5-200af3a188f4`；operation ID：`op-dd54d286-37c2-4aed-bea1-9fc042c3a987`。
- 请求进入 `pending_confirmation`。按本次测试范围核对其目标、调用方、Ability 路径和任务参数后，经管理接口批准；随后收到加密 AUN 终态回包，`ok: true`、`execution_state: completed`。
- 返回证据：随机标记 `REMOTE_CODE_fe46b192-2c09-4cb8-a16e-a7e48362ee70`；工作目录 `/home/lihui/dev-lih/agent_bridge/mab-remote-code-test-20261109-144705`；文件位于同目录的 `sum_demo.py`；输出 `42`。

脚本保存的完整结构化记录在 `/tmp/mab-ability-evidence-XjK4DK/result.json`，消息账本在同目录的 `requests.json`。它们不含测试身份口令。

## DSH 工具日志与文件复核

DSH v4 持久日志：`/home/lihui/.dsh/sessions/--home-lihui-dev-lih-agent_bridge--/session-8edb2520-b3af-455f-ba5e-3ebad6bd7ec7/session.v4.jsonl.zstd`。

| 序号 | 真实事件 | 证据 |
| --- | --- | --- |
| 27 | `working-directory/change` | 会话 cwd 切换到本次新建目录 |
| 38 | `write` 成功 | 在该目录创建 `sum_demo.py` |
| 45 | `bash` 成功 | cwd 正确，Python 输出 `42` |
| 50 | `read` 成功 | 重新读取该目录中的代码文件 |
| 52 | `working_directory` 成功 | 再次确认会话 cwd |
| 56 | `bash` 成功 | 再次报告实际 cwd、文件路径和输出 `42` |

另用本机 `python3` 对保留的文件复跑，输出同为 `42`。测试文件和目录保留在主工作目录下供人工检查，没有加入功能分支提交。

## 目标完成前复核

继续目标时重新读取了原始 `result.json`、消息账本、DSH 压缩日志和实际代码文件，没有重新派发任务或重复批准：

- 原始调用方、目标、request ID、operation ID 与上述记录一致；最终回包仍为 `ok: true`、`execution_state: completed`，随机标记和路径通过当前 `verifyCodeResult` 校验。
- 日志 seq 27、38、45、50、52、56 分别证实目录切换、文件创建、真实运行、代码重读、cwd 查询及最终输出，工具均未报告错误。
- 实际 `sum_demo.py` 的内容为设置 `a = 17`、`b = 25` 并执行 `print(a + b)`；再次独立运行得到 `42`。
- 当前 DSH Chrome 健康状态为 `ready`，CDP 9232 已连接；AUN 管理状态仍为 `ownerVerified: true`、`published: true`，公开索引仍含 readiness 与 task 两项能力。

因此“远程调用 dsh-linux、切换工作目录、编写并运行小代码”的目标已有完整证据。另一次 `.246` WorkBuddy readiness 的待确认请求不属于本目标，不能用它的 pending 状态否定或代替本次 DSH 结果。

## 范围与限制

- 这次只验证已有 AUN Ability 的真实跨 Peer 发现和代码任务执行；没有发布 npm 包、部署插件或合并分支。
- `agent/task/run` 的定义允许使用目标 Agent 的工具、文件和网络，因此每次调用仍需要 Owner 明确批准。本次任务只获准在新建临时目录中执行简单加法代码。
- 调用期间本机 AUN SDK 另打印一条 `ownership task database recovery is unavailable` 后台警告；它没有阻止本次加密请求和结果回投。本轮未进一步排查该后台恢复问题。
- 本次验证证明该 DSH 实例可被通用 Peer 发现和调用，不代表所有主机、所有 Agent 或所有 Ability 均已启用。
