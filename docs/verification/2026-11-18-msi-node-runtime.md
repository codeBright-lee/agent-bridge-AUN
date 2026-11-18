# MSI 1.0.103 自带 Node.js 运行环境验收

## 交付

2026-11-18 在 `.239` 通过 SSH 连接 `molian@192.168.31.192` 构建标准 Windows MSI。先完成本地验证并提交，再在 `.246` 验证 Windows 功能，随后在 `.192` 构建和验证 MSI 生命周期。

- 源码提交：`32ccd53af85487f117dd8fa7c4f81e767b2c49ff`；主要实现提交：`644cbbe58dfee7b791f50baa81d368825e003b5f`。
- `.192`、`.246` 实际用户桌面均为 `C:\Users\molian\Desktop`，新版文件均为 `1.0.103-Bridge安装维护.msi`。
- 文件大小：38,677,347 字节，约 36.9 MiB。
- MSI SHA-256：`1ef7d1e9110e2089b11f62ab4fa695fe869b143b26195380c82de0272acb842b`。
- 内嵌后台沿用已发布 `mu-agent-daemon@1.0.100`，归档 SHA-256：`b97ad4ccd758ae5650ae5fb2941b5492e88e1eb38092548e12e441fd1d116706`；本轮没有 npm 发布。
- Node.js 官方运行环境：22.16.0，Windows x64 ZIP SHA-256：`21c2d9735c80b8f86dab19305aa6a9f6f59bbc808f68de3eef09d5832e3bfbbd`。
- Windows 辅助程序源码 SHA-256：`b71a93a548c449c515bd0c0e681d8a575a0eb51a18bcd7924bfbfe91785a149c`，二进制 SHA-256：`9fbdde30c5c307d6592ed1636a53cc5d34ea898fe252fe7821a7b18f753b900d`。

新版复制到桌面并逐份核验 SHA-256 后，删除 `.192` 桌面的 1.0.102 和 `.246` 桌面的 1.0.101。重新列举确认两台桌面各只有这一个 MSI，未移除其它软件安装包。

## 修改与故障判断

客户机位于局域网外且不能远程。提供的两张截图只证明 Windows Installer 无法运行必需程序，随后进入通用失败页；没有客户 MSI 日志，不能据此确定究竟缺少哪个脚本宿主或命中了哪条系统策略。

新 MSI 直接运行包内 Node.js 和由 TypeScript 编译的 JavaScript，安装、修改、修复和卸载均不调用 PowerShell/VBScript。Node.js、后台及全部生产依赖在构建机准备并内嵌，共 5,528 个文件；客户安装时不执行 npm install，不依赖客户 PATH 中的 Node.js 或 npm。Windows 辅助程序静态链接，仅导入 Windows 自带的 ADVAPI32、KERNEL32、msvcrt、SHELL32 和 USER32。

向导通过系统浏览器显示当前步骤、环境及完整异常，包含 HTTP 状态、请求地址、响应正文和底层原因，提供复制错误、下载诊断日志和打开日志目录。MSI 开启详细日志，失败页显示实际 MSI 日志路径并提供打开按钮。维护日志写入 `%LOCALAPPDATA%\mu-agent-bridge\maintenance.log`；后台启动输出写入同目录 `daemon-startup.log`。

自动流程继续遵守：先等待 Bridge Owner 批准，办公 AID 以 Bridge 为 Owner；WorkBuddy 为 `wb` 加五位数字，千问办公为 `qw` 加五位数字；保留已有关联，中断重试复用原 AID。AI 管家绑定仍可跳过，以后从 ABWeb 完成。修复前尝试关闭后台以释放内嵌文件，入口损坏时仍允许 MSI 恢复文件。卸载默认保留数据，独立提供清除办公 AID 关联及清除个人数据选项。

## 验证结果

- 本地完整 `npm test`（含 `build:packages`）：2,160 项，2,144 通过，16 跳过，0 失败。跳过项依赖 Windows 或交互桌面；本轮 Windows 专项在真机补验。
- 最后一次安装器专项：27 项，14 通过，13 个 Windows 项在 Linux 跳过；构建与 `git diff --check` 通过。后续仅修正构建日志中 MSI 与后台归档的哈希字段命名，使用 `node --check` 并在真机构建验证。
- `.246` 空 PATH 下的 Node 安装器及 Windows 专项：9 项全部通过，覆盖真实进程核验和停止、四种卸载清理参数、Bridge Owner、命名、已有关联保留、原 AID 恢复及可见错误详情。
- `.246` 使用实际运行的 WorkBuddy CDP 执行新初始化函数：保持 `ready/cdp`，未触发重启确认，回读配置与之前一致。
- `.192` 独立产品标识的真实 MSI，在空 PATH 下完成安装、修复、覆盖升级和带清理参数卸载；连同进程和清理专项共 3 项全部通过。测试使用替身业务入口，核验 MSI 动作及参数，不操作正式用户安装。
- 新 MSI 在 `.192`、`.246` 管理解包成功；清单提交、后台版本及运行环境一致；内嵌五份 JavaScript 与本地已验证编译文件逐项哈希一致。
- `.246` 直接使用新 MSI 解出的 Node.js，在隔离状态目录、随机端口及空 PATH 下启动内嵌后台。AUN、ABWeb、manager 均为 `ready`，身份接口可访问，API 关闭后确认进程退出。隔离插件复用包内依赖，不使用机器全局 npm 包。
- `.246` 原正式后台仍为 PID 11076、端口 26107，未被隔离验收替换。
- `.192` 构建清单、原 MSI、`.239` 中转副本及两台桌面交付副本 SHA-256 一致。

远程构建与验收文件统一位于两台机器 `%LOCALAPPDATA%\Temp\ec-session-2e964ed39bd59bee1bce4398`；主要日志为 `node-msi-build-103-final.log`、`node-msi-real-tests.log`、`node-msi-admin-192.log`、`node-msi-admin-246.log` 和 `node-payload-smoke-246-final.log`。

## 验收边界

没有代用户卸载正式安装、解除正式 AID 关联或删除正式个人数据，也没有为了验收新增真实 AID。用户可以在 `.192` 先运行新版交互安装；局域网外客户仍需用新版实际试装，若再次失败，请提供 MSI 日志及向导下载的诊断日志。Windows 10/11 x64 为本次运行环境范围，身份创建与审批仍需联网。
