# 联系人管理实施计划

> 执行者要求：使用 `writing-plans`、`subagent-driven-development` 与 `dispatching-parallel-agents` 的任务分工、规格核对和代码审查流程。用户已指定多子 Agent 实施；按项目规则在现有工作区分配不重叠文件，不创建分支或 worktree，不覆盖其他修改。

**目标：** 桌面原“好友申请”改名“联系人”，按 AID 展示包括升级前已通过申请在内的真实好友，支持删除、黑名单与静默拒绝；t3code-aun 同步提供管理。

**架构：** 复用 AUN 好友账本、menu 策略 writer、manager 配置串行器和桌面维护 CLI。页面只读取后端关系和能力，不根据历史自行恢复权限。t3code-aun 复用固定维护入口及现有共享授权，不修改已有脏改动。

**技术栈：** TypeScript、Node.js、Avalonia/.NET 10、t3code-aun Effect/Schema 和 React Native；不增加依赖。

设计依据：[联系人设计](../specs/2026-12-31-contacts-management-design.md)。实施不得省略该设计的权限、持久恢复与升级行为。

## 执行状态

2026-12-31：任务 A–F 的代码与主集成均已提交；后台与维护层 14 个专项合计 205 项通过，t3code-aun 最后四个专项 65 项通过。`.246` 最终候选真实好友闭环 10 步通过，Windows 交互会话内联系人 UI 专项 91 项通过。

19:00 后复测：已绕过本机 Prefab 等号路径问题，成功安装调试 APK 并在模拟器打开三个联系人视图；补齐用户要求的红标保留与进入时优先定位申请。`.246` 后台第二轮真实闭环 10 步通过，最新 Windows 联系人专项 95 项通过。模拟器当前关联旧共享服务，仅只读界面得到实际验证，手机端完整修改仍待新版共享服务闭环。真实跨主机 Owner 静默协议仅有本地回归验证。详见[联系人验收记录](../../validation/2026-12-31-联系人管理验收.md)；本联系人功能未发布 npm、未升级在线后台或其他主机。

## 文件所有权与接口

| 任务 | 允许修改 | 责任 |
| --- | --- | --- |
| A：准入与菜单 | `src-ts/plugins/aun/menu.ts`、`tests-ts/aun-contact-policy.test.ts` | 删除状态、代次、旧策略归一化、单对象策略操作和名录候选 |
| B：好友关系与拒绝 | `src-ts/plugins/aun/friends.ts`、新增 `src-ts/plugins/aun/friend-auto-rejections.ts`、`tests-ts/aun-contacts.test.ts` | 历史好友列表、代次、取消、受限自动拒绝账本与迁移 |
| C：桌面界面 | `desktop/AgentBridge.Desktop/MainWindow*.cs` 中好友相关文件、`MainWindow.axaml`、桌面好友测试、`desktop/README.md` | 原页整合、身份选择、三个视图、确认操作、旧好友展示 |
| D：维护协议 | `installer/node/desktop-friends.ts`、`tests-ts/installer-desktop-friends.test.ts` | 严格字段验证和固定命令转译 |
| E：t3code-aun 共享接口 | 独立工程的 `packages/contracts/src/aunFriends.ts`、`packages/network-aun/src/client/friends.ts`、`apps/server/src/network/AunFriendsBridge.ts` 及对应测试 | 联系人共享快照、修改请求、原授权重查 |
| F：t3code-aun 页面 | 独立工程的 `apps/mobile/src/features/connection/aun-sharing/AunFriendNotifications.tsx` 及新增页面/测试 | 好友、申请、黑名单入口与确认，复用现有 client store |
| 主 Agent：集成 | `src-ts/plugins/aun/index.ts`、新增 `contact-owner-policies.ts`、管理授权记录、CLI 帮助、集成测试和验收记录 | 同步协议、授权来源、生命周期接入、验证和提交 |

t3code-aun 已检查状态且 `git pull --ff-only` 成功；`AunSharing.ts`、`AunSharing.test.ts` 和 `docs/user/remote-access.md` 的原修改禁止覆盖。实际需要触及它们时停止该路径并报告，不通过复制代码绕行。

各 Agent 在提交前向主 Agent报告文件、验证和未完成项，由主 Agent统一串行提交。不得各自 stage 其他 Agent 文件；正在写的相关文件不交叉改动。

### 统一 TypeScript 契约

```ts
export type ContactAction = "remove" | "block" | "unblock";
export interface ContactExpectation {
  ownerAid: string;
  relationVersion: number;
  association: string;
  expectedAccessRevision: string;
}
export interface ContactView {
  aid: string;
  label?: string;
  sources: string[];
  state: "friend" | "blocked" | "removed";
  contactGeneration: number;
  canRemove: boolean;
  canBlock: boolean;
  canUnblock: boolean;
  reason?: string;
}
```

`friends.list()` 保留现有字段，增加每个 Agent 的 `relationVersion`、`association`、`contacts` 和 `contactManagementSupported`；访问版本仍为现有 `accessRevision`。联系人来源使用 `explicit`、`approved`、`accepted`、`internal`、`owner`、`personal_assistant`、`directory`；同一 AID 合并。`removed` 条目供核验及历史，不放入页面好友表。

menu 提供 `contactGeneration(aid, ownerAid, peer)`、`changeContact(aid, peer, ownerAid, target, action, expectedAccessRevision, guard)`、`contactCandidates(aid, ownerAid)`；`changeContact` 返回策略新快照。`approveFriend` 扩展可选恢复参数 `{ generation, restore }`，旧调用继续兼容；删除后必须匹配新代次和明确用户动作才能恢复。friends 暴露 `changeContact(aid, peer, action, expected)`，由 index 串行调用并核对真实 binding。

维护输入为 `{aid, peerAid, ownerAid, relationVersion, association, expectedAccessRevision}`，只允许这些字段。命令按设计保留全部比较参数。成功回执至少包含 `aid`、`peerAid`、`state`、`accessRevision`、`contactGeneration` 和 `managementState`；处理中与失败不伪装成功。

## 任务 A：准入策略与兼容读取

- [x] 先增加旧策略与新状态测试：删除显式或自动好友后 `allowsChat` 为 false，其他 AID 不变；解除旧黑名单仍为非好友。
- [x] 扩展内部持久状态 `removedAids`、每对象代次，缺字段兼容；它们不得成为可写菜单资源。只读快照不重写文件。
- [x] 在同一 writer 内实现三种关系转换、版本比较、Owner/关联 guard 与保存后确认；真实 Owner 不可删除或屏蔽。
- [x] 旧菜单单对象删项复用转换；多对象删除、拉黑和解除明确拒绝，不部分应用。对外部 Owner 保留同步门槛。
- [x] 名录不可读时返回明确来源错误，保留显式好友；候选读取包含个人助理、目录及已知内部身份，不把全开放等同好友。
- [x] 验证：`npx tsc --pretty false`，`node --test dist/tests-ts/aun-contact-policy.test.js dist/tests-ts/aun-menu.test.js`。

最小检查示例：

```ts
assert.equal(await menu.allowsChat(aid, peer), false);
assert.equal(menu.friendSnapshot(aid, owner, target).removedAids.includes(peer), true);
assert.equal(menu.contactGeneration(aid, owner, peer), 1);
```

## 任务 B：历史好友、删除与自动拒绝

- [x] 用已有批准申请、接受邀请、显式名单写入旧版夹具，先证明首次 list 缺失关系；补删除后历史不复活的反例。
- [x] list 合并显式及历史候选，只按当前 binding、准入、删除和屏蔽核验；不重放邀请、不授权。名录错误分开报告，不丢已有显式好友。
- [x] 保存请求和出站邀请的创建代次，变更关系后取消旧授权/反向邀请恢复，加载校验、查询终态和 drain 一起更新。
- [x] 新建按 AID 有界自动拒绝账本；决定与持久投递对应原邀请，重复消息幂等，过期不伪造决定时间。
- [x] 拉黑后已有申请和旧隔离收据退出待办；超过 256 条时使用受限迁移快照，不减少普通额度；转移键先对账后投影。
- [x] 无本机 Owner 权限时严格走有权策略和能力门槛，不签伪回执；协议接入通过主 Agent 提供的回调协作。
- [x] 验证：`node --test dist/tests-ts/aun-friends.test.js dist/tests-ts/aun-contacts.test.js dist/tests-ts/aun-collaboration-friends.test.js`。

最小检查示例：

```ts
assert.equal(view.contacts.filter(row => row.aid === peer && row.state === "friend").length, 1);
assert.equal(view.requests.some(row => row.peer === blocked && row.state === "pending"), false);
assert.equal(sent.filter(row => row.payload.invite_id === inviteId && row.payload.status === "rejected").length, 1);
```

## 任务 C、D：桌面与维护接口

- [x] 维护层先写拒绝缺失版本、非法 AID、额外白名单字段及错误回执测试；加入三种固定转译并回读结果。
- [x] 原顶部页改名“联系人”，页内好友/申请/黑名单，按身份选择保留草稿；提醒仍定位申请，桥接入口定位桥接好友。
- [x] 每条历史已通过好友直接展示，合并来源；已删除不显示为好友，黑名单单列，Owner 行无破坏性按钮。
- [x] 删除和拉黑确认框展示双方 AID；取消不调用 CLI，提交锁定，失败保留旧结果并显示真实错误。
- [x] 刷新失败保留不可操作旧数据；不支持的新接口隐藏修改能力且说明升级。
- [x] 增加已有 approved/accepted 历史、按身份隔离、确认取消、删除、拉黑、解除不恢复、窄窗和后台刷新测试。
- [x] 验证：`node --test dist/tests-ts/installer-desktop-friends.test.js`；`/home/lihui/.local/share/agent-bridge-dotnet/dotnet run --project desktop/AgentBridge.Desktop.Tests -c Release -- --ui`。

## 任务 E、F：t3code-aun

- [x] 扩展既有 `t3.aun.friends.v1` 契约，旧快照可缺联系人字段；能力明确返回，不猜命令；消息保持既有字节与条目上限，超限不截断成假空名单。
- [x] server 固定 CLI 支持联系人列表与三操作；保留共享连接当前授权核验，禁止客户端提交程序路径。
- [x] client store 按共享路由和自身 AID 保存关系与版本；修改后核验回执再刷新，不串其他主机或身份。
- [x] 现有入口改为联系人并展示好友、申请与黑名单；无权限只读；历史已通过好友来自后端当前关系。
- [x] 补充契约解码、共享撤销、断线重连、版本冲突、旧服务、历史好友与 UI 操作验证。界面中文沿现有 `gt`。
- [x] 在独立工程运行 `vp test run packages/network-aun/src/client/friends.test.ts apps/server/src/network/AunFriendsBridge.test.ts` 和对应移动组件测试，只运行专项检查；不跑整库、不启动真实用户服务。

## 主 Agent 集成任务

- [x] 维护接口、menu、friends 的字段统一后接 `friends remove|block|unblock` 命令，help 同步。所有真实入口走单一共享实现。
- [x] 现有好友管理授权登记来源；审批、配置写入及撤销共用串行器，写后核对代次，旧来源不能复活。历史未知来源返回可解释冲突。
- [x] 实现 Owner 能力发现、授权意图与多来源策略记录、静默控制消息，远端旧菜单无同步凭证拒绝写入，旧屏蔽迁移按已核验 Owner 范围处理。
- [x] 规格 reviewer 逐项核对设计验收，随后 quality reviewer 检查调用链、并发与数据迁移；有 P2 及以上则修复并复审，不要求用户重复授权。
- [x] 运行相关专项、桌面全套及 `git diff --check`；只提交本轮文件，说明分支与中文提交信息。
- [x] 提交后从该源码构建候选，在 `.246` 使用专用身份做真实邀请→批准→历史显示→删除→再申请→拉黑→自动拒绝→解除闭环；确认运行提交和完整性。失败停止部署扩散。
- [ ] t3code-aun 的页面做完整实际客户端集成验证；APK 与三视图只读浏览已通过，当前关联旧服务不支持联系人修改，待新版共享服务下验证手机真实删除、拉黑和解除，不宣称完整完成。

## 验收与交付边界

不执行 npm 发布、不升级其他主机、不删除用户真实好友，不修改外部 EvolCore/ACP-APP。计划和代码分别按通过的验证及时提交。只有两工程相关专项与 `.246` 验收完成，才将整项功能报告为完成；受阻部分保留具体文件和失败输出。
