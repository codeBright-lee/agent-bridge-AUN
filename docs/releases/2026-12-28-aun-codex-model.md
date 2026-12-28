# AUN 1.0.110 与 Codex Tunnel 1.0.9 发布

两个插件均已发布到 npm，`latest`、公开 tarball 完整性和隔离安装加载均已核对。未发布后台总包。

| 包 | 上一正式版本 | 本次版本 | 发布标签 |
| --- | --- | --- | --- |
| `agent-bridge-auncore` | `1.0.109` | `1.0.110` | `agent-bridge-auncore@1.0.110` |
| `agent-bridge-codex-tunnel` | `1.0.8` | `1.0.9` | `agent-bridge-codex-tunnel@1.0.9` |

构建源码为 `main` 提交 `5a7d31dd00a084181a91271936ce0a6f972f879e`（准备 AUN 1.0.110 与 Codex 通道 1.0.9 发布）。已对照上一正式标签及实际 npm tarball。

- AUN（62 个文件）：SHA-256 `55b991a8e6ba9ec4727c10f278e1e0299e6b3714c22ebc9bbdc29a39c30aee3e`；npm 完整性 `sha512-3yVwTrcNLRl8MR2Nbk1GnKlwWwS1fHN81kEYblf5jFXVZlj7FcoiRus8c2e+4mtu68uRexDhArm0GiUl+kTmNg==`。
- Codex Tunnel（23 个文件）：SHA-256 `8e312cefd163506cbac5d68fe0aa8cb0254b80f29e00c46f9cc5e3b8ef54aaca`；npm 完整性 `sha512-Q2OCfG7yGKYNlYstySymvo+9do99WslIMfjtwrRcaXbMxaPUAhSsWqaMSkGiK4Fbf1DzCfqg0f6tdOHZ2ZNrLQ==`。

## 验证

- 专项 342 项全部通过；完整 `npm test`：4,145 通过、0 失败、51 项按平台条件跳过。构建、打包预检、打包清单、隔离安装和 `git diff --check` 通过。
- .246 隔离加载与 npm 公开下载逐字节一致的包。真实加密 AUN 返回 `codex`、`gpt-6.1-sol`、`xhigh` 与 11 项模型，模型设置保持只读。
- .246 真机确认新线程的远程终端和首轮回复；测试话题归档后拒收新任务，恢复后仍指向原生线程，并验证原上下文续聊及 `ec thread summary show`。在线测试版的 WorkBuddy 与豆包历史目录分别读到 5 条、50 条；未切换用户桌面任务或导入其历史正文。
- 未覆盖 .239 或 .246 在线插件，未改变已有身份和会话绑定；手机模型页未用正式包验收。原 .246 在线插件的旧 socket 故障不属于本次隔离验收已修复项。
