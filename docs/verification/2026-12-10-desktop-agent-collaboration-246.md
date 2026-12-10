# .246 新桌面协作验收进度

日期：2026-12-10。目标是在 `.246` 的 WorkBuddy 新原生会话中，经 AUN 调用千问办公，再将真实审阅意见带回 WorkBuddy 原会话。

**本轮尚未完成业务闭环。** 已恢复后台、更新两个桌面协作测试插件并完成预检；两个现有桌面实例未开启 CDP，尚未发送本轮业务请求，也没有新的 `request_id` 或千问回执。2026-12-07 的验收仅为历史证据，不能代替本轮。

## 已完成的准备

- 正式后台原安装载荷中的总包为 `1.0.108`，`bundle.json` 却保留 `1.0.107`，启动完整性检查失败。重新下载并核验 `1.0.108` 后恢复一致载荷，通过原有用户计划任务 `aba` 启动；后续独立 SSH 连接读回 `/api/health` 为 `ok`。
- 本轮未创建身份或修改 AID 绑定。WorkBuddy 使用 `workbuddy246.agentid.cn`，千问使用 `qw246.agentid.cn`，管理员使用 `bridge246.agentid.cn`；双方配置的 Owner 均为 `lihui7.agentid.cn`。管理接口读回双方 `ownerVerified=true`、`published=true`，且已选中 `agent/task/run`。
- 原安装的 `agent-bridge-workbuddy@1.1.50`、`agent-bridge-qwenwork@1.0.47` 未携带 `collaboration-tools.js` 和 `collaboration-mcp.js`，入口也未接入 `desktopCollaboration`。因此不能直接用这些正式包验收本次原生协作。
- 在 `main` 提交 `fbed58ba2725feb338b07abe3d0570d18f634ff4` 准备独立测试版本，使用现有构建脚本打包，核对包清单、运行时 manifest、原生协作模块及入口加载。未发布 npm。
- 将包上传 `.246`、核验 SHA-256、解压到标准下载缓存，再通过既有 `/api/plugins/<id>/update` 接口热更新。插件更新前后 WorkBuddy 主进程 PID `10736`、千问主进程 PID `5864` 及其启动时间均不变，未重启桌面。

| 插件 | 本轮已安装测试版本 | 测试包 SHA-256 |
| --- | --- | --- |
| WorkBuddy | `1.1.51-test.20261210.1` | `7c88425b20674261349208655b51d54482a95853b56609fe7d1722a063aeb2c9` |
| 千问办公 | `1.0.48-test.20261210.1` | `1aa46bac7c28a38a93b8205a78e5738daac39af8eb3baadb96fec415a7ff3ebe` |

检查时总包为 `1.0.108`、管理员为 `1.0.7`、AUN 为 `1.0.90`；AUN 由原自动更新策略升级，并非本轮修改或发布的包。

## 当前阻塞与后续步骤

2026-12-10 19:26（北京时间）的正式后台报告两个插件生命周期均为 `ready`，但它不代表桌面调用就绪：

- WorkBuddy 健康状态为 `failed`，说明 CDP 连接失败（本次保存的端口 `51696`）。
- 千问健康状态为 `degraded`，说明当前 CDP 离线（端口 `9228`）。
- 两个桌面仍使用各自原安装路径及原用户目录。千问用户目录有草稿恢复文件，当前 UI 自动化无法核验编辑器内容；本轮未清空草稿、结束进程或创建隔离用户目录。

已请求确认各正常退出并重开一次这两个桌面，以开启 CDP；确认前保持原窗口。本工程 `src-ts/plugins/desktop-runtime.ts` 的既有保护会拒绝为接管 CDP 而自动结束用户已打开的桌面。

接通后，使用 WorkBuddy 新测试会话读取真实自身身份和管理员目录，发现千问精确契约和设备，由 WorkBuddy 模型提交一次 `agent/task/run`，随后查询原请求。只有核验千问实际回包、原会话收到并采用建议后，才能把本记录更新为通过。`call-qwen` Skill 触发、反向调用和其他桌面组合均未在本轮重新验收。

## 本地验证与证据

`npm run build:packages` 通过。为当前会话设置独立 `TMPDIR` 后，下列协作专项共 130 项通过、0 失败、0 跳过；首次未设置 `TMPDIR` 的执行因测试前置条件失败，不计为通过。

```sh
TMPDIR=/tmp/aba-collaboration-20261210-tmp node --test \
  dist/tests-ts/aun-collaboration-context.test.js \
  dist/tests-ts/aun-collaboration-host.test.js \
  dist/tests-ts/aun-collaboration-service.test.js \
  dist/tests-ts/aun-collaboration-integration.test.js \
  dist/tests-ts/collaboration-mcp.test.js \
  dist/tests-ts/workbuddy-collaboration-tools.test.js \
  dist/tests-ts/workbuddy-collaboration-plugin.test.js \
  dist/tests-ts/qwenwork-collaboration-tools.test.js \
  dist/tests-ts/qwenwork-collaboration-plugin.test.js
```

本轮不是正式发布，未运行完整 `npm test` 或完整 npm 发布门槛。主机证据保存在 `C:\Users\molian\agent-bridge-validation\collaboration-20261210\`，包括 `backend-repair.result.json`、`candidate-prepared.json`、`preflight-result.json` 和两个小型测试包。`candidate-prepared.json` 记录上传缓存时的状态，实际安装版本以稍后的 `preflight-result.json` 为准。临时截图检查任务已删除。
