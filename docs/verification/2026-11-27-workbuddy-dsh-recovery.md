# .246 WorkBuddy 采集与 DSH 供应商恢复

## 故障与修改

- 10:00 巡检的 WorkBuddy 原请求已在桌面完成，正文为本次验收码及 42；Bridge 在 10:01:05 返回 `WORKBUDDY_CONVERSATION_CHANGED`。该错误同时涵盖实际切换和新任务身份未确认，现存日志不能区分当时的具体 DOM 状态。
- 原实现只观察新任务 ID 27 秒，且直接读取 DOM 保存的 React Fiber；新任务创建、侧栏和输入组件异步更新时可能超出观察窗口，旧 Fiber 也可能保留首页属性。本次改为从 React 当前树校验输入组件，新任务 ID 最长观察 120 秒，并单独报告身份未确认。只延长观察，提交仍只有一次。
- 原请求失败后已知逻辑会话没有桌面绑定，旧实现会永久要求 `/new`，影响后续每日巡检。按 Owner 要求，后续新消息遇到缺失绑定会创建新任务并提示上下文变化；不自动重放旧消息，正在生成或等待确认的任务不抢占。
- 已有可恢复的明确绑定仍继续原任务；禁止采集其他任务正文的校验保留。

## DSH 配置与验证

- 检查时持久默认配置已经是 `evol / deepseek-v4.1-flash`，Evol 的模型目录和第三方密钥配置存在；没有改动密钥。
- 官方账号余额为 -¥0.12。通过桌面原生“退出登录”及确认操作退出该账号，账号菜单变为“登录”；不删除 DSH 内置登录入口。
- 退出官方账号后创建新会话 `session-fcfece62-ab97-4de9-90b7-14d25c4af628`，实际返回 `DSH-EVOL-20261127 42`。持久默认配置及页面模型仍为 Evol 的 `deepseek-v4.1-flash`。
- 本次新会话验收不改变当天 10:00 原请求的额度失败历史。

## 本地验证

- WorkBuddy 专项：173 项通过；包含旧 Fiber、新任务 ID 延迟、缺失绑定重新新建、忙碌保护、会话隔离、附件及 CDP 恢复。
- 完整 `npm test`：2636 项，2609 通过，27 跳过，0 失败；该命令包含 `npm run build:packages`。
- `git diff --check` 通过。
- 候选 `agent-bridge-workbuddy@1.1.50-inspection.20261127` 高于 registry、主线及 .246 的 1.1.49。打包预检仅含 18 个预期文件；隔离安装后，包清单、插件清单、运行时版本一致且入口加载成功。
- 候选完整性：`sha512-VLRwmi39y4fgLlWBcrvPXcFqYY20+CeqX2ibUjPTaF/dffVNM8U8c3TWNUcn+NpEToqK+7k8Agumq/lBLCnCwg==`。

## 部署

代码提交后，通过 .246 本地候选缓存及正式 `/api/plugins/workbuddy/update` 接口安装，再验收新建、续聊和缺失绑定恢复。未发布 npm，部署结果在实测后补充。
