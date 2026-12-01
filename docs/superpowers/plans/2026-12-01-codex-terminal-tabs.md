# Codex 终端标签页与选择题回传实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 同目录 Codex 会话使用原生终端标签页，新版异步提问可在原 AUN 话题看见并回答。

**Architecture:** 保留现有线程创建、精确恢复、退出及后台同步。终端启动层按真实目录及插件身份选择专用窗口；异步提问从原生 `agentMessage.questions` 读取，以原生提问 ID 关联答案，沿用 AUN 文本收发。

**Tech Stack:** TypeScript、Node.js、Codex app-server、Windows Terminal、MATE/GNOME Terminal、D-Bus、node:test。

## 任务一：目录窗口组

涉及 `src-ts/plugins/codex-tunnel/terminal.ts`、`terminal-entry.ts`、`terminal-process.ts`、`index.ts` 两处启动入口；回归为 `tests-ts/codex-tunnel-terminal.test.ts`、`codex-tunnel-terminal-group.test.ts`、`codex-tunnel-routing.test.ts`、`codex-tunnel-idle.test.ts` 和进程识别测试。

- [x] 先补同目录/不同目录、并发、重载复用、失效恢复、降级及环境隔离回归，运行 `npm run build && node --test dist/tests-ts/codex-tunnel-terminal.test.js dist/tests-ts/codex-tunnel-process.test.js`，确认新增行为失败。
- [x] Windows 使用由目录、socket、状态目录和桌面身份生成的命名窗口：`wt -w <group> new-tab powershell.exe -NoProfile -EncodedCommand <原脚本>`；保留独立 PowerShell 降级及精确退出识别。
- [x] Linux 使用每组专用的私有 D-Bus 和 MATE/GNOME 实例；同组启动串行化，核验进程身份后复用，最后窗口退出后清理私有总线。Codex 子进程恢复公共桌面 D-Bus 地址。
- [x] 新建和恢复入口传入 `dataDir: context.dataDir`；保持 `--remote … resume <thread>`、Full Access 和首条消息等待，不创建重复线程。
- [x] 专项回归通过后提交中文 Git 记录，只提交本轮文件。

## 任务二：新版异步问题

涉及 `interaction.ts`、`app-server-client.ts`，必要时调整 `index.ts` 的历史展示；回归为 `codex-tunnel-client.test.ts`、`codex-tunnel-interaction.test.ts`。

- [x] 根据只读 Codex 协议及真实记录确认 `questions`、提问 item ID 与答案格式，记录参考快照不能 pull 的限制。
- [x] 补主动轮次、后台 Goal、多题编号、桌面已答、线程隔离及正文不重复的回归；先运行新增用例确认失败。
- [x] 完成项提问按原 ID 去重，立即回传问题及全部选项；用户答案按 `questionItemId` 关联原问题，不能作为普通新任务重复发送；未知或无效格式明确报错并保留原任务。
- [x] 运行 `npm run build && node --test dist/tests-ts/codex-tunnel-client.test.js dist/tests-ts/codex-tunnel-interaction.test.js dist/tests-ts/codex-tunnel-routing.test.js`，通过后提交。

## 任务三：交付及真实闭环

- [x] 完整 `npm test`、`npm run build:packages`、Codex Tunnel 打包预检、`npm pack --dry-run`、隔离安装加载及 `git diff --check` 通过；测试版本高于 registry/main/测试主机最高版本。
- [x] 先提交代码，再在 `.246` 交互式用户上下文验证同目录两 tab、不同目录、单 tab 退出、原线程恢复和 devproj 的真实 AUN 选择题/答案闭环。终端不支持或缺少工具时明确记录阻塞。
- [ ] `.246`、`.239` MATE 隔离验收已通过；两只包已暂存并提交标准升级请求，等待两个活动线程和 AUN 回包结束。实际加载后再完成此项；不强制重载。
- [x] 保存真实证据、校验包哈希及实际版本，提交验收记录。仅发布测试包供人工验证，本轮不发布 npm 正式版。

验收与待升级状态见 `docs/verification/2026-12-01-codex-terminal-tabs-and-questions-real.md`。GNOME 未做真机验收，本轮没有 npm 正式发布。
