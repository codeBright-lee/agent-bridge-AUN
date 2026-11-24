# Codex Goal 话题状态 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在 AUN 话题中显示 Codex Goal 状态，并支持 `/goal complete` 保留目标历史地结束 Goal。

**Architecture:** Codex Tunnel 在目录读取时附加只读 Goal 查询，普通话题保持原名，带 Goal 的话题增加状态前缀；AUN 继续负责当前话题和 Owner 校验，并把新增 `complete` 操作转给现有原生控制能力。Goal 状态不复制到 agent-bridge 本地存储。

**Tech Stack:** TypeScript、Codex app-server RPC、AUN 原生话题、node:test。

---

### Task 1: Goal 状态目录回归

**Files:**
- Modify: `tests-ts/codex-tunnel-client.test.ts`
- Modify: `tests-ts/codex-tunnel-routing.test.ts`

- [ ] 为 `loadedThreads({ includeGoal: true })` 增加普通话题和 Goal 状态夹具，断言 `none`、`active`、`paused`、`complete` 以及旧版 `-32601` 得到 `unknown`，且普通 `loadedThreads()` 不增加 Goal RPC。
- [ ] 为 `threadPage` 标题增加 Goal 标记回归，断言普通标题无标记，状态未确认不被当成完成。
- [ ] 为 `/goal complete` 增加 RPC 顺序和参数回归，断言先读取当前目标，再 `thread/goal/set` 使用 `status: complete`，objective 和用量不被重置；`/goal clear` 仍调用 clear。
- [ ] 先运行专项测试，确认新增断言在当前实现下失败，记录失败原因。

### Task 2: Codex Tunnel 目录状态与 complete

**Files:**
- Modify: `src-ts/plugins/codex-tunnel/app-server-client.ts`
- Modify: `src-ts/plugins/codex-tunnel/index.ts`
- Modify: `tests-ts/codex-tunnel-client.test.ts`
- Modify: `tests-ts/codex-tunnel-routing.test.ts`

- [ ] 定义 `GoalStatus`、Goal 摘要和 `LoadedThread.goal`，增加 `goalSummary(threadId)`；`-32601` 或读取异常返回 `unknown`，不使目录整体失败。
- [ ] 让目录路径调用 `loadedThreads({ includeGoal: true })`，历史绑定线程也读取 Goal；使用状态前缀构造标题，保留工作目录和原任务状态显示。
- [ ] `/status` 回执追加 Goal 状态；普通话题显示“未设置 Goal”，状态读取失败显示“Goal 状态未确认”。
- [ ] 将能力 schema、命令解析和 `goalThread` 扩展为 `complete`，先读取并校验目标后提交 `thread/goal/set(status=complete)`。
- [ ] 运行 Codex Tunnel 专项测试，确认全部通过。

### Task 3: AUN 路由、文档和版本

**Files:**
- Modify: `src-ts/plugins/aun/index.ts`
- Modify: `src-ts/plugins/aun/native-topics.ts`
- Modify: `tests-ts/aun-native-contract.test.ts`
- Modify: `packages/aun/package.json`, `packages/aun/plugin.json`, `plugins/aun/plugin.json`
- Modify: `packages/codex-tunnel/package.json`, `packages/codex-tunnel/plugin.json`, `plugins/codex-tunnel/plugin.json`
- Modify: `docs/superpowers/plans/2026-11-24-codex-goal-command.md`

- [ ] 将 `/goal complete` 纳入 AUN 命令解析和原生控制类型，保持 Owner、附件、话题映射和代次校验。
- [ ] 增加 AUN 路由回归，断言 complete 只操作当前话题且普通消息不转成 Goal 控制。
- [ ] 递增 AUN 和 Codex Tunnel 测试版本并同步入口、清单和锁文件，更新已有 Goal 计划的命令表。

### Task 4: 验证、提交与真机部署

**Files:**
- Create: `docs/verification/2026-11-24-codex-goal-topic-status.md`
- Create: `docs/verification/2026-11-24-codex-goal-topic-status.json`

- [ ] 运行 `npm run build`、相关专项测试、`TMPDIR=/tmp npm test`、`npm run build:packages`、两包发布预检、隔离安装加载和 `git diff --check`。
- [ ] 只提交本轮相关文件；提交后在 `.246` 用真实 AUN Owner 验证 Goal 标记、`/status` 和 `/goal complete`，保留既有桌面进程。
- [ ] `.246` 验收通过后部署测试包到 `.239`，确认插件 `ready` 和 `mab.service` 活跃；不正式发布 npm，除非另行确认发布门槛。
- [ ] 保存实际版本、提交、RPC 回包、包完整性、两机健康和 PID 连续性，提交验收记录。

