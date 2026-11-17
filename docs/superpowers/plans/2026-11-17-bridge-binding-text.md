# Bridge 绑定文本与原生技能登记计划

**目标：** 管家读取普通绑定说明文本后，完成认证绑定，并使用所在环境已有的授权接口登记下一次可发现的长期技能；临时输入无需是已安装技能。

**依据：** 用户提供的《已有 Agent 在 Owner 聊天中创建 Skill：调用、保存与权限》，以及本机 devproj 的实际安装与新会话发现记录。EvolCore、ACP-APP 保持只读；不新增远程 `skill` Menu，不扩大权限。

**方案：** 复用现有 `temporarySkill` 返回字段作为纯文本说明，增加网页文本复制入口，保留原下载兼容。绑定回包和长期技能复用同一段原生登记说明。EvolCore 使用内置 `ec-skill` 模板、正式 `ec skill` 命令、Agent 开关与刷新索引；普通 Owner 与 daemonowner 权限分开说明。Bridge 回包的 visitor/readonly 任务不能继承原 Owner 授权。

## 文件与步骤

- [x] 在 `tests-ts/aun-bridge-binding.test.ts`、`aun-bridge-protocol.test.ts`、`aun-bridge-page.test.ts` 增加回归并确认失败：完整说明可复制、合法原生命令未被禁止、未虚构远程创建接口。
- [x] 修改 `src-ts/plugins/aun/bridge-binding.ts`、`index.ts`、`public/app.js` 和 `public/index.html`，复用现有邀请及复制逻辑；不改共享核心或桌面插件。
- [ ] 运行 AUN 专项、完整 `npm test`、构建与 `git diff --check`，将本轮文件提交到 main。
- [ ] 将对应提交的 AUN 验证包部署 `.246`，检查实际加载文件摘要与页面入口；本轮不发布 npm。
- [ ] 继续真实调用验收：确认 devproj 已登记技能，新会话自行发现；只在旧任务已终止后，以新校验串调用 WorkBuddy，核对桌面及 AUN 终态，再由 devproj 报告 ready。
- [ ] 更新真实验证文档、提交并推送 main，记录任何未验范围与运行环境问题。

## 边界

`personal/skills/` 单独保存不会进入官方索引，不能当作自动发现已完成。绑定文本不携带主机安装权限；原生权限拒绝后不能换脚本、改环境变量或手工写受管开关来绕过。安装不使用 `--enable` 或本机级启用；仅当前 Agent 启用。邀请凭据不提交。

## 本地验证

新增回归首次运行：97 项中 94 通过、3 失败，失败点分别为绑定文本原生命令说明、页面完整文本复制、bound 回包登记说明。修改后 97 项专项全部通过。最终完整 `npm test`：2097 项，2089 通过、8 项 Windows 专用测试在 Linux 跳过、0 失败；构建由 `npm test` 完整运行。日志保存在 `/tmp/bridge-binding-text-{red,green,final-test}.log`，未提交运行日志。
