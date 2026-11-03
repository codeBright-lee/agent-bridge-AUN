# AUN Owner 验证回执真机验收

日期：2026-11-03

## 结论

修复包 `agent-bridge-aun@1.0.43` 已部署到 `molian@192.168.31.246`。在真实 AUN Peer 和正式 WorkBuddy AID 上完成加密消息验证：Owner 指令错误时收到明确失败回执，Owner 回复新挑战后验证通过；Peer 发现正式能力并调用 WorkBuddy，收到 `{"status":"ready"}`。

## 验证对象

- 核心：`mu-agent-bridge@1.0.80`
- AUN：`agent-bridge-aun@1.0.43`
- WorkBuddy：`agent-bridge-workbuddy@1.1.38`
- Provider：`209530905.agentid.cn`
- Peer：`devproj.agentid.cn`
- Owner：`lihui7.agentid.cn`
- 能力：`agent/status/readiness`

## 验收步骤

1. 测试包版本高于主线 AUN `1.0.41`、npm registry `1.0.41` 和 `.246` 原安装版 `1.0.42`。没有发布到 npm。
2. AUN 专项测试 77 项全部通过；完整测试 1180 项中 1176 通过、4 项 Windows 专项跳过、0 失败。4 项 Windows 专项在本地 Linux 环境未执行；本次已在 Windows 主机完成部署、插件加载和真实 AUN 闭环，但未逐条运行这 4 项用例。
3. 发布预检、`npm pack --dry-run`、隔离目录安装及插件入口、清单、schema 加载通过。部署后 19 个包文件 SHA256 与已验收包一致。
4. 正式 daemon 通过现有插件升级接口切换 AUN，版本 `1.0.43` 状态为 `ready`，6 个已连接 AID 恢复连接。
5. 真实 `devproj.agentid.cn` 发送缺少 nonce 的 `/ability-owner`，收到加密的格式错误回执。
6. `lihui7.agentid.cn` 回复这次新发的挑战；daemon 日志确认 `verified=true`，成功回执发送未出现错误。
7. `devproj` 从正式 Provider 的 FS 读取能力定义，在线 Discover 成功，获准调用后收到加密 `execution_state=completed` 和 `{"status":"ready"}`。

## 进程与状态

- daemon PID 始终为 `13852`，没有重启 daemon。
- 升级前后的 47 个 WorkBuddy、千问办公、豆包、ZCode 桌面进程 PID 均保留，没有结束或重启桌面进程。
- AUN 配置和本机 AUN 状态文件升级前后哈希一致。
- 原 AUN `1.0.42` 包与 AUN 状态 JSON 已备份到 `.246` 的 `mab-aun-owner-receipt-1.0.43-20261103` 目录。

## 证据

- 逐阶段真机结果：[2026-11-03-aun-owner-receipt-real.json](./2026-11-03-aun-owner-receipt-real.json)
- 固定正式 AID 验收脚本：[workbuddy-ability-formal-real.cjs](./workbuddy-ability-formal-real.cjs)
- 代码提交：`bfe7dec`；AUN 测试版本：`5d99526`
