# ZCode 分支合并与 .246 真机验收

日期：2026 年 10 月 30 日。主机：`molian@192.168.31.246`。工作分支：`main`。

## 合并范围

实际分支名称为 `feature/zcode-cdp`，合并提交为 `6129746`（`合并 ZCode CDP 插件改进`），包含 `5bac3a3`、`54f2661`、`94d26ad` 三个原分支提交。

- ZCode：自动发现与启动、旧错误提示下重试、图片/普通文件/视频回传及专项测试。
- 共用桌面启动代码：增加 ZCode 发现规则、Windows UTF-8 路径输出、捕获异步启动失败；在 Windows 运行相关回归验证其调用兼容性。
- 唯一冲突位于 `src-ts/plugins/zcode/index.ts`。保留分支的启动与自有进程清理，同时保留主线的 `replyTimeoutLimitMs: Infinity`，没有将 WorkBuddy 新增的 20 分钟上限套到 ZCode。

## 本地与 Windows 自动化

| 验证 | 结果 |
| --- | --- |
| `npm run build:packages` | 通过 |
| ZCode CDP、插件、桌面启动专项 | 89 项，88 通过、1 跳过、0 失败 |
| 完整 `npm test`（包含包构建） | 931 项，927 通过、4 跳过、0 失败 |
| `.246` Windows 桌面启动专项 | 16/16 通过，无跳过 |
| `npm pack --dry-run`、清单与入口预检 | 通过，15 个预期文件，无新增依赖 |
| 本地与 `.246` 隔离安装、加载、逐文件 SHA-256 比较 | 全部 15 个文件一致 |
| `git diff --check` | 通过 |

Linux 的 4 个跳过项为 Windows 专用用例：进程清理、安装目录发现向导、安装隔离、卸载。进程清理已在 `.246` Windows 专项中补验；其余三个安装器用例未在 Windows 重跑，本次未修改安装器。

## 真实 AUN 闭环

合并候选仅安装于独立验收目录，没有替换正式插件或重启 daemon。使用已存在的测试身份：

- 目标 AID：`zcode246-start-test.agentid.cn`。
- Peer：`pa246-peer-1793243912248.agentid.cn`。
- 话题：`zcode-main-fb002414-8292-4e61-96a1-18422c3e5967`。
- 暗号：`ZCODE_MAIN_246_de6628aa-919`。

正式 AUN 插件处理真实消息，现有 `ChannelSessions` 调用合并候选的 `ZcodePlugin`；未模拟网络、桌面或模型回复。首轮和重载后的续聊均收到完全一致的暗号，耗时约 40.4 秒和 4.6 秒；两轮原生会话均为 `session_5df03c43c57f5d39766b64d23e508d20`。

随后由验收程序在隔离目录准备三种文件，桌面生成正式交付链接。插件经 AUN FS 上传，Peer 实际下载，三份文件均通过逐字节 SHA-256 校验：

| 文件 | 大小 | MIME | 回传 |
| --- | ---: | --- | --- |
| `image.png` | 344 B | `image/png` | `image` |
| `result.txt` | 28 B | `text/plain` | `file` |
| `video.mp4` | 2252 B | `video/mp4` | `video` |

下载时出现 SDK 的 `range exceeds inline limit 65536 bytes` 日志；现有附件下载代码按内联限制错误取得下载票据并完成下载，三份文件最终大小和散列均一致，未将该中间警告计作下载失败。

验收结束后恢复原桌面会话 `session_10b56f12c407bb036b2147b4f4ca649c`。ZCode 监听进程仍为 PID `6732`，daemon 仍为 PID `15780`；正式 ZCode `1.0.8`、AUN `1.0.39`、WorkBuddy `1.1.35` 均为 `ready`，正式绑定 `zcode246.agentid.cn → zcode` 保持有效。

## 发布边界与限制

npm、分支和 `.246` 正式 ZCode 最高版本均为 `1.0.8`。本次合并包嵌入较新的 WorkBuddy 共用代码，内容与已发布的 `1.0.8` 不同，仅作为隔离候选验证，**未覆盖正式包、未发布 npm**。后续正式发布必须提高版本并重新完成发布门槛。

候选包 SHA-256：`ca6303fc225dc96c7b29428262cd3354ea755bc30c33252fa9442107a46b4ebf`。具体文件散列、两轮耗时和最终健康状态见[机器可读证据](2026-10-30-zcode-main-merge-246.json)。

本次没有停止桌面进程进行冷启动；没有重复验证模型生成文件的工具调用、网页/手机端卡片显示，也没有发布或部署到其他主机。
