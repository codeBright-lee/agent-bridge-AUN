# Hermes AUN 通道与默认模型切换验收

## 现场与范围

用户已在 ABWeb 将 `hms246.agentid.cn` 关联到 `.246` 的 Hermes 插件。本次使用真实 `devproj.agentid.cn` 作为 Peer，发送普通聊天、测试文本文件和 PNG 图片。不修改 EvolCore、自有或第三方 Agent 代码，不修改其它插件。

Hermes 插件仍为实现提交 `9fdfc416b93e45f1825273e165295eb014d1605d` 对应的 `1.0.0`。本次只修改远端 Hermes 用户模型配置及本验收文档。

## AUN 实测

- AUN 状态查询确认 Hermes AID 在线，绑定有效。
- 两轮同话题加密聊天成功，第二轮回忆首轮唯一标记，精确返回 `HERMES_AUN_1794280741773`。两个回包均来自 Hermes AID，`encrypted=true`。
- 使用 `ec msg send --file` 投递文本文件及 PNG；发送状态均为 `delivered`。
- 两项媒体均收到真实加密回包：`附件处理失败：插件 hermes 不支持接收附件`。daemon 日志记录同一拒绝原因，说明 AUN 投递成功，Hermes 插件在进入模型前拒绝附件。
- 首版插件的 `attachmentInput=false`，没有附件转发或返回处理，因此不能宣称桌面已阅读文件、识别图片或回传媒体。本次没有为此扩展功能，也未单独执行附件输出验收。
- 切换模型后另建话题，再次完成双轮加密聊天，返回 `HERMES_DEEPSEEK_AUN_1794281024969`，上下文续聊正确。

精简消息证据见同目录 `2026-11-10-hermes-aun-evidence.json`；不包含私钥、票据或 KEY。

## DeepSeek 默认模型修复

现场原配置为 `model.default=claude-sonnet-4-6`、`model.provider=anthropic`。现有 BASE-URL 的模型列表实际包含 `deepseek-v4.1-flash`，直接 OpenAI-compatible 接口探测成功。仅换模型显示名不足以正确配置跨厂商代理的协议与认证来源。

使用官方 `hermes config set` 更新：

```yaml
model:
  default: deepseek-v4.1-flash
  provider: custom
  api_mode: chat_completions
  key_env: ANTHROPIC_API_KEY
```

保留原 `model.base_url`，KEY 继续引用 Hermes `.env` 中与 Claude CLI 相同的值，没有写入文档或仓库。通过官方配置读取验证 `key_available=true`。

配置备份：`C:\Users\molian\AppData\Local\hermes\config.yaml.before-deepseek-20261110-112225`。

真实新建桌面会话 `local-ca7c76b3e8ff3c6e5894c824244a06267830b724572d341ebd4f7092f57727db` 的终态 receipt 返回：

- `outcome=completed`
- `result.model=deepseek-v4.1-flash`
- `result.provider=custom`
- 回复包含 `DEEPSEEK_MODEL_VERIFIED`

远端结构化模型证据：`C:\Users\molian\AppData\Local\hermes\logs\agent-bridge-deepseek-verification.json`。没有重启 daemon 或升级 npm 包。默认模型对新会话生效；本次未强制更改已有会话的模型 pin。

## 检查与限制

本次未修改插件源码，不重复全量代码测试；已完成真实 AUN 首轮、续聊、文件和图片拒绝路径、模型接口探测、实际桌面模型回执、切换后的 AUN 续聊及 `git diff --check`。没有验证 DeepSeek 图像理解能力，附件当前在插件入口即被拒绝。
