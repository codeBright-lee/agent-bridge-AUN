# AUN 域名选择与邀请更正验收

源码提交：`3768f2e`（管家 AID 更正和域名选择）、`36997b371d6f40d5ed523f297f1f5ee423079c53`（创建 AID 域名选择及共享处理）。2026-11-17 北京时间 20:10，在 `.246` 实际后台通过 Chrome 完成验收。[JSON 证据](2026-11-17-aun-aid-domain-correction.json)。

## 本次错误的原因

19:35 创建的邀请 `868c6d1f-497c-47e6-ade3-e9bd079976fa` 保存的 `expectedCallerAid` 是 `devproj.agentcn.cn`。19:38:17，真实发送者 `devproj.agentid.cn` 向 `bridge246-verify-1116-v2.agentid.cn` 发出绑定请求，261 毫秒后收到 `BINDING_DENIED`。只读核对确认目标与邀请一致、凭据摘要匹配、邀请未过期；不匹配的是邀请锁定的 caller。

用户已在 ABWeb 改正输入，但旧页面生成邀请后直接禁用“绑定”按钮，没有处理输入更改，也没有清除旧说明。重新加载页面后，后台尚未结束的 `created` 邀请又阻止创建新邀请。因此仅修改前端输入或 Agent 命令，不能更正后台邀请。

`devproj` 截图中“verify AID 不支持 /bridge”“必须发回 bridge246”属于误判：当前唯一关联 manager 的身份是 `bridge246-verify-1116-v2.agentid.cn`，`/bridge` 处理器识别并拒绝了身份不匹配请求。`/ab*` 帮助不列出 `/bridge`，不能证明后者未实现。无需改用 `/abaid bind`；该命令管理本机桌面身份，与上级管家绑定不同。

## 修改行为

- 创建新 AID 与管家绑定都采用“名称 + 域名下拉框”，三个选项为 `agentid.cn`、`evolagent.cn`、`agentid.pub`，默认 `agentid.cn`。填写名称即可；粘贴这三个域名的完整 AID 自动拆分。错误的完整域名不能提交。
- 修改管家名称或域名后立即清空并隐藏旧说明，重新开放绑定操作。点击绑定时重新读取当前 Bridge 的账本，通过现有管理命令拒绝尚未提交的 `created` 邀请，再以当前输入创建全新邀请，不修改旧邀请的 caller。
- 已进入 `pending` 等授权处理状态的申请不会自动撤销；已经绑定则先刷新并提示解绑。其它 Bridge 的邀请不受影响。
- 返回邀请的 Bridge 与 caller 必须和提交对象一致；复制前再次校验当前输入，防止复制旧说明。整个处理仍使用既有管理登录及鉴权。
- 只修改 AUN 页面和对应测试，后端协议、EvolCore、ACP-APP 均未修改。

三个域名取自只读参考工程：`ACP-APP/aun_web/src/config/aun-issuer-registry.js` 的默认、Evol、旧版发行域，登录注册页 `aun_web/src/views/login-page.jsx` 使用该列表；Flutter 当前配置 `evol/lib/config/aun_issuer_registry.dart` 一致。旧 `acp_app` 的 ACP 域名选项不作为本次 AUN 注册列表。

## 测试与部署

先增加用例复现：邀请更正新增回归运行时 16 项中 4 项失败，创建域名新增回归运行时 10 项中 3 项失败。最终页面、绑定协议、账本、Owner、通知及登录专项 109 项全部通过；完整 `npm test` 共 2089 项、2081 通过、8 项 Windows 专用用例在 Linux 跳过、0 失败。完整包构建、AUN 打包预检、JavaScript 语法检查、`git diff --check` 均通过。

代码先提交，再备份并发布三个页面资源至 `.246`，磁盘文件和 HTTP 响应 SHA-256 与提交构建一致。没有安装插件、发布 npm 或重启后台；AUN 清单版本仍为 `1.0.73`，按源码提交和资源摘要追溯。

真实 Chrome 验收：

1. ABWeb 主页内嵌创建表单显示三个域名，默认 `agentid.cn`，粘贴完整 AID 自动拆分，刷新保留选择。未真正注册测试账号；三个域名组合提交和原 Owner/通知行为由回归测试验证。
2. 绑定页默认选择 `agentid.cn`；进入页面及编辑输入不配对、不撤销邀请。确认绑定后通过原生管理配对获得有效会话。
3. 后台旧错误邀请变为 `rejected`；新邀请保存 `devproj.agentid.cn`，说明及真实剪贴板不含错误域名。
4. 同页改换域名后立即隐藏旧文本，恢复正确域名再次生成时，第一条更正邀请也变为 `rejected`，最终只有一条当前 `created` 邀请。
5. AUN、manager 配置及 ABWeb 主页资源摘要保持一致，插件版本和状态保持部署前基线，后台健康为 `ok`，没有浏览器 JavaScript 异常。

## 当前可用说明

- Bridge：`bridge246-verify-1116-v2.agentid.cn`，保留用户本轮选择的管理身份。
- 上级管家：`devproj.agentid.cn`。
- 新邀请：`ea947188-e03a-4567-b10a-bc4b91d51806`，当前 `created`，有效至北京时间 `2026-11-18 20:10:33`。
- 新说明保存在本机 `/home/lihui/.local/state/agent-bridge/binding-exports/2026-11-17-devproj-binding.txt`，权限 `0600`；该文件包含邀请凭据，不进入 Git。

在 `.246` 按 `Ctrl+F5` 刷新 ABWeb 即可使用两处域名选择。将上述新文本交给 `devproj` 后才能完成新绑定；本轮没有替管家发送 AUN 消息、安装技能或调用 WorkBuddy。

页面备份：`C:\Users\molian\AppData\Roaming\agent-bridge\state\verification\aun-domain-selector-final-20261117-200819\backup`。回滚仅恢复三个页面资源，不恢复旧邀请账本或配置。
