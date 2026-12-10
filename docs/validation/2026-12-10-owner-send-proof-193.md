# `.193` 全新安装与 Owner 发送凭证验收

日期：2026-12-10（北京时间）。主机：`molian@192.168.31.193`，`DESKTOP-56VQH0B`。

## 产物和清理范围

- 构建源码为 `8f6f09df598305b5752c55200b6849548d344e90` 的干净工作树；安装工具候选 `1.0.120`、总包候选 `agent-bridge-aun@1.0.108`。本次未发布 npm，不能把候选视为同版本 registry 正式包。
- 使用现有 WorkBuddy 离线脚本构建器，程序载荷仅带 AUN、ABWeb、Manager，桌面插件按需下载。交付目录：`dist/installer/AgentBridge-Owner-Test`；总 ZIP SHA256：`ad07c3adead72f91ace6eee381c38b18797971c5cc6c5e770e78e663c11ee19e`。
- 桌面入口：`C:\Users\molian\Desktop\AgentBridge-Install\agent-bridge-install.mjs`，配套 `agent-bridge-payload.zip`。载荷 SHA256：`95c2ef4dbd73757c153f408b35029a02cfa645fe8d1eaec62afe9db078d1f626`。脚本引用的小写文件名已核对。
- 按用户授权删除旧本地 Bridge、桌面 AID 密钥与安装进度；没有注销网络 AID。清理时 WorkBuddy 锁定其桌面资料目录，因此保留 `C:\Users\molian\.agent-bridge\state\workbuddy\desktop`，不能宣称所有桌面资料均已清空。WorkBuddy 和豆包进程保留。
- 清理结果确认旧 AUN 库、归属配置、进度和程序目录不存在。证据：`/tmp/ab-owner-send-proof/verified-193/cleanup-result.json`。

## 真实安装结果

- 执行 `node agent-bridge-install.mjs --owner lihui7.agentid.cn --allow-workbuddy-restart`，启用登录自启动。
- 新 Bridge：`bridge-316c9516ab93.agentid.cn`；Owner：`lihui7.agentid.cn`。
- 提交回执：`6254a895-a2f6-46b9-a4b7-ba632a13987b`；时间：`2026-12-10T08:45:46.658Z`。维护日志保存同号请求回执。
- 用户收到并批准；`2026-12-10T08:47:41.341Z` 的归属查询为 `consensus`、目标 Owner 为 `lihui7.agentid.cn`、`cached=false`，下一条日志记录同操作号的“Owner 共识已确认”。
- WorkBuddy 关联 `wb82864.agentid.cn`，真实消息请求 `task-4b8a0f4a-7480-4567-be00-0a1557d7aa38` 返回 `安装测试通过-4aa2f4558256`，安装进度记录消息验证通过。
- 豆包已检测并下载插件，但运行中的客户端未开放 CDP，启动接口返回 400；保留原窗口，没有强制退出。其计划 AID `doubao-f30befff750b.agentid.cn` 仍为 `planned`，不计作已创建关联。
- 安装最终退出码为 `2`，表示部分办公关联未完成；Bridge 的创建、Owner 接收与批准、WorkBuddy 消息验证已通过，不能据此声称全部桌面关联完成。

## 后续只读核对

- 本轮六位随机 Bridge 命名修改没有应用到此安装。原 AID、Owner、回执和 WorkBuddy 绑定仍在原进度中。
- 后续复核时原后台 PID `9748` 已不存在，`127.0.0.1:26107` 不可连接，因此本次只读复核采用已有维护日志与进度，没有重启后台或重新发送申请，不声称取得当前实时归属。
- 最终摘要取回到 `/tmp/ab-owner-send-proof/verified-193/final-summary.json`。远程详细日志为 `%LOCALAPPDATA%\mu-agent-bridge\maintenance.log`，安装日志为 `C:\Users\molian\Downloads\AgentBridge-Owner-Test\install.log`。
- 桌面旧 `1.0.119` MSI 没有在本轮重新生成，不包含本次候选修复。
