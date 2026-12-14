# Bridge 自身好友申请与豆包草稿修复验收

本轮在 `fix/desktop-agent-table` 分支、`8a390509` 基础上修改 AUN 和豆包插件，不改桌面壳、ACP-APP 或 EvolCore，不发布 npm。

## `.193` 真实好友入站

北京时间 2026-12-14 15:45:52.323，`bridge-a1b2c3.agentid.cn` 收到 `pa-xa3wxl.agentid.cn` 的加密好友邀请：

- 类型 `friend.invite.v1`，协议版本 1。
- 消息 ID：`m-02d088824c9b4956b53f48e391e93ec3`。
- 邀请 ID：`friend-invite-0c4e6358-fd14-4607-b1ac-125a9ff710c0`。
- 入站账本已有记录，状态 `pending`；待办与结果队列尚未生成该邀请，白名单没有申请人。
- Bridge 的真实类型为 `agent`，签名声明及归属共识的 Owner 均为自己，锁定状态 `locked`，关系版本 1。

根因是好友列表及 `friendBinding` 接线均排除了 `manager`。收据虽在 SDK 确认前可靠保存，后台恢复时仍无法生成 Bridge 自身的待办，桌面和共享手机接口都读不到它。修复后 Bridge 复用原有签名、真实 Owner、关系版本、关联及密钥检查，加入现有好友列表；自己 Owner 的待办保留本地，不再经 AUN 向自己转交。原有桌面和手机审批入口不变，只有明确同意后才写目标身份的白名单。

回归先复现 Bridge 不在列表及待办缺失，再验证同意、拒绝、旧入站恢复、锁定和类型限制、Owner 改变使旧申请失效。真实 PA 申请未代用户同意或拒绝，远程账本未手工修改。只读取证副本保留在 `.193` 用户目录 `.agent-bridge/backups/friend-pa-xa3wxl-20261214.json`。

## 豆包草稿与共享聊天

用户明确要求遇到残留草稿先完整备份、清空，再继续本轮请求。新实现先只读预检页面、原生模块及唯一可见未禁用控件，再保存编辑器 JSON、HTML、文本、页面和时间至插件数据目录 `draft-recovery.jsonl`；清理前再次核对唯一控件和编辑器、原页面、原内容及未生成状态，使用编辑器命令清空，严格复检空输入后才发送。备份期间取消请求不继续清空。备份或清理失败不发送草稿；只有豆包新建前返回明确 `DOUBAO_DRAFT_PENDING`，才恢复对应原话题的 `unstarted` 状态。超时、首轮发送失败及其他插件同名错误都保留未知状态，不重放原消息。

在 `.193` 旧安装上，已按授权完整备份 55 字富文本及引用，临时清空后通过共享 ACP → Bridge AUN → 豆包得到唯一验证标记的正确回复。随后恢复原草稿，文本、编辑器 JSON 和 HTML 均与原备份一致。该结果验证旧安装的真实链路和可恢复清理步骤，不能替代新候选自动清理的真机验收，也不能代表实体手机界面已验收。

原草稿不符合巡检或共享验证文本特征，持久桥接消息中没有精确匹配，尚不能确认是哪次操作产生。完整内容仅保留于主机用户目录 `.agent-bridge/backups/doubao-draft-20261214-share/`，不入仓库。

## 验证及部署边界

好友专项 27/27、追加清理边界后的好友、草稿及布局综合专项 239/239 通过。执行命令：

```sh
node --test dist/tests-ts/aun-friends-plugin.test.js dist/tests-ts/aun-friends.test.js dist/tests-ts/installer-desktop-friends.test.js
node --test dist/tests-ts/aun-thread-contract.test.js dist/tests-ts/aun-thread-service.test.js dist/tests-ts/doubao-plugin.test.js dist/tests-ts/doubao-native-task.test.js dist/tests-ts/aun-native-topics.test.js dist/tests-ts/aun-friends-plugin.test.js dist/tests-ts/aun-friends.test.js dist/tests-ts/installer-desktop-friends.test.js dist/tests-ts/doubao-layouts.test.js dist/tests-ts/desktop-layout-adapters.test.js
TMPDIR=/tmp/bridge-friend-draft-tests-20261214 npm test
node scripts/publish-packages.mjs --only=agent-bridge-auncore
node scripts/publish-packages.mjs --only=agent-bridge-doubao
git diff --check
```

两个包的构建和发布预检通过；`npm pack --dry-run` 入口、清单、配置及依赖齐全，不含草稿或用户账本。实际打包后在隔离目录安装、加载运行时并编译配置 schema，通过版本和完整性核验。

最终完整测试 3550 项：3512 通过、0 失败、38 跳过。跳过项为当前 Linux 环境不能执行的 Windows／交互安装验证及原有飞书编号列表用例。第一次漏设 `TMPDIR`，部分现有测试未进入业务即失败；补齐环境后的第二次运行遇到 Node 测试进程的 `Unable to deserialize cloned data due to invalid or unsupported version`，对应 WorkBuddy 安装脚本文件单独重跑 3/3 通过，整套重跑通过。独立审查发现清理前布局和取消边界两项 P2，修复后再次执行上述最终专项与完整测试均通过，独立复核 7/7 通过，无遗留可行动 P1/P2。

候选包完整性：

| 包 | 版本 | SHA256 |
| --- | --- | --- |
| `agent-bridge-auncore` | `1.0.93-test.20261214.3` | `6190597aa7526d010c599f2fe1d94f0bf0c2576475d73d2be1bf1eda6e1d5c6b` |
| `agent-bridge-doubao` | `1.0.56-test.20261214.1` | `885bf4cd1b160d8d0536bfa4268e6ba7ad8c571d67a3244707b64ac88ee94977` |

按项目规则必须提交后先在 `.246` 真机验收，通过后才能升级 `.193`。已核对 SSH 配置及公钥指纹，以 `id_ed25519_19216831_246_restore_20261023`、`IdentitiesOnly=yes`、`BatchMode=yes` 显式连接 `molian@192.168.31.246` 执行 `hostname`，连接超时；此前还出现无路由。因此候选尚未部署到任一主机，也未发布 npm，`.193` 托盘弹窗和实体手机通知仍待候选真机验证。
