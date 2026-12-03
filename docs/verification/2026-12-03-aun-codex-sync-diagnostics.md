# Codex 同步只读重试与失败日志定位验收

日期：2026-12-03（北京时间）。源码提交：`bd09a865a4cbc10411967b52d69347c3007f1366`，分支 `main`。

## 本机诊断

复用项目 `CodexAppServerClient`，通过真实本机 socket 调用 `thread/list`，按工作目录 `/home/lihui/dev-lih/agent_bridge` 和最近活动筛选。`molianvm` 上的最近线程为 `01a2175a-ab62-71a0-975d-906ab7ea527d`。

等待 10 秒后，`thread/read`（`includeTurns: false`）耗时 4ms，返回原线程、原目录及 active 状态。随后复用 Codex Tunnel 的 `agent/session/events` 入口，16ms 建立游标，返回 running=true、goalStatus=none。本次未复现超时，因此没有执行 `/hs`，没有提交或重发任务。

最近活动只能用于选择本次重试目标，不能证明此前缺少定位信息的超时来自该线程，也不能据此判断线程体量或认定原故障已修复。

## 日志改动与本地验证

同步建立、后台恢复及事件轮询终止失败日志保留 `threadId`（AUN 话题），增加 `sessionId`（实际原生 Codex 线程）和 `host`（主机名）。错误正文、权限核验、重试、游标及投递处理保持现有行为。

- 两项回归覆盖基线建立失败、后台恢复失败和带游标轮询失败，核对两种 ID、主机、错误码及没有 `/run` 调用。先在旧实现确认因缺失 sessionId 失败，再确认修复后通过。
- AUN 原生话题专项 123 项全部通过。
- 首次完整测试因未设置用例必需的 `TMPDIR` 失败；设置本轮独立临时目录后，完整 `npm test` 为 2847 项、2818 通过、0 失败、29 跳过。跳过项为 Windows 或平台专用用例。
- `npm test` 包含 `npm run build:packages`；构建及 `git diff --check` 通过。独立代码审查未发现阻塞项。

## `.246` 隔离验证

代码提交后，将该提交的编译文件、AUN 插件包和本轮回归部署到独立目录：`C:\Users\molian\AppData\Local\agent-bridge\verification\aun-sync-diag-bd09a86-20261203`。

交付归档 SHA-256：`19e08fe530d2efb1d1fb5cafff584d004c533832fdcde64024b916005226095f`。远端核验一致；插件加载版本为 `1.0.85-test.20261202.5`，仅作为该提交的隔离验证产物，没有作为新正式版本发布。

Windows 下两项新回归均通过。首次从 SSH 直接连接 Codex 被 `CODEX_PEER_IDENTITY_MISMATCH` 正确拒绝，随后改由相同桌面用户的普通权限计划任务运行，未修改身份检查。计划任务创建时改用当前 Windows 身份的 SID，避免 SSH 环境域名变量不能解析账户的问题。

真实 Codex 事件入口在同一原生线程 `01a235b4-fb3b-7092-ba74-bb04ba5b83b5` 完成基线及带游标读取，总耗时 67ms，线程为空闲，没有提交业务任务。结果记录于远端 `native-events-result.json`。本轮没有连接 AUN 网关；Windows 日志回归使用隔离 AUN 夹具，原生事件验证使用真实 Codex socket，两者各自说明验证范围。

临时计划任务完成后清理。在线 daemon PID 为 `38320`，健康状态为 ok；AUN `1.0.85-test.20261201.1`、Codex Tunnel `1.0.8` 均保持 ready。没有替换在线插件，没有正式 npm 发布，没有创建正式发布标签。新增定位字段尚未在在线旧版中生效。
