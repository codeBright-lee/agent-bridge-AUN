# AUN 新话题创建原生任务真机验收

日期：2026-11-23（北京时间）。最终源码：`211a239618326162990411e708661b2881d300e8`，分支 `main`。候选：`agent-bridge-aun@1.0.78-test.20261123.3`。

## 实现与本地验证

新独立话题首条通过准入的加密文本，调用已绑定插件的 `agent/task/new` 后紧接 `agent/task/run`，将首轮返回的真实原生会话 ID 存入 AUN 自己的 `threads.json`；后续 switch/run 精确续聊。临时句柄只允许在首轮转换；创建回执不明时保留未知状态，不重复新建。原生映射随 AUN 重载保留，删除与改绑后的旧映射不再进入目录。未发送草稿和菜单查询不创建任务。已有普通话题及缺少任务能力的插件保留原链路。

专项 40 项全部通过；完整 `TMPDIR=/tmp npm test`：2381 项、2357 通过、0 失败、24 项因 Windows 平台限制跳过。`npm run build:packages`、AUN 包发布预检、`npm pack --dry-run`、隔离安装加载、`git diff --check` 均通过。包清单、运行时清单和锁文件版本一致。独立审查发现的删除重建和改绑目录问题已经补回归并复核关闭。

## .246 豆包闭环通过

隔离目录：`C:\Users\molian\aun-native-new-211a239`。真实 Provider：`sdk31-246-100932.agentid.cn`，真实 Owner/Peer：`209530905.agentid.cn`。使用真实 SDK 加密收发，候选 AUN 调用本机已安装豆包 `1.0.54` 的真实任务 handler，只连接现有 CDP 9227；没有使用模拟回复。隔离上下文不经过在线 daemon 的 Ability 调度，不能将其等同于生产宿主或 App 界面验收。

- 15:33:38–15:34:16 的最终验收完成两条新话题；每条首轮实际调用顺序均为 `new → run`，返回不同真实原生 ID。
- 目录只含两条原话题，没有因原生最近任务目录产生重复投影。
- 切回甲话题，以及重载隔离 AUN 后继续甲话题，均实际执行 `switch → run`；返回原口令，加密和 thread ID 均核对正确。
- 候选编译入口本地和远程 SHA256 相同：`e4466043e5f7a1546e50d2a2c64a6b5e11745fd0df6d8f0570b7f74ee2bc75e3`。包完整性和原始结果见同名 JSON。

## WorkBuddy 尚未通过

早期候选 `.2` 在同机已安装 WorkBuddy `1.1.48`、CDP 50393 上验收失败：其客户端按 URL/标题中的 WorkBuddy 字样选择第一个页面，误选已打开的 Word 预览 `http://127.0.0.1:39099/static/doc/pc.html`，而真正聊天页是 `file:///…/resources/app.asar/renderer/index.html`。因此最近任务读取先报会话身份问题；独立验证首轮时，AUN 已进入 `agent/task/new`，但返回“新建任务入口未找到或不可用”，页面没有输入框，未发送首轮正文。此次没有修改桌面插件的页面选择代码，也没有关闭 Word 预览、重启或退出 WorkBuddy。

WorkBuddy 不计为通过，其它桌面插件及手机/Windows App UI 未在本轮测试。由于仍有真实桌面验收失败，本轮没有正式发布 npm，也没有把候选替换为在线版本。最后只读核对在线 AUN `1.0.77`、豆包 `1.0.54`、WorkBuddy `1.1.48` 均为 ready；桌面进程保留。
