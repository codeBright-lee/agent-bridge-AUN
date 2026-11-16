# 管理员的 Agent 调用帮助与真机验证

目标：让用户和 devproj 等 Agent 在格式不正确时直接得到 `/abhelp` 的完整 JSON 帮助，包含明确的调用规则及可复制示例；排查截图中的 bridge246 能力发现失败。

设计：复用 `managerHelp()`，保留 `commands`、`categories`、`unsupported` 字段，增加中文 `instructions` 和带完整 `command` 的 `examples`。未知命令、普通正文及附件格式错误返回同一份帮助并附 `error`；不猜目标、不执行任务。规则明确先 `/ablist`，从 `agents[].id` 选取 `callable` 为真的本机桌面，再通过消息正文发送 `/abcall`。能力发现问题先记录真实返回和原因；如需兼容 EvolCore，只修改本工程 AUN 插件及其回归测试。

- [x] 在 `tests-ts/manager.test.ts` 增加自然语言、缺参和附件提示的回归，运行构建及该测试，确认旧实现失败。
- [x] 修改 `src-ts/plugins/manager/commands.ts`、`index.ts`，同步管理插件清单版本及 `packages/manager/README.md`；在 `manager-ingress.test.ts` 核验真实入口的 JSON 帮助。
- [x] 通过 devproj 身份只读检查 bridge246 能力发现，并核对现有 AUN 实现和调用指引；有问题则补回归并修复。
- [x] 运行相关专项、完整 `npm test`、包预检和 `git diff --check`，只提交本轮文件。
- [x] 构建管理插件测试包，通过已有插件更新入口部署到 `.246`，核对完整性、版本和原授权保留。
- [x] 通过现有 AUN 名片接口为 bridge246 补充 CLI 调用介绍，保留身份及归属字段，读回验签。
- [x] 通过 devproj 实际请求自然语言、缺参、`/abhelp`、`/ablist`，从返回的例子派生无副作用的 `/abcall` 请求，确认原话题回复；记录证据并提交。

边界：不修改 EvolCore/Android，不发布 npm，不升级其它主机，不执行攻击性测试。

排查证据：devproj 的真实加密 `protocol/discover` 收到 `ok: true`、`capabilities: []`，公开新旧索引均为 404；本机 AUN 管理接口确认 manager 无 Ability 定义、未发布索引，也未配置 Ability Owner。这是 CLI 消息入口，不是已发布的图片生成 Ability；不能伪造能力或让 devproj 使用猜测路径。bridge246 原名片仅含名称，没有使用说明。通过补充名片及帮助，让调用者查询实际桌面并发送明确 `/abcall`，由 bridge 复用现有本机桌面分发和绑定，不依赖调用者手工配置桌面 AID。

回归同时发现纯空白 `/abcall` 正文会被发送给桌面，已先验证失败，再在调用前拒绝并返回完整帮助。

本地验证：管理员专项 6 项通过；完整 `npm test` 共 1941 项，1933 通过、0 失败、8 项 Windows 专用检查在 Linux 跳过。管理插件 `1.0.1-test.20261116.1` 构建、发布预检、9 个包内文件检查及隔离安装加载通过；未执行 npm 发布。

真机验收：源码提交 `59ee4737bb850343efd4aac49767e70b55516757` 已部署；9 个 Peer 用例通过，包括从帮助和 `/ablist` 选择 WorkBuddy，发送图片任务，约 30.7 秒收到图片附件并下载校验。bridge246 介绍已读回验签，公开介绍包含调用步骤；原有授权保留。详见[验收记录](../../verification/2026-11-16-manager-agent-help-246.md)。本次使用 SDK 的 devproj 身份验证链路，未重放截图中的 EvolCore 模型会话。
