# mab 与 abweb Windows 管理设计

## 现状与目标

`mu-agent-bridge` 目前发布 `agent-bridge` 命令。Windows 的 `127.0.0.1:17893` 正由旧版 `llprobe-qwen-bridge.js --serve` 占用；它只提供 OpenAI 接口，访问 `/abweb/` 返回 `Not found`。现有 abweb 可以列出、启停和重载插件，但日志接口为空，安装只接受目录，且没有已有 AID 选择界面。

本次提供 `mab` 命令、可用的 abweb 管理页、npm 插件安装、近期通信记录和已有 AID 绑定，并在 Windows 上启动验证。

## 运行与访问

`mab start` 启动统一 daemon，默认监听 `127.0.0.1:26107`，页面为 `/abweb/`。旧桥可继续使用 `17893`。局域网监听由 `AGENT_BRIDGE_HOST=0.0.0.0` 显式启用，同时要求 `AGENT_BRIDGE_TOKEN`，页面提供令牌输入并在会话内保存。因为局域网 HTTP 不加密，只在可信网络使用。

## 管理功能

- 插件列表显示状态与错误，支持启动、停止、重载。
- 安装只接受规范 npm 包名 `agent-bridge-*`，使用 npm CLI 安装到 daemon 的插件目录，发现成功后可启动；卸载仅删除由管理页安装的包，不删除内置插件或任意目录。
- 最近通信记录按插件保留在内存中，默认最多 200 条，记录请求时间、方向、文本和错误；页面可查看，重启清空。完整文本只对有管理权限的访问者可见。
- 原有目录安装 API 保持兼容，但页面默认提供 npm 包安装输入。

## 已有 AID

2026-10-09 更新：`GET /api/aids` 的连接状态由独立 AUN 插件提供，核心只读扫描本地 EvolCore 身份目录。`POST /api/aids` 必须传入新 AID 和 Owner AID，并调用已启动的 AUN 插件注册，不再执行 `ec agent new`。未安装并启动插件时禁止创建；本地扫描身份与已连接身份分开显示。创建后立即刷新，页面可见时每 10 秒刷新状态。身份关联和 EvolCore 兼容路由也由 AUN 插件负责。详细规则见 [AUN 身份管理](../../aun-plugin-identities.md)。

## 验证

本地运行测试、构建、打包和 HTTP 冒烟测试。Windows 同步产物后访问 `/api/health`、`/abweb/`，确认页面返回 HTML，再检查插件列表、AID 列表与局域网监听。千问通信只在 CDP 可用时测试，并如实报告结果。
