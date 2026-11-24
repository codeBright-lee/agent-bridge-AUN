# Codex 原生目标命令实施计划

> 按已确认方案，使用 executing-plans 在 main 原地执行；复用现有话题控制链路。

**目标：** Android、Windows 的 ACP-APP 在当前 AUN 话题输入 `/goal`，直接管理该话题对应的 Codex 原生目标。

**架构：** AUN 在聊天队列前识别命令，沿用已确认 Owner、原生线程映射及绑定代次检查。Codex 插件调用 `thread/goal/get`、`thread/goal/set`、`thread/goal/clear`，结果加密返回原话题。目标由 Codex 保存，桥接层不另存副本。

**技术：** TypeScript、现有 Plugin Ability、Codex app-server 原生 RPC、node:test；不增加依赖。

## 命令与边界

| 命令 | 原生调用 |
| --- | --- |
| `/goal` | `thread/goal/get` |
| `/goal 目标正文` | `thread/goal/set`，提供 objective、origin=user |
| `/goal edit 新目标` | 同 set，显式替换目标并重置原生用量 |
| `/goal pause` | `thread/goal/set`，仅 status=paused、origin=user |
| `/goal resume` | `thread/goal/set`，仅 status=active、origin=user |
| `/goal clear` | `thread/goal/clear`，origin=user |

目标非空且最多 4000 字符。`/goal edit` 无正文时显示具体用法。暂停只承诺原生目标状态，不能声称中断正在执行的工具。未知或旧版不支持时给具体错误，不转普通模型请求；写请求不自动重发。暂停和恢复不重发 objective，避免重置用量。普通聊天请求不得以 origin=user 冒充 Owner 指令。

## 执行清单

- [x] 在 `tests-ts/aun-native-contract.test.ts` 增加路由和拒绝测试，确认新增测试失败，原有测试通过。
- [x] 在 `tests-ts/codex-tunnel-routing.test.ts` 增加原生 RPC、线程身份、用量保留及旧版本错误测试。
- [x] 在 `src-ts/plugins/aun/index.ts` 识别 `/goal` 并复用现有权限检查；在 `native-topics.ts` 复用非串行控制入口，暂停不等待聊天任务。
- [x] 在 `src-ts/plugins/codex-tunnel/index.ts` 增加受限 `agent/session/goal`，仅调用三个目标 RPC；验证返回线程及状态。普通模型处理入口明确拒绝目标控制命令。
- [x] 运行 `npm run build` 和两个专项测试文件；补充长任务暂停与绑定变化测试。
- [x] 同步两包 test 版本和 README，运行完整 `npm test`、`npm run build:packages`、打包预检、隔离安装加载及 `git diff --check`，提交本轮相关文件。
- [x] 从已提交源码构建并在 `.246` 用真实认证 Peer 完成命令及原生状态闭环，保留用户已有终端；成功后才部署 `.239`，检查 mab 和插件健康。
- [x] 保存真实验收结果并提交；没有通过的步骤如实标明，不正式发布 npm。

验证命令：`npm run build && node --test dist/tests-ts/aun-native-contract.test.js dist/tests-ts/codex-tunnel-routing.test.js`。完整测试使用独立 `TMPDIR`，避免既有测试依赖宿主临时目录。

官方依据：[app-server 目标接口](https://developers.openai.com/codex/app-server#manage-a-thread-goal)、[CLI 斜杠命令](https://developers.openai.com/codex/cli/slash-commands)；已与本机 Codex 0.169.0 生成协议核对。不修改 ACP-APP 或 EvolCore。

执行完成：代码提交 `580dbd5`；验收及边界见 [真机记录](../../verification/2026-11-24-codex-goal-real.md)。
