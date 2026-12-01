# Codex 异步问题回传实施计划

目标：让原话题收到新版 Codex 异步问题，并将编号或文字答案送回原活动轮次。

## 实施步骤

- [x] 在 `tests-ts/codex-tunnel-interaction.test.ts` 增加原生异步问题解析、编号/多题答案与原生包装验证。
- [x] 在 `tests-ts/codex-tunnel-client.test.ts` 增加普通任务和后台订阅问题回传、精确 `turn/steer`、重复事件与终端已回答回归；运行构建和专项测试确认修复前失败。
- [x] 在 `src-ts/plugins/codex-tunnel/interaction.ts` 复用现有题目展示和编号校验，解析 `agentMessage.questions` 并生成原生答案包装。
- [x] 在 `src-ts/plugins/codex-tunnel/app-server-client.ts` 同时处理活动任务和后台事件，保留原轮次；答案成功投递后移除待答状态，断线或超时保留独立的未确认状态，阻止再次回答误发成新任务；原生回答与轮次结束按线程清理。
- [x] 更新 `plugins/codex-tunnel/README.md` 与 `packages/codex-tunnel/README.md`，说明异步问题的回传和回答方式。
- [x] 运行 `npm run build:packages`、Codex 客户端及交互专项、完整 `env TMPDIR=/tmp npm test`（从提交 `40894ac` 的干净源码验证：2745 项，2718 通过、0 失败、27 项平台条件跳过；Codex 专项 134 项，132 通过、0 失败、2 项 Windows 条件跳过）和 `git diff --check`；仅提交本轮文件。隔离工作树排除了另一会话尚未完成的终端 tab 改动。
- [x] 将 `40894ac` 的候选部署到 `.246` 隔离目录并核对包及文件摘要；通过真实 AUN 网关完成两轮原生异步问题回传与回答，原生仅 2 轮、`thread/queue/add` 1 次、`turn/steer` 2 次；保存并提交中文验收记录，未发布 npm。

执行采用当前会话，不增加依赖、不更改外部工程、不发布 npm。

最终整包在 `.246` 的加密 AUN 选择题闭环及 `.239` MATE 验收均通过，见 `docs/verification/2026-12-01-codex-terminal-tabs-and-questions-real.md`；`.239` 在线升级正在等待活动任务结束。
