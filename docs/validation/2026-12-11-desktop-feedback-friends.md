# 桌面反馈与逐 Agent 好友白名单验收

## 交付行为

第 2 页与 ABWeb 共用当前 AUN 关联事实，已关联 Agent 自动勾选；第 3 页巡检只使用当前关联。第 1 页支持首次初始化及可恢复的 Owner 修复，展示原操作凭证、发送、等待与最终共识。正式管理员已有外部 Owner 时不能覆盖转移。

“好友与申请”按各个 Agent 展示真实 Owner、显式白名单、准入策略与待办。同 Owner 内部联系人沿用新鲜共识和已有策略直接准入，不伪造人工添加记录。外部申请仅由目标 Agent 的真实 Owner 审批，批准只写该 Agent 的既有白名单。新申请在桌面运行时轮询并弹出不抢焦点的提示，不增加聊天窗口。

二进制及快捷方式遵循 `agent-bridge-desktop` 命名，中文为“Agent Bridge 桌面”。MSI 安装、升级提供开始菜单和桌面快捷方式的独立开关，默认均勾选，修复保留原选择。

## 本地最终验证

在 `feat/desktop-avalonia` 工作树执行：

```sh
TMPDIR=/tmp/agent-bridge-desktop-final-tests-20261211 npm test
TMPDIR=/tmp/agent-bridge-desktop-final-tests-20261211 node --test dist/tests-ts/aun-friends.test.js dist/tests-ts/aun-friends-plugin.test.js dist/tests-ts/aun-menu.test.js dist/tests-ts/aun-desktop-owner.test.js dist/tests-ts/installer-desktop-feedback.test.js dist/tests-ts/installer-desktop-friends.test.js dist/tests-ts/installer-desktop-owner.test.js dist/tests-ts/installer-online-msi.test.js
/home/lihui/.local/share/agent-bridge-dotnet/dotnet build desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj --no-restore
/home/lihui/.local/share/agent-bridge-dotnet/dotnet run --project desktop/AgentBridge.Desktop.Tests --no-restore
DISPLAY=:10 /home/lihui/.local/share/agent-bridge-dotnet/dotnet run --project desktop/AgentBridge.Desktop.Tests --no-restore -- --ui
git diff --check
```

全量测试 3463 项：3427 通过、36 跳过、0 失败，包含 `build:packages`。跳过项为现有 Windows 专属验证和飞书编号列表测试；本机 Linux 不能据此代替 Windows 验收。首次未设置 `TMPDIR` 的运行因测试前置条件失败，补齐环境后上述完整重跑通过。专项 120/120 通过；桌面构建 0 警告、0 错误，CLI 23 项、UI 49 项通过，差异检查通过。

独立只读复核确认：有效期内保存的好友固定决定跨到期点后可继续写完同一个结果；白名单写盘后响应中断、到期并重启仍恢复为已批准，原决定时间和凭证不变。Owner、关系版本及关联变化的检查仍保留。对应五组独立专项 59/59 通过，未发现遗留 P1/P2。EvolCore 与 ACP-APP 均仅只读参考。

## Windows 隔离 MSI 验证

`.246` 主机 `DESKTOP-HANKUMD` 已用显式 SSH 密钥完成随机产品的隔离验证：默认双入口、四种快捷方式开关组合、修复、升级、旧入口清理及卸载均通过，测试产品、快捷方式、注册表及安装目录无残留。真实 WiX 编译发现并修正重复 CheckBox 定义，升级页使用 `CheckBoxPropertyRef`。

该验证尚不是本轮最终提交的完整 MSI 安装验收。证据归档 `/tmp/agent-bridge-windows-shortcuts-evidence.tar.gz`，SHA256 为 `e0eea6cd5e53a31527d16830fdb4a57f7978306d63e7a919fd9a84808ebea25b`。

## 后续真机门槛

Windows 完整载荷校验另外发现默认语言影响中文依赖路径的排序摘要：同一内容在英文环境通过、中文环境失败。新增真实子进程回归先复现失败，再将摘要排序固定为生成现有清单使用的 `en-US`；固定内容、来源提交和锁文件摘要保持原值，继续严格核验每个文件。系统解压工具的中文路径兼容问题由构建环境改用 npm 自带解压模块解决；Git 换行转换后从提交读取原始字节并核对索引树，未放宽载荷校验。

追加修复后重新执行完整 `npm test`：3464 项、3428 通过、36 跳过、0 失败；手机组件专项 6/6 通过，新增中文环境子进程回归先红后绿。`.246` 对原始 523 个依赖文件的只读诊断确认系统默认 `zh-CN` 摘要不匹配，固定 `en-US` 与现有锁定摘要完全一致。

当前 SDK 0.5.47 要求新 Agent 注册时必须指定 Owner；原验收脚本尝试无 Owner 注册在本地校验阶段失败，没有注册 AID 或发出归属通知。因此“无 Owner 历史身份”的真实场景暂不能用公开注册入口准备，需要如实列为未验。后续使用自身 Owner 的新隔离身份验收正常转移，不调用 SDK 私有接口构造历史状态。

本记录提交后，才从该提交构建候选并部署 `.246` 隔离验证。Owner 测试使用全新随机自身 Owner AID，验证一次发送、取消恢复和真实批准；无 Owner 历史场景保留为待验。好友验证使用独立 Owner、受管 Agent 和外部申请人，核对真实加密邀请、单目标白名单及正式回执。

尚未执行真实 Owner、好友网络、手机 App 和 Windows 通知交互验收。通过前不发布 npm、不升级其它主机，不把模拟测试视为真实闭环。最终 MSI 交付时需先核验哈希，再清理用户实际桌面上的本工程旧包与重复副本。
