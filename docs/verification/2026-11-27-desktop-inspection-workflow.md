# 修复每日巡检汇总流程

## 故障与改动

2026-11-27 五目标实际回包均到达 devproj，但汇总会话在观察截止前就交表，各目标话题的 proactive 文本没有正式回流。因此将模型负责的发包与确定性的日志收集分开，正式结果直接投递 Owner 当前话题。

- `scripts/desktop-inspection-dispatch.mjs`：每天 10:00 通过原 Trigger 正式反馈委托 devproj，仅执行五条单次发包命令。保留当前托管身份与通道，不创建或查询不可用的话题，不等待或汇总结果，不生成阶段报告。显式 `--check-every none`，不创建自动追问。
- `scripts/desktop-inspection-collect.mjs`：每天 10:04 从宿主 AUN 日志收集 devproj 当日已接受的请求和实际入站，按日期、运行编号、目标、验收码和计算结果逐项对账。每条请求独立观察 180 秒；仍在窗口内的请求继续观察，收集器最长额外等待 9 分钟。脚本不调用模型、CLI 或 SDK，不发送任何桌面请求。
- 收到正确验收码和 `42` 才算通过；目标错误、残缺和超时分别展示。成功不会被后来的其它错误覆盖。未发现发包、发送回执缺失、已有入站但正文省略，均单列流程或取证问题，不计为桌面失败。迟到但已出现的成功单列为“通过（迟到）”。
- 收集依赖宿主 AUN trace 的 devproj 入站 observer 原消息。日志缺失时明确报告取证失败，不回退到模型阶段报告；日志轮转按原消息 ID 去重。无验收码错误仅在观察窗内没有其它请求干扰时关联。

收集 Trigger 需要 `fullaccess` 才能读取宿主原始日志，通过当前已批准窗口创建并记录批准链；脚本仅执行日志读取和结果计算。Owner 关闭 Agent 临时 fullaccess 后，该 Trigger 继续按批准链运行；删除 Trigger 才撤销持久批准。发包 Trigger 保持 `readonly`。两条任务均关闭任务执行重试，避免一次未知投递引发重新发包；反馈投递仍由 Trigger 正式通道处理。

## 验证

```sh
node --test scripts/desktop-inspection.test.mjs
node --check scripts/desktop-inspection-dispatch.mjs
node --check scripts/desktop-inspection-collect.mjs
git diff --check
```

11 项专项测试通过，包括五项成功、今日三成功两错误、独立观察窗口、旧运行编号隔离、正文取证缺失、未发送、迟到成功、残缺回复、并行工作错误隔离和日志轮转。

使用本机今天真实 AUN 日志回放收集器，结果为 `passed=3, failed=2, unknown=0`，五个原始回包 ID 与前一份对账文档一致。回放没有向五个桌面发包。本轮只交付运维脚本及 Trigger 配置，不修改或部署桌面插件、EvolCore 或 ACP-APP，不发布 npm。

上线后的 Trigger ID、revision、下次执行时刻和正式反馈验证另附于本文件。
