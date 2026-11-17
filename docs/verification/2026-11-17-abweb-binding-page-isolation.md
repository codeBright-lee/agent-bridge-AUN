# ABWeb 主页通道设置恢复与绑定页面隔离

源码提交：`8c005ebf924b54cf07d0166ffecbd3bfbb27268b`。2026-11-17 北京时间 18:55，在 `.246` 实际后台完成页面部署和真实 Chrome 验收，详细结果见 [JSON 证据](2026-11-17-abweb-binding-page-isolation.json)。

## 问题与修复

ABWeb 主页通过 iframe 加载 `/abweb/channels/aun`，manager 的“绑定管家”链接打开同一路径的 `#bridge-section`。此前直接精简整个页面，导致主页内嵌通道设置也被替换成绑定页。

本轮按 URL 锚点区分两种视图：普通地址恢复原 AUN 身份列表、创建、关联及通道配置，沿用原数据加载与刷新行为；带 `#bridge-section` 的地址只显示当前 Bridge 绑定状态及绑定、解绑操作，隐藏且不初始化身份与配置管理界面。修改锚点后重新加载对应视图，现有 manager 入口无需变更。

仅修改 AUN 页面及对应回归测试；ABWeb 首页的 HTML、脚本、样式没有更改。没有修改 EvolCore、ACP-APP、绑定协议或桌面插件。

## 本地验证

- 先恢复主页回归，确认现有精简页面导致 8 项主页测试失败，再恢复原管理行为。
- 页面、插件、默认 Owner、通知及登录专项 98 项全部通过。
- 完整 `npm test`：2074 项，2066 通过、8 项 Windows 专用测试因 Linux 环境跳过、0 失败；包含完整包构建。
- AUN 发布预检通过，仅执行预检；页面脚本语法检查及 `git diff --check` 通过。

## .246 部署与浏览器验收

先提交源码，再备份远端页面，上传三个已提交构建资源，核对候选及现有文件摘要后替换。三个远端文件与实际 HTTP 200 响应内容的 SHA-256 均与提交构建一致。静态页面按请求从磁盘读取，无需重启后台。

| 页面资源 | SHA-256 |
| --- | --- |
| `index.html` | `aafc991ea57a046e9716df92dfdc6535b84b9a0f308159bbe356228dc62d083b` |
| `app.js` | `5d86fcebaecf4b2f27c8e2fa42ecf8c3c9088877431077e2e6db40ffb55b2400` |
| `style.css` | `59c94ffe5b611fd71a856868e60744a453d32a61199232e67319052e91d14db1` |

通过 SSH 隧道访问 `.246` 实际 HTTP 服务，Chrome `155.0.8059.84` 验证：

- 主页内嵌地址没有绑定锚点，显示原 AUN 身份管理，19 行身份数据加载成功，创建与配置表单可见，绑定面板隐藏且没有绑定提交处理器。
- manager 的原“绑定管家”链接打开精简视图，只列出 `bridge246.agentid.cn`，显示一个“已绑定”状态、上级管家 `devproj.agentid.cn` 和解绑按钮；不显示其它账号、桌面身份、配置表单或历史。
- 在同一页面添加、移除锚点，分别恢复正确视图；没有 JavaScript 异常，没有提交创建、绑定、解绑或配置修改请求。

部署前后 ABWeb 首页三个资源、AUN 配置、manager 配置和绑定账本摘要完全一致；15 个插件版本与健康状态保持原基线，后台健康为 `ok`，AUN 与 ABWeb 均为 `ready`。

本次是后台页面部署，没有执行插件安装、npm 发布或其他主机升级；AUN 清单版本仍为 `1.0.73`，ABWeb 仍为 `1.0.26`，应按源码提交和资源摘要追溯。未执行真实解绑重绑，现有绑定保持不变。

备份目录：`C:\Users\molian\AppData\Roaming\agent-bridge\state\verification\abweb-page-isolation-8c005eb\backup`。如需恢复，仅将其中三个页面文件复制回原 AUN 的 `dist/src-ts/plugins/aun/public/`；不恢复或覆盖 state。
