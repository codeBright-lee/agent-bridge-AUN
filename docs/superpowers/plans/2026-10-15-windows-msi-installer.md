# Windows MSI 安装器实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 提供可双击安装的 Windows MSI 和中文配置向导，完成 Node/npm 安装、AID 选择或创建、四类 Agent 关联、启动与消息往返验证。

**Architecture:** MSI 由 WiX Toolset 构建，安装最小启动器及 PowerShell 向导；启动器检查 Node.js 并调用 npm 安装正式包。向导通过本机 `mab` CLI 和 HTTP chat 接口复用 AUN/插件运行时，卸载只删除安装器自己的文件。

**Tech Stack:** WiX Toolset、PowerShell、Node.js CLI、现有 npm 插件包。

---

### 任务 1：定义安装向导可用的验证接口

**文件：**
- 修改：`src-ts/cli-commands.ts`
- 测试：`tests-ts/cli-commands.test.ts`
- 修改：`src-ts/control-server.ts`（如果现有 HTTP API 不支持 AUN/Agent 验证所需的本机调用）

- [ ] 先增加 CLI 测试，规定本机命令能向选定 Agent 发送指定文本，并返回回复文本，不回显 AID 密钥或配置。
- [ ] 运行针对性测试确认缺少接口时失败。
- [ ] 最小实现本机受限的验证命令，复用现有插件调用代理和 ready 检查。
- [ ] 验证参数格式错误、插件未就绪、空回复和超时均以非零状态失败。

### 任务 2：实现中文 Windows 安装向导

**文件：**
- 新建：`installer/setup.ps1`
- 新建：`installer/launch.cmd`
- 视接口结果修改：`src-ts/plugins/aun/index.ts`

- [ ] 在 Windows 上检查 Node.js 版本，缺失或低于 22.16 时以官方安装程序安装，安装失败则停止并给出中文错误。
- [ ] npm 全局安装 `mu-agent-bridge@latest`，并确认 `mab` 可调用。
- [ ] 检查 `EVOLCORE_HOME`、`AUN_HOME`、默认 `%USERPROFILE%\.evolcore` 中的目录和可连接 AID；只有存在 AUN 相关数据且 AID 可连接时，才列出已有 AID 供选择。
- [ ] 没有可用 AID 时询问新 AID、Owner AID；检查已有 AID，防止重复创建。
- [ ] 只列出已安装且状态 ready 的 `qwenwork`、`doubao`、`workbuddy`、`dsh`。
- [ ] 选择 Agent 后复用 `mab aun bind/create`，启动对应服务并检查健康状态。
- [ ] CDP Agent 由现有插件启动客户端；DSH 使用内置插件，不扫描桌面 CDP。
- [ ] 使用唯一测试文本经所选 Agent 发消息并检查非空回复，成功后输出 AID、Agent、验证状态；错误信息禁止包含敏感密钥。

### 任务 3：构建 MSI

**文件：**
- 新建：`installer/Product.wxs`
- 新建：`scripts/build-installer.ps1`
- 修改：`package.json`
- 新建：`tests-ts/installer-assets.test.ts`

- [ ] 增加构建输入检查，缺 WiX 工具时清晰失败，不下载或执行不受信任构建工具。
- [ ] WiX 安装 MSI 文件、CMD 入口和 PowerShell 向导；提供开始菜单入口。
- [ ] 设置标准卸载注册信息；卸载只移除 MSI 所有文件，不移除用户数据和全局 npm 包。
- [ ] 构建输出写入 `dist/installer/mu-agent-bridge.msi`。
- [ ] 加入脚本/资源存在性测试与 `git diff --check`。

### 任务 4：Windows 验证

**验证：**
- 安装并运行：`msiexec /i dist/installer/mu-agent-bridge.msi`
- 检查 Node 版本、`mab status`、AID 列表、四类 Agent 发现结果。
- 对该机实际安装的 Agent 完成消息往返测试；没有安装或未登录的客户端记录为未验证，不报告成功。
- 卸载后确认用户 AID 密钥库仍在。

在 Windows 测试机 `192.168.31.192` 使用获授权的 SSH 登录方式构建和测试；不将口令、密钥或令牌写入仓库。
