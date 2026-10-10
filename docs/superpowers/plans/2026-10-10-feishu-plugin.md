# 飞书插件实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增一个可独立安装的飞书 channel 插件，使用 `app_id/app_secret` 连接飞书长连接，收发文本消息并关联现有 Agent 插件。

**Architecture:** 插件通过 Node 原生 `fetch` 获取租户令牌并发送消息，使用运行时内置 WebSocket 接收飞书事件。事件解析、去重和飞书 API 客户端保持在插件内部；消息统一通过 `ChannelIngress` 投递，回复闭包调用飞书消息发送接口。身份绑定沿用 AUN 的 `ChannelIdentity`，绑定值为飞书机器人配置名到 Agent 插件 ID。

**Tech Stack:** TypeScript、Node.js 22 原生 `fetch`/`WebSocket`、现有 Plugin/Channel 协议、Node test。

---

### Task 1: 飞书客户端和事件解析

**Files:**
- Create: `src-ts/plugins/feishu/client.ts`
- Create: `tests-ts/feishu-client.test.ts`

- [ ] 添加 tenant token、消息发送、WebSocket 事件解析和安全字段校验。
- [ ] 添加事件去重与文本消息归一化测试。
- [ ] 运行 `npm run build` 和单元测试。

### Task 2: 飞书插件生命周期和绑定

**Files:**
- Create: `src-ts/plugins/feishu/index.ts`
- Create: `tests-ts/feishu-plugin.test.ts`

- [ ] 实现 `Plugin`、`ChannelIdentity`、配置校验、健康状态和 ingress 投递。
- [ ] 提供 `/api/plugins/feishu/bot` 的 POST 校验/保存接口。
- [ ] 测试入站消息、回复、绑定和停用清理。

### Task 3: 插件包元数据和构建

**Files:**
- Create: `plugins/feishu/plugin.json`
- Create: `plugins/feishu/config.schema.json`
- Create: `packages/feishu/plugin.json`
- Create: `packages/feishu/config.schema.json`
- Create: `packages/feishu/package.json`
- Create: `packages/feishu/README.md`
- Modify: `scripts/build-packages.mjs`
- Modify: `tests-ts/platform-integration.test.ts`

- [ ] 注册内置插件和独立 npm 包元数据。
- [ ] 将 feishu 加入包构建复制列表。
- [ ] 验证插件发现、TypeScript 构建和 `git diff --check`。
