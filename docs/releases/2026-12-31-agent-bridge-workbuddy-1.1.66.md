# agent-bridge-workbuddy 1.1.66 发布记录

| 项目 | 结果 |
| --- | --- |
| 上一 npm 正式版本 | `1.1.60` |
| 新 npm 正式版本 | `1.1.66`，`latest` |
| 构建源码与附注标签 | `main` 提交 `cc687e292f5352c8bcca20142e822a9e853ea4fc`（修复 WorkBuddy 附件确认匹配），标签 `agent-bridge-workbuddy@1.1.66` |
| 归档 SHA-256 | `56dde76a7ee5a741747409b714b1f773eb482a4bd36767ee409258732c89169d` |
| npm 完整性 | `sha512-Rwc17zeOuFlEv1ScuKFqDWKX3tynhh7sZluvvx29Ze+Kmm/hsi39ddlX4gv4lXP9qJvk1vn4cW5CRquSH1C0ug==` |
| 与上一正式 tarball 的文件差异 | 新增 1 项，修改 14 项，删除 0 项。新增共享 `desktop-cdp.js`，变更涵盖 WorkBuddy 投递、确认、协作恢复、桌面生命周期和包清单。 |

1. 本地验证登记 `ed486c0b`。完整 `npm test` 共 4426 项，4372 通过、0 失败、0 取消、54 条件跳过。WorkBuddy 与共享 CDP 专项 357 项全通过。包构建、发布预检、打包文件核对与隔离安装加载通过。
2. 246 真机验收登记 `d15a7c07`。带附件的新任务透传积分弹窗，自动点击选项 2 一次并返回预期转写。发送前主动断开探针 WebSocket 后重连提交，送达后的回复读取超时恢复成功，排队两条消息各提交一次并分别收到回复。原音频验收会话只做历史回查。
3. 发布已验收的 tarball。公开 registry 的 `latest`、版本与完整性已复核，下载归档与候选逐字节一致。全新隔离安装的 30 个文件、入口和默认音频确认配置均通过核验。
4. 246 线上从 `1.1.65` 升至 `1.1.66`。首次下载遇到版本传播期间的 `ETARGET`，主机可解析正式版本后重试成功。更新 API 和独立查询都返回 `1.1.66 ready`。实际 CDP `62941` 连接成功，可读取原生会话；30 个运行文件与隔离验收包一致。线上 `cdp-client.js` 的 SHA-256 为 `939f83a6022029b89c5fb9097d8d9e5a9d324921b9e8c3c8751faa433c0a091d`。

[本地及 246 真机验证记录](../validation/2026-12-31-workbuddy-1.1.66.md)
