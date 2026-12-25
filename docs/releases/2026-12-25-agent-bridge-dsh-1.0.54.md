# agent-bridge-dsh@1.0.54 发布记录

- 上一正式版本：1.0.53
- 新版本：1.0.54（npm dist-tag：latest）
- 构建源码：main 提交 3be2e611549a96604e575257e8466b98b4531549
- npm 完整性：sha512-qRbVbMmTGrXMgK3iGEnh5aCDnxnZjpz6oPmzmCeISDOzgZu5djXBgsa2hUOYJguUWMQQZNBdxT2inh0fJqcfpw==
- 冻结 tarball SHA-256：f4ea274369cfb7dd111742e1172068dfaab24cd6e6d76bef20913f148bbfd207
- 相对上一正式 tarball：新增 6 个文件，修改 10 个文件，删除 0 个文件。
- registry：正式版本和 latest 已核对，registry tarball SHA-512 与冻结文件一致；隔离目录安装、包清单、配置 schema、入口实例化和所有文件 SHA-256 均通过。
- 桌面验收：.246 已通过正式插件更新入口升级，包内文件摘要全部匹配且 CDP ready；Session 0 恢复到原 Session 2、原生会话和占用端口恢复均通过。发布后 AUN Peer 收到 AB_RELEASE_3BE2E611_DSH_POST_OK 完整回复。
- 自动化验证：发布预检、npm run build:packages、专项测试和完整 npm test 通过。完整测试 4114 项：4063 通过、51 跳过、0 失败；桌面定向测试 420 项：409 通过、11 跳过、0 失败。跳过项为不满足本机 Windows/真实客户端条件的测试，Windows 主机验收补足恢复和 CDP 路径。
- 详细记录：/home/lihui/.agent-bridge/diagnostics/2026-12-25-desktop-npm-release
