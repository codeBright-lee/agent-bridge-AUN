# 个人助理默认白名单实施计划

**目标：** 安装个人助理后默认接受所有 AUN Peer，并允许调用 WorkBuddy、千问办公、豆包、DSH、ChatGPT，无需另行配置白名单。

**设计：** 使用个人助理配置 Schema 的整体 `default` 对象声明 `allowedPeers: ["*"]` 和 `allowedAgents: ["workbuddy", "qwenwork", "doubao", "dsh", "chatgpt"]`。核心统一以默认对象叠加用户保存配置，启动、AUN 授权、逐次权限检查和 ABWeb 配置接口均复用 `PluginManager.config()`。没有整体默认对象的插件不自动注入字段默认值。

**兼容：** 已保存的具体白名单或空数组优先，空数组表示拒绝；不将旧空数组自动扩大为开放权限。只有配置文件不存在时才能直接使用默认值；配置不可读、损坏或不是对象时拒绝读取，避免错误地扩大已有授权。更新需要同时使用支持默认对象的核心。模型来源、登录状态、AID 绑定及桌面启动沿用原配置。

## 步骤一：先验证配置与授权

- [x] 在 `tests-ts/plugin-manager.test.ts` 验证整体默认配置进入启动上下文，局部保存保留默认值，显式空数组继续保留，不声明整体默认值的插件不受影响。
- [x] 在 `tests-ts/platform-integration.test.ts` 使用真正的个人助理插件和隔离通道、Agent 桩，验证无配置时任意 Peer 能逐个调用五个桌面 Agent；CLI Agent 不在默认调用范围；设置 Peer 或 Agent 限制后及时生效。
- [x] 运行 `npm run build && node --test --test-name-pattern='整体默认配置|个人助理默认白名单' dist/tests-ts/plugin-manager.test.js dist/tests-ts/platform-integration.test.js`，确认因缺少默认值而失败。

## 步骤二：最小实现

- [x] `src-ts/plugin-manager.ts`：`config()` 合并 Schema 整体默认值和已保存配置；启动使用相同入口。
- [x] `plugins/personal-assistant/config.schema.json` 与 `packages/personal-assistant/config.schema.json`：同步整体默认对象、字段默认值及中文说明。
- [x] 同步个人助理和核心版本及最低核心要求，避免独立插件在旧核心上误以为默认授权已生效。

## 步骤三：文档、构建和提交

- [x] 更新 `packages/personal-assistant/README.md` 的默认值、限制方法及升级说明。
- [x] 运行 `npm run build:packages`，再运行个人助理、CLI、配置管理、平台集成、ABWeb 模型配置、打包及发布规则相关测试。
- [x] 运行 `git diff --check`，只提交本次文件，提交说明使用中文。

## 验证结果

- 新增默认配置及 AUN 集成测试先失败，最小实现后全部通过；损坏配置检查也先失败再通过。
- 构建及独立包生成成功；相关测试 152 项全部通过，无跳过。
- 核心版本 `1.0.74`，个人助理版本 `1.0.3`，最低核心要求 `>=1.0.74`。
- 验证采用本机隔离通道和 Agent 桩，不启动远程桌面程序。

本次不更换模型来源、不重启桌面进程，不执行 npm 发布或远程部署。
