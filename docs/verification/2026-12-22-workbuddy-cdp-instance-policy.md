# WorkBuddy 原用户目录与 Remote 实例策略验收

源码提交：`0e5659de13e162650f35d66cca46070fd8763d01`。本轮为用户追加的手工排查，没有重新领取每日巡检批次，也没有重发巡检或聊天任务。

## 已确认的实现边界

- 继续使用 WorkBuddy 原有用户目录；本轮实机目录是 `C:\Users\molian\.workbuddy\app`。不创建第二份 WorkBuddy 用户目录，不复制登录数据或缓存。
- 不修改快捷方式、注册表、WorkBuddy 安装文件或全局环境变量。后台启动子进程时传入 `--remote-debugging-port`，并仅在子进程环境设置 `WORKBUDDY_REMOTE_DEBUGGING_PORT`。
- 没有修改启动入口时，后台不能给已经由用户启动的进程补写启动参数。已有可用 CDP 就连接；没有可用 CDP 时，现有恢复流程会清理同用户、同安装位置的普通进程，再带参数启动。
- 没有新增常驻扫描任务。沿用既有 CDP 连接、按需恢复与进程核验流程。
- 本轮修正仅限定 WorkBuddy：保留有效 CDP 时，只清理其它带 Remote 参数的主实例，保留普通用户实例；没有有效 CDP、确实需要恢复时，仍允许清理普通实例。渲染、工具及子进程不按独立主实例计数。其它客户端沿用原规则。

## 源码与本地验证

改动仅涉及 `src-ts/plugins/desktop-launch.ts` 和 `tests-ts/desktop-launch.test.ts`。用户已有的 `.gitignore`、AUN 与安装器测试等未提交改动完整保留，未进入源码提交或候选包。

复核时发现前一版未提交实现会同时影响其它桌面客户端，且原 Windows 用例没有同步覆盖新预期。本轮先以回归测试确认失败，再限定为 WorkBuddy，并更新真实 Windows 进程用例，验证普通进程保留和其它客户端原规则。

从该提交通过 `git archive` 导出准确源码，在隔离目录验证；未创建额外 worktree。

| 验证 | 结果 |
| --- | --- |
| 新增回归的失败验证 | 1 项按预期失败，确认缺少 WorkBuddy 专属边界 |
| 构建及桌面专项 | 211 项，200 通过、0 失败、11 项 Windows 条件跳过 |
| 完整 `npm test`，含 `build:packages` | 3933 项，3890 通过、0 失败、43 项平台条件跳过 |
| `.246` Windows 专项 | 16 项全部通过，无跳过；覆盖真实临时进程和进程树 |
| 核心包、WorkBuddy 包发布预检 | 两包均通过，包含 `npm pack --dry-run` |
| 实际 tarball 隔离安装和加载 | 通过；`DesktopProcessManager` 与 `WorkbuddyPlugin` 可加载，核心与插件的共享启动模块摘要一致 |
| `git diff --check` | 通过 |

完整测试显式设置会话 `TMPDIR`，排除了此前缺少该环境变量造成的失败。预检构建标记为上述源码提交、`dirty=false`。本地 tarball 沿用清单版本 `agent-bridge-aun@1.0.116`、`agent-bridge-workbuddy@1.1.54`，仅供私有验证，不是新的正式发布物；没有以这两个既有版本重新发布。

## `.246` 真实 CDP 与恢复实验

1. 最初后台记录的 `26107` 未监听，随后复查已恢复。恢复后的在线后台为 `1.0.116`，安装源码标记为 `e105c98e4aa9bd0fd45857d6abbcba5e98f3ee93`；WorkBuddy 插件为 `1.1.54`。没有把最初的离线状态当成本轮最终停止原因。
2. 使用候选共享启动模块执行真实 CDP 保留检查，端口为本机 `55868`。页面在清理前后均可读取，清理列表为空，原 PID `14452`、`16640` 及创建时间保持不变。
3. 重启实验前检查全部 11 条通话记录，没有 `running` 或 `waiting`；页面没有生成、确认面板、草稿或附件/技能标签。随后暂时停止 WorkBuddy 插件，复用原用户目录启动普通 WorkBuddy，确认没有 Remote 主实例且所属端口没有可用 CDP。
4. 已提交候选的恢复流程能够带 Remote 参数启动并连上真实 CDP。但客户端回到首页，等待后仍未自动选回原会话，因此实验 `result.json` 为 `ok=false`，不计为完整验收通过。
5. 测试 SSH 结束后复查，候选启动的 WorkBuddy 进程和 CDP 均已消失。具体退出来源尚未核实，不能仅凭现象归因为 Windows 的作业对象或用户操作。
6. 随后通过现有在线后台的 `POST /api/plugins/workbuddy/restart-desktop` 恢复客户端。确认原任务仍存在，并通过已有会话切换能力选回该任务，没有新建或重发任务。恢复检查为 `ok=true`，受管 Remote 主实例为一个，在线插件健康为 `ready`。

原会话由验收清理操作显式选回，不能描述为客户端重启后自动恢复了原选中任务。通过现有后台恢复现场，也不能代替候选后台的升级、重启、持续连接与回滚验收。

## 发布与远端状态

- 已只读核对 npm registry、主线和两机安装：核心均为 `1.0.116`，WorkBuddy 插件均为 `1.1.54`。没有提升正式版本、发布 npm、创建发布标签或替换两机已安装的后台和插件包。
- `.193` SSH 和后台正常；只读健康检查显示 WorkBuddy CDP 未连接。本轮没有重启其 WorkBuddy、修改配置或升级其插件。
- 必要真机验收未完整通过，按 `AGENTS.md` 停止发布及后续部署。后续需要通过常驻后台验证准确候选的进程持续存活与原任务恢复，并完成后台升级、健康和回滚验收，才能继续正式发布与 `.193` 升级。
- 已恢复 `.246` 的原任务和在线连接；本轮 Windows 临时进程及测试目录按明确路径清理，不清理用户资料或其它软件文件。

## 原始证据

本机证据目录：`~/.agent-bridge/daily-repair-loop/evidence/manual-workbuddy-cdp-policy-2026-12-22-0e5659de/`。

其中保留 `npm-test.log`、`focused.log`、`246-windows-test.log`、两包预检、打包和隔离加载记录、`246-real-cdp-retain.log`、`246-real-recovery.log`、`246-after-ssh-exit.json`、`246-backend-restart-desktop.log`、`246-restored-conversation.json` 及最终恢复状态。失败尝试与恢复成功记录分别保存，没有用成功记录覆盖失败结论。
