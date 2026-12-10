# `.193` WorkBuddy 离线安装脚本交付 1.0.121

日期：2026-12-10（北京时间）。主机：`molian@192.168.31.193`，`DESKTOP-56VQH0B`。实际桌面：`C:\Users\molian\Desktop`。

## 交付内容

- 从干净源码快照 `356303658aac417eaffa528788ec723c70e79e9d` 构建，安装脚本版本 `1.0.121`，后台包 `agent-bridge-aun@1.0.108`，Node.js `22.16.0`。包内 AUN 插件为 `1.0.90`。本交付是当前源码离线快照，未发布 npm，不表示同版本 registry tarball 与其相同。
- 保留原来的可移动目录结构：`AgentBridge-Install/agent-bridge-install.mjs`、`agent-bridge-payload.zip`、`AgentBridge-Uninstall.exe`、`uninstall.ps1`、`package-info.json` 和 `使用说明.txt`。同时提供整体文件 `1.0.121-AgentBridge-Install.zip`。
- 本地完整交付目录：`dist/installer/workbuddy-1.0.121/AgentBridge-Install`；整体 ZIP：`dist/installer/workbuddy-1.0.121/1.0.121-AgentBridge-Install.zip`。
- 整体 ZIP SHA-256：`ef227ff50176b4429fc64edddbcd14545cd6d33032a56f25a353e489ec8d7e2b`。
- 配套载荷 SHA-256：`2a04398d52ef07454ac70297352c21337a9becc21552576323713ba23438abef`。
- 后台包隔离安装验证的 npm 完整性：`sha512-4QbYYUk4sRD/wPPC511PHVAJ5xiB0gDWi1GGa6z5ah+hA30IKzpk1bkMCpkEaiFTIYJWexDRnzo9Vfk14pj96A==`。AUN、ABWeb 和 Manager 入口均在隔离目录成功加载；载荷内后台与两份安装器编译物均记录固定源码提交。

## 验证

- 构建快照执行 `npm run build:packages` 成功。离线包 `npm pack --dry-run --json` 与实际 `npm pack` 的文件清单、大小和完整性相同；实际 tarball 使用隔离 `npm install --omit=dev --ignore-scripts --offline` 安装，然后加载基础插件入口。
- 运行安装器、AUN 创建归属、卸载资源相关专项测试：121 项中 110 项通过、0 失败、11 项因运行环境平台条件跳过。
- 载荷压缩包通过 `7z t`；`script-files.json` 中 5,419 个文件逐一重新计算 SHA-256 均与清单一致。安装器 JS 与当前快照的编译文件逐一相同。
- 在 `.193` 使用内置 Node.js `v22.16.0` 执行新版 `--preview`，退出码 `0`，完成载荷解压、逐文件校验和内嵌 `self-test`。另在该机运行 `installer-workbuddy-windows.test.js`，1 项通过，覆盖中文路径、预检、受控安装、部分失败回传及停止失败保护；卸载 GUI 的 `--self-test` 退出码 `0`。
- Windows 检查将用户目录、程序目录、状态目录和临时目录隔离到临时测试目录；对原安装载荷、后台入口与 AID 安装进度的核对结果均未改变。未在 `.193` 正式安装、创建身份、发送消息或绑定桌面 Agent。
- 完成后重新列举实际桌面：`AgentBridge-Install` 中仅有新版本的六个文件，另有整体 ZIP。旧目录内 `1.0.120` 文件已清理；桌面现有 `1.0.119-Bridge安装维护.msi` 和其它文件保留，本轮没有重新构建 MSI。

正式执行示例：

```powershell
node ".\agent-bridge-install.mjs" --preview
node ".\agent-bridge-install.mjs" --owner <Owner-AID>
```

旧版离线脚本入口仍要求显式提供 Owner AID；首次安装会创建管理员 AID，Owner 请求需由 Owner 端批准。绑定桌面 Agent 后会发加密测试消息，并要求 Agent 在原请求中回复正确随机码。双击 `AgentBridge-Uninstall.exe` 可打开卸载界面，默认保留用户数据。
