# 个人助理会话续接 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让个人助理在同一 AUN 会话中跨请求、重载和较长间隔继续使用模型上下文，并发布可从 npm 安装的 `agent-bridge-pa`。

**Architecture:** 在个人助理插件数据目录中保存按稳定模型会话键索引的受限消息历史。模型客户端每次以当前系统提示、历史和本轮用户消息构造请求，成功后原子保存；`/new` 通过新的 AUN sessionId 自然隔离。独立 npm 包继续复用 `personal-assistant` 源码和插件 ID。

**Tech Stack:** TypeScript、Node.js 文件 API、Node Test Runner、npm pack/publish、AUN 真机测试。

---

### Task 1: 增加历史存储回归测试

**Files:**
- Modify: `tests-ts/personal-assistant.test.ts`

- [ ] 为同一 session 的连续请求增加断言：第二次模型请求包含第一次用户消息和 assistant 回复。
- [ ] 增加工具调用与工具结果在下一次请求中保留的断言。
- [ ] 增加插件重载后从 `model-sessions.json` 恢复、不同 session 隔离、历史裁剪和损坏文件容错测试。
- [ ] 先运行对应测试，确认新增断言在未实现时失败。

### Task 2: 实现最小历史存储

**Files:**
- Create: `src-ts/plugins/personal-assistant/session-memory.ts`
- Modify: `src-ts/plugins/personal-assistant/model-client.ts`
- Modify: `src-ts/plugins/personal-assistant/index.ts`

- [ ] 使用 `dataDir/model-sessions.json` 读取、校验、裁剪和原子保存历史，文件权限为 `0600`。
- [ ] 让模型客户端在请求前读取对应历史，成功后保存 assistant/tool 消息；保留当前系统提示和 Owner 资料每次重建。
- [ ] 让插件激活时传入 `dataDir`，重载时重新加载文件；保存失败仅记录警告。
- [ ] 保持 `/new` 的新 sessionId 和现有管理 Agent 会话隔离。
- [ ] 运行新增专项测试和 `git diff --check`。

### Task 3: 更新版本和包文件

**Files:**
- Modify: `src-ts/plugins/personal-assistant/index.ts`
- Modify: `packages/personal-assistant/package.json`
- Modify: `packages/personal-assistant/plugin.json`
- Modify: `plugins/personal-assistant/plugin.json`
- Modify: `packages/personal-assistant/README.md`

- [ ] 将个人助理版本从 `1.0.3` 更新为 `1.0.4`，保持 npm 包名 `agent-bridge-pa`、运行 ID `personal-assistant` 和入口一致。
- [ ] 在中文 README 说明会话按 AUN sessionId 隔离、`/new` 行为和本地历史文件边界。
- [ ] 检查包内清单、入口、schema、依赖和运行时 manifest 版本一致。

### Task 4: 完整本地验收

**Files:**
- No additional files.

- [ ] 运行 `npm test`。
- [ ] 运行 `npm run build:packages`。
- [ ] 运行 `npm pack --dry-run --json` 并在隔离目录安装、加载 `agent-bridge-pa`。
- [ ] 运行发布脚本的仅预检模式和 `git diff --check`；失败或跳过项记录原因，不能发布。

### Task 5: 发布 npm 并核对 registry

**Files:**
- No additional files.

- [ ] 使用 `.env` 中的 npm 凭据运行 `npm run publish:packages -- --only=agent-bridge-pa --publish`，不输出 token。
- [ ] 用 `npm view agent-bridge-pa@latest version dist.integrity` 核对版本和完整性。
- [ ] 在隔离目录从 registry 安装并加载发布包，确认入口和 manifest 可用。

### Task 6: `.246` 真机验证

**Files:**
- No additional files.

- [ ] 只读确认 `.246` daemon、核心版本和 AUN/个人助理状态，必要时按标准 ABWeb/npm 流程升级，不直接覆盖插件目录。
- [ ] 用同一 Peer 和 thread 发送带唯一标记的首条消息，等待较长时间后发送需要引用标记的第二条消息。
- [ ] 重载个人助理后再次续聊，验证历史可读；发送 `/new` 后验证旧标记不再出现。
- [ ] 核对 AUN 实际回包、daemon 日志和运行版本；不发送心跳，不重启桌面 Agent。

### Task 7: 提交并合并

**Files:**
- Modify: git history only.

- [ ] 使用中文提交说明提交设计、实现、测试和版本变更。
- [ ] 通过临时 worktree 将修复分支合并到 `main`，不修改当前 `feature/zcode-cdp` 工作目录的未提交内容。
