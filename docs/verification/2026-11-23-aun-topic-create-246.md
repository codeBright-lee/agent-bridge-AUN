# AUN 新话题创建真机验收

日期：2026-11-23（北京时间）。源码提交：`654c8a8b1a5f0b2c2dd9c4338e35e7e08ef02c5b`。候选包：`agent-bridge-aun@1.0.78-test.20261123.1`，仅安装在 `.246` 隔离目录，未替换在线 daemon、未发布 npm。

本轮只改 AUN 话题协议兼容：ACP-APP 新建空话题后，首条加密消息携带 `thread_id`、`topicName`、`topicStatus: "active"`，AUN 登记该话题并保持后续消息使用同一话题；旧存储中的 `pending/in_progress/completed` 读取时按 EvolCore 规则归一为 `active`，`closed/archived` 保留。EvolCore 与 ACP-APP 均只读参考，没有修改。

本地验证：`TMPDIR=/tmp npm test` 共 2372 项，2348 通过、0 失败、24 项跳过；`npm run build:packages` 和 `git diff --check` 通过。AUN 话题/原生投影专项共 36 项通过。

`.246` 使用真实 SDK 加密 Owner 控制、隔离 AUN 插件、实际 Claude CLI 和独立数据目录运行 `tests-ts/aun-thread-246.cjs`，结果见同目录 JSON：退出码 0，六组真实检查通过，版本为上述 test 包；没有改动正在使用的服务或桌面进程。脚本中的首条话题消息显式使用 `topicStatus: "active"`，实际获得两个话题隔离、切回续聊、改名事件、摘要、重载恢复及删除重建回包。
