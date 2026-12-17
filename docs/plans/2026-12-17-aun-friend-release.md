# AUN 好友发现及正式发布计划

目标：发布 AUN 独立插件，让已有 AID 的 DSH 能发现主动好友邀请入口，并从正式 registry 安装复测。

设计：已有本机 AID 使用动态 CLI 的 `aba aun help friends`；Bridge 完整帮助补充好友入口及身份边界；本机已有 Agent Bridge Skill 增补好友流程。已有原生好友工具继续由对应桌面插件提供。好友操作不要求先有好友，审批权限仍由真实 Owner 校验，不把本机管理 CLI 误作远程消息命令。

- [ ] 增加 Bridge 完整帮助的好友发现回归，验证默认帮助简短及任务结果保真。
- [ ] 补充本机 Skill 的查询、邀请、查状态和 Owner 审批说明，测试主机备份后更新原 Skill。
- [ ] 核对 registry、主线和 .246/.225 版本，选择独立正式版本，同步清单、运行时与锁文件；精确提交本轮改动，排除并发未提交源码。
- [ ] 从源码提交独立归档，运行好友与帮助专项、完整 npm test、build:packages、包预检、pack 清单、隔离安装和 git diff --check。
- [ ] .246 真实 Gateway 闭环及实际安装通过后发布同一 tarball；核对 registry integrity、隔离安装及 .246/.225 实际升级，验证 CLI 与 Skill 发现。
- [ ] 保存发布证据，在构建源码 main 提交创建正式附注标签，推送提交和标签。

发布仅选择 agent-bridge-auncore，不扩大发布 WorkBuddy、千问或后台。旧版本原生工具清单不能因 AUN 升级而声称自动新增；本轮使用已生效的本机 CLI。
