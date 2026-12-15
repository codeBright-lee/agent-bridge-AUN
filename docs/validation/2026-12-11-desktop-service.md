# Windows 托盘巡检与手机共享验收

本轮交付 Avalonia 托盘管理器的聊天巡检与 AUN 手机共享。窗口沿用桥接身份、桌面 Agent、诊断与设置三页，手机等客户端负责聊天。桌面使用配套维护 CLI，不加载 ABWeb，不携带 Electron。

## 构建与交付物

- 分支：`feat/desktop-avalonia`。
- 最终构建源码：`8391fd624b82360d1f79806bf8ccc744baa70d05`。
- 功能提交：`dbe385a7`；Windows 跨会话运行和 ACP 协商修复：`be17f7b1`；手机会话重名和巡检启动交接修复：`8391fd62`。
- 归档：`AgentBridge-Desktop-8391fd62.zip`，134488821 字节。
- 归档 SHA256：`35703c5cf0baa8c97df2516187b42db256706a409d18badbef4dad6522540e26`。
- 便携包清单：3332 个文件，各文件 SHA256 与 `portable-build.json` 一致。
- 复用的 T3 服务端源码：`83843671bec8a76696cf02add26ef1e86ccf8658`；固定依赖、来源及许可随包保留，参考工程保持只读。

本轮交付完整便携目录，不生成新 MSI，不发布 npm，不升级其它测试主机。单独复制 EXE 无法使用维护与手机共享功能。

## 本地验证

- 最终源码运行 `env TMPDIR=/tmp npm test`，包含 `npm run build:packages`：3381 项，3346 通过、35 跳过、0 失败。跳过项为测试自身的平台或显式条件，包含 Linux 无法执行的 Windows 真机用例；不将这些跳过项计为通过。
- ACP 专项 18 项通过；生命周期与巡检交接回归、隔离 TypeScript 编译通过。
- Windows `win-x64` 自包含桌面构建通过；维护模块实际加载、便携来源和逐文件完整性校验通过。
- 原 JSON 修复的 .NET 23 项及便携调用链验证见 [JSON 修复验收](2026-12-11-desktop-json-fix.md)。
- 本轮文档收尾执行 `git diff --check`；构建源码与后续验收文档提交分别追溯。

## .246 真实窗口与后台

测试主机为 `DESKTOP-HANKUMD`，程序目录为 `C:\Users\molian\AgentBridge-Desktop-8391fd62`。

真实桌面目录 `C:\Users\molian\Desktop` 中，原“Agent Bridge 桌面管理器”快捷方式已指向新目录的 `desktop\AgentBridge.Desktop.exe`。复制后在主机核验归档及全部 3332 个文件的 SHA256，再切换快捷方式。

在用户交互会话 2 从该快捷方式实际打开窗口，Windows UI Automation 验证：

- 桥接身份显示原管理员 `bridge246.agentid.cn` 和 Owner `lihui7.agentid.cn`。
- 诊断使用本次配套 `node\entry.js`；桌面 Agent 重新扫描完成并显示 WorkBuddy。
- 设置中存在共享、每日巡检与手动巡检入口，共享显示“已就绪”。
- 三页未出现“JSON 无效”或“维护 CLI 未返回结果”。
- 巡检和共享生命周期验证结束后再次刷新窗口，显示“当前没有正在执行的巡检”、全部十个 Agent 的实际结果和“手机共享：已就绪”。

原 daemon PID 11084、端口 26107 保持运行。巡检和共享通过当前用户交互计划任务启动独立 runner，SSH 返回后继续运行。每日巡检默认关闭，等待用户按需开启。共享服务最后恢复为就绪状态供人工扫码。

窗口进程在一次完成扫描后的采样中，工作集 201646080 字节、私有字节 117018624；这是单次窗口进程采样，不代表巡检、共享服务、原 daemon 和 Agent 的总内存。

## 真实聊天与话题隔离

通过打包的 T3 服务端 `orchestration.launchThread`，经过本工程 ACP、原桥接管理员和真实桌面 Agent，核验回复进入 T3 线程；不是仅用模拟 ACP 返回值验证。

| 场景 | 实际目标 | 验证结果 |
| --- | --- | --- |
| 单 Agent | DSH | 收到指定随机短语，与发送内容一致 |
| 多选成员 | DSH、豆包 | 在“全部桌面 Agent”中通过 `/to` 选择两者，两者均返回指定随机短语并带来源 AID |

组入口为成员分别创建持久话题，保留各自绑定快照、批次和回复；一个成员的回复不作为其他成员的输入。单 Agent 入口与聚合入口的会话独立。原版手机没有新增多选控件；用法见 [托盘服务说明](../desktop-service.md)。

上述验证直接连接 T3 服务端，覆盖服务端、ACP、管理员和 Agent 的真实链路；尚未覆盖手机实际扫码、手机界面展示和手机到 AUN 的配对网络。

## 巡检结果

最终批次 `d3f52a6d-4c7e-41f3-b67f-357a06d1e2b3` 在发起命令退出后继续观察约 180 秒，runner 保存退出码 0。每个 Agent 题目、预期答案、实际回复及错误单独保存；状态未知未自动补发。

| Agent | 结果 | 说明 |
| --- | --- | --- |
| DSH | 通过 | 校验码和算术答案一致 |
| WorkBuddy | 通过 | 校验码和算术答案一致 |
| 豆包 | 通过 | 校验码和算术答案一致 |
| personal-assistant | 状态未知 | 查询 `/api/plugins/aun/identities` 失败 |
| 千问 | 状态未知 | 查询 `/api/plugins/aun/identities` 失败 |
| ZCode | 状态未知 | 查询 `/api/plugins/aun/identities` 失败 |
| Hermes | 超时 | 180 秒内未收到该批次认证回复 |
| codex-tunnel | 超时 | 同上 |
| cc-tunnel | 超时 | 同上 |
| 飞书桌面 | 超时 | 同上 |

记录位于 `%USERPROFILE%\.agent-bridge\desktop-inspection\9f8953369555beea2a154935\runs\<批次号>\`。进程正常完成只表示巡检任务结束，不能据此把所有 Agent 记为健康；本轮为 3 通过、3 状态未知、4 超时。

## 共享生命周期与二维码

- 真实共享状态到达 `ready`，桥接入口均注册为可用；该专属环境关闭默认的非桥接 T3 provider。
- 生成两次二维码，协议前缀为 `t3code://aun-pair#`，PNG 非空、期限有效、刷新内容发生变化；二维码正文和认证令牌未写入验收日志。
- 正常关闭后状态为 `disabled`，再开启恢复 `ready`；共享身份、环境编号和授权列表保持一致。
- 当前授权列表为空，因此没有把空列表上的操作算作手机撤销验收。

主机交付目录保留 `service-cli-validation.json`、`service-gui-validation.json`、`mobile-real-single.json`、`mobile-real-group.json`、`background-persistence.json`、`network-lifecycle.json`、`final-evidence.json`、`final-ui-ready.json` 与 `final-package-verification.json` 供追溯。这些是现场测试证据，不是程序配置。

## 人工验收与限制

1. 在 `.246` 打开原“Agent Bridge 桌面管理器”快捷方式，查看三页身份、扫描与诊断。
2. 在“诊断与设置”刷新巡检结果，查看各 Agent 原始记录；需要新一轮时再点击“立即巡检”，避免重复发送测试问题。
3. 等待手机共享“已就绪”，点击生成二维码，用支持 AUN 配对的 T3 Code 手机端添加环境，先选 DSH 或豆包进行单聊。
4. 选择“全部桌面 Agent”，在首行填写 `/to dshfor246.agentid.cn,doubao246.agentid.cn`，下一行填写正文，验证两个来源的回复。
5. 人工验证过期二维码、重复扫码、授权撤销及重新配对。这部分尚未完成，不能以本次服务端验证替代。

原 `aba` 登录任务指向旧安装入口，当前管理器会提示该自启入口尚未核验，未改写该任务。每日调度要求托盘管理器保持运行；退出管理器会暂停后续调度，已启动巡检继续完成。

Windows 调度器已接受启动但 30 秒内仍未出现回执的分支尚未复现实机验收；当前会报告“启动结果未知”。遇到此提示应先核对回执与原批次，不要连续手动发起新巡检。这与本轮已回归修复的启动后诊断文件写入竞态分别记录。
