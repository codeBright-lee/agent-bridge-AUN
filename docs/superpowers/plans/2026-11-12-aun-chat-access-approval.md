# AUN 普通聊天授权实施计划

> 执行方式：使用 `executing-plans` 在本会话逐项执行；已获用户确认，无需再次确认设计。

**目标：** 普通 Peer 被联系人策略阻止时，可向实时 Owner 申请准入并持久保存批准结果。

**架构：** 在现有 `AunMenu` 中复用访问策略存储及写入队列，入站提前处理 `/access`。只修改 AUN 插件、对应测试、包元数据及文档。

**技术栈：** TypeScript、Node.js 原子文件替换、node:test、现有 AUN SDK。

## 一、回归与准入修正

涉及 `tests-ts/aun-menu.test.ts`、`src-ts/plugins/aun/menu.ts`。

- [ ] 新增回归：写入 `allowedAids=["external.agentid.cn"]` 后禁用名录，`chat("external.agentid.cn")` 应进入 Agent；名录可读的屏蔽名单仍应拒绝。
- [ ] 运行 `npm run build && node --test dist/tests-ts/aun-menu.test.js`，确认新回归因未放行而失败。
- [ ] 修正 `allowsChat`：名录不可读返回 `peer === ownerAid || saved.policy.allowedAids.includes(peer)`；保留实时归属及关联重查。

## 二、持久化申请和 Owner 管理

涉及 `src-ts/plugins/aun/menu.ts`、`src-ts/plugins/aun/index.ts`、`tests-ts/aun-menu.test.ts`。

- [ ] 先添加入站回归：阻止 Peer 后收到 Owner 通知，从落盘 `requests` 读取 ID；Owner 执行 `/access approve <id>` 后 `allowedAids` 生效且重启仍能通信；拒绝后重发不重复通知。
- [ ] 覆盖失效申请、非 Owner、关联变化、明文、附件、禁止名单、重复消息和通知失败重试；先运行并确认新行为缺失导致失败。
- [ ] 在 `AunMenu` 增加申请数据校验及同文件保存，菜单更新始终保留申请。复用同一写入队列，落盘失败不更新内存。
- [ ] 增加 `/access pending|approve|reject` 和专属话题中的“批准/拒绝”，实时验证共识 Owner；批准更新策略版本，通知 Peer 重发，不执行原任务。
- [ ] `index.ts` 在 Ability 控制和聊天准入前消费访问命令，在普通聊天被拒绝处分配申请；保留原队列中再次检查准入的逻辑。
- [ ] 运行 AUN 专项测试并确认零失败。

## 三、构建与提交

涉及 `packages/aun/README.md`、AUN 运行时/安装清单及锁文件。

- [ ] 对比 npm、main 和 `.246` 的 AUN 版本，选用更高的唯一候选版本，同步相关清单。
- [ ] README 写明 `/access` 用法、时效、拒绝和重试行为、与 Ability 权限的区别。
- [ ] 执行 `npm test`、`npm run build:packages`、AUN 发布预检、`npm pack --dry-run`、隔离安装加载与 `git diff --check`；记录实际结果。
- [ ] 提交中文 Git 记录后才部署；不推送、不合入 main、不发布 npm。

## 四、`.246` 真机闭环

- [ ] 使用 AGENTS.md 指定密钥探测主机，刷新版本、绑定与策略，保存回滚包；避免覆盖其它终端的配置变更。
- [ ] 仅更新已提交的 AUN 候选包，确认插件就绪、绑定不变、原限制仍在。
- [ ] 本机 `devproj` 向 `pa246` 发送无副作用请求，验证 Owner 通知已加密投递；通知成功后请用户以 `lihui7` 批准。
- [ ] 实际批准后重发 `/status`，核对加密回复及落盘允许名单，重载后再验证；不代替 Owner 审批。
- [ ] 保存验收证据、更新本计划状态并提交；若真机验证受阻，如实记录实际阶段。
