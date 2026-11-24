# Codex 默认 Full Access 与 Goal 回传修复计划

用户已要求默认沿用 Codex App 的 Full Access，并要求 Goal 的正文和待确认问题回到 AUN 原话题。沿用现有原生 Goal 接口与 Owner 校验，不增加全局权限配置。

## 根因与设计

- `thread/start` 没传审批和沙盒参数。新线程默认传 `approvalPolicy=never`、`sandbox=danger-full-access`；已选线程在下一次聊天或启动 Goal 前应用同样设置，仅影响精确线程。
- Goal 由 Codex 自行启动；现有接收器只处理本插件投递的 active turn，后台正文和提问被丢弃。增加有界、按线程隔离的事件缓存；通过只读 Ability 拉取，AUN 复用已验证 Owner、话题映射及加密发送。
- AUN 在修改 Goal 前取得事件游标，之后持续读取新增正文、提问和完成状态。一个话题只保留一个监听；变更绑定、删除话题、停用插件立即失效。写请求不自动重试；未知发送结果明确报错。
- 用户问题仍需回答，Full Access 不替用户填写答案；回复编号走已有原生 request ID，不变成新的模型任务。不回传思考文本。
- 不修改 Codex、EvolCore、ACP-APP 或其他桌面插件，不重启 daemon 和已有终端。

## 执行

- [ ] 先增加 Full Access 参数、后台正文/提问/线程隔离和失效游标回归，确认旧实现失败。
- [ ] 在 Codex Tunnel 复用现有交互解析，实现默认权限和 Goal 事件读取；AUN 增加精确话题监听及发送失败处理。
- [ ] 验证 AUN 正文加密回原话题、停止后不发送、同一请求只执行一次。
- [ ] 专项测试、完整 npm test、build:packages、两包预检、隔离安装加载、diff 检查。
- [ ] 提交 main 后，先在 .246 部署 test 包进行真实 Goal 正文与提问闭环，再部署 .239；核对服务存活。

外部参考：本机 `~/github-src/codex` 的 app-server 协议与 Goal 实现只读核对。该目录没有 `.git`，`git pull --ff-only` 返回不是 Git 仓库，无法更新。
