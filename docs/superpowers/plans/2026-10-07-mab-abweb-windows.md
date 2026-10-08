# mab 与 abweb Windows 管理实施计划

**目标：** 将统一 daemon 以 `mab` 启动，并在 Windows 提供可查看通信、管理插件、绑定已有 AID 的 abweb 页面。

**架构：** 沿用 `PluginManager` 和 `ControlServer`。npm 安装使用受限包名和独立插件安装目录；AID 列表只读 EvolCore 本地身份目录；通信记录由 HTTP 适配器写入内存环形列表。

**技术：** Node.js、TypeScript、npm、Windows SSH。

## 第一步：CLI 与访问控制

- [x] 将 `package.json` 的 bin 改为 `mab`，保留 `agent-bridge` 兼容别名。
- [x] 使编译后的 CLI 可直接执行，并更新中文用法与文档。
- [x] 监听非 loopback 地址时要求访问令牌；网页能提交令牌调用管理 API。
- [x] 测试 CLI 包内容和未授权访问。

## 第二步：插件安装与状态

- [x] 为 `PluginManager` 增加受限 npm 包安装与安全卸载，不删除内置目录。
- [x] 控制 API 支持 `packageName` 安装请求，并保留现有 `source` 目录请求。
- [x] 页面提供安装、卸载、启停、重载和错误状态。
- [x] 测试非法包名、内置插件卸载保护和安装后发现。

## 第三步：通信与已有 AID

- [x] 增加最多 200 条内存通信记录，记录千问 OpenAI 请求与回复或失败。
- [x] 实现 `/api/messages` 与现有插件日志接口，页面展示最近通信。
- [x] 只读扫描 EvolCore 的已有本地 AID，不读取私钥；实现 `/api/aids`。
- [x] 页面保存每个插件的 `aid` 配置，配置 schema 接受此字段；测试列表和配置更新。
- [x] 插件改为下拉选择，AID 单独列出且仅显示 EvolCore 当前 AUN 已连接的身份。
- [x] 新 AID 创建要求 owner AID，复用 `ec agent new --non-interactive --owner`。

## 第四步：Windows 部署验证

- [x] 运行 `npm test`、`npm run build:packages`、`npm pack --dry-run`、`git diff --check`。
- [x] 通过 SSH 确认 26107 可用和 Windows Node 版本，同步代码与构建产物。
- [x] 在 Windows 启动 `mab start`，验证 `/abweb/` 是 HTML、管理 API 和已有 AID 列表可用。
- [x] 给出本机及局域网 URL，并说明千问通信与 AUN 通道的实际验证状态。
