# ZCode 桌面 CDP 插件设计

## 目标

新增 `zcode` Agent 插件，在 zcode 桌面端已开启 Chrome DevTools Protocol（CDP）时发送聊天文本并返回桌面端最终回复。插件以独立 npm 包和内置插件形式发现，默认不启动或关闭 zcode 进程。

## 现状与范围

现有 WorkBuddy 插件已经实现了 CDP WebSocket、编辑器填充、发送按钮点击、回复稳定性轮询、逻辑会话保存和错误处理。zcode 被用户确认与 WorkBuddy 同属 Agent 桌面类型，因此复用这些行为，只替换 CDP `/json` 页面目标匹配规则。

本次只支持文本聊天、健康检查和 CDP 连接配置。暂不加入 zcode 专用 CLI、附件、专家选择、每日积分、桌面自动启动、历史读取或安装器自动拉起；真实主机验收只验证一次连接、一次发送和一次回复。

## 架构与数据流

`ZcodePlugin` 是独立插件入口，内部委托现有 `WorkbuddyPlugin` 处理请求队列和会话状态，并注入 `WorkbuddyCdpClient` 的 zcode 目标匹配配置。客户端默认使用 `ZCODE_CDP_PORT` 或 `9231`，配置中的 `cdpPort` 和 daemon 注入端口优先级沿用 `resolveRuntimePort`。

请求流程为：插件连接 `http://127.0.0.1:<端口>/json`，选择 `type=page` 且标题或 URL 包含 `zcode` 的 target，建立 CDP WebSocket；在当前编辑器写入文本并校验；点击发送；轮询新产生的助手消息，直到页面标记完成或内容连续稳定；返回文本。没有匹配 target、编辑器不存在、发送按钮不可用、CDP 超时或桌面端生成失败时返回错误，不伪装成成功。

## 文件与注册

- `src-ts/plugins/workbuddy/cdp-client.ts`：增加可选 `targetName`，默认值保持 `workbuddy`。
- `src-ts/plugins/zcode/index.ts`：新增 zcode 清单、配置解析和 WorkBuddy 委托入口。
- `plugins/zcode/plugin.json`、`plugins/zcode/package.json`、`plugins/zcode/config.schema.json`：新增独立包元数据和配置 schema。
- `scripts/build-packages.mjs`、`scripts/publish-packages.mjs`：加入 `zcode`，并把 zcode 运行所需的 WorkBuddy 运行时模块复制到包内。
- `tests-ts/zcode-plugin.test.ts`：覆盖 zcode target 匹配和插件文本收发。
- `tests-ts/bundled-package.test.ts`、`tests-ts/platform-integration.test.ts`、`tests-ts/publish-packages.test.ts`：把 zcode 纳入现有包和平台清单断言。
- `README.md`：补充插件名称和 CDP 配置说明。

## 错误与兼容性

WorkBuddy 的默认 target 匹配仍为 `workbuddy`，已有配置和行为不变。zcode 使用独立插件 ID、状态目录和配置文件；未配置端口时只尝试默认 CDP 端口，不自动启动任意桌面可执行文件。zcode 页面 DOM 若与 WorkBuddy 不同，真实主机验证会暴露具体选择器差异，再针对 zcode 客户端调整，不把未经验证的猜测扩散到 WorkBuddy。

## 验证

先运行 zcode 专项测试，确认失败用例能捕获 target 匹配和文本回传；实现后运行专项测试、完整 `npm test`、`npm run build:packages`、`npm pack --dry-run` 相关预检和 `git diff --check`。由于当前 `m2lih@192.168.31.141` SSH 返回 `Permission denied`，在获得主机认证或探测结果前，真实 zcode CDP 闭环保持未验证并在交付中明确说明。
