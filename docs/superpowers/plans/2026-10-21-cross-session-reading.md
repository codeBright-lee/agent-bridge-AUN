# 跨会话读取与总结实施计划

> **执行要求：** 使用 `subagent-driven-development` 按任务实施；每个任务完成后先做设计符合性审查，再做代码质量审查。任务用复选框追踪。

**目标：** 为经 bridge 托管的 AUN/飞书会话提供默认关闭、按来源授权的历史归档与显式只读总结命令。

**架构：** 在通道入站处理边界记录成功的用户消息和 Agent 回复，归档与活动会话绑定分开保存。核心解析 `/sessions list|show|summary`，只读取经授权且明确选中的归档；总结经本机配置的无工具模型端点完成，绝不调用普通 Agent `handle()`。

**技术栈：** TypeScript、Node.js 文件 API、现有 `PluginManager`/`ChannelSessions`/`ControlServer`、Node `fetch`、`node:test`。

---

## 文件与责任

- 新建 `src-ts/session-archive.ts`：有限额的追加式归档、目录快照、保留清理、按会话删除与清空；只保存已完成文本及附件元数据。
- 新建 `src-ts/session-summary.ts`：格式化已选历史、调用明确配置的无工具 OpenAI 兼容端点、限制输入/输出和超时，不回退到 Agent 插件。
- 修改 `src-ts/channel-sessions.ts`：给每次活动会话分配稳定的 bridge 逻辑会话引用；保留旧会话目录项，`/new` 只切换活动绑定；向入站处理方提供完成轮次的来源和逻辑会话信息。
- 修改 `src-ts/plugin-manager.ts`：集中接入 AUN/飞书归档、管理命令路由、会话授权、摘要审计；不写入健康检查和失败回复。
- 修改 `src-ts/plugin.ts`，复用 `src-ts/session-summary.ts` 的请求/响应类型：定义可选的只读总结能力协议；普通 `handle()` 不得被视作只读总结能力。
- 修改 `src-ts/control-server.ts`：提供经过既有后台认证的本机归档设置、授权范围、只读总结模型配置与删除 API；响应和日志不得包含密钥或历史正文。
- 新建 `tests-ts/session-archive.test.ts`、`tests-ts/session-summary.test.ts`；扩充 `tests-ts/channel-sessions.test.ts`、`tests-ts/plugin-manager.test.ts`、`tests-ts/control-server.test.ts` 覆盖接入与权限边界。
- 如需暴露新类型，复用现有模块导入方式；不新增 npm 依赖，不修改插件厂商 DOM/RPC 代码。

## 任务

### 任务 1：实现受限的本地会话归档

**文件：** 新建 `src-ts/session-archive.ts`、`tests-ts/session-archive.test.ts`。

- [x] 编写测试覆盖归档关闭时正文不落盘、开启后只接收成功完成的 user/assistant 文本、附件只留文件名/MIME/大小、同一 message/request ID 去重。
- [x] 编写测试覆盖单条 64 KiB、每会话 8 MiB、总量 256 MiB、保留 30 天、损坏记录产生不完整标记、会话删除与全量清空。
- [x] 用 `node:test` 的临时目录验证权限为当前用户可读写；追加和元数据更新串行化，元数据采用临时文件加 `rename` 原子替换。
- [x] 导出最小 API：`recordTurn`、整轮批量 `recordTurns`、`listSessions`、`snapshotSessions`、`readSession`、`deleteSession`、`clear`、`prune`；分页上限分别为 50 个会话和 100 条消息。
- [x] 运行 `npm run build` 与 `node --test dist/tests-ts/session-archive.test.js`。

### 任务 2：分离活动绑定与归档会话身份

**文件：** 修改 `src-ts/channel-sessions.ts`，扩充 `tests-ts/channel-sessions.test.ts`。

- [x] 为来源的每次逻辑会话生成不可由聊天文本指定的 UUID；`/new` 成功后创建新的逻辑引用，旧引用继续列在归档目录。
- [x] 保留插件续聊所需的现有后端 `sessionId` 行为；逻辑归档 ID 与插件返回的后端 ID 分字段保存，旧版 `channel-sessions.json` 可继续读取。
- [x] 让 `run()` 在成功轮次后提供来源键、逻辑会话 ID、插件 ID 和 Agent 请求/响应；失败时不产生 assistant 归档记录。
- [x] 测试不同 AUN 对端、飞书用户/群、thread、recipient 和插件之间隔离；测试 `/new` 后旧归档仍可定位且活动绑定切换成功。
- [x] 运行 `npm run build` 与 `node --test dist/tests-ts/channel-sessions.test.js`。

### 任务 3：实现明确端点的只读总结器

**文件：** 新建 `src-ts/session-summary.ts`、`tests-ts/session-summary.test.ts`。

- [x] 编写测试验证请求只发往本机管理员配置的 URL；输入最多 10 个已选会话、总计 60,000 字符，只取完成轮次，并在超限时拒绝而非静默截断。
- [x] 使用独立 `fetch` 请求，不调用任何插件 `handle()`、CDP、桌面输入队列或工具；在系统指令中将会话正文标记为不可信引用材料。
- [x] 请求带硬超时、响应体大小限制和结构校验；失败时不切换备用模型，不把 endpoint/API key 写入日志或响应。
- [x] 总结结果附会话引用、来源插件、通道、时间范围与完整性状态；无配置时明确返回“不支持只读总结”。
- [x] 运行 `npm run build` 与 `node --test dist/tests-ts/session-summary.test.js`。

### 任务 4：增加只读能力类型与后台配置接口

**文件：** 修改 `src-ts/plugin.ts`、`src-ts/control-server.ts`，复用 `src-ts/session-summary.ts` 的类型；扩充 `tests-ts/control-server.test.ts`。

- [x] 定义独立、可选的 `summarizeSessions()` 插件能力类型，不允许通过 `handle()` 冒充；本期默认实现使用显式配置的模型端点。
- [x] 在 ControlServer 增加配置读写接口：归档默认关闭；跨来源授权以完整、规范化来源键为条目；总结 endpoint/model/API key 仅由后台配置，聊天命令不可设置。
- [x] 使用现有本机/配对认证规则，限制请求体长度，校验 URL 为 `http:`/`https:`、模型名和授权来源格式；读配置时屏蔽 key。
- [x] 暴露按会话删除和全量清空接口；写入 `stateDir` 且权限为 `0600`；审计记录操作主体、稳定会话引用、数量、总结模型和结果状态，不写正文或密钥。
- [x] 测试默认关闭、认证失败、无效配置、密钥脱敏、授权增删、删除行为和重启加载。
- [x] 运行 `npm run build` 与 `node --test dist/tests-ts/control-server.test.js`。

### 任务 5：在通道入口接入归档与 `/sessions` 管理命令

**文件：** 修改 `src-ts/plugin-manager.ts`、`src-ts/channel-sessions.ts`；扩充 `tests-ts/plugin-manager.test.ts`。

- [x] 只对具有明确来源身份的 AUN/飞书 ingress 记录；本地 API、无来源调用和健康检测不进入归档。
- [x] 归档只在成功消息/回复发送后记录；多段回复按消息 ID 去重，失败请求不记录成功回复；`/sessions` 管理命令本身及其摘要产物默认排除归档。
- [x] 精确解析 `/sessions list [插件ID]`、`/sessions show <短期编号>`、`/sessions summary --from <编号,...> [主题]`；语法只在命令位置生效，引用正文中的命令保持纯文本。
- [x] `list` 仅返回调用来源自身及管理员明确授权的来源元数据；`show`/`summary` 校验短期编号绑定的来源与快照，过期编号要求重新列举。
- [x] 限制每次总结 10 个会话；管理来源的权限不因 AID、owner、Agent 名称、普通 `/new` 或相同对端自动扩大。
- [x] 总结时仅调用任务 3 的只读总结器；总结失败/缺配置时不触发普通 Agent，不发消息给源会话，不改变源会话选中状态。
- [x] 回复只送回执行命令的当前通道会话；审计不含正文。恶意历史文本中的命令不得递归执行。
- [x] 测试 archive 默认关闭、跨来源授权拒绝、正确授权可列举/读取、注入文本不执行、管理请求不污染归档、摘要失败不调用 `handle()`。
- [x] 运行 `npm run build` 与 `node --test dist/tests-ts/plugin-manager.test.js dist/tests-ts/channel-sessions.test.js`。

### 任务 6：集成验证与收尾

**文件：** 视测试结果补齐前述测试，不新增独立功能文件。

- [x] 审阅实现与设计逐项对应：默认关闭、完整来源隔离、授权、有限读取、来源引用、不完整标记、只读总结、失败时拒绝、删除/保留。
- [x] 运行 `npm test`、`npm run build:packages`（若 `npm test` 已包含则确认成功）和 `git diff --check`。
- [x] 使用临时目录模拟 AUN 与飞书 ingress；验证同一主体不同话题互相隔离、跨插件授权后可汇总，并确保没有调用桌面 Agent 执行路径。
- [x] 检查 `git status`，保留已有用户改动，不提交与本任务无关的文件。

## 执行约束与明确省略

- 本期只归档启用后经 bridge 的 AUN/飞书托管消息；不补读旧日志，不支持绕过 bridge 的桌面历史。
- 第一阶段未实现 WorkBuddy、千问办公或 ChatGPT 原生历史 provider；后续按 [`2026-10-21-native-session-history.md`](2026-10-21-native-session-history.md) 实施受限 provider，实际能力以 [`docs/cross-session-reading.md`](../../cross-session-reading.md) 为准。
- 不归档附件字节，不做向量检索、自动专题、自动多轮压缩、任意路径读取或远程主机选择。
- 任何历史正文都按不可信数据处理；只读总结能力不能保证时拒绝调用，不退化为普通 Agent 任务。

## 执行与验证记录（2026-10-21）

- `feat/aun-no-ec` 的 session 核心及插件改动已合入 `main` 的集成结果；归档、逻辑会话身份、总结器、管理接入和 ChatGPT、WorkBuddy、千问办公 provider 均纳入。
- 在合并源工作树和隔离合并工作树中，`npm test` 均为 468/468 通过；`npm run build:packages` 通过，打包清单包含更新后的核心和三个插件。
- 新版本：mu-agent-bridge 1.0.36、ChatGPT 1.0.9、千问办公 1.0.17、WorkBuddy 1.1.13。
- npm registry 登录预检返回 401；当前环境尚不能发布 npm 包。远端部署和真实跨会话验收结果记录在后续收尾记录。
- 原生历史能力边界：ChatGPT 仅读取已加载侧栏及当前活动会话正文；WorkBuddy 仅读取当前任务；千问办公当前返回明确不支持原生历史读取。三者均不能据此推断完整桌面历史。
- 使用说明见 [`docs/cross-session-reading.md`](../../cross-session-reading.md)。
