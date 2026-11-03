# mab ability 与 WorkBuddy 第一期实施计划

> **执行说明：** 逐项执行本计划；代码变更在 `main` 上进行，使用测试先行。真机 Peer 闭环未通过前，不发布 npm 包或宣称第一阶段完成。

> 当前进展：隔离 Provider 的结果只保留为历史技术检查，不再作为正式验收。按照用户分工，自动验收固定使用 `devproj.agentid.cn → .246 的 209530905.agentid.cn`；`lihui7.agentid.cn` 由用户自己测试。正式 AID 已完成 Owner 证明、FS 发布、在线 Discover 和 readiness 调用，第一阶段的自动真机闭环已完成。

**目标：** 提供 `mab ability add` 本地脚手架，并通过真实 AUN Peer 验证 WorkBuddy 能力可发现、经确认调用并返回结果。

**架构：** 命令只在 mu-agent-bridge 源码仓库生成 WorkBuddy 的协议定义和 handler 草稿，并将其静态注册到插件构建；未实现的草稿保持禁用。AUN Owner 仍须单独选择已实现能力发布，AUN 只上传公开契约到 FS，不上传或执行 handler 源码。第一阶段真机验证使用已有 `agent/status/readiness`，我们用 `devproj` discover/call，用户用 `lihui7` 自行验收；正式 Owner 保持 `lihui7`，不为测试更改 Owner 或注册替代 AID。个人助理调用留待后续。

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

- [x] 在指定真机上确认实际运行的 WorkBuddy 插件版本、绑定 Provider AID 与 AUN 状态；不得为测试重启不相关的桌面 Agent。（正式 AID 为 `209530905.agentid.cn`，真实 `devproj` 已收到普通聊天正确加密回包。）
- [x] 部署前通过干净主线的完整测试、包预检、隔离安装和加载；保留原安装位置、状态目录及回滚备份。
- [x] 由真实 Owner `lihui7` 完成加密挑战，发布正式 AID 的 `agent/status/readiness`；确认先写 L3，再更新公开 L1。
- [x] 使用真实 `devproj` 匿名读取正式 Provider L1/L3，并收到带本轮关联字段的 `protocol/discover` 回包。
- [x] 使用真实 `devproj` 发起 readiness 调用，在真实管理会话逐项确认，并收到正式 Provider 加密 `ready` 结果；用户自行进行 `lihui7` Peer 验收。
- [x] 正式脚本固定已有 Provider 和 Peer，使用实际 daemon API、PluginManager 和 WorkBuddy handler；遇到 404、缺少正式绑定或只有公开身份资料时失败退出，不降级成临时 Provider 或替代宿主。

## 第 5 步：完整门禁与交付

- [x] 运行 `npm test`、`npm run build:packages`、`git diff --check`；如测试失败先修复，不进行发布。（干净 main 候选：1177 项，1173 通过、4 个 Windows 专项在 Linux 跳过、0 失败；专项和包预检通过。）
- [x] 对照 `ability-open-protocol-v1.md` 复查路径、L1/L3、授权、确认和结果字段；对照本计划检查真机证据。
- [x] 本阶段不发布 `agent-bridge-workbuddy` 或 daemon 到 npm；用户另行要求发布时，再对照 registry、主线和测试主机版本执行项目 npm 发布门槛。

## 验收边界

源码模板生成成功不等于 handler 已实现；handler 已编译不等于 AUN 已发布；FS 有 L1/L3 不等于 Peer 当前在线。正式自动验收以 `devproj → 209530905.agentid.cn` 完成发现、Owner 确认调用并收到结果为准；`lihui7` 的用户验收单独记录，不能伪造为已通过。普通聊天、临时 Provider 和替代宿主的结果均不能代替正式 Ability 验收。个人助理消费、聊天/媒体任务能力、其它桌面 Agent 模板及动态下载执行不属于本计划。
