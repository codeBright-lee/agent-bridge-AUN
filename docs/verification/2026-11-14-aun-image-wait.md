# AUN 图片文件引用与等待消息修复

## 结果与边界

源码提交 `5639f478be76d4b35a38ba08ef912281a07a790b`。修改仅在 agent-bridge；EvolCore 和 ACP-APP 未修改，没有构建或重启 EvolCore。

本地构建、完整回归和包预检通过。`.246` 已隔离安装同一源码构建的 AUN、WorkBuddy 包，入口与图片落盘字节校验通过；**真实 WorkBuddy 读图闭环未完成，不上线、不发布 npm**。本轮包沿用源码原有版本，仅为隔离验收候选，不能作为新的正式发布物。

## 修改文件与行为

| 文件 | 变化 |
| --- | --- |
| `src-ts/plugins/aun/attachments.ts` | 新增模型输入准备函数。所有图片（含普通文件形态的 `image/*`）都写入本机文件，只把绝对路径及原文件名加入正文；从模型附件数组移除图片，无阈值或图片内联分支。文件独占创建、失败清理；取消或写盘失败不回退到内联。 |
| `src-ts/plugins/aun/index.ts` | 附件下载、大小及哈希校验后准备模型输入。文件落在 AUN 数据目录 `received-images/<来源哈希>/`，来源区分本端、对端及话题代次，保留供后续读取。排队和出队不再发送会话 notice；排队用 `event/app.task.status` 在线事件。每 15 秒的内部状态心跳保留。 |
| `src-ts/plugins/workbuddy/cdp-client.ts` | 删除每 30 秒的“仍在等待”聊天消息；本轮正文或内部思考流变化延长空闲期限，空轮询不能续命，内部思考不向对端公开。实际可见回复、恢复失败诊断和最终结果路径保留。 |
| `tests-ts/aun-attachments.test.ts` | 图片文件引用、GIF、长文件名、混合附件及失败/取消回归。 |
| `tests-ts/aun-plugin.test.ts` | 8 字节和 2 MiB 图片均只以正文路径进入模型，校验落盘字节及纯文本入口；调整排空通知断言。 |
| `tests-ts/aun-receive-queue.test.ts` | 同来源 FIFO、在线通知失败/阻塞、去重、无周期等待聊天消息、保留内部心跳与普通主人文本回归。 |
| `tests-ts/aun-menu.test.ts` | 联系人排队重验用在线事件判断；联系人准入产品代码未改。 |
| `tests-ts/aun-thread-contract.test.ts` | 删除/取消排队用在线事件判断，原业务断言保留。 |
| `tests-ts/workbuddy-cdp-recovery.test.ts` | 无周期等待消息、正文及思考流延长空闲期限、停流超时、CDP 阻塞和发送错误回归。 |
| `tests-ts/aun-image-wait-246.cjs` | `.246` 隔离安装、图片落盘及真实 WorkBuddy 文件路径读图验收脚本；实际端口从健康接口读取，桌面不确定时停止，结束时关闭测试 CDP。 |

主人消息及联系人准入逻辑未修改。桥接侧原有同来源 FIFO 保留；本次通过消除周期聊天消息，避免这两类提示在对端启动新模型回合。**未修改 EvolCore 收端的私聊打断策略，也不能据此保证任意对端进展文本在 EvolCore 中不打断。**

图片文件引用只覆盖 agent-bridge 的 AUN 入站模型入口。AUN 传输及出站图片仍是标准对象引用，未修改对象大小上限。**EvolCore 收端会自行下载并识别图片，仍可能内联；本轮不宣称已修复它的模型入口。**

## 故障证据

只读核对 Windows `D:\work\src\acp_proj\evolcore` 提交 `9fe1c580` 及 `C:\Users\M2LIH\.evolcore\logs\daemon-20261112-20.log`：

- 第 922 行：20:28:57.037，普通文本“WorkBuddy 已等待 30 秒”进入消息分派；第 924–928 行随后发生 `new_message` 打断和旧回合失效。
- 第 1002 行：20:30:02.973 收到标准图片对象引用；第 1016 行 20:30:03.800 创建查询，记录 Base64 字符数 `3757976`。
- 第 1020 行：20:30:03.915 又收到带附件下载链接的普通错误文本；第 1022 行 20:30:04.015 打断图片回合，此时 `inputSubmitted=false`。
- 第 1029 行：20:30:05.176，`Query closed before response received`；第 1035–1036 行 20:30:07.184–.190 子进程流失败、旧回合停止发布。
- 第 1037 行重新入队图片；第 1051 行 20:30:07.834 再次创建同大小的图片查询，随后第 1072 行又发生新消息打断。

由此可证实重复消息打断与图片丢失时序有关；无法从这段日志独立证明“大图体积导致崩溃”。不把图片全部落盘的产品要求当作该因果关系的证据。

## 本地验证

- `npm run build` 通过。
- 最终 `npm test`（包含 `npm run build:packages`）：1872 项，1865 通过、0 失败、7 跳过，70990.90025 ms。跳过项为 Linux 不适用的 Windows 进程/端口保护 3 项、安装向导 3 项、卸载 1 项。
- 两个相关包分别运行 `scripts/publish-packages.mjs --only=...`，仅预检，无 `--publish`；均通过。`npm pack --dry-run` 文件清单检查及实际打包通过。
- `node --check tests-ts/aun-image-wait-246.cjs`、`git diff --check` 通过。
- 首次完整回归的两项失败是旧用例仍依赖 `task.queued` 会话 notice；改用在线事件作排队同步信号后，联系人关闭、删除取消等原业务断言全部通过。

## .246 隔离验收

SSH 使用项目指定恢复密钥，目标 `molian@192.168.31.246`，主机 `DESKTOP-HANKUMD`。候选安装在本会话临时目录的 Windows 映射 `C:\tmp\ec-session-74310def727095918ec55963\agent-bridge-5639f47`；安装新增 12 个依赖，未替换在线插件和配置。

| 包 | SHA256（本地与远端一致） | tarball 完整性 |
| --- | --- | --- |
| `agent-bridge-aun@1.0.64-thread.20261112.1` | `8f573bd546cb543cf9a4064042fc37b67e6978a5675fa7230cf47f845e99230d` | `sha512-koJClpgi595ujp1Ps+0Ba0s8HxLDS7hTwuD0t9eTog0N2kRJ/i4KG+u1XMWmoDRdxtFV79OnEFBTVWjhlFWagw==` |
| `agent-bridge-workbuddy@1.1.45` | `077d05ed6e84250721e487a996c3437da6dad90596715c08a597b04d66beb9d1` | `sha512-m4RZM25z1MD7GeGTnertDSLdTk6mAyfmuXt30w5iyhRco/adXty/TwnhLJ4tKLXZAyfIrKGpkpwVLT8JagIVjg==` |

隔离候选入口、清单版本以及 24×16 PNG 落盘内容校验通过，图片 SHA256 为 `29bb97fe0e6fe0ba61fdb9c4020f95ae09cff68c4f0573c1516dd98a9270ab51`。这些检查不等于模型已读取图片。

真实桌面验收过程：

1. 默认端口 9229 不可连接；查询在线健康接口发现实际 CDP 为 64271，验收脚本修复提交 `6d91860`，产品包未变。
2. 预检把输入框占位文字误判为草稿；按产品已有规则排除 Slate 占位节点，验收脚本修复提交 `0f41752`，产品包未变。
3. 北京时间 12:13:00，真实端口已连接，但页面有可见 `aria-busy=true` 节点；只读补查确认包含 `cr-message-list__hydration-user-skeleton`，无法可靠确认桌面就绪。脚本在提交测试提示前停止，`messages=[]`，未新建/发送测试任务。

未把加载占位当成确定的用户生成任务，也未清理占位、切换桌面或强行绕过就绪检查。完整 AUN 网络到真实模型读图闭环及真实长任务停流验收尚未通过；当前证据以本地回归和远端文件准备检查为限。

收尾健康接口：在线 AUN `1.0.63`、WorkBuddy `1.1.45` 均 `ready`，CDP 64271。测试 CDP 已关闭，隔离文件和原始 `verification*.json` 保留供核对。

## 生效与遗留

本次没有发布 npm、替换在线包或重启任何 daemon；当前会话不会自动使用这些源码变化。后续先完成真实闭环验收，再通过宿主批准的插件升级/重载流程使 agent-bridge 生效。若采用重启加载代码，需要由宿主执行；无需重启或修改 EvolCore 来加载本轮桥接代码。EvolCore 自身的图片内联及普通文本打断仍为外部只读边界。
