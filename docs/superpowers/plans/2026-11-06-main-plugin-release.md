# 主线插件发布计划

**目标：** 将 main 最新合并中尚未发布的插件改动，经 `.246` 真机验收后发布到 npm。

**方式：** 复用现有构建、发布预检、插件升级接口及真实 AUN 测试身份，不增加新的安装或升级机制。在 main 工作，保留与本次发布无关的工作区文件。

## 一、差异与版本

- [x] 下载 13 个插件的 npm latest 实际 tarball，与 main 构建后的发布文件逐项比较。
- [x] 只读检查 `.246`、`.225`、`100.98.44.120` 的安装版本，候选正式版本高于三者及 npm、main。
- [x] 确认飞书、千问办公无包内容差异，不重复发布。

| 包 | npm 上一正式版 | 候选正式版 | 对应变更及验收 |
| --- | --- | --- | --- |
| agent-bridge-abweb | 1.0.20 | 1.0.21 | Claude 模型示例文案；页面实际输出 |
| agent-bridge-aun | 1.0.46 | 1.0.48 | Owner 确认持久化、12 小时审批、接收排队、附件正文、待处理回执；真实加密收发 |
| agent-bridge-chatgpt | 1.0.13 | 1.0.16 | Ability、CDP、启动错误；当前主机缺客户端，未通过前不发布 |
| agent-bridge-claude-cli | 1.0.3 | 1.0.4 | 模型流式输出延长空闲期限；真实 CLI 与 PA 模型调用 |
| agent-bridge-codex-cli | 1.0.3 | 1.0.4 | 共享 CLI 实现；当前主机缺 CLI 配置，未通过前不发布 |
| agent-bridge-doubao | 1.0.42 | 1.0.46 | 原生选择题交互、Ability、CDP；真实提问并续答 |
| agent-bridge-dsh | 1.0.27 | 1.0.29 | 原生附件输入、文件输出及会话归属；真实附件往返 |
| agent-bridge-dsh-chrome | 1.0.0 | 1.0.4 | 共享 DSH 实现与 Chrome 就绪能力；真实浏览器会话 |
| agent-bridge-pa | 1.0.11 | 1.0.15 | 远端 Ability 发现、权限契约和 pending 状态；真实发现及提交，不代 Owner 批准 |
| agent-bridge-workbuddy | 1.1.41 | 1.1.42 | 启动失败的结构化错误及共享桌面启动实现；真实聊天 |
| agent-bridge-zcode | 1.0.13 | 1.0.17 | 原生图片/文件输入、Markdown 正文；真实图片识别与独立正文 |

版本基线和逐文件差异已保存为本轮发布证据；完成记录保存在 `docs/releases/`。

## 二、本地验证和候选构建

- [x] 同步 `packages/<插件>/package.json`、`plugin.json`、`plugins/<插件>/` 清单、源码运行时版本，以及 AUN 锁文件。
- [x] 核对已合并故障回归，执行专项 `node --test dist/tests-ts/{aun*,doubao*,dsh*,zcode*,local-cli*,personal-assistant*,workbuddy*,desktop*,abweb*}.test.js`。
- [x] 完整执行 `npm test` 和 `npm run build:packages`，检查全部结果和跳过原因。
- [x] 逐包执行 `node scripts/publish-packages.mjs --only=<包名>`、`npm pack --dry-run --json`。
- [x] 将实际 tgz 安装到隔离目录，加载入口，对照包清单、运行时清单、schema、依赖和文件摘要；拒绝混入日志、令牌和测试文件。
- [x] 执行 `git diff --check`，中文提交候选源码，再向 `.246` 部署该提交对应包。

## 三、`.246` 验收

- [x] 记录基线版本、配置摘要、后台及桌面进程；等待在途任务排空，不强行结束任务。
- [x] 通过已有包下载缓存与 `/api/plugins/<id>/update` 安装候选，核对实际运行版本和全部发布文件摘要。
- [x] 用真实 `devproj.agentid.cn` 与现有已绑定 AID 做表中闭环；逐条匹配新话题、新标记、消息来源及加密标记，忽略旧消息补投。
- [x] 记录没有通过或无法执行的项目，停止对应包的正式发布。不得将现有 failed 或待审批算作最终执行成功。
- [x] 测试后保留服务和桌面进程，确认原配置没有意外改变。

## 四、正式发布和追溯

- [x] 只对通过全部门槛的包执行 `node scripts/publish-packages.mjs --only=<包名> --publish`。
- [x] 核对 registry 版本和 integrity，与真机候选一致；另建隔离目录安装 registry 包并加载复测。
- [x] 核对 `.246` 运行文件与正式 registry 文件一致。
- [x] 在 `docs/releases/` 写入每包上一正式版、新版、构建提交、完整性、真机结果及未通过项。
- [x] 给实际构建的 main 提交创建每包附注发布标签，推送提交和标签；不移动已有标签。
