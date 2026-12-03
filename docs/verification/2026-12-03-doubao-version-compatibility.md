# 豆包双版本布局与真实对话验收

2026-12-03（北京时间），同一份豆包 `2.36.10` 布局已在 `.141 / 2.36.10` 和 `.246 / 2.38.20` 上完成首轮、插件重载续聊及原生历史核验。两台原页面均已恢复。devproj 到 `.246` 的加密对话通过；`.141` 原 AID 及后来新建 AID 的正确回复均被 devproj 的通讯录规则隔离。好友申请已被网关接收，用户反馈手机刷新后仍未展示，完整话题往返尚未通过。

## 真机矩阵

| 主机 | 页面确认的豆包版本 | CDP | 固定旧布局首轮及重载续聊 | devproj 对话 |
| --- | --- | --- | --- | --- |
| `.141` | `SamanthaDoubao/2.36.10` | `54295` | 两轮正确，同一原生会话，历史角色正确，原页面恢复 | 桌面生成正确回复，本机收到加密消息；因 `not_in_contacts` 未进入话题 |
| `.246` | `SamanthaDoubao/2.38.20` | `56757` | 两轮正确，同一原生会话，历史角色正确，原页面恢复 | `doubao246.agentid.cn → devproj.agentid.cn` 加密正文准确匹配 |

`.141` 起初没有豆包进程，已通过 `/api/plugins/doubao/start` 启动，实际安装路径为 `D:\Program Files\doubao\app\Doubao.exe`。`.246` 使用已有豆包进程及托管用户目录。两台可执行文件的 ProductVersion 均为 Chromium `147.0.7727.149`；产品版本以运行页面的 `SamanthaDoubao` 标记为准，不能将 Chromium 版本当作豆包版本。本轮没有升级或降级豆包应用。

## 固定布局及调用链

旧版 Profile 的 SHA-256 为 `c4be5fb5478053ed003af09cce95ec53ec04c773db7892ac00226fbf358660fd`。同一文件从 `.141` 复制到 `.246`，未改写版本、控件或兼容版本声明。两台使用同一干净源码提交 `ab3bd37b30f8d6442a0c9aeb523f9fc0dc2d7e2f` 的隔离候选，归档 SHA-256 为 `542f2c7ebdfceac2cf359f544bc6b6637fba949a238e0af27cfd224cfeb97e48`。候选清单版本为 `1.0.55`，仅为源码验收目录，不是新正式发布物；常驻插件仍是原安装的 `1.0.55`。

豆包已有通用桌面布局接线，本轮未新增按版本分叉的适配器：`DoubaoPlugin.prepareLayout` 读取运行版本，调用共享候选选择器，再由真实 CDP 客户端检查唯一、可见且可交互的控件、原生 runtime 及空闲状态，最后调用既有原生任务接口。本轮脚本提供本地固定布局和索引数据，实际执行共享 `selectLayoutCandidates`；`.246` 自动报告 `compatible-new-version / LAYOUT_COMPATIBLE_NEW_VERSION`，三次应用记录均命中同一旧布局哈希。

每台先核对没有草稿、待发附件和生成任务，再新建测试会话。首轮回复随机口令后，恢复原空白页面并销毁隔离插件；重新加载插件及持久化映射，第二轮只问上一轮口令，不再次提供它。两轮返回同一原生会话 ID，原生历史包含两条角色为助手的准确口令回复。结束后再次恢复原页面，核对 URL、正文条数、正文哈希及布局。测试会话保留在豆包会话列表。

两版输入框及新建入口的控件属性一致，两版及测试前后快照和不可变 Profile 保存在[布局目录](2026-12-03-doubao-version-compatibility-layouts/)。可复用的[真机验收脚本](2026-12-03-doubao-layout-dialogue.cjs)接受候选根目录、实际 CDP 端口、新输出目录，以及 `--capture` 或固定布局文件；所有关键结论均有运行断言。真实两轮使用脚本提交 `605104f`；后续 `aebee93` 仅让只读采集退出时断开 socket，避免取消常驻实例的页面任务，已另行真机只读复核。

## 真机发现的历史角色问题

最初 `.246` 两轮口令已经正确，但原生历史断言失败。回读本次测试数据确认：用户请求 `user_type=1`，助手回复 `user_type=2`。历史目录和单会话正文解析恰好写反；既有流式消息处理及原生发送实现已采用正确枚举，因此这不是需要新增版本判断的布局差异。

提交 `ab3bd37` 只修正豆包的两处角色映射，纠正合成测试数据，并增加新版目录和单会话正文的角色回归；旧 runtime 的角色断言也一并覆盖。回归在修复前为 9 通过、3 失败，修复后豆包及共享布局专项 142 项全部通过。完整 `TMPDIR=/tmp npm test` 为 2820 通过、29 跳过、0 失败，包含 `npm run build:packages`；跳过项来自既有平台和环境条件。干净候选构建、入口加载、文件哈希和 `git diff --check` 均通过。先提交修复，再在 `.246` 验证，随后才在 `.141` 执行修复候选。

## devproj 真实往返与授权边界

通过本机既有宿主自派入口，让真实 devproj 模型在两个独立测试话题各发送一次文本任务，未自建发送 SDK，也没有补发、确认或追问。宿主自派产生的 `notice/self_dispatch` 不计为桌面任务。

`.246` 请求 `m-04088f01494345ba842ac962ffdc59d4`；正文回复 `m-da3af4a6db2b4a249073c9b312428215` 为加密消息，准确匹配随机验收码及 `42`。本项验证常驻插件的 AUN 路由，不代表固定布局通过公开 FS 送达。

`.141` 请求 `m-74378b3568d04c8bbfe674a7e291054f` 于 11:54:58 发出，后台记录约五秒内生成并发送准确口令；本机 11:55:03 收到加密回复 `m-473193283127463c8779de39f1825400`。devproj 因 `not_in_contacts` 将该正文保存为原生好友申请，Owner 为 `lihui7.agentid.cn`，申请事件为 `friend-f25dcd0d63811f16e1a3ad8269d9f739eb6d0a2218813ba53c97a6de3027e14b`，申请消息为 `m-c2c19a0efd014c6d892e52d26ceb8f95`。申请中的介绍正文与本次验收码完全一致，但尚未进入 devproj 测试话题，故不能记为完整话题往返通过。需要 Owner 通过原生好友申请确认；本轮没有建立持久通讯录授权，也没有修改 EvolCore 或 Android。

最终两台豆包及 AUN 健康为 `ready`、CDP 正常，daemon 健康为 `ok`；追加的 Peer 测试后也重新核对并恢复了原空白页面。源码、版本、布局哈希、各阶段结论与仓库外原始证据位置见[结构化记录](2026-12-03-doubao-version-compatibility.json)。

本次覆盖这两个真实版本的新建、文本对话、重载续聊和历史角色。附件、交互、其它桌面版本及公开 FS 上传下载未验收；未发布 npm，历史角色修复尚未升级到两台常驻包。

## 新 AID 重试及手机通知只读排查

按用户要求，14:41 在 `.141` 创建 `doubao141-20261203.agentid.cn`，声明 Owner 为 `lihui7.agentid.cn`，随后通过既有身份关联接口绑定豆包。原有全部插件绑定保留，豆包进程及 daemon 未重启。创建接口将默认 AID 更新为新身份；旧 `doubao-lih.agentid.cn` 仍连接并关联豆包。创建响应为 HTTP 202，连接 `ready`，归属起初为 `single_sided`；14:52 再经本工程 `ownership` 管理命令强制核验，已是 `consensus / locked / cached=false`。本轮没有代替 Owner 签署批准。

本机真实 devproj 在新话题只发送一次请求 `m-9e7418982ace4249830a80fb05b2add2`，14:44:47 发出，约八秒后收到加密回复 `m-31bf49712be54fb9a44cab6ed4ee271c`。隔离记录中的正文准确匹配 `DB_NEW_AID_34F97266EF13 42`，但仍因 `not_in_contacts` 未进入 devproj 话题。好友申请 `m-ed5c46e3ef714a0eb00cbefa6da98e88` 已加密发往 `lihui7.agentid.cn`，网关返回 `accepted`，发件箱结果为 `sent`。用户在手机切到该 Owner 的「联系人 → 新朋友」刷新后反馈仍未看到。测试后已核对当前页面属于本次验收会话，恢复原空白页面，再只读采集确认布局哈希仍为 `c4be5fb5478053ed003af09cce95ec53ec04c773db7892ac00226fbf358660fd`；豆包、CDP、AUN 和 daemon 均健康。

用户要求先取最新 ACP-APP 代码只读定位通知去向。已执行 `git fetch origin master`，审阅最新提交 `791ae7739571d8e0a47d46d5e7a3ecde01747199`（2026-12-03 14:39）；该提交比原本地检出多 298 个提交。使用仓库外临时快照读取并逐文件核对 Git 原件，未切换、合并或修改 ACP-APP 工作区，也没有修改 EvolCore。项目没有既有 graphify 图，本次按只读要求直接追踪源码，不生成图或新建索引。

### 通知的实际目标与展示位置

这条 `friend.request.v1` 的发送者为 `devproj.agentid.cn`，接收者和 `owner_aid` 均为 `lihui7.agentid.cn`；申请者为 `doubao141-20261203.agentid.cn`，`target_agent_aid` 为 `devproj.agentid.cn`，`relation_version=1`。事件为 `friend-61a9263380d031eb1f8c6c70cd1e7fdc7021e7646152e820072bc8970523e13a`。它是独立联系申请，没有本次会话的操作卡片上下文。

以下路径及行号均以最新 ACP-APP 提交 `791ae7739` 为准：

| 阶段 | 代码位置 | 本条消息的预期行为 |
| --- | --- | --- |
| 分类接收 | `evol_aun_flutter/lib/src/message_admission.dart:149`；`evol/lib/services/friend_request_service.dart:234` | `friend.*` 分到 `friendControl`，由当前登录身份的好友服务消费 |
| 本机持久收件 | `evol/lib/services/friend_request_service.dart:377`；`evol/lib/services/friend_request_store.dart:37` | 保存到当前 Owner 的 `AIDs/lihui7.agentid.cn/friend_requests/inbox_v2.json`，接收成功不代表申请已显示 |
| 申请校验 | `evol/lib/services/friend_request_service.dart:1091`、`:945` | 传输发送者必须等于 `target_agent_aid`，接收 Owner 必须匹配；核验的是 **devproj** 的归属及关系版本，并非豆包申请者的归属 |
| 共享申请状态 | `evol/lib/services/friend_request_cloud.dart:76`；`evol/lib/services/friend_request_repository.dart:206` | 通过校验后，合并写入 Owner Storage 的 `data/friend-requests/v2/state.json`，再更新本机展示状态 |
| 通知中心 | `evol/lib/services/friend_request_service.dart:2738`；`evol/lib/pages/chat_page.dart:14895` | 创建 `friend.request`，标题为「Agent 联系申请」，正文含新豆包 AID；入口是消息列表里的「通知」 |
| 新朋友 | `evol/lib/pages/new_friends_page.dart:30`；`evol/lib/widgets/friend_requests_panel.dart:316` | 同一 Owner 的申请显示在「联系人 → 新朋友 → 收到的联系申请」 |
| 手动恢复 | `evol/lib/services/aun_service.dart:3609`；`evol/lib/services/friend_request_service.dart:1018` | 下拉刷新会恢复分类控制流及旧版普通 P2P 未处理消息，再处理收件箱和共享状态 |

独立申请由 EvolCore 的 `notifyContactIntroduction` 发给目标 Agent 的 Owner；发送路径对 `friend.request.v1` 设置 `message_class=control` 和相同的加密受保护字段。上述 App 最新代码也保留旧版普通 P2P 流的恢复入口。源码对该类型的普通聊天摘要置空（`evol/lib/services/aun_message_adapter.dart:305`），因此预期应从通知或申请页面处理。

14:48 通过 SDK `checkOwnershipConsensus(..., true)` 只读核验，devproj 的 Owner 已是 `lihui7.agentid.cn / consensus / relation_version=1`，与申请字段一致；新豆包身份随后也经本工程核验为共识。因此不能仅以新 AID 先前待确认解释手机没有好友通知。最新源码表明：归属暂不可用时收件会等待；字段或归属不匹配会标记 `invalid_friend_event`；收件、校验或共享状态写入失败也可能尚未形成可展示记录。这些是需要手机运行证据区分的处理分支，尚不能认定其中某项就是实际原因。

当前证据只证明通知被网关接收，尚无手机端本条消息的收件、校验、落盘或展示日志。后续应按消息 ID 核对 `ClassifiedControl`、`[FRIEND.receive] receipts persisted`、`[FRIEND.refresh] stage=verify-request`、`quarantined receipt` 及 `done ... projected=... notified=...`，再检查该 Owner 的本机好友收件箱及共享申请状态。无需再次创建 AID 或重复投递申请。原始证据及最新源码文件哈希保存在结构化记录的 `peer.141NewIdentity.evidenceRoot`；手机通知和 devproj 完整话题往返仍未验收。
