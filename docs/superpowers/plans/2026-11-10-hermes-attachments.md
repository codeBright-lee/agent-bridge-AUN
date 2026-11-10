# Hermes 原生附件链路修复计划

用户要求查明并消除文件、图片不能通过 AUN 交给 Hermes 的限制。沿用已批准的原生网关方案，在独立 worktree 修复插件，不修改 Hermes 或其它 Agent。

## 证据与设计

现有 `attachmentInput=false` 且 `handle` 主动拒绝附件，Python 入口也只转发文本。AUN 实际已成功投递，故原拒绝发生在本工程插件，而非桌面或模型。绕过本工程入口直接调用官方 RPC，DeepSeek 已读出测试文件标记，并正确识别图片左右颜色及文字。直接相同 BASE-URL 的视觉请求亦验证该 DeepSeek 路由可识图，不需换模型。

复用 `validateAttachments` 验证类型、大小和文件名；经本机 stdin 传递 base64 字节，不接收远端任意路径。Python 调用 `file.attach(data_url,name)` 获取 `ref_text`，与任务文本一起提交；图片调用 `image.attach_bytes(content_base64,filename)` 获取暂存路径和 MIME，经同一次 `prompt.submit(attachments)` 提交。保留官方同用户鉴权、任务排队、单次提交和取消语义。单图/文件上限还受官方 RPC/桌面配置约束，拒绝时不得退化成只发文本。

## 实施顺序

1. 增加回归用例：插件附件输入、空文本附件消息、附件验证；Python 原生图片/文件 RPC 序列、混合附件一次提交、暂存失败禁止提交。先确认用例失败。
2. 修改 Hermes index/client/Python 入口；更新 README、独立包与运行时版本到 1.0.1。
3. 专项测试、完整 npm test、build:packages、打包检查、隔离安装加载、diff 检查。
4. 提交后将该提交的包部署 `.246`，用真实 devproj 验证文本文件标记、图片颜色及文字、续聊。记录源码和包完整性。

## 边界

本次补齐附件输入，不扩展模型生成附件的回传协议，不绕过工具批准，不发布 npm。中文输入/输出保持 UTF-8；不能以文件投递成功代替模型实际读取成功。
