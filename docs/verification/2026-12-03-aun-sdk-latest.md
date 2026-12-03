# AUN SDK 最新版对齐与真机验证

本轮将本工程根包及 AUN 独立包的 `@agentunion/fastaun` 从 `0.5.31` 固定升级到 npm latest `0.5.47`，同步两份锁文件。最终 AUN 测试候选版本为 `1.0.85-test.20261203.2`，未发布 npm。

## 参考实现与范围

参考前已更新 EvolCore main 至 `1bd3d11c47d959fd98010d22997cb99f14a66068`；Kite 的 `master_1.0.0` 已是最新 `3adc0f9c3ebd3378e27c91116f266fb53530c7d9`，实际 SDK 路径为 `aun-sdk-core/ts`。两者均声明 `0.5.47`。仅拉取并只读参考，没有修改、安装依赖、构建或重启这两个工程。

EvolCore `src/channels/aun.ts` 使用独立 `slotId` 的 `AIDStore`、`store.load` 和 `AUNClient.connect`，由 SDK 完成网关发现、认证及重连；Owner 核验通过 SDK 的实时共识接口。本工程已有相同调用方式，继续复用既有 SDK 加载器、版本化 ESM 依赖图及独立 Owner 监听 slot，无需新增通信适配层或修改共享核心。归属消费需适配新版 SDK 的协议档案，见下文。

EvolCore 将独立 `friend.request.v1` 通过 `message_class: control` 发送，并将相同分类写入加密受保护头。此申请由 EvolCore 发往手机，不能通过升级桌面插件替代发送方或手机端升级；网关受理不等于手机已收取或显示。

`0.5.47` 新增 `imapflow`、`nodemailer` 等传递依赖，官方安装脚本会为其应用邮件传输补丁。候选安装后显式执行并核对该官方脚本；使用 `--ignore-scripts` 或 npm 脚本白名单的环境，不能仅凭 npm 安装退出码判断补丁已生效。本轮不修改 SDK 源码。

## 升级前实际状态

| 主机 | AUN 插件 | 实际 SDK |
| --- | --- | --- |
| `.246` | `1.0.85-test.20261201.1` | `0.5.31` |
| `.141` | `1.0.84` | `0.5.31` |

本机运行中的 devproj 仍使用既有构建和 SDK `0.5.42`；本轮只升级本工程插件，不变更 EvolCore 运行实例。

## 验证记录

- AUN 专项：858 项通过、0 失败。
- 完整 `npm test`：2820 项通过、29 项平台跳过、0 失败；包含 `build:packages`。
- 实际安装的 SDK 已通过既有加载器加载，运行时 `VERSION=0.5.47`，`connect`、`call`、`checkOwnershipConsensus`、`bindLocalSubaid` 均可用。
- 首轮误漏项目要求的 `TMPDIR`，失败均发生于测试临时目录检查；设置独立 `TMPDIR` 后完整重跑以上验证。没有因此修改生产代码或放宽断言。

首版候选 `.1` 在 `.246` 完成文件核验、连接与配置保留，但归属验收失败：新版 SDK 返回仍在 `valid_until` 内的已验证 `cached:true` 共识，旧读取器强制 `cached:false`。已通过标准升级接口回退旧插件及 SDK，健康 `ready`，没有向 `.141` 扩散。

参考 EvolCore `src/core/ownership/owner-resolver.ts` 对协议有效期的处理，仅在 AUN 的归属读取器接受已验证协议档案：必须为锁定的共识、正整数关系版本和归档修订、未来的整数有效期、完整 Owner 原件摘要及 ETag，并与已验签 agent.md 的 ETag/原文字节摘要完全一致。保留返回的 `cached:true`，不伪报每次均强制联网；没有协议档案证据的旧缓存仍拒绝，过期、失效及签名不匹配继续拒绝。SDK 负责验证双边签名和档案来源，本工程不自行构造共识。

已增加回归并确认修复前有效档案用例失败，旧缓存拒绝用例通过；修复后 6 项归属专项通过；最终 AUN 专项 860 项通过，完整测试 2822 项通过、29 项平台跳过、0 失败，打包预检通过，`git diff --check` 通过。最终候选真机结果将在部署验证后补充。原始证据保存于仓库外 `../agent_bridge-evidence/2026-12-03-aun-sdk-latest/`。
