# DSH 原生选择回传验收

修复源码：main 提交 `72114a54e5388bfa7c5df2ed8f4a5690350dc6f3`。候选包与运行路径、完整性记录见同目录 `2026-11-14-dsh-question-update.json`；真实加密回包见 `2026-11-14-dsh-question-peer-246.json`。

根因：DSH 已进入 `ask_user_question` 原生待答状态，插件只读取普通正文和思考，漏掉选择面板，约 240 秒后触发插件内的无进展超时。AUN 投递与 CDP 连接当时可用。

改动：读取当前会话的原生 PendingQuestion，立即返回题目、选项和答复说明，同时暂停 DSH 用户倒计时。下一条同会话答案经原生 answer 接口继续原任务，不插入普通聊天消息。失效、身份变化、多面板和错误选项都明确反馈。正文、思考、工具内容及状态变化续期无进展超时；当前轮次之外的历史和计时器不续期。

本地验证：

- DSH 专项 84 项全部通过，包含单题、多题、多选、自定义答案、会话隔离、旧卡片、原任务续接及进度签名回归。
- 完整 `npm test` 共 1933 项：1925 通过、0 失败、8 项 Windows 专用测试在 Linux 跳过。
- `npm run build:packages`、两个包发布预检、pack 文件检查、隔离安装加载和 `git diff --check` 通过。两个包均包含新增编译入口 `native-question.js`。

`.246`：先将 DSH 更新到 `1.0.40-test.20261114.1` 并核对包完整性、运行版本和健康，再发送真实消息。`devproj.agentid.cn → dshfor246.agentid.cn` 收到原生问题及两个完整选项，用时 3440 毫秒；回复“继续验收（测试）”后收到 `DSH_QUESTION_OK_f4a10328`，用时 3671 毫秒。两次消息均确认 delivered，回包均加密。测试只回答本脚本创建的无副作用验收题，没有替用户处理业务选择。

本机：通过已有插件升级接口安装 DSH Chrome `1.0.8-test.20261114.1`，实际加载路径为状态目录的 npm 包，运行代码 SHA256 与已验收候选一致。原会话和题目 key 保留，原生问题状态为 `open / waiting / waterfall`，没有提交答案。原 Chrome 与 DSH Web 服务保留；没有在这道业务题上测试自动作答。

本机更新前发现 daemon 已于 21:36:40 正常停止，日志未提供停止请求来源；恢复后台后完成插件升级。SDK 在 devproj 测试连接时记录非致命的 ownership task database recovery 警告，本次题目与最终回包仍完成了真实收发。

这两个候选仅安装到指定验收环境，未发布 npm，也未修改 latest。原生适配读取页面已挂载组件的问答入口，后续 DSH 改动该入口时会明确返回 `DSH_QUESTION_UNSUPPORTED`，不会自动代选。
