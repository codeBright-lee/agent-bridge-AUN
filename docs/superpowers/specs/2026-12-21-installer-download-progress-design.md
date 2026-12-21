# MSI 初始化前下载进度显示

## 目标与范围

MSI 在启动原 Avalonia 安装向导前联网下载 Node.js 和桌面首次安装包。当前只有阶段文字，下载完成后才集中显示 npm 输出。本设计在现有下载窗口和维护日志中提供可读的实时进度，不改变安装目录、快捷方式、Agent 扫描、AID 准备、关联选择或初始化步骤。

## 方案

复用 `installer/online-bootstrap.ps1` 已有的 Windows Forms RichTextBox 和下载函数。Node.js 的官方 SHA256 清单、Node.js Windows ZIP，以及 npm registry `latest` 元数据和桌面 tarball 均显示当前文件名、总字节数（服务器提供时）、已下载字节数和瞬时速率；未知总长明确显示“总大小未知”。进度约每秒刷新一次，保留阶段完成和校验结果记录，避免每个网络块都追加到日志。

桌面包流程先从固定的 `https://registry.npmjs.org/agent-bridge-desktop-win32-x64/latest` 读取元数据，校验包名、版本、HTTPS 来源和 tarball 地址，再下载归档。下载完成后以元数据中的 SHA-512 SRI 校验归档，通过后让随 Node.js 提供的 npm 从本地 tarball 安装，禁止安装阶段再访问网络。后续现有 payload 清单和逐文件 SHA-256 校验保持不变。

实时显示采用现有进度窗口，不额外引入新 UI 或依赖。传输结束、超时或失败仍按现有错误处理；未通过 SRI 时不安装或切换文件，保留原 MSI 事务回滚保护。非交互安装仍写维护日志，不创建窗口。

用户截图补充要求：MSI 的 `ProgressDlg` 也必须显示下载信息。原 EXE 自定义操作不能调用当前安装会话的消息接口，改为独立的原生 DLL 自定义操作，隐藏启动相同 PowerShell 下载器，将 UTF-8 状态行通过 `INSTALLMESSAGE_ACTIONDATA` 转发到进度条下的文本控件。下载器使用 `-MsiProgress` 时不再创建另一个下载窗口；安装事务、来源校验和后续向导不变。DLL 静态链接，只用于 MSI，不加入桌面运行配套；异常和取消时通过 Windows Job 清理本次子进程。

进度条使用当前文件实际已下载字节与总字节的比例，下载器输出单独的比例状态，DLL 通过 `INSTALLMESSAGE_PROGRESS` 驱动原绿色进度条；文字同步显示百分比。切换文件重置比例，未知总大小不虚构百分比，内部比例状态不显示到用户文案或维护日志中。

## 验证

为 PowerShell 下载进度格式和 tarball SRI 校验增加最小回归验证，先观察测试在实现前按预期失败，再实现。运行 Windows 下载器专项测试、完整 `npm test`、`git diff --check`。在 `.246` 使用隔离安装目录通过真实在线脚本验证 Node 与 npm 归档下载、实时状态日志、SRI 和桌面入口；不替换其正式安装。

## 不在范围内

不改 MSI 页面顺序、交互向导、程序路径选择、AID/Agent 行为、初始化逻辑、桌面 npm 发布版本或原有维护目录。
