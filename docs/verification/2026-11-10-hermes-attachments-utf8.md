# Hermes 原生附件与中文编码真机验收

## 结论与故障层次

首版返回“不支持接收附件”是本工程 Hermes 插件关闭了 `attachmentInput`，且仅转发文字；请求在插件入口被拒绝，尚未进入 Hermes Desktop 或模型。因此不能据此判断桌面或 DeepSeek 不支持附件。

官方网关原生支持文件及图片。文件通过 `file.attach` 暂存，将返回的 `ref_text` 合并进下一条提示词；图片通过 `image.attach_bytes` 暂存，将返回的路径和 MIME 随 `prompt.submit.attachments` 提交。Hermes 官方媒体入口验证路径、类型和大小，再由模型能力路由选择原生图像输入或辅助视觉处理。本插件复用以上接口，不修改第三方源码。

已将插件升级为 1.0.1，输入附件沿用工程现有校验；全部暂存成功才提交一次提示词，暂存失败不会提交部分任务。模型维持用户要求的 `deepseek-v4.1-flash`，真实图片识别成功，无需另换模型。默认模型的协议及认证配置参见同目录 `2026-11-10-hermes-aun-deepseek.md`。

## 中文问号的原因与处理

用户截图中的测试标题及提问已在发送时变成 ASCII 问号：验收脚本经 Windows PowerShell 5 的默认 ASCII 管道将中文交给 Python。界面其它中文和模型回复可正常显示，故不是桌面字体问题。

验收入口现显式设置 PowerShell `$OutputEncoding` 和控制台编码为 UTF-8；插件也明确设置 Node stdin 写入编码及 Python stdin/stdout 编码为 UTF-8。回归测试覆盖中文标题、正文、文件名、emoji 和跨输出块长回复。

已通过官方 `session.mutate` 将截图中的文件、图片及模型验收三个标题恢复中文。历史正文原字节已经变为 `?`，无法通过重新解码恢复；保留历史，并在原文件和图片会话补发正确中文问题。另通过 AUN 新建中文验收会话，核对官方会话快照确实保存中文，避免仅以终端输出推断成功。

## 版本与部署

- 隔离工作树：`.worktrees/hermes-attachments`，分支 `fix/hermes-attachments`。
- 实现提交：`1deeebc7533e55e86e31cb93efb87b41b1ba33a1`；本地验证及提交后，才部署 `.246`。
- 插件版本：`agent-bridge-hermes@1.0.1`。
- tarball SHA-512：`a3d2dcc085b57e911341587d44ad6dd86acee67a950316934e868b12eaf03ce21dae4e0a08fdc698885f85116f775d9f909d151bfde4720a5a9227bb6503d84f`。
- 使用现有插件升级接口部署本地候选包；插件健康状态 `ready`，daemon PID 为 `10028`。部署后逐文件散列与验收 tarball 解包内容一致。
- 未发布 npm，未合入主线。

## 验证结果

本地新增回归先复现旧实现失败，再验证修复。Hermes 与内置包专项 10/10 通过；完整 `npm test` 共 1544 项，1537 通过、0 失败、7 项既有平台条件跳过。`npm run build:packages`、打包预检、隔离安装并实际加载插件及 `git diff --check` 均通过。

真实链路为 `devproj.agentid.cn → hms246.agentid.cn → Hermes Desktop → DeepSeek → AUN 加密回包`，不是模拟调用。文件、图片及中文三项均通过，精简证据保存在 `2026-11-10-hermes-attachments-aun.json`：

- 中文文件：完整读出唯一标记 `HERMES_FILE_1794282326499` 与“春风送暖，文件可读”。
- 图片：正确回答左红右蓝及 `HERMES IMAGE 2846`。
- 中文：原样返回“中文编码验收通过📎”。
- 三项回包发送方均为 `hms246.agentid.cn`，且 `encrypted=true`。

官方会话快照与原会话补发结果见 `2026-11-10-hermes-utf8-storage.json`；远端原始记录位于 Hermes 的 `logs/agent-bridge-utf8-storage-verification.json`。

## 边界

本次支持附件输入及文字回答，未实现模型生成文件或图片的附件回传。工程输入上限为 8 件、单件 32 MiB、总计 64 MiB，Hermes 自身更严格的限制仍适用。未执行攻击性测试，也没有强改用户历史正文、自动批准工具或自动重试已提交任务。
