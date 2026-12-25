# agent-bridge-chatgpt@1.0.21 发布记录

- 上一正式版本：1.0.19
- 新版本：1.0.21（npm dist-tag：latest）
- 构建源码：main 提交 3be2e611549a96604e575257e8466b98b4531549
- npm 完整性：sha512-tOZ7VBBYVxH6lmjwwvJ58scUS6Azd5eiEAu88N8ev7GB3a0PEBAkZ/o/pyS0z+8DpK6FaZMvE+ugG1LA1WnAWA==
- 冻结 tarball SHA-256：e3d6dd324787fc48fe505ac39c9a15f58bad094dcd25f331bcdad2b6bb283234
- 相对上一正式 tarball：新增 8 个文件，修改 8 个文件，删除 0 个文件。
- registry：正式版本和 latest 已核对，registry tarball SHA-512 与冻结文件一致；隔离目录安装、包清单、配置 schema、入口实例化和所有文件 SHA-256 均通过。
- 桌面验收：本次没有专用客户端进程验收；registry tarball 已在隔离目录安装并实例化入口。
- 自动化验证：发布预检、npm run build:packages、专项测试和完整 npm test 通过。完整测试 4114 项：4063 通过、51 跳过、0 失败；桌面定向测试 420 项：409 通过、11 跳过、0 失败。跳过项为不满足本机 Windows/真实客户端条件的测试，Windows 主机验收补足恢复和 CDP 路径。
- 详细记录：/home/lihui/.agent-bridge/diagnostics/2026-12-25-desktop-npm-release
