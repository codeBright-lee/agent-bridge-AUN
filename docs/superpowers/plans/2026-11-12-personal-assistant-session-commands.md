# 个人助理停止与会话命令实施计划

> 执行方式：使用 executing-plans 按任务实施；独立文件任务可按 dispatching-parallel-agents 分工，最终统一审查与验证。

**目标：** 按已确认的[设计](../specs/2026-11-12-personal-assistant-session-commands-design.md)实现 `/stop`、`/cancel` 及常用会话命令。

**架构：** 复用 `ChannelSessions` 目录、个人助理模型历史与核心取消信号。AUN 提供同来源队列取消入口，核心在检查个人助理准入后调用；停止不关闭整个插件，不影响其他 Peer。

**技术：** TypeScript、Node.js AbortController、现有 node:test，无新增依赖。

## 任务一：会话目录命令

- [x] 在 `tests-ts/channel-sessions.test.ts` 增加列表、切换、名称持久化、来源隔离、非法/过期编号、删除失败保留绑定、话题限制测试；先运行并确认新增断言失败。
- [x] 修改 `src-ts/channel-sessions.ts`：给 `ChannelSession` 增加可选 `name`；增加 `command(message, agentPlugin, control, options)`，返回 `AgentResponse | undefined`。options 提供 `busy` 与 `deleteSession(entry)`；只处理 list/switch/name/rename/current/status/history/delete/help，未知命令返回 undefined。编号快照按来源+插件隔离、5 分钟过期。
- [x] `run` 增加可选 `signal` 参数，用既有 `abortable` 取消排队/执行，写绑定前再次检查；保留名称并让取消后的迟到结果无法写回。普通 `/new` 继续复用现有控制入口。
- [x] 执行 `npm run build` 和 `node --test dist/tests-ts/channel-sessions.test.js`，修复失败，检查 diff。

## 任务二：个人助理历史控制

- [x] 在 `tests-ts/personal-assistant-memory.test.ts`、`personal-assistant.test.ts` 增加 history 仅显示 user/assistant、删除后重载为空、删除写入失败、预取消/写队列中取消不保存历史的回归；先确认失败。
- [x] 扩展 `src-ts/agent.ts` 的 `SessionControlRequest` 为 new/history/delete/status，新增可选 limit/signal；`src-ts/plugins/personal-assistant/index.ts` 保留历史实例、复用稳定会话哈希，并实现对应 `controlSession`。
- [x] 修改 `session-memory.ts`：`save` 接受可选 signal，在串行回调与提交前检查取消；增加严格持久删除方法，失败向上报告，不能把删除失败作为普通保存警告吞掉。
- [x] `model-client.ts` 保存时传递取消信号，返回前再检查；history 仅输出已有成功轮次的 user/assistant 正文，最多 50 条，不显示工具消息与系统提示。
- [x] 执行个人助理专项测试并检查 diff。

## 任务三：核心与 AUN 停止链路

- [x] 在 `tests-ts/personal-assistant-session-control.test.ts`、`aun-receive-queue.test.ts` 增加长任务期间 stop 越队、清旧队列、新任务可运行、不同来源隔离、未经准入命令拒绝、cancel 新建、迟到结果不回写的测试，确认失败。
- [x] `src-ts/channel.ts` 为可信通道消息增加可选 signal 与同来源 `cancelPending()`；AUN 普通队列共享一个来源批次取消器，取消后旧批次消息失效；新批次独立，旧任务 finally 不删除新状态。
- [x] `src-ts/plugins/aun/index.ts` 在现有消息校验/去重/联系人策略之后，让个人助理管理命令走快速入口；带附件时不走命令入口。stop/cancel 的队列取消只由核心准入后调用，取消消息不作为普通任务失败再次回传。
- [x] `src-ts/plugin-manager.ts` 在可信来源与 allowedPeers 检查后处理命令：stop 取消当前来源全部请求并保留绑定；cancel 停止后调用已有 new；目录命令复用任务一；history/delete/status 复用任务二的 controlSession。仅 new 要求返回 sessionId，其他已有插件行为不变。
- [x] 取消信号一路传到模型与工具；旧请求撤销管理对象，发送回复/归档前检查信号；按请求对象身份清理活动状态。
- [x] 执行核心、AUN、模型取消和会话专项测试，修复失败。

## 任务四：文档、审查与提交

- [x] 更新 `packages/personal-assistant/README.md` 的命令、来源隔离、停止与删除边界；设计状态按实际完成程度更新。
- [x] 代码审查先检查设计覆盖，再检查取消竞态、授权、存储失败、对其他插件的兼容；修复实际问题并补对应回归。
- [x] 执行 `npm test > /tmp/pa-session-commands-release-candidate-20261112.log 2>&1`（包含 build:packages），检查完整统计和跳过原因；执行 `git diff --check`。
- [x] 中文提交到 `feat/personal-assistant-extensions`，不合 main、不发布 npm。

## 任务五：.246 真机验证

- [x] 使用 AGENTS.md 指定的密钥连接 `.246`，先只读确认实际后台、插件路径、AID 绑定和其它终端的运行状态，记录回滚路径。
- [x] 部署已提交的对应核心/AUN/个人助理构建；不改无关插件、身份与模型配置，不用同版本正式发布物替代。
- [x] 用真实 AUN Peer 对 pa246 验证帮助、状态、长任务 stop、续聊保留、cancel/new 空上下文、list/switch 恢复、history 和删除非当前会话；核对服务端日志及最终回包，不能以 delivered 作为执行成功。
- [x] 保存验收记录，写清实际提交、运行构建、通过项和无法完成项；必要验证不通过时停止进一步部署，并如实报告。

## 进度记录

- 2026-11-12：设计经用户确认；主线合并完成，基线 1751 项、1744 通过、7 项 Windows 跳过、0 失败；本计划已写，功能实现开始。

- 2026-11-12 实施进度：目录与停止链路已完成；第一轮全量 1772 项、1765 通过、7 项 Windows 跳过。独立审查复现并修复准备阶段停止阻塞、目录切换竞态、新建漏取消及旧总结分支停止缺口；追加按来源归档失效与任务中止状态回归。模型来源切换后的全历史删除兼容正在补齐，最终全量和真机结果后续记录。

- 2026-11-12 冻结候选：功能提交 `fa25d29`，合入主线 `aa1a2e5` 后独立审查问题全部修复；最终全量 1795 项、1788 通过、7 项 Windows 跳过、0 失败；尚未部署或进行真实消息验收。

- 2026-11-12 真机收尾：已部署 `1b3a7a0` 候选；自动回滚旧核心/插件健康通过后完成第二次部署。隔离测试 34 次、实际 devproj→pa246 32 次最终加密响应检查通过；原逻辑会话已恢复，测试会话已删除，临时联系人策略已按原文件恢复。完整证据和环境边界见[验收记录](../../verification/2026-11-12-pa-session-commands.md)。

- 2026-11-12 最后同步主线 `6b4857f`，合并提交 `16559cb`；完整测试 1796 项、1789 通过、7 项 Windows 跳过、0 失败，包含 build:packages。该次同步只涉及独立 ZCode 修复和发布记录，已验收的个人助理、AUN 和核心会话源码未变，`.246` 保留 `1b3a7a0` 对应的运行候选。
