# 通道插件动态 CLI 命令实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: 使用 subagent-driven-development 按任务实施。步骤使用复选框跟踪。

**Goal:** 一次升级核心后提供 `mab <plugin-id> <command>` 通用转发入口，此后 AUN、飞书等插件可独立升级其命令和帮助，无需升级或重启核心后台。

**Architecture:** 插件在 manifest 声明 `cli` capability，并使用现有插件 HTTP 路由注册固定的命令清单和执行接口。核心 CLI 发现已启动插件、保留原始 argv 并转发；核心通过运行时上下文注入 daemon 实际回环地址，AUN 和飞书可复用现有控制 API 完成动态 Agent 发现及跨插件配置操作。

**Tech Stack:** TypeScript、Node.js HTTP/fetch、现有 PluginManager 路由、node:test、npm。

---

## 文件和职责

- `src-ts/plugin.ts`：为插件运行时上下文增加可选控制 API 地址。
- `src-ts/plugin-manager.ts`：在 daemon 监听地址确定后向插件上下文提供回环 API 地址。
- `src-ts/cli-commands.ts`：新增核心 CLI 的通用命令发现、参数透传、响应校验和输出逻辑。
- `src-ts/cli.ts`：保留现有内置命令优先级，接入通用插件命令入口和帮助。
- `tests-ts/cli-commands.test.ts`：验证通用 CLI 的协议、输出、错误和原始参数行为。
- `tests-ts/plugin-manager.test.ts`：验证插件运行时收到实际控制地址，及插件路由在重载/停用时动态变化。
- `src-ts/plugins/aun/index.ts`、`packages/aun/plugin.json`、`plugins/aun/plugin.json`：AUN 插件的命令处理器和 capability。
- `tests-ts/aun-plugin.test.ts`：验证 AUN 命令清单、AID 操作、动态 Agent、部分完成结果。
- `packages/aun/package.json`、`packages/aun/README.md`：AUN 插件版本和打包文档。
- `src-ts/plugins/feishu/index.ts`、`packages/feishu/plugin.json`、`plugins/feishu/plugin.json`：飞书插件的命令处理器和 capability。
- `tests-ts/feishu-plugin.test.ts`：验证飞书命令、绑定和凭据脱敏。
- `packages/feishu/package.json`、`packages/feishu/README.md`：飞书插件版本和打包文档。
- `docs/superpowers/specs/2026-10-15-plugin-dynamic-cli-commands-design.md`：仅当实现需要改变已审阅协议时才修订；不得静默改变协议。

任务 1、2、3 可在各自独立 worktree 中并行。任务 2、3 必须遵守本计划中定义的 `GET/POST /api/plugins/<id>/commands` 协议以及 `PluginContext.runtime.controlUrl` 字段。合并后由任务 4 做端到端集成。

## 固定协议

- `plugin.json` 与运行时 manifest 的 `capabilities` 声明 `cli`。
- 插件在激活期间通过现有 HTTP 注册器注册同一路径的 GET 和 POST：`/api/plugins/<plugin-id>/commands`。
- GET 返回 `{ protocolVersion: 1, plugin: string, version: string, commands: [{ name: string, summary: string, usage: string, examples?: string[] }] }`。
- POST 接收 `{ protocolVersion: 1, argv: string[] }`；插件负责解析整个 argv。核心只提取自己的 `--json` 选项，`--` 后所有参数原样保留。
- 成功响应为 `{ ok: true, message: string, data?: unknown }`；错误响应为 `{ ok: false, message: string, data?: unknown }`，并使用合适的 4xx/5xx HTTP 状态。
- 核心只对已发现、`cli` capability 存在且状态为 `ready` 的插件调用命令。核心设置有限请求超时和请求/响应体上限，拒绝错误协议和无效 JSON。
- 普通模式将 message 写入 stdout；`--json` 时 stdout 只输出协议 JSON。诊断信息写入 stderr。退出码：成功 `0`，插件参数/业务错误 `2`，后台不可用、协议错误或内部错误 `1`。
- `mab start|stop|restart|update|status|pair` 等内置命令保持优先，不被插件 ID 覆盖。`mab <plugin-id> help [command]` 只读取当前插件清单，不启动插件或执行业务。
- daemon 启动 HTTP 服务后，将实际可达的 IPv4 或 IPv6 回环地址及监听端口设置给 PluginManager；插件可通过 `PluginContext.runtime.controlUrl` 调用本机现有控制 API。该字段不存在时插件命令应返回可读错误。`localhost` 使用实际解析 IP，通配监听映射为相应回环地址；具体网卡地址不支持首版动态 CLI。

## Task 1：核心通用命令协议和 CLI

**Files:**
- 修改：`src-ts/plugin.ts`
- 修改：`src-ts/plugin-manager.ts`
- 修改：`src-ts/cli.ts`
- 新建：`src-ts/cli-commands.ts`
- 修改：`tests-ts/plugin-manager.test.ts`
- 新建：`tests-ts/cli-commands.test.ts`

- [x] **Step 1: 先写 CLI 协议失败测试**

覆盖命令清单发现、插件 ID 和状态/capability 校验、GET help、argv 原样 POST、`--json` 提取、`--` 后保留、非 JSON 响应拒绝、HTTP 4xx/5xx 退出码映射、超时、请求与响应上限。使用本机临时 HTTP server 或注入 fetch，不依赖真实 daemon。

- [x] **Step 2: 运行针对性测试确认失败**

运行：`npm run build && node --test dist/tests-ts/cli-commands.test.js`

预期：因通用 CLI 模块/导出尚不存在而失败。

- [x] **Step 3: 实现最小通用 CLI 客户端**

新增 `cli-commands.ts`，只接受插件 ID、原始 argv、daemon port、JSON 模式和可替换 fetch；通过 `GET /api/plugins` 发现插件并校验 `cli`、`ready`，通过 GET 命令路由取得帮助，通过 POST 同一路由发送 `{ protocolVersion: 1, argv }`。不得拼接或执行 shell 命令。网络请求设置超时和 body 上限，响应校验 `protocolVersion`、`ok`、`message`。`cli.ts` 仅在已有内置命令判断后调用此模块，并提供核心静态 `--help`。

- [x] **Step 4: 添加实际控制地址注入测试**

在 PluginManager 测试中捕获插件 activate context；添加控制 URL 设置方法，确认 `runtime.controlUrl` 是所配置地址且默认未设置时兼容旧插件。daemon 在 `ControlServer.start()` 返回实际地址后、插件启动前设置可达的回环 URL，包含 IPv4、IPv6、localhost 和通配监听验证。

- [x] **Step 5: 运行核心针对性验证**

运行：`npm run build && node --test dist/tests-ts/cli-commands.test.js dist/tests-ts/plugin-manager.test.js`

预期：相关测试全通过；旧 daemon 顶层命令和未声明 `cli` 的插件行为不变。

## Task 2：AUN 插件命令

**Files:**
- 修改：`src-ts/plugins/aun/index.ts`
- 修改：`packages/aun/plugin.json`
- 修改：`plugins/aun/plugin.json`
- 修改：`packages/aun/package.json`、`packages/aun/README.md`
- 修改：`tests-ts/aun-plugin.test.ts`

- [x] **Step 1: 先写 AUN 命令路由测试**

验证清单包含 `status`、`list`、`agents`、`create`、`bind`、`unbind`；`list` 不泄露密钥；`agents` 只返回动态发现且 ready 的 Agent；create 参数、已有本地身份、连接失败部分结果、绑定失败部分结果；bind/unbind 复用 daemon 现有的 Agent AID API；所有失败均为结构化响应。

- [x] **Step 2: 运行 AUN 针对性测试确认失败**

运行：`npm run build && node --test dist/tests-ts/aun-plugin.test.js`

预期：命令路由及能力测试失败。

- [x] **Step 3: 实现最小 AUN 命令处理器**

在现有 AUN 插件内增加 GET/POST 固定命令路由，清单只描述实际实现的命令。POST 校验 `protocolVersion` 和字符串 argv；AID 创建复用 `identity.create`。`agents` 读取运行时 controlUrl 的 `/api/plugins`，筛选 `type === "agent" && status === "ready"`。绑定和解绑调用运行时 controlUrl 的既有 `PATCH /api/plugins/:id/aid`，让 ControlServer 复用原绑定顺序及 Agent 配置保存逻辑。缺 controlUrl 时返回明确失败。create 目标 Agent 在创建前校验；创建后连接或绑定失败时在 `data` 明确 `created: true`，避免重试造成重复注册。解绑保留 AID 身份，仅清掉绑定。不得记录敏感 argv。

- [x] **Step 4: 声明能力和升级插件版本**

将 AUN 插件 manifest capability 添加 `cli`，同步 package/bundled manifest 和 `packages/aun/package.json`、lock 中的 package version（仅当 npm package metadata 需要版本保持一致时）。更新中文 README 中的命令、Owner AID 语义和部分失败行为。

- [x] **Step 5: 运行 AUN 测试**

运行：`npm run build && node --test dist/tests-ts/aun-plugin.test.js`

预期：已有 AUN 功能和新增命令测试全通过。

## Task 3：飞书插件命令

**Files:**
- 修改：`src-ts/plugins/feishu/index.ts`
- 修改：`packages/feishu/plugin.json`
- 修改：`plugins/feishu/plugin.json`
- 修改：`packages/feishu/package.json`、`packages/feishu/README.md`
- 修改：`tests-ts/feishu-plugin.test.ts`

- [x] **Step 1: 先写飞书命令路由测试**

验证清单只声明 `status`、`list`、`agents`、`bind`、`unbind`；列表只含 app_id、状态和绑定，不含 app_secret；agents 动态读取 ready Agent 插件；bind/unbind 调用飞书插件已有 `bindBot`，验证未连接机器人和非 ready/非法 Agent 的错误；未知命令和错误 argv 返回结构化错误。

- [x] **Step 2: 运行飞书测试确认失败**

运行：`npm run build && node --test dist/tests-ts/feishu-plugin.test.js`

预期：动态命令路由和能力测试失败。

- [x] **Step 3: 实现最小飞书命令处理器**

增加 GET/POST 固定命令路由和中文清单。命令实现留在 FeishuPlugin 内；`agents` 通过 runtime.controlUrl 读取当前 plugins；绑定复用 `bindBot`，解绑只删除该机器人绑定并保留凭据；输出及错误不得包含 app_secret。首版不实现 setup、添加凭据或远程授权 CLI。

- [x] **Step 4: 声明能力并升级插件版本**

同步 Feishu runtime/package/bundled manifests 的 `cli` capability，更新 package version 及 README，确保打包后 npm 插件包含新代码和 manifest。

- [x] **Step 5: 运行飞书测试**

运行：`npm run build && node --test dist/tests-ts/feishu-plugin.test.js`

预期：已有设置、授权和机器人消息测试及新增命令测试全通过。

## Task 4：合并和同后台动态升级验收

**Files:**
- 集成 Task 1、2、3 的代码和测试。
- 视需要修改：`tests-ts/cli-commands.test.ts`、`tests-ts/plugin-manager.test.ts`、`tests-ts/bundled-package.test.ts`。
- 修改：`docs/superpowers/specs/2026-10-15-plugin-dynamic-cli-commands-design.md`，仅限实现中的澄清。

- [x] **Step 1: 合并三个独立实现并检查共享接口**

确认 AUN/Feishu routes 使用同一 `protocolVersion: 1`、同一 HTTP 路径和相同响应格式；确认 bundled manifests 与 source manifests 一致。冲突优先保留最小通用协议，不向核心增加通道 ID 判断。

- [x] **Step 2: 增加动态变化验收测试**

使用同一 PluginManager/ControlServer 实例先启动未含某个测试命令的插件，再通过插件 reload/升级后的路由注册检查命令清单变化；不重建 manager 或 daemon。停止插件后 CLI help/execute 不再将其视为 ready 命令。使用临时插件 fixture 或现有测试依赖注入，不引入生产命令注册表。

- [x] **Step 3: 执行完整验证**

运行：`npm test`

预期：TypeScript 构建、插件包构建及所有测试通过。

- [x] **Step 4: 检查最终差异**

运行：`git diff --check` 和 `git status --short --branch`。检查 package/lock version、source/bundled manifests、中文文案、命令结果脱敏，以及当前分支无意外用户改动。

## 范围外

- 不实现删除 AUN AID、直接读写 AUN 密钥库或调用 `ec` 命令。
- 不实现飞书添加机器人凭据和长时间设备授权向导；飞书 App Secret 不进入命令行参数或响应。
- 不增加插件业务命令注册表、动态可执行脚本、命令补全、远程 CLI 或命令缓存。
- 通用协议稳定后，插件新增命令仅需升级/重载插件；变更核心 argv/响应协议时才需要升级核心。


## 实施与验收记录

- 已先提交计划，再用独立 worktree 并行完成核心、AUN、飞书任务；实现经过规范复核和质量复审。
- 核心提供通用命令发现、参数转发和 JSON 输出；AUN 为 1.0.21，飞书为 1.0.5，source/bundled manifests 与包版本一致。
- 同一 PluginManager/ControlServer 的集成测试已验证：只重载插件即可增加帮助及可执行命令，停止插件后命令和路由失效。
- 审查修正覆盖 IPv6 控制地址、内置 pair 优先级、飞书并发保存、AUN 创建后首次加载失败及业务错误分类。
- 目标分支 `feat/aun-no-ec` 执行 `npm test`，158 项测试全部通过；`git diff --check` 通过。
- 未发布 npm、未推送远端，未使用真实 AUN/飞书凭据联调。具体网卡地址监听不支持首版动态 CLI，需使用回环或通配监听。
