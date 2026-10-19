# ChatGPT/Codex 与 AUN 图片测试

测试日期：2026-10-19。分支 `chatGPT-pic-gen`，基于当时最新的 `origin/main`（`c6bc3a0`），使用独立工作区，未带入主工作区的未提交修改。

## 远程连接

- 主机：`m2lih@100.98.44.120`，SSH 密钥认证成功。
- ChatGPT/Codex：远程 CDP `9230`，通过已有隧道的本机 `19230` 访问。

## ChatGPT Work 实测

在远程应用从 Codex 切换到 ChatGPT Work，以空白会话发送：

> 这是图片生成与回传测试。请使用图片生成工具生成一张正方形图片：一只橘猫宇航员站在月球上，背景是蓝色地球，温暖柔和的童书插画风格，不要任何文字。请实际生成并在对话中显示图片，不要只返回提示词或 SVG 代码。

复用了已有 `ChatgptCdpClient.direct`。应用最终回复“当前对话没有提供图片生成工具，因此我无法实际生成并回传图片”，页面图片数量为零。本次未验证成功生成 ChatGPT 图片，也未调用需要 API Key 的备用方案。

测试后已恢复 Codex 模式、原有项目选择和未发送草稿，未发送原草稿。

## AUN 图片消息测试

对端 AID 为 `devproj.agentid.cn`，远程目标为 `codexapp.agentid.cn`；目标在线，并已关联 `chatgpt` 插件。本分支只进行 ChatGPT/Codex 相关测试。

测试使用独立生成的 PNG 校验图片，不依赖任何其他桌面 AI 应用。

使用现有 `ec msg send --file --as image`，不修改共享路由或其他插件，也不依赖 ChatGPT 生图工具：

```bash
ec msg send devproj.agentid.cn codexapp.agentid.cn --file docs/assets/chatgpt-aun-image-test.png --as image --app chatgpt-pic-gen-test --format json
```

- 发送方向 `devproj → codexapp`：消息 ID `m-20e295d5f8074306a003544e12865d2d`，返回 `delivered`。
- 将同一测试文件复制到远程，再从 `codexapp → devproj` 发送：消息 ID `m-260e1d228c31465f80f33c0a49ee1cad`，返回 `delivered`。
- 使用独立 `chatgpt-pic-gen-verify` 应用通道拉取 `devproj` 收件箱，确认收到后一条消息，类型为 `image`、`encrypted: true`，且包含完整附件元数据：`owner_aid`、`object_key`、`content_type`、`filename`、`size_bytes`、`sha256`。未确认或消费业务通道的消息。
- 以 `devproj` 身份从 `codexapp` 存储下载该附件，43,778 字节，PNG 尺寸 1024×768；与发送文件逐字节一致，SHA-256 为 `928052900e19ae415a9863865d65151b60bdf33a5f4214e425295a2ece2bca2d`。

![AUN 图片消息测试](assets/chatgpt-aun-image-test.png)

结论：AUN 协议和存储已支持本次图片附件的发送、解密接收及下载。用户可在 `devproj.agentid.cn` 与 `codexapp.agentid.cn` 的会话查看图片；本次没有获取用户 AUN 客户端的截图，因此不宣称已经验证该客户端的图片渲染。

桥接自动转发仍有明确限制：当前 `normalizeAunMessage` 对无文本图片返回 `undefined`，`ChannelMessage`、`AgentRequest` 与 ChatGPT 客户端均只传文本，AUN 回复也固定为 `type: text`。因此上述成功属于 AUN 图片消息测试，不代表图片已被桥接到 ChatGPT App 输入框，也不代表 ChatGPT 自动图片回传已经实现。

## 本地检查

- `npm test`：构建失败；最新 `main` 的 `src-ts/plugin-manager.ts` 引用了仓库中缺失的 `src-ts/agent-availability.ts`。未在本分支修复此基线问题。
- TypeScript 在上述错误下仍输出了测试文件；运行 `node --test dist/tests-ts/chatgpt-plugin.test.js dist/tests-ts/aun-messages.test.js`，11 项通过，0 项失败。这不代表完整构建通过。
- PNG 文件头、1024×768 尺寸、接收消息与下载文件完整性断言通过。
- `git diff --check` 通过。
