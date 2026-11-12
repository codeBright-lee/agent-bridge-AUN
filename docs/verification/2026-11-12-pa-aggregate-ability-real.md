# PA 聚合与桌面业务 Ability 真机验收

## 目标与环境

验证 `devproj.agentid.cn → pa246.agentid.cn → 桌面 Provider` 的加密 Ability 调用。每个桌面插件声明自己的业务能力，PA 汇总真实 Provider、用途、参数和结果契约；跨机器登记 `dsh-linux.agentid.cn`，不把普通聊天当作能力调用。

测试主机为 `molian@192.168.31.246`。本轮仅部署验收包，尚未发布 npm。千问按用户要求保留环境，不再发送业务任务。

## 已验证与待验证

| Provider | 已发布业务能力 | 真实调用结论 |
| --- | --- | --- |
| workbuddy246.agentid.cn | 聊天、图片、文档 | 聊天通过，收到 `PA_AGGREGATE_WORKBUDDY_OK` |
| dshfor246.agentid.cn | 聊天、文档 | 聊天通过，收到 `PA_AGGREGATE_DSH_OK` |
| doubao246.agentid.cn | 聊天、图片、视频、文档 | 继续验收图片、视频及附件下载 |
| qw246.agentid.cn | 聊天、图片、文档 | 原生任务查询返回 `IDENTITY_OWNER_MISMATCH`，任务未提交；用户要求暂缓 |
| zcode246.agentid.cn | 聊天、图片、文档 | 检测到用户草稿、待确认或生成状态，安全拒绝切换；保留现场 |
| hms246.agentid.cn | 聊天 | 发现请求曾超时，修复后复验 |
| dsh-linux.agentid.cn | 远端已声明的 task/run 等能力 | 跨机发现通过，业务调用待验收 |

清单发布、Owner 验证成功与业务真实执行成功分别记录；不以 readiness 代替业务验收。

## PA 发现故障修复

发现 TTL 原来只有 5 秒，较慢回复可能超时；失败后缓存请求号，后续查询会报“本地 AUN 请求不存在或不属于该对端”。PA 1.0.24 按协议将发现窗口提高至最多 30 秒，失败时清除自己的缓存；仅在明确丢失记录时重新发送只读发现，不自动重放业务调用。

回归测试覆盖窗口/TTL/等待时间一致、发送失败后重新发现、待处理发现记录丢失后的恢复，且业务只发送一次。本地 PA/DSH 专项 44 项通过；完整 `npm test` 为 1836 项，1829 通过、7 跳过、0 失败；`build:packages`、PA 发布预检及 `git diff --check` 通过。部署后的真实验收结果继续补充。

## 复现

脚本：`docs/verification/2026-11-12-pa-aggregate-peer.cjs`。需要本机可用的 devproj 身份、已安装的 AUN 包及通过 SSH 隧道访问的管理接口；不输出身份凭据。脚本只批准本轮准确匹配的 PA 外层和 Provider 内层申请。

```sh
PA_TEST_BASE=http://127.0.0.1:36107 node docs/verification/2026-11-12-pa-aggregate-peer.cjs /path/to/node_modules/agent-bridge-aun /path/to/result.json
```

可用 `PA_AGGREGATE_CASES` 指定本轮案例，`PA_EXPECT_PROVIDERS` 指定必须完整发现的 AID 数组。`PA_RESUME=1` 查询结果文件中的既有请求，不重复提交业务。附件验收由真实 devproj 下载 Provider 的 AUN FS 引用，核对来源、大小和 SHA-256。

WorkBuddy 请求号 `c-17768fd4-cf61-490e-8198-dc8542a5b7ec`，DSH 请求号 `c-b2e8f4bf-6b41-4a93-a04e-c32bf2060643`。两项均收到匹配 call_id、operation_id、definition_id 的加密最终 result。
