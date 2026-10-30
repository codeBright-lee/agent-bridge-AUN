# ZCode 自动启动与 AID 关联验收

日期：2026 年 10 月 29 日；分支：`feature/zcode-cdp`；主机：`molian@192.168.31.246`。

## 原因

后台仍加载核心内置 `agent-bridge-zcode@1.0.3`，ZCode 无进程、CDP 9231 未监听，插件报 `fetch failed`。关联操作要求目标插件就绪，因此 `zcode246.agentid.cn` 虽已创建，未保存到 ZCode 的绑定。先前的 1.0.4 只装在候选目录；后台重载不会把内置包升级为候选包。

## 修复

复用注册表和开始菜单查找 `ZCode.exe`，不在插件代码中固定测试用户名目录。端口拒绝连接时自动带 `--remote-debugging-address=127.0.0.1 --remote-debugging-port=9231` 启动，允许配置附加参数。重载后的旧 HTTP 连接重置仅重试一次只读发现请求；新建、恢复和输入等待编辑器解除只读。

正式验收另遇到 ZCode 真实 `[1313]` 公平使用频率限制。错误 DOM 是 `chat-error-banner`，1.0.5 补充识别并直接回传实际错误，不自动重发。

## 验证

- 1.0.4 候选从实际开始菜单/安装信息发现程序，运行于 Windows 交互会话 2；真实 AUN 首轮、重载启动、同一话题续聊均返回同一暗号，原生任务 ID 一致。
- 专项 126 项：125 通过、1 项在 Linux 跳过；完整 `npm test` 835 项：831 通过、4 项 Windows 条件测试跳过。相关 Windows 进程清理用例在 `.246` 单独运行通过，安装器的三项 Windows 用例与本次独立插件变更无关，未在远端重复运行。
- `npm run build:packages`、相关包发布预检、`npm pack` 文件清单、隔离安装加载及 `git diff --check` 通过；发布包只含预期的 15 个文件。
- npm registry 1.0.5 的完整性为 `sha512-DqRSTk6xh2R+B3mjvr53gOmr4QkFMmYzsP2kQXJC1nYAOrGo5GDjA/llWdkCpTKzjCnCPoFwhda2N5kKqSvwUA==`，SHA-1 为 `62a2af1fe9688c0a3af5bcd3e6823f18666dbded`。
- `.246` 通过管理 API 升级到 1.0.5，正式目录为 `%APPDATA%\agent-bridge\state\npm\agent-bridge-zcode\node_modules\agent-bridge-zcode`；正式安装和独立 registry 安装的全部 15 个文件 SHA-256 均一致。后台重载和再次关联都返回 `ok: true`。
- 最终 ZCode 插件和 AUN 健康为 `ready`；有效绑定为 `zcode246.agentid.cn → zcode`；ZCode 主进程带 CDP 参数，9231 只监听 `127.0.0.1`。
- 正式 daemon 普通首轮成功，第二轮受账户 1313 限流阻止。1.0.5 已实测把现有真实错误经正式 AUN 回到 Peer，期间未再次调用模型。

## 限制

不能将 1313 错误回传视为账户恢复或最终版本普通两轮对话全部通过；账户限制仍需按 ZCode 提示处理。本轮未重新验证生图、权限选择或其他主机。未升级 daemon，主工作目录的豆包等未提交变更保留。

结构化证据见同目录 `2026-10-29-zcode-startup-246.json`。
