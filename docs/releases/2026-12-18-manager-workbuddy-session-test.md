# Manager 调用 WorkBuddy 新会话候选验收

> 本记录的会话复用验收结论已撤销：将“同 Peer 同话题两次创建不同原生会话”作为通过条件是错误的，会破坏连续对话。本文件保留当时观察证据，不再作为发布依据；修正后须验证同一 Conversation ID 及第二轮上下文。

本轮为隔离候选验收，不是 npm 正式发布。会话隔离源码提交 `063c4c51`，多行正文核验源码提交 `ef1e5f674e6d61c0c1debd6bdb861a9ba1dad40b`。尚未发布新 npm 包，也未将本次候选部署到 `.225`；不创建正式发布标签。

## .225 的实际状态

只读核对时间为 `2026-12-18T08:48:51.823Z`。WorkBuddy 为 `1.1.52`，AUN 为 `1.0.99`，Manager 为 `1.0.8`，CDP 实际端口为 `62660`，健康为 `ready`。当前 WorkBuddy AID 为 `workbuddy-z1fkf2.agentid.cn`，持久活动逻辑会话仍为 `management-f8bd470918786d0534dea0e4046aa47350cd94530b23ec4f5e102ecf0d49128b`，原生会话为 `1e3eaff9-549f-4d97-bd18-dfceaac39605`，该原生协作快照的身份仍为 `wb37305.agentid.cn`。健康和端口正常不能证明原生会话绑定正确。

## 根因与最终规则

普通 AUN 通道的来源键包含本端接收 AID、对端 AID 和话题。访问 Manager 时，这里的本端接收者是 Manager AID；后续宿主 `PluginManager` 转调 WorkBuddy，旧实现用管理逻辑会话及目标插件名派生会话 ID，没有带入目标 WorkBuddy 的子 AID。因此子 AID 换新以后，仍可能命中同一个 WorkBuddy 逻辑会话及其旧原生会话。

现在 Manager 每次调用 WorkBuddy 都分配新的逻辑会话，并走现有新建原生会话路径；同一个 Peer 和话题连续调用也各自新建。旧历史保留，不将旧原生会话改绑为新身份。个人助理原有的来源会话复用规则保持原有范围。结果仍沿原请求返回发起方；普通 AUN 的晚到 Reply 按原生来源交付，不受本次目标会话新建规则替换。

另外，本轮首次 `.246` 真机验收发现：WorkBuddy 已在新会话生成正确校验串，桥接采集器仍然等待。实际提交正文含一个换行，历史 Slate 的两个段落经 `innerText` 渲染成两个换行，严格正文比较因此误判“尚未确认提交”。现在按 Slate 块恢复原始换行，保留空白段落、本轮用户消息 ID、所属回复 ID 和会话身份校验。没有放宽为任意历史回复兜底。

## 回归及真机结果

新增两项多行与空白段落回归，修复前均以 `WORKBUDDY_REPLY_TIMEOUT` 失败，修复后均通过。最终完整 `npm test` 共 3833 项，3791 通过、42 跳过、0 失败；跳过原因为 Linux 无法执行的 Windows 平台测试。中间一轮完整运行发现 DOM 测试替身缺少 `querySelector`，补齐可选方法兼容后重新完整运行通过，未删除或跳过失败测试。`npm run build:packages`、WorkBuddy 发布预检和 `git diff --check` 均通过。

`.246` 使用独立候选目录及 state，真实加密 AUN 经 Manager 调用桌面并回包。首轮原生会话为 `9d27bf11-82dc-4c73-ae2e-3ffac5ede528`，同 Peer 同话题第二轮为 `483b757a-9ea7-4061-a1ed-56aabd098ed0`；两轮逻辑 ID 和原生 ID 均不同，校验串均成功返回。AUN 重载、候选宿主真实退出并以同一 state 重启、撤销后拒绝调用、同 AID 解绑重绑后新建会话也通过。共四次 WorkBuddy 调用创建四个独立原生会话，另有两次 DSH 对照调用通过。结束后恢复原桌面会话，在线后台健康正常。

## 候选包完整性

下表仅表示隔离验收包；不能据此覆盖相同版本的正式发布物。五个候选包在 `.246` 实际安装、加载，全部 253 个文件逐一与 tarball SHA-256 相同；后台构建来源提交与验收源码一致。SHA-512 完整性保存于同名 JSON。

| 包 | 候选版本 | 文件数 | tarball SHA-256 |
| --- | --- | --- | --- |
| agent-bridge-aun | 1.0.113 | 133 | `a6fd3eb05ac178b6da31db4dcda4dea5d1632b2197b0388c1a023432de81b317` |
| agent-bridge-auncore | 1.0.100-test.20261218.2 | 61 | `d9a34c236bd7983f46842caba3e752f9681615e273af3cd3c85980a85850045d` |
| agent-bridge-dsh | 1.0.52 | 24 | `8b61ca165e68c73ccab777b66a4ac566904bdf08278708eecb49fb35cd50b7e7` |
| agent-bridge-manager | 1.0.8 | 12 | `5c81d65a8071873efc1566b1cda1be6245dccc9c29012b1d881f09d44e59c9ec` |
| agent-bridge-workbuddy | 1.1.53-test.20261218.1 | 23 | `0dd1379ddc3210c04f680aa5d9c3be6da0bf171957877ad01d8d3b12a4ba419e` |

## 验收边界

本轮没有在 `.225` 运行候选或修改其既有会话，没有重发会议业务，也未删除旧历史。`.246` 是候选独立宿主验收，未替换在线 daemon，未验证正式 daemon 升级及回滚流程；因此不将候选进程重启描述为在线后台升级验收通过。实际更换本端或对端 AID 的故障演练、调用端持久技能安装、正式 registry 发布及安装也未在本轮执行。

Manager 新建会话的修正在后台宿主，回复采集的修正在 WorkBuddy 插件；单独重装 Manager 插件不足以获得这两项修复。后续发布或升级须继续执行项目要求的版本、完整测试、真机升级及回滚、registry 完整性等门槛。本轮无正式发布标签。

原始测试日志、候选包与完整性证据保存在本机 `/tmp/ab-manager-slate-final-gsrmrv_6`；首次真机超时证据保存在 `/tmp/ab-manager-identity-final-5kp79_f1`。结构化验收结果见同名 JSON。
