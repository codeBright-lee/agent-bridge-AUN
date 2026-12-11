# 桌面聊天与手机连接实施计划

目标：修复桌面维护入口，新增按 Agent 隔离的多收件人聊天，并兼容 T3 手机扫码环境。

架构：C# 仅负责原生界面；维护 CLI 提供 chat-list/create/read/send，复用 AUN 管理员命令与原生话题路由。持久发送意图与消息凭证按身份分区；手机协议适配同一服务。

## 1. 维护入口修复

- [ ] 在 desktop/AgentBridge.Desktop.Tests/Program.cs 加入空输出旧 CLI 和扁平便携目录回归，运行 .NET 测试观察失败。
- [ ] 修改 CliClient.cs 和 BridgeLocation.cs，保留 stderr、空输出给出配套诊断、支持同目录完整维护入口。
- [ ] 运行 .NET 测试及 git diff --check。

## 2. 独立会话服务

- [ ] 新增 tests-ts/installer-desktop-chat.test.ts，覆盖多目标独立话题、管理员和绑定检查、持久化、防重复发送、部分失败及回复身份校验。
- [ ] 新增 installer/node/desktop-chat.ts；通过 existing Api.command 调用 thread create/list/history 和 message send/query，输入严格白名单，最大 32 个目标，正文最大 16 KiB。
- [ ] desktop.ts 接入聊天操作，不占用安装任务锁。运行 TypeScript 编译和专项测试。

## 3. Avalonia 聊天界面

- [ ] MainWindow.axaml 加入聊天设置页；MainWindow.Chat.cs 管理侧栏、消息和输入区勾选，切换会话不改变其它会话历史。
- [ ] 多发保留每个目标独立话题，发送后逐项显示状态并轮询原请求；历史刷新不重建正在编辑的输入。
- [ ] 扩展 CLI 探测，构建 Windows 自包含程序并运行 .NET 验证。

## 4. 手机环境兼容

- [ ] 只读核对 T3code-aun network-aun、环境描述、配对认证、orchestration 订阅与发送的实际协议。
- [ ] 在本工程实现环境/共享适配和桌面设置，手机使用原扫码入口，授权设备共享同一聊天服务。
- [ ] 覆盖二维码过期、重复配对、撤销访问和单/多 Agent 会话路由，完成手机真实闭环。

## 5. 交付

- [ ] 运行相关测试、完整 npm test、桌面构建及 git diff --check，提交本轮文件。
- [ ] 使用对应源码构建完整便携目录，复制到 .246 后核验完整性，退出旧管理器并更新桌面快捷方式。
- [ ] 真机核验所有页面、单/多 Agent 消息及独立会话，记录证据并提交验收文档。
