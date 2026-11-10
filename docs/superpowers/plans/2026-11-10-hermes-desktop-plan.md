# Hermes 桌面插件 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增一个通过 Hermes 桌面原生本地 Gateway 收发文本的 Agent 插件，并在 `.246` 完成真实会话验收。

**Architecture:** 插件客户端调用本机 `hermes gateway ensure --json` 获取就绪端点，读取端点根页面中的桌面会话令牌，再用原生 WebSocket JSON-RPC 完成 `session.create`、`session.resume`、`prompt.submit` 和 `prompt.receipt`。插件仅维护逻辑会话到 Hermes 会话 ID 的映射，不接触模型密钥；现有 `createTaskAbility` 负责隔离任务入口。

**Tech Stack:** TypeScript、Node.js 原生 `fetch`/`WebSocket`、Hermes Gateway JSON-RPC、Node Test Runner、现有插件打包脚本。

---

### Task 1: Gateway 客户端回归测试

**Files:**
- Create: `tests-ts/hermes-plugin.test.ts`
- Create: `src-ts/plugins/hermes/client.ts`

- [ ] **Step 1: 写失败测试**

覆盖端点 JSON 解析、HTML 令牌解析、RPC 请求/响应、终态 receipt 提取和拒绝秘密日志；使用注入的 `fetch`、WebSocket 工厂和 `execFile`，不访问真实主机。

- [ ] **Step 2: 运行测试确认失败**

运行 `node --test --import tsx tests-ts/hermes-plugin.test.ts`，预期因 `src-ts/plugins/hermes/client.ts` 不存在而失败。

- [ ] **Step 3: 实现最小客户端**

实现 `HermesGatewayClient`：`connect()` 调用 `hermes gateway ensure --json`，校验 `state=ready`、回环 `api_origin`，从 `/` 提取令牌；`createSession`/`resumeSession` 调用对应 RPC；`complete` 提交唯一 UUID，并轮询 `prompt.receipt(include_result=true)`，只返回 `result.final_response`；关闭连接和超时均释放资源。

- [ ] **Step 4: 运行测试确认通过**

运行同一测试命令，预期全部通过，并验证错误中不包含令牌字符串。

### Task 2: Agent 插件与会话能力

**Files:**
- Modify: `src-ts/plugins/hermes/index.ts`
- Modify: `tests-ts/agent-ability.test.ts`

- [ ] **Step 1: 写失败测试**

新增 Hermes 插件的 readiness 和任务能力测试；使用注入客户端验证每次 Ability 调用创建独立会话、返回 Hermes 会话 ID，并验证 `sessionOperations` 包含 `new`。

- [ ] **Step 2: 运行测试确认失败**

运行 `node --test --import tsx tests-ts/hermes-plugin.test.ts tests-ts/agent-ability.test.ts`，预期因插件不存在而失败。

- [ ] **Step 3: 实现最小插件**

实现 `HermesPlugin` 与 `hermesManifest`，支持配置 `hermesPath`、`timeoutMs`；激活时连接 Gateway，健康检查反映连接状态；`handle` 创建新会话或恢复传入会话并发送文本；`controlSession({operation:"new"})` 清除逻辑映射；不支持附件。

- [ ] **Step 4: 运行专项测试确认通过**

运行上述测试，预期 Hermes 客户端和插件用例全部通过。

### Task 3: 包、清单、构建和文档接入

**Files:**
- Create: `packages/hermes/package.json`
- Create: `packages/hermes/plugin.json`
- Create: `packages/hermes/config.schema.json`
- Create: `packages/hermes/README.md`
- Create: `plugins/hermes/config.schema.json`
- Modify: `scripts/build-packages.mjs`
- Modify: `README.md`

- [ ] **Step 1: 添加清单和配置 schema**

清单声明 `hermes` Agent、`chat`/`health` 能力和 `dist/src-ts/plugins/hermes/index.js` 入口；schema 只包含可选的 Hermes CLI 路径、数据根目录和超时。

- [ ] **Step 2: 接入构建脚本**

将 Hermes 加入插件 ID 列表，复制 `agent-task-ability.js` 和 Hermes 客户端目录，复制包清单、README 与 schema。

- [ ] **Step 3: 更新中文插件说明**

README 说明安装前提为本机 Hermes Desktop 已启动、配置沿用 Hermes 本地模型配置，不暴露 BASE-URL 或 KEY。

- [ ] **Step 4: 运行构建和包清单校验**

运行 `npm run build:packages`、`npm pack --dry-run`（在 `packages/hermes`）以及 `git diff --check`。

### Task 4: 完整验证、提交和真机部署

**Files:**
- Modify: `docs/verification/2026-11-10-hermes-desktop-install.md`

- [ ] **Step 1: 运行专项与完整测试**

运行 Hermes 专项测试、已有 138 项插件回归、`npm test`、`npm run build:packages` 和 `git diff --check`。

- [ ] **Step 2: 提交 worktree**

使用中文提交说明 `新增 Hermes 桌面原生网关插件`，确认工作区干净。

- [ ] **Step 3: 部署 `.246` 真机插件**

将对应提交构建产物和插件目录部署到 `.246`，重载 mu-agent-bridge，检查插件健康状态。

- [ ] **Step 4: 做真实消息闭环**

通过 `.246` 上的 agent-bridge 调用 Hermes 插件，验证新建会话、回复和续聊；记录会话 ID、结果和部署提交，不记录密钥。
