# AUN 按 Peer 限时及永久授权验收

日期：2026-11-10（北京时间）。源码提交：`71fb545`，工作分支 `main`。

个人助理分支截至 `47fcf9f` 的已提交改动已通过 `ec9e6fc` 合入；该分支随后新增的 DSH 任务管理提交属于另一项进行中的工作，本次未纳入。

## 本地验证

- 新增持续授权回归在原实现失败；永久选项新增两项在仅有12小时实现中失败，修复后通过。
- 专项95项全部通过。完整 `npm test`：1566项，1559通过，7跳过，0失败。跳过的是仅 Windows 可运行的桌面进程归属、安装向导和卸载用例；本机为 Linux。
- `npm run build:packages`、AUN 发布预检、`npm pack --dry-run`、实际打包、隔离安装加载入口与配置 schema、`git diff --check` 均通过。
- 权限范围、12小时到期、永久授权多年后有效、重载不续期、重复操作不重跑、撤销与handler开始竞争、原消息过期不执行均有回归。

## 候选包与部署

`agent-bridge-aun@1.0.52`，本次未发布 npm，未建立正式发布标签。

- SHA256：`3955bdb4d7235677309c21cec72e769ef02fdc96eb1dc93ce75c16706691c2ba`
- npm integrity：`sha512-iMoqI9c8FalUWbEb4VhcnV02rFuYivWYbAFl4TZOqpEB2BUq2PaBvewEOIXlguPnNz6t6LnU481GvjvLGJ5JQw==`
- 安装后的29个包文件逐个摘要匹配。
- `.246` daemon PID：`[10028]`，升级后相同；桌面进程集合及 ABWeb、个人助理配置摘要相同。
- `.246` 与本机 `.239`（dsh-linux 的实际宿主）的 AUN 均已通过标准插件升级入口安装为 `1.0.52 / ready`。没有重启桌面进程。

## 真实加密调用

Peer：`devproj.agentid.cn`。直接加载既有身份并使用 AUN SDK，不调用 ec CLI。审批使用本机已认证管理 API，明确只授权本次测试的 `agent/status/readiness`，未冒用 Owner 发送消息。

| 宿主 | Provider | 授权 | 结果 |
| --- | --- | --- | --- |
| .246 | `dshfor246.agentid.cn` | 12小时 | 首次审批、连续两次自动执行、撤销后待审批、拒绝清理、原操作重投均通过 |
| .246 | `doubao246.agentid.cn` | 永久 | 首次审批、连续两次自动执行、撤销后待审批、拒绝清理、原操作重投均通过 |
| .239 | `dsh-linux.agentid.cn` | 12小时 | 首次审批、连续两次自动执行、撤销后待审批、拒绝清理、原操作重投均通过 |
| .239 | `dsh-linux.agentid.cn` | 永久 | 首次审批、连续两次自动执行、撤销后待审批、拒绝清理、原操作重投均通过 |

各自动调用先收到 `ack/executing`，最终收到 `ok:true / execution_state:completed / result:{status:"ready"}`，并逐项匹配加密标志、认证发送者、call_id、operation_id、definition_id。没有用模拟回包替代。所有本次测试授权均已撤销、待审批测试操作已拒绝清理。

SDK测试客户端出现过 `ownership task database recovery is unavailable` 与关闭时的 `pull invalidated` 后台警告；上述业务调用及清理断言均成功。没有修改 SDK 或 EvolCore。

## 使用

Owner 在能力申请通知中选择：

- `确认`：仅批准本次。
- `允许12小时`：同一 Peer、Provider、能力授权12小时。
- `永久允许`：同一范围持续有效，可随时撤销。

多项请求先发 `/ability pending`，核对固定清单再选择。`/ability grants` 查看期限和撤销命令。永久授权仍受 Owner、能力契约、发布状态、插件版本和白名单检查约束。

本次真机覆盖只读就绪能力，没有发起新的文档、图片或其它长任务；自然语言任务与文件交付保持原实现。
