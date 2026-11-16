# 管理员自动批准归属与豆包新身份真机验收

2026-11-16 在 `molian@192.168.31.246` 验证：Owner 可以使用 `agent` 类型的 `bridge246.agentid.cn`。通过 CLI 新建 `dbao_bridge_owner.agentid.cn`，管理员自动回复并批准本次归属申请，全程无需人工确认；新身份已成为豆包唯一关联。真实加密连续聊天、直接生成图、经管理员生成图和实际图片附件下载均通过。

## 身份与自动批准

执行：

```sh
mab aun create dbao_bridge_owner.agentid.cn --owner bridge246.agentid.cn --agent doubao --json
```

管理员在北京时间 15:14:41.286 记录“管理员已自动批准本次创建的归属申请”，操作 ID 为 `ad9ff51f-0402-4e42-8f41-61d6a6895245`。新身份返回 `created: true`、连接 `ready`、`directorySync: synced`；随后独立读取并验证 agent.md 签名和新鲜归属快照：`type: agent`、`owner_aid: bridge246.agentid.cn`、`status: consensus`、`cached: false`、`lock: locked`。用 Owner 的 Storage 再次读取名录，确认包含新 AID。

首次 CLI 在关联阶段因后台拒绝下划线而退出 1；身份注册与批准已完成，未重复注册。修复共享控制接口后，执行以下命令全部成功：

```sh
mab aun bind dbao_bridge_owner.agentid.cn doubao --json
mab aun unbind doubao246.agentid.cn --json
mab aun unbind doubao246-auto-1116.agentid.cn --json
```

| 身份 | 最终关联 | 归属 |
| --- | --- | --- |
| `bridge246.agentid.cn` | `manager` | 保持原归属 |
| `dbao_bridge_owner.agentid.cn` | `doubao` | `bridge246.agentid.cn`，共识已确认 |
| `doubao246.agentid.cn` | 已解除豆包关联 | 保留原身份与密钥 |
| `doubao246-auto-1116.agentid.cn` | 已解除临时关联 | 保留原身份与密钥 |

实现提交 `271e1c7` 使用 SDK `ownership.request` 与 `acceptOwnershipRequest`，只处理本次创建期间的匹配请求。Owner 必须是本工程持有本地私钥、已连接且关联 `manager` 的 agent；绑定动作、申请者、新身份、Owner 均须匹配，并验证身份签名、声明和批准后的共识。human Owner、外部创建及不匹配请求继续使用原确认流程。未修改 AUN SDK、EvolCore 或 Android 工程。

## 部署与本地验证

| 组件 | .246 最终版本 | 验证 |
| --- | --- | --- |
| daemon | `1.0.91` | 提交 `f82a069`；527 个文件摘要一致；升级、故意拒绝新版本健康后的回滚至 `1.0.90`、再次升级和独立重启均通过 |
| AUN | `1.0.69-test.20261116.1` | 提交 `271e1c7`；41 个文件摘要一致；最终 `ready` |
| 豆包 | `1.0.53-test.20261116.1` | 沿用已安装插件，最终 `ready`，CDP 可用 |
| 管理员 | `1.0.1-test.20261116.1` | 沿用已安装插件，最终 `ready` |

控制接口回归先复现下划线失败，再验证创建/关联两条入口通过；仍拒绝不合法标签。控制接口专项 32 项通过；完整 `npm test` 共 1951 项，1943 通过、0 失败，8 项 Windows 专项检查在 Linux 跳过。`npm run build:packages`、后台包预检、隔离实际安装加载、补充只读审查及 `git diff --check` 均通过。

所有代码先提交再部署，部署产物的包完整性保存在[证据 JSON](2026-11-16-manager-auto-owner-246.json)。最终后台健康状态 `ok`，加载 15 个插件；仅部署 .246，未发布 npm。

## 真实 Peer 通信

使用 `devproj.agentid.cn` 的独立 SDK 测试话题，核对投递为 `delivered`，全部收到的回包为加密消息，来源和原话题匹配。管理员名单保留已有授权。

| 场景 | 结果 |
| --- | --- |
| 管理员确认新旧绑定 | 通过，2.044 秒 |
| 管理员桌面发现 | 通过，2.444 秒 |
| 新 AID 直接双向聊天 | 通过，8.616 秒 |
| 同话题连续聊天 | 通过，5.828 秒 |
| 新 AID 生成图与图片回传 | 通过，87.705 秒 |
| 管家经管理员调用新豆包 | 通过，9.169 秒 |
| 管家经管理员调用新豆包生成图并回传 | 通过，24.342 秒 |

连续聊天验证首轮口令 `DBAO_AUTO_eff0eacc` 在第二轮仍能记住，并正确回答三加四等于七。管理员中继回复口令 `OWNER_RELAY_0bc5348c`。`/abaid list` 与 `/ablist` 均确认豆包只关联新身份。

图片都通过 Storage 实际下载，校验 MIME、长度、SHA-256，并查看内容；均为 1536×1536 PNG：

| 路径 | 内容 | 字节数 | 附件 Owner |
| --- | --- | --- | --- |
| 直接发送新 AID | 白底蓝色圆形 | 1011987 | `dbao_bridge_owner.agentid.cn` |
| `/abcall doubao` 经管理员中继 | 白底橙色三角形 | 618620 | `bridge246.agentid.cn` |

两张图片均带豆包生成水印。直接图片 SHA-256：`4c9ac45332d40929f834878cfd710ffb346226fbd9f91d9383c08683a2725dbe`；中继图片：`ccd38603dde8ae7db5ee23864be6523f806ea2e1b9dc49b33f95bdcabe95588b`。本机下载文件位于 `/tmp/auto-owner-20261116/doubao-auto-owner-0.png` 和 `/tmp/auto-owner-20261116/doubao-auto-owner-relay-0.png`，未将二进制图片加入仓库。

## 已知边界

子 AID 执行 `directory show --self dbao_bridge_owner.agentid.cn` 时，服务端拒绝读取 Owner 私有名录（`EACCES`）；用 `bridge246` 身份直接读取并核对联系人通过。本次未改变服务端 ACL，这不影响已验证的归属共识、自动批准、聊天和图片收发。

自动批准只覆盖上述本机管理员创建流程；不代表任意外部申请都会自动接受。未验证用户聊天界面显示、断网恢复或任务取消；本次真实收发使用独立 SDK Peer 话题。SDK 曾输出恢复及大附件内联限制警告，随后完整图片下载成功，实际文件已校验。ChatGPT、Codex CLI 的既有启动失败不在本轮处理范围。
