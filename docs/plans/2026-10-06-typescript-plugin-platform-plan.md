# TypeScript 动态插件平台实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 将 agent_bridge 演进为全 TypeScript 的动态插件平台，支持 qwenwork、dsh、doubao 等插件以及可独立安装的 abweb 管理后台。

**Architecture:** 保留一个 TypeScript daemon 作为控制平面，使用 `PluginManager` 动态发现和加载插件，使用 `RouteRegistry` 将 OpenAI/AUN 请求路由到插件。`abweb` 作为普通系统插件调用本地控制 API；qwenwork 作为第一个模型插件封装 CDP 和 OpenAI 兼容接口。第一阶段采用同进程热加载，插件必须实现 activate/deactivate/health/handle 生命周期。

**Tech Stack:** TypeScript、Node.js 22+、原生 `node:http`、Node WebSocket、JSON manifest、Node test runner。所有新运行时代码放在 `src-ts/`，测试放在 `tests-ts/`。

---

## 交付边界

本轮完成：

- 插件接口、manifest 校验、安装目录、生命周期状态和热重载。
- 路由注册和统一 AgentRequest/AgentResponse。
- 本地控制 API 的最小实现。
- qwenwork 从独立 bridge 迁移为插件，保留 `17893/v1` 和 CDP `9226` 行为。
- abweb 插件骨架、静态管理页面和插件控制 API 客户端。
- dsh 适配器接入统一 registry；豆包先提供可安装的 adapter 骨架和健康状态。
- 单元测试、HTTP 路由测试、生命周期测试和 qwen SSE 回归测试。

暂不实现公网插件市场、签名升级、插件子进程隔离和多租户权限；接口预留扩展字段。

## 并行任务拆分

### Task 1：平台核心与插件运行时

**负责人：agent-core**

**Files:**

- Create: `src-ts/plugin.ts`
- Create: `src-ts/plugin-manifest.ts`
- Create: `src-ts/plugin-manager.ts`
- Create: `src-ts/route-registry.ts`
- Create: `src-ts/control-server.ts`
- Modify: `src-ts/agent.ts`, `src-ts/registry.ts`, `src-ts/bridge.ts`
- Modify: `src-ts/cli.ts`, `package.json`, `tsconfig.json`
- Test: `tests-ts/plugin-manager.test.ts`, `tests-ts/route-registry.test.ts`, `tests-ts/control-server.test.ts`

**Requirements:**

1. 定义 `PluginManifest`、`PluginContext`、`Plugin`、`PluginHealth` 和状态枚举。
2. 校验插件 ID、semver、entry、apiVersion、能力和路径穿越；拒绝重复 ID/路由。
3. `PluginManager` 支持 discover/install/start/stop/reload/uninstall/list；reload 必须先停止接收新请求，再执行 deactivate 和 cache-busting import。
4. 插件配置按 `%APPDATA%\\agent-bridge\\state\\<id>\\config.json` 持久化，密钥字段返回掩码。
5. `RouteRegistry` 支持 `model -> pluginId`、状态检查和请求转发；插件未 ready 返回结构化 503。
6. `control-server.ts` 使用原生 HTTP，监听 localhost，提供 `/api/health`、`/api/plugins`、start/stop/reload/install/uninstall/config/logs 最小 API。
7. 不把控制 API 与 OpenAI `/v1` 路由混在插件实现中。

**验证:** `npm test`；补充安装临时 fixture、reload 后状态恢复、重复路由拒绝和 503 测试。

**Commit:** `feat: add TypeScript plugin runtime and control API`

### Task 2：qwenwork 插件迁移

**负责人：agent-qwen**

**Files:**

- Create: `plugins/qwenwork/plugin.json`
- Create: `plugins/qwenwork/config.schema.json`
- Create: `src-ts/plugins/qwenwork/index.ts`
- Create: `src-ts/plugins/qwenwork/cdp-client.ts`
- Create: `src-ts/plugins/qwenwork/openai-adapter.ts`
- Modify: `src-ts/plugin.ts` 或核心插件注册入口
- Move/replace: `src-ts/llprobe-qwen-bridge.ts`
- Test: `tests-ts/qwenwork-plugin.test.ts`, `tests-ts/qwenwork-sse.test.ts`

**Requirements:**

1. 把当前 qwen bridge 的 CDP、UI 输入、assistant 回复轮询和 OpenAI adapter 拆为插件模块。
2. `plugin.json` 的 id 为 `qwenwork`，默认 CDP `9226`，声明 `chat`、`openai-compatible`、`health` 能力。
3. 保留 `/v1/models` 和 `/v1/chat/completions`；默认 HTTP 端口仍由平台路由到 `17893`。
4. 回复检测以 assistant 消息 ID 集合为基准，兼容没有 `data-assistant-message-id` 的新版页面和页面裁剪。
5. 输入框必须选择真正的 `[contenteditable="true"]` 元素。
6. SSE 使用真实换行分隔；客户端断开、CDP 断开、超时都要取消/清理。
7. 插件不得自行发送第二份 AUN 回复；只返回 `AgentResponse` 给 EvolCore/平台。

**验证:** 使用 mock CDP target 测试 selector、消息 ID、SSE JSON；若本机千问办公可用，执行一次 `npm run build` 后的真实 `--serve` HTTP 测试。

**Commit:** `feat: migrate qwenwork to dynamic plugin`

### Task 3：abweb 管理后台插件

**负责人：agent-abweb**

**Files:**

- Create: `plugins/abweb/plugin.json`
- Create: `plugins/abweb/config.schema.json`
- Create: `src-ts/plugins/abweb/index.ts`
- Create: `src-ts/plugins/abweb/control-client.ts`
- Create: `src-ts/plugins/abweb/public/index.html`
- Create: `src-ts/plugins/abweb/public/app.ts`
- Create: `src-ts/plugins/abweb/public/style.css`
- Test: `tests-ts/abweb-plugin.test.ts`

**Requirements:**

1. abweb 是普通系统插件，manifest id 为 `abweb`，支持 activate/deactivate/health。
2. UI 使用原生 HTML/CSS/TS，不引入前端框架；显示插件列表、状态、能力、健康信息和最近日志。
3. 通过 `control-client.ts` 调用 `/api/plugins`、start、stop、reload、install、config；UI 不直接加载插件模块。
4. daemon 首次没有 abweb 时仍可用最小控制 API 安装/启动它；abweb 停止不影响模型插件。
5. 管理 API 绑定 localhost，并保留 token 校验接口；测试环境可注入内存 token。
6. 静态资源由 abweb 自己注册的 route 提供，不能读取 EvolCore/ecweb 数据库。

**验证:** 静态资源返回 200、控制 API 错误显示、插件启停按钮调用唯一 API；`npm test`。

**Commit:** `feat: add abweb management plugin`

### Task 4：统一入口、dsh/doubao 适配与集成测试

**负责人：root 集成阶段**

**Files:**

- Modify: `src-ts/cli.ts`, `src-ts/registry.ts`, `package.json`, `README.md`
- Create: `src-ts/plugins/dsh/index.ts`, `plugins/dsh/plugin.json`
- Create: `src-ts/plugins/doubao/index.ts`, `plugins/doubao/plugin.json`
- Test: `tests-ts/platform-integration.test.ts`

**Requirements:**

1. daemon 启动时发现 `plugins/` 和用户插件目录，优先启动 abweb，再启动已启用模型插件。
2. dsh 使用现有 `DshAgent` 接入统一 `Agent` 协议；不得复制 DSH 执行逻辑。
3. doubao 提供明确的未配置健康状态和 adapter 接口，不伪造可用回复。
4. 保持现有 `npm test`、`npm run self-test`，新增 `npm run start`/`npm run serve:abweb` 等清晰命令。
5. 更新 README，说明全 TypeScript 入口、插件目录、abweb、qwenwork 配置和开发插件方式。
6. 做一次完整集成验证：安装 qwenwork fixture，启动 `17893/v1`，验证 models、非流式、SSE、reload 和失败 503。

**Commit:** `feat: wire plugin platform and adapters`

## 集成顺序

1. 先合并 Task 1，运行核心单测。
2. 合并 Task 2，解决 qwenwork 与平台接口冲突，运行 qwen 回归测试。
3. 合并 Task 3，运行 abweb 静态资源和控制 API 测试。
4. 执行 Task 4 集成，补齐 README、package scripts、全量构建和测试。
5. 使用 `git diff --check`、`npm run build`、`npm test`，再做一次真实千问办公验证。

## 提交与回滚规则

- 每个 task 必须独立提交，只提交自己的文件。
- 不修改主工作区已有的 Python 未提交文件。
- 合并冲突优先保留 `src-ts/` 的统一 CommonJS 编译配置和现有 DSH 测试。
- 任一插件失败不能阻塞 daemon 或其他插件；发现核心协议不兼容时先停止集成，回到对应 task 修正。

## 实施状态

- Task 1 已完成：核心运行时、HTTP 路由注册/注销、控制 API 和热重载已接入。
- Task 2 已完成：qwenwork 已迁移为动态插件，使用 CDP `9226` 和 `/v1` 接口。
- Task 3 已完成：abweb 已作为普通插件提供静态管理页面和控制 API 客户端。
- Task 4 已完成：统一 daemon、dsh/豆包适配器、启动脚本、README 和集成启动验证已完成。
