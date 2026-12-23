# Codex Tunnel 自动重连：.246 验收受阻

- 修复提交：`354c836f56482da4ba922d31b920d89e0b819f23`（修复 Codex 通道断线自动重连）。本次由用户追加要求执行专项验收，未重新领取每日巡检锁或补发巡检消息；原每日批次保持 `blocked`。
- 行为：已建立的连接断开后，间隔 1 秒和 2 秒最多自动尝试两次；核验原进程身份，初始化完成才报告 ready；主动停用取消重连，已投递请求不自动重发。事件连接失效通过 `CODEX_EVENTS_RESET` 触发既有订阅恢复逻辑。
- 本地重连回归：8/8 通过。Codex Tunnel 专项：218 通过、0 失败、4 项 Windows 平台条件跳过。完整 `npm test`：3818 通过、0 失败、43 项平台条件跳过。`git diff --check`、脚本语法检查通过。
- 收尾复跑曾遗漏会话 `TMPDIR`，结果为 3499 通过、285 失败、43 跳过，失败包括测试夹具临时路径未定义和显式要求会话临时目录；未改测试。设置独立目录后执行 `TMPDIR=/tmp/agent-bridge-codex-reconnect-tests npm test`，退出码 0：3861 项、3818 通过、0 失败、43 项跳过。该本地结果不改变真机验收受阻结论。
- 从准确提交 `git archive` 导出源码，包构建、Codex Tunnel 发布预检、`npm pack --dry-run`、实际 tarball 隔离安装及入口/清单加载通过。归档不含 Git 元数据，通用构建来源探测记录 unknown；候选插件的源码提交由外部验收记录及文件摘要固定。
- 沿用现有测试包版本 `agent-bridge-codex-tunnel@1.0.9-test.20261218.2`，仅用于私有隔离验收，不是新正式发布。候选 SHA-256：`ba2e98efb0d998b8231103b015664c6ba353ceebfb730b3404cb527daaeef2c7`；npm integrity：`sha512-Yo5ZfvAy8+Pbxlhis+oD7+mE3to0Bqi1MMoTXvEhQb5p7vDMLrQpy14uMZoMVtLIAU/szjQJgBJ/sBIg23U2JA==`。

## .246 真实结果

- SSH 使用项目规定恢复密钥登录 `DESKTOP-HANKUMD`。从 `paths.json` 读取生效 Node，候选 tarball 及脚本传输后核对 SHA-256，再在独立临时目录安装并加载；ID、版本及入口一致。未操作在线插件更新 API。
- 隔离目录：`C:\Users\molian\AppData\Local\Temp\agent-bridge-codex-reconnect-354c836f-verify`。验收脚本为本提交的 `tests-ts/codex-tunnel-reconnect-246.cjs`。
- 第一次启动命令误多带一层 `tests-ts` 目录，脚本未执行。只读列目录确认脚本在隔离根目录后更正命令，没有重复执行消息操作。
- 实际脚本在“连接原 app-server”阶段失败，原配置 socket `C:\Users\molian\.codex-md-test\control.sock` 拒绝连接。报告记录 `ok=false`、`reconnects=[]`、`queueAdds=0`。尚未创建验收线程、发送验收消息或进入两次重连场景，不能宣称真机重连通过。
- 失败前后只读查询均显示原终端 PID 16136 及子进程 PID 3804、6600 存在，启动标识相同。进程存在不足以证明仍在该 socket 路径监听。socket 路径的 reparse point 存在，修改时间为 `2026-12-17T09:19:21.1569758Z`；这也不能单独证明监听正常或确定拒绝连接的具体内部原因。
- 在线插件仍为 `1.0.8 / failed`。绑定文件 SHA-256 前后相同：`2b17930ddd045c2d762f286e3879a7b005affd274df2da0da5e6b64c968137bd`。隔离插件执行了停用清理，报告没有清理错误。
- 现场失败后停止后续部署及发布；未重试拒绝连接的真实验收、重启原进程、重放原巡检或作文任务，未改 EvolCore、ACP-APP，未发布 npm、升级 .193 或创建正式发布标签。

## 证据与后续条件

持久原始证据：`~/.agent-bridge/daily-repair-loop/evidence/manual-codex-reconnect-246-2026-12-22/`，包含 `246-result.json`、`246-after-readonly.stdout`、远端运行输出、候选 tarball、包完整性、预检及最终完整测试成功/失败记录。本机候选归档与临时构建输出位于 `/tmp/ab-codex-reconnect-354c836f-6ugrmcj9/`。

须先恢复并确认原 app-server 监听路径，再用独立标识重新验收两次自动重连、原线程上下文、事件续订及无重复投递。当前缺少这部分真机成功证据，不满足部署或发布门槛。
