# Bridge AID 六位命名与重名重试 `.193` 验收

日期：2026-12-10（北京时间）。主机：`molian@192.168.31.193`，`DESKTOP-56VQH0B`。

## 验收方式

- 使用源码提交 `f1708784b6752749d086bc253a38f97733d237f4` 构建的最新安装候选；源码清单为 `dirty=false`。
- AUN 候选 `agent-bridge-auncore@1.0.90` 在独立目录实际安装，SHA-512：`ZGk1BgInPQZ+P1q/0kap55ndBKOOyn5u0GhNmL66tt8mML/GVqZJedlHEmX4TdVk+AbtAyXuJkFT+JZrdUiGCQ==`。未发布 npm。
- Windows PowerShell 自动安装回归通过，日志在 `C:\Users\molian\ab-aid-retry-f1708784-193\powershell-tests.log`。
- 本次只运行隔离 AUN 插件和安装器候选，没有升级 `.193` 在线后台，没有重启 WorkBuddy 或豆包。原安装进度中的 Bridge 仍为 `bridge-316c9516ab93.agentid.cn`，Owner 仍为 `lihui7.agentid.cn`。

## 真实已存在 AID 重试

- 首次尝试使用 `.193` 已存在的 `bridge-316c9516ab93.agentid.cn`。真实 AUN SDK 返回 `IDENTITY_CONFLICT`；后台回传 `AID_NAME_TAKEN`、`stage=register`、`created=false`，没有为该冲突身份发送 Owner 请求。
- 安装器自动换名为 `bridge-b5eay5.agentid.cn`，六位格式正确。隔离 Owner `proof-owner-a5ccf0a31945.agentid.cn` 收到并批准操作 `2a0f11c6-ca9f-4d16-8bea-c0e413d254fc`；状态为 `completed`。
- 重启隔离插件后续装成功，没有再次发送 Owner 请求：`resumedWithoutResend=true`。
- 完整结果：`C:\Users\molian\ab-aid-retry-f1708784-193\run\result.json`；维护日志：同目录 `run\Local\mu-agent-bridge\maintenance.log`。AUN 候选包、隔离密钥和验收日志保留在该目录。

## 在线数据复核

- 测试结果文件记录其读取的在线 AUN 配置前后哈希均为 `b8274a5264cd7ee9753fe87e3b6fd878fc204e0c0d927fa5add5e5a47256cdd4`，`onlineConfigUnchanged=true`。
- 测试结束后的一次只读复核发现配置文件哈希为 `658715df045b354f910b653143222249b3a0a57e513e12cd5289581c5c983fef`，最后写入时间 `2026-12-10T10:18:24.985Z`。当时原 Bridge 和 WorkBuddy AID 清单、原 Bridge 关联均仍在，未看到 AUN 后台进程；哈希变化来源无法从现有证据确定。本次没有写回或覆盖该配置。
- 原后台记录的 PID `9748` 在测试前后均未运行。测试隔离目录保留独立 Owner 与 Bridge 私钥，没有注销这些网络 AID。
