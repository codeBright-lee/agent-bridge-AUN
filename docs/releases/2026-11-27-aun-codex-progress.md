# AUN 1.0.81 与 Codex Tunnel 1.0.6 正式发布

两包已发布到 npm 的 `latest`：

| 包 | 上一正式版本 | 新版本 | 文件数 |
| --- | --- | --- | --- |
| `agent-bridge-aun` | 1.0.80 | 1.0.81 | 53 |
| `agent-bridge-codex-tunnel` | 1.0.5 | 1.0.6 | 18 |

构建源码为 main 提交 `ba7161c24bdf7f4c8375195cb8e615ae0404d4aa`，已推送该提交及附注标签 `agent-bridge-aun@1.0.81`、`agent-bridge-codex-tunnel@1.0.6`。正式包与已验收测试包逐文件比对，仅版本字段不同。

## 变更

- AUN 在工具边界先发送此前累计正文，普通任务和 Goal 使用相同规则，最终只发送未回传的部分。
- Codex Tunnel 保留同批通知中正文与工具开始、完成的原始顺序，工具卡片继续包含参数及工作目录。
- AUN 任务错误的聊天回执和在线状态同时给出阶段、错误码、底层原因；保留错误原因链，无原始代码时使用 `AUN_TASK_FAILED`。
- 工具失败卡片给出 `EXECUTION_FAILED` 和已有退出码。单个工具失败不代表整轮任务结束。
- 两个插件增加升级等待接口，与宿主 1.0.103 配合时核验真实任务、Goal、队列及回包结束。本轮没有发布宿主，旧宿主的升级行为不由单独插件替换保证。

## 验证和发布

专项 195 项全部通过；完整 `env TMPDIR=/tmp npm test` 为 2666 项，2640 通过、0 失败、26 项因既有 Windows 平台或驱动环境限制跳过。包构建、发布预检、打包清单、隔离实际安装加载和 `git diff --check` 均通过。

在 `.246` 的独立 PluginManager 中加载正式包，由真实 `devproj.agentid.cn` 向测试 Provider `sdk31-246-100932.agentid.cn` 发起任务。实际顺序为“先核对代码 → 工具开始及参数 → 工具完成 → 最终正文”；工具耗时 20.103 秒，工具完成至最终回包 5.422 秒。原生任务最终为 `idle`，没有重启在线后台、没有操作用户话题。

同一隔离实例在原生调用入口注入受控 `CODEX_DISCONNECTED`，真实 Peer 收到包含阶段及具体原因的聊天和 `task.status=error`，二者文字一致。这项验证没有断开用户原生连接。第一次诊断脚本钩子未命中，修正隔离条件及钩子后完整重跑通过；正式插件源码没有因此改变。

发布后曾短暂读到 registry 404；等待同步后，两包 `latest`、SHA-512、registry 重新下载安装加载和全部 71 个文件摘要均核验通过，没有重复发布。

- AUN 完整性：`sha512-0iOYm5vCtGaPW1JqOJ3Ylj3USjQf1REC0k1mZHcJnGZxesgqjnFCbt/UBHIDylRRR2jsljZedgf5dx3NakoX7A==`
- Codex Tunnel 完整性：`sha512-Bhh44IH210vzNNtpWovIM1+vThPDTquw8JxtaKGMhbyjO02xu3fF0DXsiJ2YMpI/hv+9WA6sX78e31CTnVuNTQ==`

版本选择已比较 npm 全部版本、main 及 `.239`、`.246`、`.225`、`.141` 的安装版本，两个正式版本均更高。各包相对最近发布标签及 registry 实际 tarball 的改动、文件摘要、真实消息和错误通知见 [结构化发布记录](2026-11-27-aun-codex-progress.json)。

本轮没有主动重载 `.239`，没有强制停止任何用户任务。未验收 ACP-APP 手机或桌面界面，真实 SDK 已确认收到正文、卡片参数和错误详情。
