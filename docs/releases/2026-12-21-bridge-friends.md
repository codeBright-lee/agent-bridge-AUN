# Bridge 好友双向授权发布

主线源码：918f649317d9b3dbdb491c53384f9faa9a5adb31。两个包均已发布，npmjs latest 和 SHA-512 已核对，下载包与验收包逐字节一致，隔离安装加载通过。

- agent-bridge-aun：1.0.114 → 1.0.115，允许白名单 Bridge 的直属 Agent 使用管理能力。完整性：sha512-/84YEQZysIIrh4CD+d9uCHOmHukRMQ2ZtvqvU5OhFj9nFNiibRUA+V1dv9fgQSZ7KYVTDfYSCoIbfW/quWGhuQ==
- agent-bridge-auncore：1.0.101 → 1.0.102，核验接受回执后同步好友与管理白名单。完整性：sha512-z84kNGPys2zeOlA2JGP1ODAumHw6qAhjZJtEKBKaJVEAJjtowoyrrmsSLKczOp5aXsTn3FaHJOToeodaWm3M0g==

完整测试 3797 通过、0 失败、42 项受平台或环境限制跳过。专项 33 项通过。构建、包预检、差异检查通过。与上一正式包比较，两包各有 6 个文件变化，无新增或删除。构建时工作区有无关未提交文件，构建元数据标记 dirty。

.246 隔离后台使用固定候选包验证升级、健康失败回滚、再次升级和重启。.246 与 .193 使用测试版自动补齐对 .225 的待审批记录，两侧白名单均已回读。WorkBuddy 直连成功不代表 Manager 继承授权已真机验证。
