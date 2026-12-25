# agent-bridge-dsh-chrome@1.0.13 发布记录

- 上一正式版本：1.0.10
- 新版本：1.0.13（npm dist-tag：latest）
- 构建源码：main 提交 3be2e611549a96604e575257e8466b98b4531549
- npm 完整性：sha512-+yDOBceHKWdKKqLLAUHEcqebBJr6OCYmR5UviCrMVsiaeTOgGsCIEd3FWLfnuyOrJrhwqCnUpI3YwsVURk4dXg==
- 冻结 tarball SHA-256：353f68b65d5d52b1cd3bc7fe63bc92dd8fc641b77aae75f86908fa1e041d7114
- 相对上一正式 tarball：新增 8 个文件，修改 11 个文件，删除 0 个文件。
- registry：正式版本和 latest 已核对，registry tarball SHA-512 与冻结文件一致；隔离目录安装、包清单、配置 schema、入口实例化和所有文件 SHA-256 均通过。
- 桌面验收：本次没有专用客户端进程验收；registry tarball 已在隔离目录安装并实例化入口。
- 自动化验证：发布预检、npm run build:packages、专项测试和完整 npm test 通过。完整测试 4114 项：4063 通过、51 跳过、0 失败；桌面定向测试 420 项：409 通过、11 跳过、0 失败。跳过项为不满足本机 Windows/真实客户端条件的测试，Windows 主机验收补足恢复和 CDP 路径。
- 详细记录：/home/lihui/.agent-bridge/diagnostics/2026-12-25-desktop-npm-release
