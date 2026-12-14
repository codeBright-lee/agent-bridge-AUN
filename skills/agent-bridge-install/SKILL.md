---
name: agent-bridge-install
description: 在 Windows 安装、更新或卸载 Agent Bridge，并为本机桌面 Agent 下载对应插件和配置身份时使用。
---

# 安装 Agent Bridge

脚本需要 Windows x64、Node.js 22.16 或更高版本及 npm。后台和三个默认插件分别通过 npm 获取，总包不再内置插件；WorkBuddy、千问、豆包等桌面插件只在检测到对应客户端后下载。MSI 自带 Node.js、npm 和安装工具，客户机无需预装这些运行环境，安装时同样从 npm 下载后台。AID、后台状态和安装配置统一位于 `%USERPROFILE%\.agent-bridge`；程序文件位于 `%LOCALAPPDATA%\agent-bridge-aun`。

安装、升级及首次启动时自动迁移旧目录，无需再让用户挑选身份或逐项确认：旧默认 AUN 目录仅在本次配置使用默认 AUN 路径时迁入新位置；旧配置若把 `aun_path` 指向 `.evolcore`，只移动 Agent Bridge 自己的 `created_aids` 和旧版 `created-aids.json` 账本记录的 `AIDs/<AID>` 子目录，迁移后恢复其绑定。绝不搬动 EvolCore 根目录、未登记 AID 或共享文件，也不顺带搬迁另一份旧默认 AUN 库。冲突时停止并保留源身份和目标数据；迁移成功后只删除已移动的源身份子目录。

开始前确认用户指定的管理员 AID、Owner、桌面 Agent 身份选择和自启动；已有选择直接复用，不重复询问。`--aid` 指定管理员 AID；全新安装省略时生成一个，`--owner` 省略时以管理员自身为 Owner。已有安装始终沿用原管理员与 Owner，不允许借重试转移归属。外部 Owner 必须使用用户提供的真实 AID。桌面 Agent 可用 `--create 客户端=AID` 新建，`--bind 客户端=AID` 绑定本工程已有的本地身份，或 `--skip 客户端` 暂不绑定；未指定时由原自动发现流程处理。安装默认允许重启需要建立调试连接的办公客户端，已就绪连接复用；用户明确禁止时添加 `--no-desktop-restart`。脚本可在 DSH、WorkBuddy、其它桌面 Agent 或 SSH 中执行。关闭自启动使用 `--no-autostart`。

脚本正式安装由一次性 Windows 任务独立执行；调用方办公客户端重启后仍继续安装。控制台会显示进度日志和结果文件路径，任务结束后自动移除，日志保留在 `%LOCALAPPDATA%\agent-bridge-aun\install-runs`。预检不会创建任务或重启客户端。

先运行一次预检，再运行一次正式安装：

```text
node scripts/install.cjs --preview --aid <用户指定的管理员AID>
node scripts/install.cjs --aid <用户指定的管理员AID> [--owner <外部Owner-AID>] [--create workbuddy=<新建AID>] [--bind qwenwork=<已有本地AID>] [--skip doubao] [--no-desktop-restart] [--no-autostart]
```

命令方括号部分按用户刚才确认的选择添加；不询问相同许可。检查预检结果后运行正式安装并持续读取输出。安装器会下载并校验后台、切换载荷、保留旧版本供失败回滚、通过控制 API 独立安装并验证 AUN、ABWeb、manager，更新已就绪插件，再检测本机桌面程序并下载缺少的对应插件。单个客户端失败时继续处理其它客户端，并列明失败项。

首次运行会创建或恢复管理员身份。选择外部 Owner 时，真实协议批准仍需在 AUN 客户端完成；安装器不代替批准。桌面身份由管理员拥有；绑定已有身份需满足原归属校验。只在 Windows 任务计划程序确实要求提升权限时响应一次系统授权提示，不要求用户重复填写参数。WorkBuddy 自身的工具授权和系统策略由对应环境处理，不能绕过。

桌面绑定后，安装器以管理员 AID 发一条无副作用的连通性测试消息，等待目标桌面 Agent 回复随机校验码；只有收到原请求的正确回复才报告通过。向用户汇报目标 AID 和实际回复，不把投递状态当业务成功。超时保留绑定、校验码和原请求，重试仅查询；发送结果未知且没有请求号时不要手工重复发送，先核对安装日志。已通过项续装不重复测试。

退出码 `0` 表示完成，`2` 表示部分 Agent 未完成，`1` 表示安装中断。失败后保留日志和身份进度；用相同完整命令重试，不重复创建已保存的身份。完成后运行 `aba status` 并汇报后台与插件版本、Bridge AID、桌面 Agent 关联、失败项及日志路径。日志位于 `%LOCALAPPDATA%\agent-bridge-aun\maintenance.log`。

卸载先只读预览，确认用户要求后执行：

```text
node scripts/uninstall.cjs --preview
node scripts/uninstall.cjs
```

该入口复用同目录 `uninstall.ps1`，停止本工程后台、移除启动入口、插件及核验通过的程序文件，默认保留配置、会话和 AID 私钥。MSI 安装自动委托 Windows Installer，不手动删除 MSI 文件。缺少载荷清单时仅清理已核验的包，保留未知目录。只有用户明确要求清除本工程数据和本工程记录创建的本地密钥时才加 `--remove-data=1`；仅解除桌面关联时加 `--remove-bindings=1`。共享身份、EvolCore、其它工程和桌面应用保留。交付时必须保留整个技能目录，不能只复制入口脚本。

仅维护默认插件时，可在后台运行后执行 `node scripts/plugins.cjs install --preview` 和 `node scripts/plugins.cjs install`。该流程保留现有托管版本，缺少时单独下载，并确认启动；旧路径按原版本接管。用户明确要求只卸载三个默认插件时，用 `node scripts/plugins.cjs uninstall --preview` 预览，再执行 `node scripts/plugins.cjs uninstall`；保留配置与身份，仍有其它插件依赖时拒绝。卸载后 AUN、网页管理和管理员功能停止，可重新安装恢复。
