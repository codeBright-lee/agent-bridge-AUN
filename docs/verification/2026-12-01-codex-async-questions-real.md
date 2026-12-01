# Codex 异步选择题真机验收

- 日期：2026-12-01
- 源码提交：`40894ac63adeda7f01ce5aadb2c8a8095d98d4de`
- 候选包 SHA256：`454b1f1c623e6422433f274b5b2f9926d755a5c6f799bfdeda2a940c0affeae3`
- 测试主机：`DESKTOP-HANKUMD`（`.246`）
- Codex：`codex-cli 0.172.0`
- 隔离插件：AUN `1.0.85-test.20261201.1`，Codex Tunnel `1.0.9-test.20261201.1`

真实 AUN 话题 `thread-0d59a480-535b-4f49-91a4-c31db4def3ea` 完成两轮选择题。两轮都观察到真实 `agentMessage.questions` 元数据，远端回复 `2` 后通过原轮 `turn/steer` 继续，正文分别返回 `ASYNC_DONE1_20f000fe：方案乙` 和 `ASYNC_DONE2_20f000fe：方案乙`。

原生线程 `01a23161-a8b5-7ef1-a8c7-983b27d8cfb2` 最终只有两轮且全部 `completed`；写入统计为 `thread/queue/add` 1 次、`turn/steer` 2 次，证明回答没有排成新任务。AUN 收到的事件均为加密事件，未观察到错误通知。

本地从提交 `40894ac63adeda7f01ce5aadb2c8a8095d98d4de` 的干净源码运行完整测试：2745 项，2718 通过，0 失败，27 个平台条件跳过；Codex Tunnel 专项 134 项，132 通过，0 失败，2 个 Windows 条件跳过；`git diff --check` 通过。

验收结束后删除隔离计划任务和目录，并按本次线程精确清理测试 Codex 进程，复核没有匹配进程。验收脚本内置的 Windows 终端关闭调用曾返回错误，未影响问答结果；手动精确清理已完成，未停止其它 Codex 会话。
