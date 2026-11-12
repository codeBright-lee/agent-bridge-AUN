# AUN 普通聊天准入验收

状态：本地验证通过；`.246` 候选已部署并完成一次批准后真机闭环。Owner 已批准 `devproj.agentid.cn`，允许名单已持久化；批准后的独立复测因其他终端停止 `.246` 后台而保留为未完成。

## 源码与范围

- 工作分支：`feat/personal-assistant-extensions`。
- 设计与计划提交：`3643fda`；功能提交：`df829a801be5e7a932d25b92ac0efdbb00db4aff`。
- 仅修改 AUN 插件、对应测试、包元数据及文档；未修改 EvolCore、个人助理或共享核心。
- 未合入 main、推送或发布 npm。npm 查询为 `1.0.58`；本地 main 最终复核为 `1.0.60`，本次内部测试包不满足正式发布版本门槛，正式发布需重新选择版本并验收。

## 本地验证

- 新增 15 项正常行为回归，扩充已有断言；新增行为及复审边界均先复现预期失败后修复。
- 完整 `npm test`：1811 项，1804 通过、7 项 Windows 专用测试跳过、0 失败。
- 最终 AUN 专项：390/390 通过。
- `npm run build:packages`、AUN 发布预检（未带 `--publish`）、`npm pack --dry-run`、实际打包、独立目录安装及实例化加载通过。
- `git diff --check` 通过，复审未发现剩余必要缺陷。

覆盖名录不可读时显式允许名单、申请去重/失效/持久化、实时 Owner 与关联校验、禁止名单、通知失败和冷却、落盘失败与版本冲突。复审增加下划线 AID 重载、已处理话题回落 Ability、同话题 Ability 清单拒绝优先、审批保存后回执失败仍通知 Peer，以及系统通知不触发对端任务。

## `.246` 部署

通过 AGENTS.md 指定的 SSH 密钥连接 `molian@192.168.31.246`，主机返回 `DESKTOP-HANKUMD`。后台为 `127.0.0.1:26107`，仅更新 AUN：

| 项目 | 结果 |
| --- | --- |
| 原版本 | `1.0.59-test.20261112.1` |
| 候选版本 | `1.0.59-test.20261112.2`，ready |
| Core / PA / Claude CLI | `1.0.84` / `1.0.22-test.20261112.1` / `1.0.5`，未更新 |
| 包 SHA256 | `c5a1c592f6270c8a0aa593c7e166740cb06e07d15217567f5afd619f7cd261c7` |
| npm 包完整性 | `sha512-A/4nNzn/EVsAKyFDjeAh2ynnfwsLHORvg33eYPUoQjTtckwlI2LtMj5Jc8nS4BG9HfKU3t/3b1IjOjrdZYxGog==` |
| 运行入口 SHA256 | `0a71a951b9dc2c8539889b098e9650c19b990a5872b81c3487f9d628ce9dd51d` |
| menu.js SHA256 | `85a13a8e6da935b5f4b89d8010060bfa683e2525370dff1f1b4846b395550025` |
| 配置、策略、7 个绑定 | 部署前后保持一致 |
| 更新策略 | 临时 manual，结束后恢复原 auto-install |

先校验上传包摘要、版本基线、无活跃模型请求、策略摘要及配置，再复用未变化的依赖布局，通过现有插件更新器部署。Windows PowerShell 5 读取中文包元数据需显式 `-Encoding UTF8`；首次准备因编码停止，修正后才执行更新，未更改包内容。

远端材料：`C:\Users\molian\aun-chat-access-20261112-df829a8`，含 `deployment.json`、原安装布局 `backup` 和候选包。备份入口实例化加载通过；未为测试主动降级在线插件。现有更新器的失败回滚机制保留。

## 真实 AUN 链路

使用本机既有私钥身份 `devproj.agentid.cn`，通过 SDK 加密发送到 `pa246.agentid.cn`，没有代替 Owner 身份操作。

1. 发送 `/status`，消息 ID 为 `m-6795228249ef43a2ad0aa7942f1e236b`，网关回执 `delivered`。
2. `.246` 日志确认联系人策略阻止该消息，未进入个人助理；创建申请 `a737986a-1a88-41ad-a0af-e77849245b41`。
3. 当前共识 Owner 为 `lihui7.agentid.cn`。加密通知返回成功状态，落盘 `notifiedAt=1794466648578`；Owner 随后完成批准，申请 `a737986a-1a88-41ad-a0af-e77849245b41` 的最终状态为 `approved`。
4. 批准后的策略摘要显示 `allowedAids=["devproj.agentid.cn"]`，`deniedAids=[]`，原有联系人限制仍保留；策略文件摘要为 `fd8cd3c76dcd9681cc3fa275fa1dc4aa8d65b6d01345f52ddbc170b2f48ea66a`。
5. AUN 重载后配置、7 个 AID 绑定和策略保持不变。重发 `/status` 得到网关 `delivered`，并收到加密 `notice`“Owner 已批准……”及结构化状态回复“状态：空闲、模型来源：claude-cli、模型配置：已配置”。远端日志记录该消息进入个人助理并完成回复。

本次 Owner 已在 `pa246.agentid.cn` 完成以下操作：

```text
/access approve a737986a-1a88-41ad-a0af-e77849245b41
```

随后由 `devproj` 重发 `/status`；本功能不重放原任务。若通知在客户端不可见，Owner 可发送 `/access pending` 找回完整指令。

## 尚待验证与限制

- 最后一次独立话题复测尚未完成：其他终端在验收期间停止了 `.246` 后台，26107 端口随后关闭；未再启动或重启，避免干扰其他终端操作。
- 名录不可读时，显式批准仍可生效，但不能核对远端新产生的屏蔽变更；名录恢复后屏蔽优先。
- devproj 客户端出现现有 SDK 的后台 ownership 数据库恢复警告；本次加密发送、服务端接收与通知创建已成功。未修改 SDK 或外部参考工程。
- 未执行攻击性测试；7 项 Windows 专用测试在 Linux 本机跳过。

本轮日志与候选位于 `/tmp/aun-chat-access-20261112/`；完整和专项日志分别为 `/tmp/aun-chat-access-full-20261112.log`、`/tmp/aun-chat-access-special-final-20261112.log`。
