# npm 插件包实施计划

## 目标

将核心包发布为 `mu-agent-bridge`，默认包含千问办公和管理页面；DSH、豆包等插件分别作为公开 npm 包安装。

## 方案

daemon 保留默认内置插件，同时发现声明了 `agentBridge` 字段的 npm 包。每个插件包通过自己的
`plugin.json` 指向标准插件清单和编译入口，运行时继续复用统一的启动、停止、健康检查和重载生命周期。

## 已完成

- 从 `AGENT_BRIDGE_PLUGIN_PACKAGES`、核心包依赖和全局 npm 目录发现插件包。
- 读取插件包的 `agentBridge.plugin` 清单，并复用现有校验与去重逻辑。
- 核心包改名为 `mu-agent-bridge`，命令仍为 `agent-bridge`。
- 增加 `agent-bridge-qwenwork`、`agent-bridge-abweb`、`agent-bridge-dsh`、`agent-bridge-doubao` 包元数据。
- 增加插件清单、配置 schema、打包脚本和 npm 发布文档。
- 增加插件发现测试，并验证构建、测试和 npm 打包流程。

## 发布前检查

```powershell
npm test
npm run build:packages
npm pack --dry-run
git diff --check
```

发布前先执行 `npm login --registry=https://registry.npmjs.org`，确认 `npm whoami` 返回正确账号，
再执行 `npm publish --access public`。不要把密码、令牌或私钥写入仓库。
