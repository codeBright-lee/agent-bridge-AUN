# Codex 多终端与 AUN 话题真机验收

本轮只验证 Codex。每个原生线程对应一个 AUN 话题，创建话题首条消息新建真实线程并打开终端，切换和续聊不投递到其他线程。没有使用 WorkBuddy 的验收结果代替 Codex。

## 源码与包

- Codex 实现提交：`21804aee1bc957061f198d7a357880f7d74ad0ac`。
- AUN 保存修复提交：`9758df6a2e8ea005c071348a6e36e9aa785544c6`。
- Codex 测试包：`agent-bridge-codex-tunnel@1.0.0-test.20261123.2`。
- AUN 测试包：`agent-bridge-aun@1.0.78-test.20261123.4`。
- 未发布正式 npm 版本；测试包安装到指定机器。

## 实现及发现的问题

Codex 新建使用原生 `thread/start`，每个线程以独立终端连接同一 app-server；列出线程继续复用 `agent/task/recent` 和已有 AUN 话题目录。不同线程可独立等待回复，绑定文件串行保存，重载保留对应关系。

真实接口表明空线程第一条消息前尚无历史文件。原方案提前 `thread/resume` 会报 `no rollout found`。现在终端等待第一条消息落盘后附着，首条 `/cd` 用 `thread/read` 查询空线程，不伪造聊天。Linux 终端启动只等 `spawn`，不等窗口退出，避免阻塞第一条消息。

`.246` 在线验收还遇到 Windows 替换 `threads.json` 的 `EPERM`。这是 AUN 回包后记录消息时的文件占用，不是 Codex 超时。现在仅对 Windows 的 `EPERM/EACCES/EBUSY` 重试原子替换，6 次尝试、等待总计 775 毫秒；不重复运行事务或模型任务，重试前复核取消条件。持续失败保留旧文件并报告 `THREAD_STORE_WRITE_BUSY` 和原始代码。

## 本地验证

- Codex 专项 23 项通过；加入存储专项后 26 项通过。
- 干净源码副本完整测试：2397 项，2373 通过、24 项 Windows 专用跳过、0 失败。
- Windows 文件短暂占用、持续占用及取消回归均先复现失败，再验证修复通过。
- 包预检、实际隔离安装、入口加载、包清单一致性及 `git diff --check` 通过。
- 工作区并行编写的飞书插件曾使完整测试缺失未创建的包清单；最终测试使用 `main` 已提交源码加本轮明确文件，未修改或纳入另一终端的半成品。

## .246 真机

隔离验收使用已有身份 `sdk31-246-100932.agentid.cn` 与真实 Owner `209530905.agentid.cn` 加密通信，实际调用测试包。打开两个新的 Windows Codex 终端；甲乙两个话题新建、独立口令、切回、AUN 和 Codex 插件重载后续聊均通过。乙话题首条 `/cd ~` 也通过。原有 Codex 进程保持运行。

随后在线关联使用真实 `devproj.agentid.cn → codex-tunnel246-1120.agentid.cn`：新建甲乙、切回甲乙、`/cd` 共五步通过。第一次发现 `EPERM` 后不计为完整通过；升级 AUN `.4` 后重跑五步全部成功，额外等待期间未见错误回包。两个线程分别为：

| AUN 话题 | Codex 线程 |
| --- | --- |
| `thread-4f8bbe45-db25-424d-a471-8a39405a4f6a` | `01a2079f-1b99-7d30-bd25-8f34c3079897` |
| `thread-9120685a-5211-48f2-8b6b-24a24baebbbe` | `01a2079f-5548-77e1-aec3-7ff960621e59` |

两个映射均为 `ready`。实际加载的 Codex 和 AUN 包入口、存储实现及清单共 8 项 SHA-256 与本地已验收包一致。通过 SSH 只读取状态和调用宿主支持的插件安装接口，未关闭原有桌面 Agent。

真实加密 Owner 菜单另行验证通过：`agent/task/recent` 返回 7 个已加载 Codex 线程，AUN `menu.options` 的 `topic` 目录返回同样 7 个话题，线程 ID 全部匹配。菜单查询没有新建线程。此项使用上述隔离测试身份及其真实 Owner，不代表已验证手机或 ACP-APP 的界面操作。已删除执行完毕的临时计划任务 `MabCodexMenu20261123`，保留在线服务和测试终端。

北京时间 17:09–17:10 再以 devproj 复查上述两个在线话题，只续聊、不新建终端。两个话题均回出各自原始口令及本次新生成的唯一标记，排除 SDK 同步历史回包导致的误通过。复查时 `.246` 的 Codex 和 AUN 均为上述测试版本且状态 `ready`，两个 Codex 终端进程分别为 `13808` 和 `23308`。

## 本机 .239

已创建 `codex-tunnel239.agentid.cn`，关联 `codex-tunnel`，配置工作目录 `/home/lihui/dev-lih/agent_bridge`。已向 `lihui7.agentid.cn` 发出 AUN Owner 归属通知；该确认不会由插件代签。本机 systemd 的 `mab.service` 使用独立 Codex 状态目录和已验收测试包，后台插件为 AUN、Codex、ABWeb。

本机真实 `devproj → codex-tunnel239.agentid.cn` 五步验收全部通过：新建甲乙话题、切回甲乙及 `/cd /home/lihui/dev-lih/agent_bridge` 均收到正确回复，未出现错误回包。后台保持运行，原有 Codex 线程保留。用户已经答复完成 Owner 确认，但北京时间 17:08 强制读取 SDK 共识仍为 `single_sided`，因此本机 Owner 目录权限尚不能算通过；这不影响本轮允许全部 Peer 的聊天测试。没有代签 Owner、绕过共识或再次要求用户重复确认。

用户随后明确后续测试应在 `.246`，本机已有较多终端。已停止在 `.239` 发起测试，核对本轮甲乙测试终端均已退出，再仅关闭早先空线程验收遗留的终端客户端（线程 `01a20779-da0f-7442-b1c9-d0a67d990d64`，已完成任务，客户端 PID `2856616`）。没有终止公共终端进程、Codex app-server 或用户其他终端，也没有删除会话历史。本机此前要求启动的后台服务继续保留；后续验收使用 `.246` 的 `codex-tunnel246-1120.agentid.cn`。

详细证据见同目录 `2026-11-23-codex-terminal-topics.json`。
