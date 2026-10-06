# TypeScript DSH Bridge Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在独立 `feature/dsh-ts-bridge` worktree 中完成 DSH 桥接的 TypeScript 首版，并提供动态 Agent 注册架构。

**Architecture:** 使用 `Agent` 接口隔离后端，`AgentRegistry` 支持运行时注册，`DshAgent` 通过 Node `spawn` 调用 headless CLI 并解析 NDJSON；路由层保留 sender 到 session 的映射。

**Tech Stack:** Node.js 24+, TypeScript 5+, Node `child_process`/`node:test`，DSH Desktop headless CLI。

---

### Task 1: 初始化 TypeScript 工程

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `src-ts/agent.ts`
- Create: `src-ts/registry.ts`

写最小 Agent 类型和注册表测试，确认未知 Agent 与重复注册行为，再实现类型和注册表。

### Task 2: 实现 DSH Agent

**Files:**
- Create: `src-ts/dsh-agent.ts`
- Create: `src-ts/dsh-paths.ts`
- Create: `src-ts/headless-account.patch.yml`
- Test: `tests-ts/dsh-agent.test.ts`

先用注入的 spawn 写失败测试，覆盖 stdin、`--session-id`、session/final NDJSON 和错误；实现后执行测试。路径支持 `DSH_INSTALL_DIR` 与 `D:\Programs\DeepSeek Harness`、`D:\DSH` 回退。

### Task 3: 增加可运行 CLI

**Files:**
- Create: `src-ts/cli.ts`
- Create: `src-ts/bridge.ts`
- Modify: `README.md`

实现 `--self-test <task>`，默认使用 DSH Agent；增加按 sender 保存 session 的路由骨架，保留未来 AUN 适配器入口。真实运行 `npm run self-test -- hi`。

### Task 4: 完成验证

运行 `npm test`、`npm run build`，若本机 DSH 登录状态可用，再运行 `npm run self-test -- hi` 并记录真实模型回复；检查 git diff 和 TypeScript 类型错误。
