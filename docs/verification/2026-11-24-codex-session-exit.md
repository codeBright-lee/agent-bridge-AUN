# Codex 原生交互、状态与退出验证

## 已完成的真实交互

源码 `3e1fef15ff63c564828aa5ab771b51df9a08c80c`，Codex `1.0.0-test.20261124.1`，.246 实际 Peer 为 `209530905.agentid.cn`，Provider 为隔离身份 `sdk31-246-100932.agentid.cn`。不是 devproj 验收。

AUN 收到真实 `request_user_input` 的两项颜色选择；同话题发送编号 `2`，收到加密回复 `INTERACTION_OK 绿色`。原生历史只含一个 completed turn，编号没有重新作为任务投递。原始报告见 `2026-11-24-codex-interaction-246.json`。使用隔离上下文直接调用真实插件 handler，未经过线上宿主完整 Ability 路由；未人工验收手机或 Windows UI。

## 本轮回归

- 完整 `npm test`：2454 项，2430 通过，24 项平台专项跳过，0 失败。
- 两个测试包均通过 `npm run build:packages`、包发布预检和 `npm pack`，在隔离目录实际安装并加载入口，包与清单、运行时版本一致。
- 包括 Linux 实际进程：只退出本轮新建的目标进程，另一线程进程仍保留；不关闭用户已有终端。
- AUN 状态及强制退出命令不排在原话题长任务之后，仍校验 Owner、精确信封、绑定和话题代次。
- 退出不会归档历史；目录保留本插件绑定的已卸载线程，`/hs` 仍只读历史。

## 真机验收与部署门槛

Codex `1.0.0-test.20261124.3` 与 AUN `1.0.78-test.20261124.2` 已在 .246 完成独立线程真实闭环，在线部署状态另见下文。

## 明确边界

终端内存仅统计按当前用户、精确 socket 和 `resume` 线程参数匹配的进程，不等于共享 app-server 与工具子进程的全部内存。未识别的原生终端显示未确认，不猜测或批量关闭。取消订阅不代表所有客户端释放线程。

原生话题已提供在线动态任务状态，不显示 reasoning；正文仍等待 Ability 完成后返回，尚未实现官方 App 的单气泡增量正文效果。外部 ACP-APP 和 EvolCore 没有修改。

## .246 的第一轮状态与退出验收

源码 `272eb19e5c4df2ec3b45a3e449c330890cad5df6` 的两个 `.2` 测试包：真实选择题、普通退出拒绝、强制退出的线程隔离、空闲退出、退出后 `/hs` 历史读取均通过。普通退出运行中任务产生一个预期 `CODEX_BUSY` 警告，不能把该拒绝记作实际模型故障。

另一次专项中，Owner SDK 实际收到同一任务的 `started`、`progress`、`completed`；隔离验收在首次能力调用前主动延迟 16 秒，验证真实网络 15 秒状态周期。随后退出遇到 Windows 进程快照命令失败，整轮结果为失败，在线部署暂停。

代码检查发现 CIM 枚举后查询归属位于逐进程异常保护外；通过真实 Windows PowerShell 注入“已枚举进程在归属查询前退出”，旧代码回归明确失败。修复逐进程异常边界，并处理复核后进程自然退出的竞态；Codex 测试包升为 `1.0.0-test.20261124.3`，待重试。

同时检测到其它会话正在修改 AUN 创建身份逻辑，本轮使用提交快照独立构建，不收录未提交的归属修改。

## 修复后的 .246 闭环

源码 `805958dccafea2652089f043cfece184facf30a3` 的快照构建：完整测试 2455 项，2430 通过、25 项平台条件跳过、0 失败。新增 Windows 竞态专项已在 .246 真实 PowerShell 补跑通过；旧包同项失败，完成红绿验证。Codex `.3` 的构建、发布预检、实际打包及隔离安装加载通过，AUN 仍使用此前已验收的同一 `.2` 产物。

原始报告 `2026-11-24-codex-session-exit-246.json` 的 `ok: true`。实际 Peer 仍为 `209530905.agentid.cn`，不是 devproj；Provider 仍为隔离身份。报告中的 `backendFailure: CODEX_BUSY` 是运行中普通 `/exit` 的预期拒绝，唯一一个警告也来自这条保护验证。

- 原生选择题的编号回答仍只续接同一 turn，最终收到加密回复 `INTERACTION_OK 绿色`。
- `/status` 同时返回空闲任务、实际终端及 210.1 MiB 匹配进程内存，该数值只代表本轮快照。
- `/exit force` 关闭第二线程对应终端，第一线程终端仍存在。
- `/exit` 关闭第一线程终端后，`/hs` 仍能从原生历史读回结果。
- Owner SDK 实际收到 `started`、`progress`、`completed`，且同轮状态的 task ID 一致。第一次调用前的 16 秒延迟仅用于隔离状态周期验收。

手机及 Windows 客户端界面尚未人工验收，完整在线宿主 Ability 路由尚未使用真实 Owner 客户端再测；不得把隔离 SDK/handler 闭环写成 UI 验收通过。

## 在线部署完成

.246 与本机 .239 均已通过宿主插件更新接口加载以下测试包，不是 npm 正式发布：

| 插件 | 在线版本 | 文件核验 | 包完整性 |
| --- | --- | --- | --- |
| Codex 进程通道 | `1.0.0-test.20261124.3` | 17/17 一致 | `sha512-5+E9+ijoD9GXccXbhIDbr43lgbYrfqX3pPKfdkJk7Um3CoZT3ShqODhgZ1t0ghS+/2TMYPDsCdjmyo0QfwyfWg==` |
| AUN 通道 | `1.0.78-test.20261124.2` | 52/52 一致 | `sha512-iU+WN8NLbWpg6+bHLQosbQlDezq4kIMHozgIAZK7lR4qh4+tq7CyQNHyyuzf2IwYUAft/dIEahGGx9GjDC7MvA==` |

原始部署核验分别保存在 `2026-11-24-codex-session-deploy-246.json`、`2026-11-24-codex-session-deploy-239.json`。两台插件实际状态均为 `ready`；.239 的 `mab.service` 为 `active`，健康接口 `status: ok`。没有升级 daemon 核心，也没有关闭用户已有终端。

.246 安装脚本在 Codex 完成后、AUN 请求前出现一次 HTTP `fetch failed`；随后只读健康检查正常，AUN 仍旧版，改为每次关闭管理 HTTP 连接并跳过已完成版本后重试成功，未重启后台。

代码均在 main 提交；测试包按已提交快照构建，不包含同一时间其它会话的未提交 AUN／ABWeb 修改。正式 npm 发布、手机或 Windows UI 人工验收及官方 App 同气泡正文流仍未完成。
