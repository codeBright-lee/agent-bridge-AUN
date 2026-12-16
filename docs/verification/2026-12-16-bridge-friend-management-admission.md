# Bridge 好友批准遗漏管理准入名单

日期：2026-12-16，北京时间。代码修复提交 `b9b92134de876a17c8faae537f7cf4139f77b289`；真机验收脚本清理修正提交 `6fdb30e5556f570a7099d2278c46816bfe153a78`。没有修改 EvolCore 或 ACP-APP。

## `.225` 只读证据

通过仓库记录的专用 SSH 密钥登录 `molian@192.168.31.225`，主机名 `DESKTOP-807RE41`。仅检查日志、进程路径及配置中的相关字段，没有写文件、改配置、发消息、重启或更新该主机。

| 项目 | 读到的实际记录 |
| --- | --- |
| Bridge AID | `bridge-bikhz7.agentid.cn` |
| 申请人 Peer AID | `pa-y80bhb.agentid.cn` |
| 邀请消息 ID | `m-a907f335f52a40d3931ed03f86f1b85d` |
| 收件时间 | 北京时间 12:21:58.308 |
| `state/aun/friends.json` | 入站 `processed`，申请 `approved`，结果投递 `sent=true` |
| `state/aun/access-policy.json` | Bridge 的 `allowedAids` 已包含申请人 |
| `state/manager/config.json` | `allowedPeers` 当前包含 Bridge 与申请人；最后保存于 12:22:17.663 |
| manager 配置日志 | 12:22:17.680，`插件配置已保存：manager`，`action=reload` |
| 后续管理消息 | 12:22:32.492，申请人的消息开始进入 manager 处理 |
| 好友决定时间 | 12:22:34.193；AUN 白名单文件提交于 12:22:34.281 |

因此，检查时好友账本及 AUN 名单均已存在，不能把现象解释为所有 JSON 都未落盘。人工保存的 manager 名单和好友 writer 是两条独立路径。以上时间表也表明人工配置保存早于记录中的好友决定；没有保留人工操作前的配置快照或明确拒绝回包，不能倒推出更早一次请求的完整时序。

## 根因与修复

`AunFriends.finishDecision()` 原先仅调用 `AunMenu.approveFriend()`，把申请人写入 AUN 的 `allowedAids`，随后直接记为批准并发出 `accepted`。宿主 `authorizedManagementConfig()` 则要求 `manager.allowedPeers` 命中或具有相同 Owner；外部申请人即使通过好友审批，仍缺少这层准入。旧代码没有从普通好友批准更新 manager 配置的调用，专项回归已重现这一缺口。

本轮只修改 AUN 实现与对应测试：批准目标为 manager 的 Bridge 好友时，在原持久 `processing` 决定中追加管理准入步骤，复用现有管理配置 API、条件版本和配置重载语义。只追加该 Peer，保留已有名单及 `allowedAgents`；回读名单、Owner、身份关联、AUN 显式许可和 manager 就绪状态通过后，才记录 `approved` 并发送成功结果。保存失败保留原决定，恢复时读取最新配置继续处理。

拒绝、尚未批准的请求和其它桌面 Agent 的好友不获得 Bridge 管理权限。旧版已终结为 `approved` 的历史记录不会在启动时自动补授权；本轮也没有修改 `.225` 的历史名单或请求。

## 本地验证

- 新增回归先在旧实现失败，确认缺少管理名单更新和失败恢复步骤。
- 好友、菜单、Bridge 绑定及宿主管理专项：108 项通过、0 失败。
- `TMPDIR=/tmp npm test`：3638 项，3597 通过、0 失败、41 跳过。跳过项来自现有 Windows、桌面程序等平台与环境条件；没有新增攻击性测试。
- `npm run build:packages`、真机脚本 `node --check` 和 `git diff --check` 通过。独立代码审查无阻塞发现。

## `.246` 真实闭环

在 `.246` 独立目录部署已提交候选，使用 SDK `0.5.47`、全新测试身份、独立身份库及 state、真实 `PluginManager` 与 `ControlServer`。没有替换在线插件或重启常驻后台，也没有调用桌面 Agent 执行任务。

最终验收时间为北京时间 19:15:45–19:16:08，`passed=true`，源码提交为 `6fdb30e5556f570a7099d2278c46816bfe153a78`：

1. 真实加密好友邀请形成原始待办，批准前 manager 名单为空。
2. 批准后磁盘 `manager/config.json` 自动包含 Peer，`allowedAgents=["workbuddy"]` 保留；申请人收到正式加密 `accepted`。
3. 外部 Peer 发送 `/abstatus`，经过真实 AUN 与宿主管理鉴权收到“桌面 Agent 管理员：就绪”。
4. 停止并重新创建隔离宿主，继续使用原 state，管理命令仍成功。

最终申请号：`3d136cf6bdd4b378caccb73baeb5c560d8654f7cad541ea3f55863e4125cb350`。候选编译入口 `index.js` 的 SHA256 为 `7ec9af7012a09dfe5afb1368ee1bc283f26b961110c65a61899338741f84f5bc`，`friends.js` 为 `7674419433c64d76ff073e0a7c808dfce51015688312996e6c9b34b47dc25741`；远端逐项一致。

最初验收脚本在清理阶段误把 SDK 同步的 `store.close()` 当作 Promise，掩盖了结果输出，已修正并重新完整验收；最终结论仅取上述正确提交号对应的独立重跑。收尾复核常驻后台仍为健康 `ok`、PID `18940`，并清除本轮隔离候选及测试身份，只保留简短验收证据。

未发布 npm，未升级 `.225` 或其它主机的常驻插件，未验证手机实体界面。该修复目前是本工程源码修复，不能表述为 `.225` 已上线。
