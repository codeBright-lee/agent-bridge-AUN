# Windows 桌面 1.0.171 精简版发布与自动升级验收

1.0.171 从 npm `stable` 获取桌面更新。包内不带 .NET Runtime，MSI 首次安装单独检测或下载 .NET 10，原安装上的桌面升级复用安装根目录已准备的独立运行时。

## 发布追溯

- 包：`agent-bridge-desktop-win32-x64`；上一正式版本 `1.0.170`；新版本 `1.0.171`。
- 构建源码：`main` 提交 `8eea19ee4f10017e2c0a6fdf5e6a58cf6af77add`；本记录提交后创建并推送附注标签 `agent-bridge-desktop-win32-x64@1.0.171`。
- npm 归档：64,341,654 字节、80,316,448 字节解包大小、54 个文件；SHA-1 `b8a3b7e0e011f2fa512b3eb5c7fe8489c68e2287`。
- SHA-512 完整性：`sha512-1ZnQQtZAZ2VADx6+Q0VLAnmXKb/aOKZEWqyWHrfY3c3inZ0qcHNPChfo+zv+0uC80AKt48Iw8/FTu3tBw3joXA==`。
- registry 的版本、`gitHead`、源码提交和完整性与候选一致；`stable` 指向 1.0.171，`latest` 保留 1.0.170。registry 下载的 tarball 在隔离目录安装成功，50 个桌面载荷文件的 SHA-256 均与清单一致。

## 本地与安装包验证

- 完整 `npm test`：4,008 通过、0 失败、46 跳过；桌面更新专项 25 通过、0 失败、3 跳过。
- `npm run build:packages`、`npm pack --dry-run`、包元数据、50 文件载荷清单和 `setup.zip` 检查通过；精简包未包含 .NET Runtime。
- `.246` 的更新检查器从 registry `stable` 得到 1.0.171，已安装包提交和所有载荷哈希匹配；更新切换后安装根 `dotnet-runtime` 仍可用，后台 PID 11088 未变。
- 1.0.171 MSI 含 `desktop/../dotnet-runtime` 启动布局。在 Windows 直启等价目录中，即使 `DOTNET_ROOT` 指向无效位置，AppHost 仍从安装根相对路径加载 .NET 10.0.16。
- 1.0.171 MSI 已复制至 `.141` 用户桌面：`C:\Users\M2LIH\Desktop\agent-bridge-desktop-1.0.171.msi`，SHA-256 `846cadbb2d06b9274ba2051afca30153b50849a65bf30de7bb31d21874b551e2`。桌面上只保留这一份本工程 MSI；未代用户安装。

## `.193` 原安装自动升级

`.193` 原桌面从 1.0.165 经 1.0.170 过渡到 1.0.171。发布后重新启动的是桌面检查进程，升级仍由 1.0.170 内置更新器从 `stable` 自动下载、校验并切换；没有替换 MSI，也没有手动复制运行中的桌面文件。npm tarball 地址短暂返回缓存的 404 后，下一次自动重试成功。

2026-12-24 20:41:01（北京时间）更新日志记录桌面已升级至 1.0.171。`current.json` 指向 1.0.171，实际进程路径是版本目录下的 `agent-bridge-desktop.exe`；50 个文件哈希全部通过，manifest 源码提交与 registry 一致。安装根 `.NET 10` 运行时仍存在。后台 PID 13616 保持不变，`/api/health` 返回 `ok`，6 个插件。测试创建的临时计划任务和脚本已清理。

## 发布结果

npm 发布、registry 复核、隔离安装、`.246` 包与更新通道验收、`.193` 自动升级闭环和 `.141` MSI 交付均完成。`.141` MSI 只交付，未执行安装。
