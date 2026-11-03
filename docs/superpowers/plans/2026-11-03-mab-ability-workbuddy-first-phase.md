# mab ability 与 WorkBuddy 第一期实施计划

> **执行说明：** 逐项执行本计划；代码变更在 `main` 上进行，使用测试先行。真机 Peer 闭环未通过前，不发布 npm 包或宣称第一阶段完成。

> 当前进展：完整 `npm test` 为 1175 通过、4 跳过、0 失败；`devproj.agentid.cn` 已完成隔离 Provider 的真实 AUN Discover 与确认调用。`lihui7.agentid.cn` 的本机身份缺少私钥，正式 WorkBuddy AID 的 AUN 能力管理接口在当前 `.246` daemon 返回 404，因此第一阶段仍未完成。

**目标：** 提供 `mab ability add` 本地脚手架，并通过真实 AUN Peer 验证 WorkBuddy 能力可发现、经确认调用并返回结果。

**架构：** 命令只在 mu-agent-bridge 源码仓库生成 WorkBuddy 的协议定义和 handler 草稿，并将其静态注册到插件构建；未实现的草稿保持禁用。AUN Owner 仍须单独选择已实现能力发布，AUN 只上传公开契约到 FS，不上传或执行 handler 源码。第一阶段真机验证使用已有 `agent/status/readiness`，由 `lihui7`、`devproj` 两个 Peer 分别 discover/call；个人助理调用留待后续。

**技术栈：** TypeScript、Node.js `node:test`、现有 AUN Ability 发布/确认/回投实现、npm 插件与内置包构建。

---

## 文件边界

- 修改：`src-ts/cli.ts`、`src-ts/cli-commands.ts`，增加核心 `mab ability` 子命令和帮助文本；其它未知命令仍按原流程转发插件。
- 创建：`src-ts/ability-command.ts`，集中处理本地源码根检测、参数校验和脚手架生成。
- 修改：`src-ts/plugins/workbuddy/ability/index.ts`、`src-ts/plugins/workbuddy/index.ts`，静态注册已启用模块，过滤未完成草稿。
- 修改：`tests-ts/cli-commands.test.ts` 或新增 `tests-ts/ability-command.test.ts`，覆盖 CLI 分发和本地生成边界。
- 修改：`tests-ts/agent-ability.test.ts`、`tests-ts/bundled-package.test.ts`、必要时 `scripts/build-packages.mjs`，验证启用定义可进入独立 WorkBuddy 包及内置插件包。
- 只有现有 AUN 行为出现缺陷时才修改 `src-ts/plugins/aun/`；先复用已实现的发布器、Owner 确认和操作回投。

## 第 1 步：先锁定 CLI 行为测试

- [x] 覆盖 `mab ability add workbuddy agent/example/read --name 示例读取` 能识别为本地核心命令，而不是被转发到 daemon 插件命令。
- [x] 覆盖缺参数、未知插件、非法协议 path、已有 path/目录冲突、当前目录不是源码仓库时返回明确中文错误。
- [x] 覆盖已有文件不被覆盖；失败时不留下半成品目录。
- [x] 运行 `npm run build --silent && node --test dist/tests-ts/ability-command.test.js`，确认缺少实现时测试按预期失败。

## 第 2 步：实现最小源码生成器

- [x] 实现 `mab ability add <plugin> <path> --name <名称>`，第一阶段仅接受 `workbuddy`。
- [x] 只允许从含 `src-ts/plugins/workbuddy/ability/index.ts` 的源码根运行；不在全局 npm 安装目录、state 目录或任意当前目录生成不可加载的文件。
- [x] 将输入 `path` 按协议规则完整保存在定义中；本地目录 slug 单独生成并检查冲突，不能用目录名替代协议 path。
- [x] 生成目录 `src-ts/plugins/workbuddy/ability/generated/<slug>/`，内含现有类型兼容的 definition 和 handler 草稿；草稿初始禁用且不会进入 `Plugin.abilities`。
- [x] 用明确的注册表导入生成模块；仅开发者显式启用并实现 handler 后才暴露给 AUN，避免空 handler 被误发布。
- [x] 重新运行第 1 步测试及 `npm run build --silent && node --test dist/tests-ts/ability-command.test.js`。

## 第 3 步：验证插件加载与发行包

- [x] 为 WorkBuddy 增加测试：`agent/status/readiness` 仍在，禁用草稿不会出现在插件能力列表，启用的有效模块可由 PluginManager 读取并精确调用。
- [x] 为发行包增加断言：编译后的 WorkBuddy 能力注册表及已启用模块同时存在于 `packages/workbuddy` 和 `plugins/workbuddy`；其它插件包不携带 WorkBuddy 自定义模块。
- [x] 运行 `npm run build:packages`、`node --test dist/tests-ts/agent-ability.test.js dist/tests-ts/bundled-package.test.js` 和 `git diff --check`。

## 第 4 步：真实 AUN Provider / Peer 闭环

- [x] 在指定真机上确认实际运行的 WorkBuddy 插件版本、绑定 Provider AID 与 AUN 状态；不得为测试重启不相关的桌面 Agent。（已确认 `.246` health 为 `ready`，使用隔离 Provider 验收。）
- [x] 由 AUN Owner 选择发布已有 `agent/status/readiness`，确认 AUN 先发布不可变 L3，再更新 `/.well-known/ability/index.json`，并使用匿名公开读取验证 FS 内容。（隔离 Provider 已完成并撤销。）
- [ ] 分别使用 Peer `lihui7`、`devproj` 读取 Provider L1/L3，核对 `publisher`、`path`、`definition_id` 和授权字段，再完成 `protocol/discover`。（`devproj` 已完成；`lihui7` 缺少私钥。）
- [ ] 对两个 Peer 分别发起 readiness Ability call；Owner 对每项调用明确确认；核对 Provider 实际执行、`call_id` / `operation_id` 关联及 Peer 收到 `ready` 结果。（`devproj` 已完成；`lihui7` 未完成。）
- [x] 若任一 Peer 只能看到本地或缓存数据、未收到在线 discover/调用结果，第一阶段验收失败；查明 AUN、FS、Owner 确认或结果回投的具体阶段后再继续。（本次 `devproj` 为在线回投；阶段仍因 `lihui7` 缺少私钥而未完成。）

## 第 5 步：完整门禁与交付

- [x] 运行 `npm test`、`npm run build:packages`、`git diff --check`；如测试失败先修复，不进行发布。（1179 项：1175 通过、4 个 Windows 专项在 Linux 跳过、0 失败。）
- [ ] 对照 `ability-open-protocol-v1.md` 复查路径、L1/L3、授权、确认和结果字段；对照本计划检查真机证据。
- [x] 本阶段不发布 `agent-bridge-workbuddy` 或 daemon 到 npm；用户另行要求发布时，再对照 registry、主线和测试主机版本执行项目 npm 发布门槛。

## 验收边界

源码模板生成成功不等于 handler 已实现；handler 已编译不等于 AUN 已发布；FS 有 L1/L3 不等于 Peer 当前在线。只有 `lihui7` 和 `devproj` 两个真实 Peer 均完成发现、Owner 确认调用并收到结果，第一阶段才算完成。个人助理消费、聊天/媒体任务能力、其它桌面 Agent 模板及动态下载执行不属于本计划。
