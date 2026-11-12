# AUN 普通聊天授权实施计划

> 执行方式：使用 `executing-plans` 在本会话逐项执行；已获用户确认，无需再次确认设计。

**目标：** 普通 Peer 被联系人策略阻止时，可向实时 Owner 申请准入并持久保存批准结果。

**架构：** 在现有 `AunMenu` 中复用访问策略存储及写入队列，入站提前处理 `/access`。只修改 AUN 插件、对应测试、包元数据及文档。

**技术栈：** TypeScript、Node.js 原子文件替换、node:test、现有 AUN SDK。

## 一、回归与准入修正

涉及 `tests-ts/aun-menu.test.ts`、`src-ts/plugins/aun/menu.ts`。

- [x] 新增回归：写入 `allowedAids=["external.agentid.cn"]` 后禁用名录，`chat("external.agentid.cn")` 应进入 Agent；名录可读的屏蔽名单仍应拒绝。
- [x] 运行 `npm run build && node --test dist/tests-ts/aun-menu.test.js`，确认新回归因未放行而失败。
- [x] 修正 `allowsChat`：名录不可读返回 `peer === ownerAid || saved.policy.allowedAids.includes(peer)`；保留实时归属及关联重查。

## 二、持久化申请和 Owner 管理

涉及 `src-ts/plugins/aun/menu.ts`、`src-ts/plugins/aun/index.ts`、`tests-ts/aun-menu.test.ts`。

- [x] 先添加入站回归：阻止 Peer 后收到 Owner 通知，从落盘 `requests` 读取 ID；Owner 执行 `/access approve <id>` 后 `allowedAids` 生效且重启仍能通信；拒绝后重发不重复通知。
- [x] 覆盖失效申请、非 Owner、关联变化、明文、附件、禁止名单、重复消息和通知失败重试；先运行并确认新行为缺失导致失败。
- [x] 在 `AunMenu` 增加申请数据校验及同文件保存，菜单更新始终保留申请。复用同一写入队列，落盘失败不更新内存。
- [x] 增加 `/access pending|approve|reject` 和专属话题中的“批准/拒绝”，实时验证共识 Owner；批准更新策略版本，通知 Peer 重发，不执行原任务。
- [x] `index.ts` 在 Ability 控制和聊天准入前消费访问命令，在普通聊天被拒绝处分配申请；保留原队列中再次检查准入的逻辑。
- [x] 运行 AUN 专项测试并确认零失败。

## 三、构建与提交

涉及 `packages/aun/README.md`、AUN 运行时/安装清单及锁文件。

- [x] 对比 npm、main 和 `.246` 的 AUN 版本，选用更高的唯一候选版本，同步相关清单。
- [x] README 写明 `/access` 用法、时效、拒绝和重试行为、与 Ability 权限的区别。
- [x] 执行 `npm test`、`npm run build:packages`、AUN 发布预检、`npm pack --dry-run`、隔离安装加载与 `git diff --check`；记录实际结果。
- [x] 提交中文 Git 记录后才部署；不推送、不合入 main、不发布 npm。

## 四、`.246` 真机闭环

- [x] 使用 AGENTS.md 指定密钥探测主机，刷新版本、绑定与策略，保存回滚包；避免覆盖其它终端的配置变更。
- [x] 仅更新已提交的 AUN 候选包，确认插件就绪、绑定不变、原限制仍在。
- [x] 本机 `devproj` 向 `pa246` 发送无副作用请求，验证 Owner 通知已加密投递；通知成功后请用户以 `lihui7` 批准。
- [x] 实际批准后重发 `/status`，核对加密回复及落盘允许名单，重载后验证；不代替 Owner 审批。
- [x] 保存验收证据、更新本计划状态并提交；最后一次独立话题复测因其他终端停止 `.246` 后台而未继续，已如实记录。

验收记录：[普通聊天准入验收](../../verification/2026-11-12-aun-chat-access-approval.md)。真实申请已获 Owner 批准，允许名单持久化；`devproj → pa246` 已收到批准通知和加密 `/status` 回复，后台被其他终端停止后的独立话题复测未继续。

## 本地验证记录

2026-11-12：新增 10 项回归。首次运行新增的 7 项均按预期失败（显式允许仍被拒绝或没有申请），修正后 AUN 专项 385/385 通过。完整 `npm test` 共 1806 项，1799 通过、7 项 Windows 专用测试跳过、0 失败。AUN 发布预检（仅预检）、`npm pack --dry-run`、独立目录实际安装与入口加载通过。

复审新增 5 项回归，共新增 15 项，并扩充已有断言；先观察 6 项预期失败，再修复通知状态、已处理话题、同话题 Ability 拒绝优先、Owner 回执失败、合法下划线 AID 重载及 Peer 系统通知。最终完整测试 1811 项，1804 通过、7 项 Windows 专用测试跳过、0 失败；最终 AUN 专项 390/390 通过。构建、发布预检、打包预览、实际打包、独立目录安装与入口加载均通过；复审未发现剩余必要缺陷。

版本复核：npm 为 `1.0.58`，最终复核时本地 main 已为 `1.0.60`，`.246` 为 `1.0.59-test.20261112.1`；本轮仅部署高于现场版本的内部候选 `1.0.59-test.20261112.2`，不发布 npm。正式发布仍须重新选择高于 npm、main 和主机三者的版本。测试日志保存在 `/tmp/aun-chat-access-*-20261112.log`，候选及隔离安装位于 `/tmp/aun-chat-access-20261112/`。
