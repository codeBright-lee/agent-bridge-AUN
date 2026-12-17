# 桌面 Agent 就绪状态与 CDP 连接核验

## .225 只读调查

主机为 `molian@192.168.31.225`（`DESKTOP-807RE41`）。本次没有发送聊天消息、重启桌面或改动其在线配置。

| Agent | 插件生命周期 | 实际健康状态 | 证据 |
| --- | --- | --- | --- |
| 千问 | ready | degraded | 主程序仍在运行，9228 未监听；健康接口返回 ECONNREFUSED，并提示保留原窗口、关闭后重试开启 CDP |
| DSH | ready | degraded | 主程序仍在运行，9226 未监听；健康接口提示客户端已运行但 CDP 不可用 |
| WorkBuddy | ready | failed | 新版 WorkBuddy-app.exe 在运行但无 CDP 监听；健康接口提示使用“重启桌面”恢复 |
| 豆包 | ready | ready | 动态端口 54214 正常监听，健康接口返回 ready |

`PluginManager` 在插件激活完成后将生命周期设为 ready。原可用性判断只检查该状态及可执行文件是否存在，没有读取插件健康状态，所以生命周期就绪可能被误当作桌面可用。此次复查 `/api/agents/availability` 的三秒请求超时；各 Agent 的单独健康接口正常返回上述离线原因。

`recoverDesktop` 在发现已有非托管客户端运行且 CDP 不可用时保留窗口和用户数据，不会直接结束进程。这解释了千问、DSH 按需恢复失败的提示。当前客户端需要通过已有的“重启桌面”操作重新带调试参数启动。

## 本工程修正

- 可用性接口和管理能力目录读取插件健康状态；CDP 离线时返回不可用及具体原因。
- 单个健康检查抛错时，该 Agent 返回不可用，不影响其它 Agent 查询。
- 保持插件生命周期以及投递条件，避免健康检查提前阻断 Agent 已有的按需恢复入口。
- 未变更桌面进程保护策略，也未修改外部工程。

实现提交：`75456ac7`；隔离验收脚本修正提交：`4ee5b550`。

## 验证结果

- `npx tsc --pretty false` 通过。
- agent-availability、agent-readiness、plugin-manager、manager、manager-ingress：103 项通过。
- control-server、desktop-runtime：33 项通过。
- 测试设置独立 TMPDIR；首次未设置时，已有插件发现测试因要求 TMPDIR 而失败，设置后通过。
- `node --check tests-ts/agent-readiness-246.cjs`、`git diff --check` 通过。

按照项目要求，提交后在 `.246`（`DESKTOP-HANKUMD`）部署独立候选后台，仅连接现有 DSH 实际 CDP 端口，不发送消息或重启桌面。候选源码为 `4ee5b550`；校验包 SHA256 为 `b177593262cea9cbbced9d8af689f1858a1a339a774ae6b1fafca929b99a4529`。

真实闭环结果：连接时可用 → 关闭验收客户端自身连接后不可用且原因为“DSH CDP 已断开” → 重新连接后可用。原在线后台 DSH 仍然就绪，隔离后台结束时已关闭。

验收脚本位于 `tests-ts/agent-readiness-246.cjs`。执行参数为候选源码目录、全新验收目录、源码提交；`result.json` 保存在对应验收目录中。

边界：本次没有执行完整 npm 发布流程、聊天收发测试或 MSI 构建；没有替换 `.246` 在线后台或升级 `.225`，不宣称其离线桌面已恢复。
