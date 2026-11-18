# 桌面 Agent 最近话题验收记录

日期：2026-11-18（北京时间）。分支：`feat/desktop-agent-recent-topics`；工作区：`.worktrees/desktop-agent-recent-topics`。

后续进展：功能已合并 main；用户随后要求部署供人工测试，AUN 测试候选已在 `.246` 上线，详见[人工测试候选部署记录](2026-11-18-desktop-agent-recent-topics-manual-246.md)。下文保留此前隔离验收时的结论，不代表后续在线部署状态。

## 结论

AUN 最近会话投影、真实原生 ID 查询与精确 `switch/run` 续聊已实现并提交。本地回归全部通过；`.246` 豆包通过真实 AUN 加密通信与 CDP 的甲乙甲续聊。WorkBuddy 已通过目录、详情及甲乙两次续聊，第三次切回甲被现有桌面能力的忙状态检查拒绝，完整验收未通过。停止正式发布和在线替换。

APP 和 Windows EvolAi UI 点击没有实测。只读代码确认首页“最近”来自客户端本地消息索引，本实现提供话题 Menu，后续收发消息再自然更新本地最近记录；不能将 Menu 成功视为首页或 UI 已验收。

## 源码与只读参考

- 设计：`76368f2`；实施计划：`b253d98`。
- 产品实现和回归：`0ce4d969decbc97f5d3ef900d9d8996eb474b153`。
- 真机脚本路径及身份隔离修复：`ccc1907`；脱敏诊断、空闲观察和后端子集验收最终脚本：`eae41dbb08b897c67d92db634a3ae18b6761b1d1`。
- `0ce4d96..eae41db` 没有产品源码、插件清单或包清单变化，仅完善真机验收脚本。所有候选加载相同产物。
- ACP-APP 已执行只读 fetch/pull，参考提交为 `fd38bd7d252ce4dddaf292c144535976bc6edacd`。未修改该工程；其原有未跟踪文档 `docs/ui-framework-flutter-vs-qt-2026-11-17.md` 保留。
- EvolCore、桌面插件和共享核心只读；产品修改均在 `src-ts/plugins/aun/`，测试位于对应 AUN 用例。

## 本地验证

| 验证 | 实际结果 |
| --- | --- |
| `npm run build` 与三份 `aun-native-*.test.ts` | 28 通过、0 失败 |
| 原生、话题、审批专项 | 183 通过、0 失败 |
| `npm test`，包含 `npm run build:packages` | 2116 通过、0 失败、9 跳过，共 2125 项 |
| `node scripts/publish-packages.mjs --only=agent-bridge-aun` | 包声明、入口、运行时清单与打包预检通过，未带 `--publish` |
| `npm pack --dry-run --json` 与本地 tarball 隔离安装 | 44 个预期文件；入口加载、版本一致性及 schema 编译通过 |
| `node --check tests-ts/aun-native-topics-246.cjs`、`git diff --check` | 通过 |

9 个跳过项来自 Linux 上的 Windows 平台用例：桌面进程清理 3 项、迁移回滚 1 项、向导/卸载/自动安装 5 项。本轮没有为了通过而跳过新增原生话题用例。首轮全量发现既有审批解绑错误码被改成 `execution_failed`，修复为保留 `provider_invalidated` 后专项与完整回归均重跑通过。

本轮回归覆盖稳定话题 ID、Peer 隔离、本地改名/归档/标签、空或部分目录保留、墓碑、改绑、无能力普通 Agent、旧关联配置、结果身份、附件拒绝/加密回传、共享队列、宿主启动前失效、重载及迟到输出隔离。外部 Owner 共识为异步，不能与宿主同步 `beforeStart` 构成原子事务，边界已写入设计和 README。

## 候选产物

候选包：`agent-bridge-aun@1.0.74`，文件 `agent-bridge-aun-1.0.74.tgz`，158329 字节。本轮未改版本号，属于隔离候选，不是 npm 正式发布。主机在线 AUN 为 1.0.75，没有降级或覆盖它。

```text
tarball SHA256
1d04a38d5045993c0e64976e7d1c64f98bbd8a8beb92d664ebb2b80c7991e33b

npm integrity
sha512-P8FnIdtT4DJJ7xaLCEpofNfF+7cdK1W5aPOXSEIcnXlbKpJssJ3YfZ11GYZeBnWZxDFP5z8aIx+BskdMrQELeA==

已安装候选入口 SHA256（本地与 .246 一致）
f20ab0d7a9a95e25967c6a395971826c128d489a255abec4cb2d53f8f85f0178
```

## `.246` 真实验证

目标 `molian@192.168.31.246`，主机名 `DESKTOP-HANKUMD`。显式使用工程记录的 `id_ed25519_19216831_246_restore_20261023`，`IdentitiesOnly=yes`；没有读取或输出私钥。

| 组件 | 版本与连接 | 结果 |
| --- | --- | --- |
| 在线 daemon | `127.0.0.1:26107`，15 个插件 | 验收后健康 `ok` |
| 在线 AUN | 1.0.75 | 保持 `ready`，没有改配置或替换 |
| WorkBuddy | 1.1.47，既有 CDP 64271 | 目录/详情及甲乙续聊通过，切回甲未通过 |
| 豆包 | 1.0.53，既有 CDP 9227 | 目录/详情及甲乙甲续聊通过 |
| 隔离候选 AUN | 1.0.74 | 实际安装后加载，入口哈希匹配 |

脚本只读获取在线健康、配置和插件路径；新建独立插件实例、AUN SDK slot 与数据目录，`autoStart:false`，WorkBuddy 禁用每日积分，豆包使用纯聊天模式及空技能列表。测试前检查测试 AID 没有在线 AUN binding，且 AUN 路径下没有同名 EvolCore Agent 配置。没有操作其它身份、替换在线配置或启停桌面。

这是真实 AUN 网络、Owner 共识、加密 Menu/消息及真实桌面能力验收；宿主 `listPluginAbilities/callPluginAbility` 使用隔离上下文直调真实插件 handler，**没有覆盖生产 PluginManager 的在线调度链路**。目录先读取真实返回，再仅把本轮创建的两个真实会话交给候选并标为部分目录，以免持久保存既有私人标题。该过滤不伪造原生 ID 或正文。

### 豆包通过证据

[脱敏原始结果](desktop-agent-recent-topics/2026-11-18-doubao-246.json)，脚本提交 `eae41db`，北京时间 12:55:45–12:56:40：

- 原生 `new/run` 创建两条不同会话，目录真实返回 50 条，其中本轮两条均投影为不同合法 thread。
- 真实加密 Owner token、目录与详情的 `agentSessionId` 一致。
- 甲→乙→甲三轮均实际调用 `switch/run`，原生 ID、输出哈希及加密回复 thread 均匹配；切回甲保持第一轮测试口令。
- `ok=true`，警告 0，候选 AUN、桌面插件连接、隔离 HTTP、隔离数据及 SDK 均清理成功。

### WorkBuddy 阻塞证据

[最后一次完整脱敏结果](desktop-agent-recent-topics/2026-11-18-workbuddy-246.json)，脚本提交 `15c9503`，北京时间 12:52:01–12:53:14：

- 创建两条不同原生会话；真实目录返回 5 条，本轮两条均投影；详情原生 ID 一致。
- 甲、乙两次续聊的原生 ID、输出哈希及加密回复 thread 均匹配。
- 第三次切回甲，`agent/task/switch` 抛出“WorkBuddy 当前有待确认操作或正在生成回复，未切换或发送任务”。错误文本 SHA256 为 `1d9d0a7d9f43c104a4bcfd59f62a0574a8861e34bda3e8ba6d82869542f288c3`，与已安装 WorkBuddy 的 `abilityTaskState` 错误一致；该轮没有执行 `run`，AUN 只回传中文错误。
- 验收前已观察连续 3 秒空闲，捕获异常后的只读状态也为 `waiting=false/generating=false`、无 pending interaction，尚未定位状态变化的准确原因。不能将脚本通用的“未保留口令”断言解释成已证实的记忆丢失或串话。
- 多次诊断均在首项必要失败后退出；没有绕过忙状态、自动确认交互或自动重发任务。独立豆包子集随后验证通过，不能抵消 WorkBuddy 的失败。
- `ok=false`；候选、连接、HTTP、隔离数据及 SDK 清理全部成功。

首次脚本还曾因把 npm 平铺依赖误写成包内目录而在加载 SDK 时停止；修正路径并提交后重新验收，没有以该次初始化失败计为后端结论。

## 清理和后续门槛

隔离实例已停用，运行数据已删除；纯文本桌面测试对话保留在原生客户端，没有删除用户历史。候选文件及脱敏结果仅用于本次验收留档。验收后 daemon 健康、在线三插件版本与状态均未改变，未发布 npm、打正式标签、合并主线或升级其它主机。

WorkBuddy 完整切换、生产宿主路由以及 APP/Windows UI 点击仍未通过验收；在这些必要验证完成前不得正式发布。本分支按用户确认的 AUN-only 范围实现，没有为绕过 WorkBuddy 拒绝而修改桌面插件或共享核心。
