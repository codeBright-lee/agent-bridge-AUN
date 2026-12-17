# AUN 好友能力补齐及 .225 验收

2026-12-17，源码提交 `b60d7b6a067c3217e39367e563d1ed2ae72ad6f1`。AUN 测试插件 `1.0.97-test.20261217.2` 已按 `.246` → `.225` 顺序安装并确认 ready，未发布 npm。

## 根因与改动

`.225` 原安装 `agent-bridge-auncore@1.0.96` 的实际帮助只有好友列表、批准和拒绝，没有主动邀请；旧实现仅在批准入站申请后发送反向邀请。因此零好友时缺少主动建立联系的入口。未取得用户最初那次失败的完整日志，此结论来自实际命令清单及源码调用链核对。

新增主动邀请、原邀请状态查询、自身身份过滤；邀请持久化并通过真实 AUN 加密控制消息可靠投递，重复邀请复用有效待处理邀请 ID。接收接受／拒绝结果时核验对端身份及归属版本，归属失效时停止沿用原授权。对方接受不自动扩大本地入站白名单，批准和拒绝继续核验真实 Owner 权限。

新增五个公共原生工具定义：`aun_friends`、`aun_friend_invite`、`aun_friend_status`、`aun_friend_approve`、`aun_friend_reject`。邀请已保存而会话随后失效时，保留邀请号和查询路径，避免误报未发送并诱导重发。

## .225 当前可用命令

DSH 的实际绑定为 `dsh-w17yon.agentid.cn`，WorkBuddy 为 `wb37305.agentid.cn`。以下示例用于用户实际操作，本轮未用这两个真实身份发送好友申请：

```text
aba aun friends invite wb37305.agentid.cn --self dsh-w17yon.agentid.cn --note "希望建立好友联系" --json
aba aun friends list --self dsh-w17yon.agentid.cn --json
aba aun friends status <邀请ID> --self dsh-w17yon.agentid.cn --json
aba aun friends approve <申请ID> --self wb37305.agentid.cn --json
aba aun friends reject <申请ID> --self wb37305.agentid.cn --json
```

桌面 Agent 均可使用同一套本机 CLI；审批仍受 Owner 权限约束。`aba aun help friends` 可读取实际插件帮助。

WorkBuddy、千问的原生工具代码已接入本轮定义，当前两台主机仍保留原桌面插件和后台，未宣称原生工具已随 AUN 更新上线。新会话中的原生工具还需同步后台和对应桌面插件后再验收；本轮实际生效入口为 CLI。未进行 DSH 模型自主选择命令或 WorkBuddy／千问原生会话的点击验收。

## 验证证据

从上述提交通过 `git archive` 导出独立源码，复用本机依赖后执行完整 `TMPDIR=<独立目录> npm test`：3719 项，3677 通过、0 失败、42 跳过。跳过为已有平台及条件测试，不代表 Windows 用例在 Linux 上通过；本轮未新增攻击性测试。完整测试包含 `npm run build:packages`。

好友及公共工具专项 115 项通过。`node scripts/publish-packages.mjs --only=agent-bridge-auncore` 预检通过，包含 `npm pack --dry-run` 文件检查；候选包在隔离目录实际安装并加载入口、清单和运行时版本一致。`git diff --check` 通过。

共享工作区另有 Codex 附件及安装器开发，直接运行曾出现 4 项失败；一次混入并发原生会话代码的归档检查也失败，均未作为安装通过依据。拆出并保留其他工作后，以本节独立提交全测结果为准。源码归档无 Git 元数据，通用构建来源文件保留 unknown；本插件自身未携带该文件，实际来源由本记录、源码提交及逐文件摘要确定。

两台主机分别使用本轮随机隔离 AID 和真实 SDK `0.5.47`、真实 Gateway 完成七项闭环：

1. 空白名单主动邀请真实送达，重复沿用原 ID，对方拒绝后可查询正式结果。
2. 再次邀请真实送达，对方接受后可查询正式结果。
3. 对方接受不自动写入本地入站白名单。
4. 真实入站邀请生成待办，审批前名单为空。
5. 批准保存名单并保留既有桌面授权范围，对方收到正式接受结果。
6. 对方通过真实 AUN 和宿主鉴权调用 `/abstatus`。
7. 重建隔离宿主后，名单、邀请状态和管理命令恢复。

| 主机 | 原版本 | 本轮安装 | 隔离闭环 | 常驻验收 |
| --- | --- | --- | --- | --- |
| .246 | 1.0.97-test.20261217.1 | 1.0.97-test.20261217.2 | 7 项通过 | ready，59 个包文件摘要一致，原 DSH 身份查询成功 |
| .225 | 1.0.96 | 1.0.97-test.20261217.2 | 7 项通过 | ready，59 个包文件摘要一致，原 DSH 身份查询成功 |

实际安装先核对 tarball SHA-256，在下载缓存隔离安装并逐文件校验，备份原插件完整 prefix，再通过现有 `/api/plugins/aun/update` 更新；更新后再次逐文件核对。两台主机身份绑定保持一致，原 DSH PID 与启动时间保留。没有替真实联系人发申请或批准真实申请，没有重启桌面客户端或后台。

## 产物与恢复

- 包 SHA-256：`71a522818ddbeaeb1ec0fce3b183cb4fe03b547ef40e2170de5ec9c1bcda9e92`。
- npm tarball integrity：`sha512-4cKWLwZFK2qdPmbEISiCj+fGmiwv5IUnfKx/xJVTyBTlFPoW5hqHdycAGN4NrEpIqsDn/EB2kkXoVmzAyiMuCw==`。
- 源码验收归档 SHA-256：`be0c99f777544e7f5d4d2d7e6356da88e2589717b207d2029659ea147f9b3bda`。
- 两台主机原包备份：`C:\Users\molian\.agent-bridge\verification\friends-installed-b60d7b6a\before-prefix`。
- 安装及实际 CLI 验收结果：同目录 `result.json`。
- 隔离网关验收结果：`C:\Users\molian\.agent-bridge\verification\friends-b60d7b6a-run\result.json`。

如需回退，先暂停进一步更新，将备份 prefix 放入对应旧版本的 `state/downloads/agent-bridge-auncore/<旧版本>` 缓存，再用原插件更新接口明确请求该旧版本并复核 ready。备份已保存，未主动执行在线降级演练。

机器可读结果见 [验收 JSON](2026-12-17-aun-friends.json)。本次为主机测试版交付，没有正式发布 npm 或创建正式发布标签。
