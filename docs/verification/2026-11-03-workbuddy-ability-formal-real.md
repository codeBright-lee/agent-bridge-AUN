# WorkBuddy Ability 正式 AID 真机验收

日期：2026-11-03

## 结论

使用 `.246` 实际运行的 daemon、实际 WorkBuddy 插件和真实 AUN Peer 完成正式闭环：

- Provider：`209530905.agentid.cn`
- Provider 绑定：`workbuddy`
- Peer：`devproj.agentid.cn`
- Owner：`lihui7.agentid.cn`，通过真实加密挑战证明
- 能力：`agent/status/readiness`
- WorkBuddy：`1.1.38`
- AUN：`1.0.42`
- 核心：`1.0.80`

## 验收步骤

1. 预检确认 `.246` 的 AUN 和 WorkBuddy 均为 ready，正式 Provider 已绑定 WorkBuddy，能力由实际 PluginManager 列出。
2. `devproj.agentid.cn` 使用真实私钥连接，没有注册测试身份，也没有替换 Owner。
3. `lihui7.agentid.cn` 收到正式 AID 发出的加密 Owner challenge，并原样回复 `/ability-owner <nonce>`；daemon 验证通过。
4. 正式 AID 的 FS L1 `/.well-known/ability/index.json` 和 L3 定义匿名读取成功，`definition_id` 为 `1f3606051f876716610e65d42eee7a83b1dd315055f8d03c479d94d680f641d6`。
5. `devproj` 在线发送 `protocol/discover`，收到 `execution_state=completed` 的加密回包，返回正式 readiness 能力契约。
6. `devproj` 发起 readiness 调用；实际 daemon 的待确认账本记录了 Provider、Peer、路径、定义 ID 和 WorkBuddy 执行目标。管理会话批准后，Peer 收到加密 `execution_state=completed`，结果为 `{"status":"ready"}`。

## 进程与部署边界

- 使用原计划任务和原安装路径升级，没有结束或重启 WorkBuddy、千问办公、豆包、DSH 等桌面进程。
- 升级前后桌面进程数量均为 37，升级前存在的桌面进程均仍存在。
- `26107` 仍由原 daemon 监听，任务状态为 Running。
- 保留 `.246` 回滚备份：`C:\Users\molian\agent-bridge-ability-formal-20261103\core-backup`。
- 本次使用本地候选包验证，未发布 npm；正式发布仍需按 AGENTS.md 的 npm 门禁执行。

## 证据

- 结构化回包：[2026-11-03-workbuddy-ability-formal-real.json](./2026-11-03-workbuddy-ability-formal-real.json)
- 固定正式 AID 的脚本：[workbuddy-ability-formal-real.cjs](./workbuddy-ability-formal-real.cjs)
- 旧隔离脚本已要求显式设置 `ABILITY_ISOLATED_TEST=true`，不能误当正式验收。

`lihui7` 的用户侧 Peer 验收不由本机脚本代替；本记录只对 `devproj → 209530905.agentid.cn` 的真实闭环负责。
