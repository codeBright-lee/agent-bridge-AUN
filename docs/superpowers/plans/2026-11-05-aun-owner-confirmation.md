# AUN Owner 通知确认实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** 用 AUN 加密通知和“确认”回复完成 Ability Owner 验证，并持久保存到 Owner 配置变化。

**Architecture:** AUN 插件新增 `ability_owner_verifications` 配置映射；OwnerProof 增加只接受严格“确认”的内存校验辅助，AUN 入站处理在绑定检查后优先处理待确认 Owner 通知。旧 nonce 命令保留作为兼容路径。EvolCore 和桌面插件不改。

**Tech Stack:** TypeScript、Node test、JSON Schema、现有 AUN SDK。

---

### Task 1: 扩展 OwnerProof 的通知确认契约

**Files:**
- Modify: `src-ts/plugins/aun/ability-owner.ts`
- Test: `tests-ts/aun-ability-owner.test.ts`

- [x] 写测试：加密且发送者匹配、正文为“确认”时接受；未加密、错误发送者、其它正文和没有待确认记录时拒绝；同一确认只能消费一次。
- [x] 运行 `npm run build && node --test dist/tests-ts/aun-ability-owner.test.js`，确认新测试先失败。
- [x] 增加待确认查询和确认处理方法，保留旧 nonce 接收兼容。
- [x] 运行 OwnerProof 专项测试，确认通过。

### Task 2: 持久化 AUN Owner 验证状态

**Files:**
- Modify: `src-ts/plugins/aun/index.ts`
- Modify: `packages/aun/config.schema.json`
- Test: `tests-ts/aun-ability-confirmation.test.ts`

- [x] 在集成测试中构造发起通知、Owner 回复“确认”、验证持久化、重载保留、Owner 改变撤销等回归。
- [x] 运行集成专项测试并观察预期失败。
- [x] 加载和校验 `ability_owner_verifications`，在 `persist()` 写入；状态与当前 Owner 一致时才有效。
- [x] Owner 配置改变时清除持久化验证，并在写入成功后发起新的待确认通知。
- [x] 入站处理仅接受加密、发送者和目标都符合的严格“确认”；保存后发送加密回执，旧 `/ability-owner <nonce>` 接收兼容。
- [x] 运行集成专项测试并确认通过。

### Task 3: 更新 ABWeb 提示和配置描述

**Files:**
- Modify: `src-ts/plugins/aun/public/app.js`
- Modify: `src-ts/plugins/aun/public/index.html`
- Modify: `packages/aun/config.schema.json`
- Test: `tests-ts/aun-ability-ui.test.ts`

- [x] 先修改 UI 测试，断言通知提示使用“直接回复：确认”，不再要求复制 `/ability-owner`。
- [x] 运行 UI 专项测试确认先失败。
- [x] 更新按钮和状态文案，轮询保留编辑值；已验证项不重复提示命令。
- [x] 运行 UI 专项测试。

### Task 4: 验证、提交和记录

**Files:**
- Create: `docs/verification/2026-11-05-aun-owner-confirmation.md`

- [x] 运行 `npm test`、`npm run build:packages` 和 `git diff --check`。
- [x] 在隔离测试中加载构建后的 AUN 包，确认 schema、入口和依赖完整。
- [x] 更新验证记录，注明未进行 npm 发布或真机部署，直到指定主机完成真实 Owner 往返。
- [x] 只提交本次改动文件，提交说明使用中文：`AUN 改用 Owner 通知确认`。
