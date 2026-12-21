# 桌面纯在线 MSI 验收与发布记录

桌面 npm：`agent-bridge-desktop-win32-x64`，1.0.154 → 1.0.155。实际构建源码为 main 的 `06ce678b2eaacfdcd77bf10013878fd5fb84f5d6`；本次产物不包含后续提交的功能。此前 `.246` 与 `.193` 正式运行版本均为 1.0.154，npm latest 也是 1.0.154。

MSI 1.0.155 只包含 `online-bootstrap.ps1` 和无控制台宿主 `WindowsHost`，大小 1,040,384 字节，不内嵌桌面、后台、Node、插件或手机共享。安装时下载官方 Node.js 22 最新运行时和 npm 最新桌面包，再进入原 Avalonia 向导。目录、快捷方式、扫描、预建 AID、勾选关联与暂不关联的交互保持原样。桌面 npm 在既有 `payload/` 外增加 `setup.zip`，供首次在线安装使用；旧更新器仍只启用 `payload/`。

## 已完成验证

- 完整 `npm test`（含 `npm run build:packages`）：3839 项，3796 通过、0 失败、43 项因平台或环境限制跳过。安装器专项 30 通过、0 失败、12 项 Windows 跳过。
- 桌面更新专项通过；157 项界面回归通过，覆盖原目录和关联选择、暂不关联、复制历史。发布预检确认包仅有 README、package.json、payload 和 setup.zip，共 241 文件，无安装脚本或 npm 依赖。
- `.246` 执行真实 PowerShell：摘要校验、深层长路径、中文空格目录、缺失配套中止与恢复、MSI rollback/commit、卸载保留均通过。
- `.246` 下载官方 Node.js v22.24.0，以本地候选 tgz 执行原在线安装逻辑，完整校验并部署 5386 文件；维护、好友、共享及初始化模块可加载，桌面 CLI 探测入口通过。
- `.246` 当前用户交互会话的候选 EXE 完成托盘启动确认并正常退出。未操作正式后台和身份数据，临时验证任务已移除。
- `.246` 独立产品 MSI 安装、修复、升级和卸载返回 0；故意失败返回 1603 并恢复原文件，卸载保留用户文件。该测试替换了联网和业务动作，用于验证 MSI 事务，不能视为完整初始化业务验收。
- 从 1.0.154 正式源码提取的原版更新器已实际读取完整候选归档，校验 237 个桌面文件、缓存和激活指针通过。

## 产物完整性

桌面 tgz：102,465,392 字节。SHA-256：`bfae3cfae62c57cf988d8646b80145887fcc866974bba3d51effde4e5fde4708`。SHA-512：`sha512-axTzSN+q+yedMux3xHDX4SBYdiF/asOdjYJNZ89kGGPGgTkMXeOmKWr3u5LV5Dk5kJ8kg3TQP3dqThmhMPkmJA==`。

正式 MSI SHA-256：`c0f353bd6d0aa15c1514b148f4e68d7e25bba1f95911b78df26b67f36c9423ab`。UpgradeCode 保持 `{28B171A4-6783-4AE7-ABCB-5A88BB740C83}`。

## 发布与交付结果

使用开发机 `.env` 中现有凭据发布；凭据未复制到远端或仓库。npm 初次返回 HTTP 202 后延迟公开，随后 registry latest 为 1.0.155。registry tarball 与候选包逐字节相同：102,465,392 字节，SHA-256 `bfae3cfae62c57cf988d8646b80145887fcc866974bba3d51effde4e5fde4708`，SHA-512 `sha512-axTzSN+q+yedMux3xHDX4SBYdiF/asOdjYJNZ89kGGPGgTkMXeOmKWr3u5LV5Dk5kJ8kg3TQP3dqThmhMPkmJA==`。

`.246` 使用未替换 `@latest` 的 MSI 在线脚本从 npm 下载并安装 1.0.155，完整维护配套可加载，桌面 CLI 探测通过。随后在隔离目录将原版托盘自动更新器从 1.0.154 自动升级至 1.0.155，正式包校验、切换指针和新托盘启动确认通过。

MSI 已复制至 `.193` 实际桌面 `C:\Users\molian\Desktop\agent-bridge-desktop-1.0.155.msi`，复制后核验 SHA-256，再删除同工程旧 1.0.154。桌面复核只剩这个 MSI；其它软件文件未删除。

本记录提交在 06ce 之后的主线。附注标签 `agent-bridge-desktop-win32-x64@1.0.155` 已创建并推送，指向实际构建源码 `06ce678b2eaacfdcd77bf10013878fd5fb84f5d6`；该源码提交已同步至远端 main。完整人工点击 MSI 初始化业务流程未执行；隔离 MSI 验证用于事务回滚与文件选择，用户交互通过原界面回归和原向导入口检查。安装需联网访问 Node 官方、npm 和 AUN 服务。

机器可读证据见 [验收证据](2026-12-21-desktop-online-msi-evidence.json)。
