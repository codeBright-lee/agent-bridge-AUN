# Channel 插件自主管理页面实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 安装并启动新的 Channel 插件后，ABWeb 自动显示其独立设置页面，AUN 与飞书设置由各自插件提供。

**Architecture:** `plugin.json.managementPage` 声明同源页面路径；插件用已有 HTTP 路由注册页面及管理接口。ABWeb 从 `/api/plugins` 动态生成 Channel 标签，并在同源 iframe 中加载插件页面。原 AID API 保留供旧客户端使用。

**Tech Stack:** TypeScript、Node.js HTTP、原生 HTML/CSS/JavaScript、Node test、现有插件管理器与构建脚本。

---

### Task 1：清单契约与动态 Channel 标签

**Files:** `src-ts/plugin-manifest.ts`、`src-ts/plugins/abweb/public/app.ts`、`src-ts/plugins/abweb/public/index.html`、`src-ts/plugins/abweb/public/style.css`、`tests-ts/plugin-catalog.test.ts`、`tests-ts/abweb-plugin.test.ts`

- [ ] 在清单测试中验证 `managementPage` 仅接受对应 Channel 的 `/abweb/channels/<id>`；运行测试确认失败。
- [ ] 扩展 `PluginManifest` 与 `validateManifest`，原样返回有效页面路径，拒绝外部 URL、路径穿越和非 Channel 声明；运行测试确认通过。
- [ ] 在 ABWeb 页面增加 Channel 二级标签容器，从 `/api/plugins` 中筛选 Channel，不引用具体插件 ID。已就绪且有页面时显示 iframe；其它状态显示错误和启动入口。
- [ ] 删除 ABWeb 中 AUN 专用的 AID 表格、创建表单及 `/api/aids` 请求；保留通用插件、通信和日志视图。更新 ABWeb 页面测试并验证。
- [ ] `git diff --check`，提交 `新增 Channel 动态设置入口`。

### Task 2：AUN 插件自带身份页面

**Files:** `src-ts/plugins/aun/index.ts`、`src-ts/plugins/aun/public/index.html`、`src-ts/plugins/aun/public/app.js`、`src-ts/plugins/aun/public/style.css`、`plugins/aun/plugin.json`、`packages/aun/plugin.json`、`tests-ts/aun-plugin.test.ts`

- [ ] 测试 AUN 注册页面与静态资源、GET 身份列表、POST 创建 AID 及 PATCH 绑定接口；验证停止后路由注销。
- [ ] 在 AUN 插件中注册 `/abweb/channels/aun` 页面与 `/api/plugins/aun/identities`、`/api/plugins/aun/bind`；身份数据复用现有 `identity.list()` 和本地 AID 扫描，绑定复用 `identity.bind()`。
- [ ] AUN 页面显示来源分组、已连接 AID、Owner AID 创建、Agent 关联及错误；调用自己的接口和通用 `/api/plugins`。旧 `/api/aids` 与 `/api/plugins/:id/aid` 不删除。
- [ ] 为 AUN 两份清单声明 `managementPage`；运行 AUN 与控制 API 测试，检查秘密值不进入页面响应。
- [ ] `git diff --check`，提交 `将 AUN 身份设置迁入通道插件`。

### Task 3：飞书插件自带授权与配置页面

**Files:** `src-ts/plugins/feishu/index.ts`、`src-ts/plugins/feishu/public/index.html`、`src-ts/plugins/feishu/public/app.js`、`src-ts/plugins/feishu/public/style.css`、`plugins/feishu/plugin.json`、`packages/feishu/plugin.json`、`tests-ts/feishu-plugin.test.ts`

- [ ] 测试飞书页面、授权开始与轮询、配置读取不回显 `app_secret`、Agent 绑定和停止后的路由注销。
- [ ] 飞书插件提供设置页与状态接口；页面调用现有 `setup/begin`、`setup/poll`、机器人配置路由，支持手动填写凭据、关联 Agent、重载及健康显示。
- [ ] 将飞书清单能力改为实际支持的 `channel.bot.setup`，为两份清单声明 `managementPage`；页面不使用 AID 字段。
- [ ] 运行飞书插件测试，覆盖等待、完成、拒绝、过期和接口失败的界面状态。
- [ ] `git diff --check`，提交 `将飞书授权设置迁入通道插件`。

### Task 4：打包、兼容与整体验证

**Files:** `scripts/build-web.mjs`、`scripts/build-packages.mjs`、`tests-ts/platform-integration.test.ts`、`docs/superpowers/specs/2026-10-10-channel-management-pages-design.md`

- [ ] 构建时把 AUN、飞书页面复制到各自编译目录，再由插件包脚本复制进入独立 npm 包；用 `npm pack --dry-run --json` 检查文件。
- [ ] 集成测试验证 `/api/plugins` 返回页面路径、任意新 Channel 可见、AUN/飞书页面可访问、插件停止后路由返回 404、旧 AID API 仍可用。
- [ ] 运行 `npm test`、`npm run build:packages`、`git diff --check`；记录未连接真实 AUN/飞书服务的验证边界。
- [ ] 中文提交 `验证 Channel 管理页面与插件包兼容性`。
