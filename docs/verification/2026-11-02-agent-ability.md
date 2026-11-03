# Agent Ability 集成验证

日期：2026-11-02

## 实现范围

- 核心增加可选 Ability 声明和 AUN 受控调用接口，检查 Provider AID 的精确绑定、插件生命周期、参数/结果 schema、执行前授权和最晚启动时间；没有声明的旧插件继续使用原聊天链。
- WorkBuddy、千问办公、豆包、ZCode、DSH、ChatGPT 各自的 `ability/index.ts` 声明 `agent/status/readiness`，仅返回有限状态，不公开端口、路径、凭据或会话。
- AUN 增加规范 L1/L3 发布及撤销、认证加密消息分流、在线发现、宿主委托 Owner 控制权证明、逐项确认和持久幂等执行。撤销、解绑和 Owner 变更永久使旧待确认操作失效；重载执行中操作保存为 unknown，不自动重跑。
- AUN 页面显示发布选择、Owner 验证和待确认完整请求；个人助理兼容规范 `capabilities`/`detail_ref` 及旧 `abilities` 索引，没有放宽其调用授权。

## 本地完整门禁

为排除其它终端的日志、安装器和 WorkBuddy 改动，从 Git 暂存区导出隔离快照，所有命令均针对待提交的实现运行。

| 验证 | 结果 |
| --- | --- |
| `npm test` | 共 1058 项；1054 通过、4 跳过、0 失败 |
| `npm run build:packages` | 通过；完整测试入口先执行此命令，发布预检再次构建 |
| `node scripts/publish-packages.mjs` | daemon 与 12 个插件包全部预检通过；没有传 `--publish` |
| `npm pack --dry-run --json` | daemon、AUN、个人助理及六个桌面插件包清单检查通过，无秘密配置、状态目录或 node_modules |
| 实际 tgz 隔离安装 | daemon 和 8 个独立插件用 `npm install --ignore-scripts --no-audit --no-fund` 安装；8 个独立入口及对应 8 个内置入口实例化成功，六个 readiness 声明存在 |
| `git diff --check`、`git diff --cached --check` | 通过 |

4 个跳过项是 Linux 无法执行的 Windows 专项：桌面进程清理、自定义安装目录识别、安装向导隔离旧后台和卸载后台。没有用本地通过替代这些平台验收。

已覆盖撤销时聊天继续、撤销/解绑/证明失效的执行竞态、重复请求幂等、持久化失败隔离、未知执行状态、公开读取的凭据/超时/大小/正文核对，以及实际 AUN Storage 的两跳下载地址。真实发现的重定向不兼容先补失败回归后修复：仅允许进入对应 Provider 存储路径后，转到同一 HTTPS origin 的 `/api/storage/download`，不允许 Provider 直接转到下载端点。

## Windows 真实闭环

指定主机为 `molian@192.168.31.246`。独立身份和隔离宿主的阶段结果、原 daemon 状态及限制见 [真机验收记录](2026-11-02-agent-ability-real.md)。桌面 readiness 的宿主只查询生产 daemon 的只读 health，不启动第二个桌面插件、心跳或 CDP；该验收不能作为新版桌面 CDP 行为的证明。

## 发布与后续边界

本轮不发布 npm、不替换生产 daemon。打包使用当前源码版本进行本地验证，不构成同版本再次正式发布；正式发布前必须按 AGENTS.md 提升版本并重新执行发布门禁。聊天、会话和附件的远程 Ability handler 不在第一阶段范围内。
