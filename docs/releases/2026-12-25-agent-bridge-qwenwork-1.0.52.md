# agent-bridge-qwenwork@1.0.52 发布记录

- 上一正式版本：1.0.51
- 新版本：1.0.52（npm dist-tag：latest）
- 构建源码：main 提交 3be2e611549a96604e575257e8466b98b4531549
- npm 完整性：sha512-nyKvbsJ62/zh72x27+CDc7g9ZlX8lU6vz37LI3rXEjkrZ4PseoIhXsBHu5bw2CspHHmd0AKUMpsMQM+I0lWlLg==
- 冻结 tarball SHA-256：6aceab3552f07df5c370721979854978f08585b7215244bf5b57838a41a4d702
- 相对上一正式 tarball：新增 6 个文件，修改 10 个文件，删除 0 个文件。
- registry：正式版本和 latest 已核对，registry tarball SHA-512 与冻结文件一致；隔离目录安装、包清单、配置 schema、入口实例化和所有文件 SHA-256 均通过。
- 桌面验收：.246 使用冻结包代码连接运行中的对应客户端，CDP 连接成功；.225/.193 的已安装版本按包内文件摘要核对。
- 自动化验证：发布预检、npm run build:packages、专项测试和完整 npm test 通过。完整测试 4114 项：4063 通过、51 跳过、0 失败；桌面定向测试 420 项：409 通过、11 跳过、0 失败。跳过项为不满足本机 Windows/真实客户端条件的测试，Windows 主机验收补足恢复和 CDP 路径。
- 详细记录：/home/lihui/.agent-bridge/diagnostics/2026-12-25-desktop-npm-release
