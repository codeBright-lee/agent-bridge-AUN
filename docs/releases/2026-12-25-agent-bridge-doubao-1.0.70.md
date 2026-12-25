# agent-bridge-doubao@1.0.70 发布记录

- 上一正式版本：1.0.67
- 新版本：1.0.70（npm dist-tag：latest）
- 构建源码：main 提交 3be2e611549a96604e575257e8466b98b4531549
- npm 完整性：sha512-4DRLXy29En/ao5rlgSJcbYVxiqLw/UNiLuI0McCpuGee6WGDuEouiUy5bzJ+Rp0qXAYwzUAwOoZRF+mT32pHTA==
- 冻结 tarball SHA-256：048805c10ab111ecdd0c6e6f1a493739d49e82800a40b7dea9abf39d964e0ea7
- 相对上一正式 tarball：新增 6 个文件，修改 7 个文件，删除 0 个文件。
- registry：正式版本和 latest 已核对，registry tarball SHA-512 与冻结文件一致；隔离目录安装、包清单、配置 schema、入口实例化和所有文件 SHA-256 均通过。
- 桌面验收：.141 从 Session 0 在原交互桌面恢复豆包至 Session 1，CDP 与原页面通过，验收后恢复原端口并确认在线插件 ready；.246 已通过正式插件更新入口升级到此版本，262 个包内文件摘要全部匹配且 CDP ready。发布后单独向豆包发起的一次 AUN 任务返回未确认/拒绝状态，未重发；同一 .246 的新 DSH 包已完成发布后的真实 AUN 往返。
- 自动化验证：发布预检、npm run build:packages、专项测试和完整 npm test 通过。完整测试 4114 项：4063 通过、51 跳过、0 失败；桌面定向测试 420 项：409 通过、11 跳过、0 失败。跳过项为不满足本机 Windows/真实客户端条件的测试，Windows 主机验收补足恢复和 CDP 路径。
- 详细记录：/home/lihui/.agent-bridge/diagnostics/2026-12-25-desktop-npm-release
