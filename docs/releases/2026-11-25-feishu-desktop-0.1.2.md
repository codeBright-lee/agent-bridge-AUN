# 飞书桌面插件 0.1.2 发布准备（尚未发布）

本次目标为首次向 npmjs 发布 `agent-bridge-feishu-desktop@0.1.2`。截至本轮核验，registry 查询仍返回 404，尚未执行正式发布，也未创建正式发布标签。

- 上一正式 npm 版本：无；`.246` 升级前的测试版本为 `0.1.1`。
- 候选源码：`main` 上的 `42c71e0971ad1cba5f11c7763c47c799ad99a2de`。
- 本轮核验时主线：`100502d`；与候选提交相比，插件、共享源码、构建脚本和测试没有变化。
- 本次内容：Windows UIA 飞书桌面适配、回复增量与完成判定、前台焦点保护，以及草稿或任务执行期间的降级健康状态。

## 发布物与本地验证

- tarball：`agent-bridge-feishu-desktop-0.1.2.tgz`，11 个文件。
- SHA-256：`2c5ae9517fe109d2e1350283b78179ecef0393894153446b9df955c5b13d0188`。
- npm shasum：`ea4526c8a8bbcbb15eae6ed5d1464762fd0a18b4`。
- npm integrity：`sha512-xpe9KoUoJ2kIa0NtboSLAVwpQiCbrWrCgDoNE0zjsFc//THpL8P0zMWyI+92DFlnXUwvWyfSb3GFNsBvYYQkDw==`。
- 本轮重新完成单包发布预检，构建、打包文件检查、清单与运行时版本检查通过。
- 本轮重新运行飞书、平台和发布预检专项：20 项通过，0 失败、0 跳过。
- 前轮完整 `npm test`：2513 项，2488 通过、25 项因 Windows 平台条件跳过、0 失败；日志为 `/tmp/mab-feishu-full-test.log`。
- 候选包已在隔离目录实际安装，本轮再次成功加载入口及配置 schema，版本为 `0.1.2`。

## `.246` 真机状态与阻断项

候选包已通过后台插件升级接口部署。此次只读核验确认远程安装的全部 11 个文件均与候选 tarball 的 SHA-256 一致；插件版本为 `0.1.2`，飞书版本为 `8.6.0.35`。

本轮通过 `POST /api/agents/feishu-desktop/v1/chat/completions` 请求回传唯一标记和计算结果，返回 HTTP 500，未取得真实回复闭环。请求前后健康状态均为 `ready`、`busy=false`、`draftPresent=false`、原生会话 ID 为空。本轮错误响应正文未取得，日志查询也未返回对应记录，因此不将具体错误原因写为已确认结论。

前轮验收记录中的两次请求被“飞书桌面不在前台，停止输入以避免打断其他窗口”保护拒绝。本轮没有主动激活飞书、切换 Windows 会话或清理用户输入。

发布门槛仍未满足：须在可操作的 `.246` 飞书桌面完成真实首轮、续聊和回复增量验收，并核对最终健康状态。只有通过后才能执行 npm 发布、registry 完整性复核、registry 包隔离安装，以及在实际构建源码提交上创建并推送附注标签 `agent-bridge-feishu-desktop@0.1.2`。

当前 `.246` 保持未正式发布的 `0.1.2` 候选版本，本轮没有回滚或升级其它主机。
