# agent-bridge-workbuddy@1.1.60 发布记录

- 上一正式版本：1.1.59
- 新版本：1.1.60（npm dist-tag：latest）
- 构建源码：main 提交 3be2e611549a96604e575257e8466b98b4531549
- npm 完整性：sha512-B+oFJYHLva30T8Oac4zyLJpKUmbi1oBVIAfiPfsgnL8ttO0YD0fH6I5L/DdmR3i5YjW6Yntk7finux56cFobPg==
- 冻结 tarball SHA-256：5cc5c1db5f763dfa70a533a4cc8352399661796315c117f07e876fb06bbd18b8
- 相对上一正式 tarball：新增 6 个文件，修改 6 个文件，删除 0 个文件。
- registry：正式版本和 latest 已核对，registry tarball SHA-512 与冻结文件一致；隔离目录安装、包清单、配置 schema、入口实例化和所有文件 SHA-256 均通过。
- 桌面验收：.246 使用冻结包代码连接运行中的对应客户端，CDP 连接成功；.225/.193 的已安装版本按包内文件摘要核对。
- 自动化验证：发布预检、npm run build:packages、专项测试和完整 npm test 通过。完整测试 4114 项：4063 通过、51 跳过、0 失败；桌面定向测试 420 项：409 通过、11 跳过、0 失败。跳过项为不满足本机 Windows/真实客户端条件的测试，Windows 主机验收补足恢复和 CDP 路径。
- 详细记录：/home/lihui/.agent-bridge/diagnostics/2026-12-25-desktop-npm-release
