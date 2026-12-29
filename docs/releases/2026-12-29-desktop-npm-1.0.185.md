# Windows 桌面 1.0.185 统一发布入口

Windows 桌面包 `agent-bridge-desktop-win32-x64` 发布到 `latest`。发布前 `latest` 为 `1.0.170`，`stable` 为 `1.0.184`。两个标签现在指向同一个 `1.0.185` 归档。新版桌面和在线安装器查询 `latest`，已发行客户端通过 `stable` 别名升级。

构建源码为 `main` 提交 `311bf3789cf5d8545c01eef0b0afbf425e401d33`「统一桌面正式发布与安装更新入口为 latest」。正式附注标签为 `agent-bridge-desktop-win32-x64@1.0.185`。本次涉及桌面、在线安装引导和配套维护入口。

## 验证

- 完整 `npm test` 共 4,230 项，4,178 项通过，0 项失败，52 项因平台或显式开关跳过。专项 65 项通过，1 项 Windows 测试在 .246 运行通过。C# CLI、更新切换与失败回退、桌面界面和通话记录回归通过。`npm run build:packages`、`git diff --check`、打包预览和发布预检通过。
- .246 隔离验收使用本次归档和 Windows 在线安装脚本，核对实际请求的 `latest` 路径、离线 npm 安装、包内运行时复用和托盘启动。旧版 `1.0.156` 和 `1.0.184` 分别通过原更新器的 `latest` 和 `stable` 查询路径获取测试元数据，并用真实更新器校验、暂存和切换到同一个 `1.0.185`。测试目录、桌面进程和计划任务已清理，正式后台健康。
- 包含完整 .NET 10 运行时及旧更新器所需的根目录文件。压缩归档 110,304,765 字节，共 252 个文件。隔离安装核验了 248 个桌面文件、3,116 个安装配套文件和维护入口加载。
- SHA-512 完整性为 `sha512-zf6eCD6UkUDJGNV+lB7GMXj2mtT6p7B4N07JLRyzTQjTxmJePl5lpS53SG1ZNi8KbdR0bGXI8nEg1m6apjFqRQ==`。registry 上两个标签的版本、归档和完整性一致，从 registry 下载安装后逐项复核通过。
