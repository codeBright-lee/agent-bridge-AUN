# WorkBuddy 升级后 pa246 真机验收

验证日期：2026-10-28。主机：`molian@192.168.31.246`。桥接目录：`C:\Users\molian\agent-bridge-pa-test-20261027\package`。

## 运行状态

- WorkBuddy 桌面版本：`5.9.3`。
- WorkBuddy 插件：`1.1.32`，状态 `ready`，传输方式为 `cdp`。
- WorkBuddy CDP：`127.0.0.1:9229`，页面 target 为 WorkBuddy，连接成功。
- personal-assistant：`1.0.0`，重载后状态 `ready`。
- DSH：`1.0.12`，状态 `ready`，CDP `9226`。
- `mab` 计划任务仍使用测试目录启动脚本，未切换到旧全局入口。

## 真实请求

验收话题：`thread-1793174926117-5902-bb65`。

pa246 收到“调用 WorkBuddy 生成成年女性古装西域风格人物图”后，WorkBuddy 桌面当前任务为：

- 会话 ID：`a6bd275c-da14-4b74-9965-da49c0f2d917`。
- 产物路径：`C:\Users\molian\WorkBuddy\2026-10-28-16-09-32\generated-images\写实电影感全身_半身人物摄影_成年女性_约25_30岁__古_2026-10-28T08-09-59.png`。
- 原始产物大小：`2342018` 字节。

接收端 AUN 原始消息确认最后一条为 `type: image`，消息 ID 为 `m-a960f314001646eab65579dea60e12c8`，附件大小为 `2342018` 字节，SHA-256 为 `2ac065d302fc7b4ce7da6b5620df24006c8c44acaf5d31e920fa521788f482e2`，下载后核对字节、哈希和 PNG 文件头 `89504e470d0a1a0a` 均一致，并已查看图片内容。此次 `ec thread history` 将图片消息显示为文字，不能据此判断没有图片。

## 根因与修复

WorkBuddy 已实际通过 CDP 生成并读取图片，AUN FS 上传、授权和 `image` 消息发送也均成功。误导信息来自 personal-assistant 的 Claude 模型：工具结果只提供附件元数据，系统提示没有说明桥接层会自动回传，模型因此错误地声称“无法发送附件”。

已调整 personal-assistant：

1. 系统提示明确真实附件会随最终回复自动回传，避免把模型不能读取字节误解为不能发送；是否发送成功由通道确认。
2. `agents_call` 的工具结果增加“附件将随最终回复自动回传”的状态说明，仍不向模型暴露附件字节。
3. 普通对话提示保持简短，不追加文件处理说明。

`.246` 上的旧文件已备份到：

`C:\Users\molian\agent-bridge-pa-test-20261027\backup\pa-attachment-status-20261028`

本轮没有重启 WorkBuddy、删除登录数据或改动 AUN 身份绑定。

## 修复后复测

请求消息 `m-4e0cf0a0a9824e64b0383ace2f3ac4a0` 要求 WorkBuddy 复用原图、执行 `present_files`，不重新生成。

接收端收到 `image` 消息 `m-066da84f1c5d490eba33989f98c6f9d2`，引用该请求，附件大小及 SHA-256 与原图一致。最终文字为：“WorkBuddy 已确认文件存在并用 present_files 交付，未重新生成图片，图片随本回复作为附件回传。”不再出现无法发送附件的错误说明。

回归验证：先复现模型工具结果缺少回传说明的失败断言，再修复；完整 `npm test` 为 647 项，643 通过、4 跳过、0 失败。`git diff --check` 通过。

边界：真机覆盖 WorkBuddy 5.9.3；旧版界面兼容由现有回归测试覆盖，本轮未将桌面降级。未修改接收端 EvolCore 的历史展示。尚未提交、推送或发布 npm。
