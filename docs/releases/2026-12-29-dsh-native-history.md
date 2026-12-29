# Agent Bridge 1.0.128：DSH 原生历史

## 问题与修复

DSH 未接入桌面桥接的原生历史入口，手机能列出桥接会话标题，但不能沿同一流程导入 DSH 原生正文。现在 DSH 使用与豆包、WorkBuddy 相同的目录及正文入口；没有可验证文字时明确报错，不把空会话当作导入成功。

## 源码与发布

构建源码为 main 提交 `5cab0cf6414f56cf2f75ebba834dcdb8315d77be`。

| 包 | 上一版本 | 新版本 | npm 完整性 |
| --- | --- | --- | --- |
| `agent-bridge-aun` | `1.0.127` | `1.0.128` | `sha512-m5lstCt92FyddhePTcwtYWfQtmVR5kFWs8WjMuZlHaKrRoysKeZhkgA+ynOcuoe/OEPtxnvRA83/juEiKSrARA==` |
| `agent-bridge-auncore` | `1.0.110` | `1.0.111` | `sha512-W107y6j3Hv8sZWMsQxaQnXRuI01h62tJfpkJDGDwOoUXG+XagU62vqtnBn/jlDYzGb98HMzGtcCbvT9/gAkKMg==` |

两个包的发布预检、dry-run、隔离安装与运行时入口加载均通过。npm 发布后重新安装 registry 包；registry 完整性与实际候选相同。附注标签 `agent-bridge-aun@1.0.128`、`agent-bridge-auncore@1.0.111` 指向以上源码提交。

完整回归 4,211 项：4,159 通过、0 失败、52 个既有平台或显式工具条件跳过。首次并发测试的一项 30 毫秒定时回归超时，单项复跑和低并发全套均通过；最终版本更新时还发现并补齐了 AUN 包声明与运行时版本不一致，最终全套再次通过。

## .246 验收

- 候选的隔离安装通过后台升级、健康、重启及故意拒绝候选健康后的旧版回滚。升级从 1.0.127 到 1.0.128，外层桌面 ACP/Chat 入口随包更新。
- 在线通过现有插件升级接口激活 AUN 1.0.111，再用 aba update 激活总包 1.0.128。后台健康 ok，AUN 与 DSH 均为 ready，原有 22 个 AUN 身份仍在。
- 读取在线 DSH 目录共 372 条、4 页；从当前原生会话读到 22 条与持久化记录匹配的 ACP 正文。没有发送提示、创建新会话或改变桌面当前会话。
- 首次在线核验发生在后台刚启动、插件未就绪时，查询失败；插件就绪后首次只读一页也没找到当前原生会话。按原有分页继续查找后完整读通，失败记录未当作通过。

手机端导航保留和分组标签由 T3 Code AuN 提交 `814faad5abe` 交付，Expo aun 渠道 Android OTA 组为 `fce60a28-9beb-46c4-a048-fa63cf1c9b54`、运行时 2.5.19。本轮没有通过手机界面重走目录选择，实机正文验收来自 .246 在线 ACP 接口。

