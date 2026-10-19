# 豆包图片经 AUN 回传实施计划

**目标：** `devproj.agentid.cn` 发送生图请求到 `doubao-lih.agentid.cn`，由豆包生成新图片，经 AUN 附件回传，并下载展示收到的图片。

**方案：** 复用当前 AUN 入站、插件路由和豆包 CDP 请求。`AgentResponse` 增加可选图片字节，通道增加可选 `replyImages`。豆包提取已验证的 `creation_block`，下载完成图片；AUN 使用 SDK `storage.writeBytes` 上传，发送与 EvolCore `ec msg --file` 一致的 `type: image`、`attachments` 载荷。旧文本方法保持可用。

**技术：** TypeScript、Node 内置测试、CDP、`@agentunion/fastaun@0.5.18`。

## 修改范围

- `src-ts/agent.ts`、`src-ts/channel.ts`：可选图片结果和回复能力。
- `src-ts/plugins/doubao/cdp-client.ts`、`index.ts`：SSE 图片提取、受限下载和完整回复。
- `src-ts/plugin-manager.ts`：把图片结果交给支持图片的原通道。
- `src-ts/plugins/aun/index.ts`：SDK 上传、标准附件消息、原 Peer/话题回传，复用现有加密发送策略。
- 对应豆包、AUN、路由测试；测试记录及实收图片。
- 构建前置问题：`main` 的 `plugin-manager.ts` 引用缺失的 `agent-availability.ts`。先增加回归测试，再补齐该已有调用所需的最小实现。

## 步骤

- [x] 验证构建基线，补齐缺失模块并通过回归测试。
- [x] 先增加失败测试：SSE 完成图片提取、去重、排除头像和未完成图片；客户端完整回复和非法下载拒绝。
- [x] 实现豆包图片结果。下载仅允许豆包图片 CDN 的 HTTPS 地址，禁止重定向，限制文件大小，检查图片内容类型。
- [x] 先增加失败测试：AUN 上传字节、附件 SHA-256、Owner/Peer/话题、上传失败不发送图片；路由保留图片与纯文本兼容。
- [x] 实现通道回传，上传采用 SDK 高层存储门面，不自行拼接底层上传 RPC。
- [x] 运行 `npm test` 和 `git diff --check`；复查实际调用链。
- [x] 在远端备份受影响运行文件，部署分支构建的最小变更并重载对应插件。
- [x] 使用独立消费 slot 观察 `devproj.agentid.cn`；实际发送一次生图请求，核对回信的发件人、图片载荷及文件校验和。
- [x] 将 AUN 实收图片保存并展示在本对话，更新实测记录；保留必要回退信息。

## 验收边界

以新请求的 AUN 图片回信与下载成功为完成依据。单独操作豆包界面、仅收到文本、发送旧测试图片或只验证 SDK 上传均不算完成。飞书图片、视频和用户图片输入不在本次范围。
