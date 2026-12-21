# MSI 初始化前下载进度实施计划

目标：为初始化前的下载显示文件名、大小、已下载量和速度。按 writing-plans 技能整理步骤，直接在 main 实施，复用现有 PowerShell 窗口，无新增依赖或 worktree。

1. 在 `tests/windows-online-bootstrap.test.ps1` 验证已知/未知总大小、停顿速度、固定状态栏和历史记录、正常和损坏归档；运行原脚本，确认缺少新进度函数导致失败。
2. 在 `installer/online-bootstrap.ps1` 为大小格式、进度文本和归档 SHA-512 增加最小函数；用异步流读取取代原不透明的下载任务，约每秒报告实际字节差和速度，限制大小和超时，失败删除未完成文件。
3. 先解析固定 npm latest 元数据，再下载其固定 registry 归档，SRI 通过后用原 npm 离线安装。保持原文件清单、MSI 事务与原初始化入口。下载窗口顶部显示当前进度，RichTextBox 保留历史。
4. 运行 `node --test dist/tests-ts/installer-online-bootstrap.test.js dist/tests-ts/installer-assets.test.js`、完整 `npm test` 和 `git diff --check`，更新安装说明并提交。
5. 提交后在 `.246` 先运行 Windows 专项，再以隔离目录真实在线下载安装与检查 UI 进度；通过后构建独立 MSI 1.0.156，在 `.193` 桌面校验交付并清理旧 MSI。桌面 npm 版本不变，继续下载 latest。
6. 按用户截图补充 MSI 自身等待窗口：下载器实时输出 UTF-8 状态，原生 MSI DLL 使用当前安装会话转发 `ActionData`。先验证窗口订阅缺失的回归失败，再验证转发、中文、子进程失败与取消；`.246` 使用同一进度对话框和真实下载的隔离 MSI 验证后，交付 1.0.157 并清理旧版。
7. 用户补充需要按真实下载比例推进进度条：复用原绿色进度条，通过 MSI 进度消息报告当前文件比例，文本增加百分比。增加比例转发回归，先观察缺少百分比时失败；构建并验收 1.0.158 后交付 `.193`，1.0.157 只作为中间验证物、不交付。
