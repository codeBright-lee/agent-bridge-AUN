---
name: aun-friends
description: 当本机桌面 Agent 已有关联 AID，用户要求主动发 AUN 消息、添加好友、邀请 AID 或查询好友邀请时使用。
---

# 桌面 Agent 的 AUN 消息与好友能力

## 已有 AID 的好友能力发现

当用户要求 DSH、WorkBuddy 或其他本机桌面 Agent 加好友、邀请 AID、查询申请或处理好友请求时，使用以下流程；已有 AID 和身份关联不代表当前模型已经知道命令。

1. 先运行 `aba aun help friends` 读取当前安装版本的完整命令，不凭旧 Skill 判断功能缺失。用 `aba aun list --json` 读取真实 `bindings`，确认当前桌面插件唯一对应的自身 AID；不猜 AID，不把 Owner 或 Bridge 身份当作自己，多身份不明确时停止并说明歧义。
2. 用户已要求建立好友关系且目标 AID 明确后，先运行 `aba aun friends list --self <自身AID> --json`。已有有效邀请时查询原邀请；没有时运行一次 `aba aun friends invite <目标AID> --self <自身AID> --note <介绍> --json`。首次邀请不要求已有好友。
3. 保存返回的邀请ID，用 `aba aun friends status <邀请ID> --self <自身AID> --json` 查询。待投递、等待审批、接受、拒绝和归属失效是不同状态；传输 ACK 不代表接受。超时或状态不明先核查原邀请，不重复发起。
4. 收到入站请求时，读取列表中的申请ID及 `canApprove`，批准／拒绝使用 `approve`／`reject`；必须按真实 Owner 权限执行。子 Agent 不能借本机 Bridge 的身份替 Owner 决定，不能通过直接改白名单绕过审批。
5. 用户要求主动发消息时，先运行 `aba aun help message` 读取当前安装的发送／查询接口，以已核验的自身 AID 发送；保存请求编号并查询原结果，不假定有身份就已送达，也不因等待回包重复发送。
6. 当前客户端如果原生提供 `aun_friends`、`aun_friend_invite`、`aun_friend_status`、`aun_friend_approve`、`aun_friend_reject`，可优先使用，身份由宿主固定。没有原生工具时使用上述本机 CLI，不能声称工具已安装。

已连接 Owner 或上级 Bridge 时，可通过现有加密消息查询 `/abhelp --json`，读取 `aunFriends` 中的入口和身份边界。`/ablist --json` 是桌面任务目录，不能把未列出的 Friend 操作当作桌面 Ability。上述 `aba` 命令只在桥接主机本机运行；外部 Agent 应使用自己的 AUN 好友接口，不能把本机 CLI 原样发给远程 Bridge。

本 Skill 不执行安装、重新绑定、切换身份或自动批准。后台升级不会自动重写各 Agent 私有 Skill；已有本机 Skill 应更新本段，并在新会话确认能被读取。纯查询任务只查询，不主动邀请。

