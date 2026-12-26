# agent-bridge-auncore 1.0.107 发布记录

- 上一正式版本：1.0.106
- 新版本：1.0.107
- 源码分支及提交：`main`，`4c3f440814c85732a4763b271cc188bd527b7ef9`（修复补装桌面插件后的原身份补连并细化布局诊断）
- npm 完整性：`sha512-tDub6vyTH8Nl++FdvnpvQ/YajYPbhUwVr+qQRgu9Tcq8IyE25Q9JWab8qZ8OJecVZd2TiV0AgnQdE1RUEkGDFQ==`
- 冻结包 SHA-256：`796266f0056f9f5c6d95bf10019b0fdfffec934750cf0153cf003eb931f9df28`
- 发布结果：npm registry 已查得 1.0.107；registry 完整性和下载 tarball SHA-256 与已验收冻结包一致，隔离安装后核对 62 个文件并加载插件入口、校验 schema 通过。
- `.246` 真机验收：AUN 插件 1.0.107 为 ready，8 个现存客户端连接 ready，原绑定及关联时间未变化；整体健康为 degraded，因为 Hermes、CC Tunnel、Feishu Desktop 三个已绑定插件尚未就绪，明确显示在 `pendingBindings`。只对用户允许的 DSH、豆包分别进行一轮独立真实消息往返，均按随机校验串精确通过。WorkBuddy 1.1.61 只完成只读布局诊断，不在本次发布范围。
- `.193` 真机验收：旧版 AUN 1.0.106 已备份，精确回滚缓存已准备。按原有 `auto-install` 策略发现发布版本并运行 AUN 1.0.107；62 个运行文件摘要与发布包一致，后台 `ok`、AUN `ready`、4 个原关联身份均 `ready`，绑定及关联时间未变化，无活动调用。DSH、豆包分别完成一轮独立真实消息往返并精确匹配随机校验串。回滚路径具备已核验的旧包备份和缓存，本轮没有触发回滚。
- 本地门槛：专项 32 项、完整 npm test 4128 通过 / 0 失败 / 51 跳过、AUN 发布预检、发布包预检、隔离安装及 `git diff --check` 通过；Windows 目标机独立回归 17 项通过。
