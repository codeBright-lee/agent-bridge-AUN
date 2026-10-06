# Agent Bridge 动态插件平台

运行时使用 TypeScript/Node.js，实现一个可动态发现、启动、停止、重载和安装插件的 daemon。
当前插件包括千问办公 `qwenwork`、DeepSeek Harness `dsh`、豆包 `doubao`，以及插件化管理后台
`abweb`。插件之间独立失败，管理 API 和 OpenAI 兼容接口由同一个本地控制服务提供。

## 快速开始

```powershell
npm install
npm test
npm run start
```

默认监听 `http://127.0.0.1:17893`，管理 API 为 `/api/health`、`/api/plugins`，千问办公的
OpenAI 兼容 API 为 `/v1/models` 和 `/v1/chat/completions`。管理页面位于 `/abweb`。
千问办公插件使用 CDP `9226`；没有运行千问办公时，daemon 仍会启动，qwenwork 会显示为失败状态，
可以通过管理 API 重载。

环境变量：`AGENT_BRIDGE_PORT`、`AGENT_BRIDGE_HOST`、`AGENT_BRIDGE_TOKEN`、
`AGENT_BRIDGE_PLUGINS_DIR`、`AGENT_BRIDGE_STATE_DIR`。默认插件目录是仓库的 `plugins/`，状态目录
是 Windows 的 `%APPDATA%\agent-bridge\state`。

## 插件目录和开发

每个插件至少包含 `plugin.json`、`config.schema.json` 和编译后的 `dist/index.js`。开发 checkout
也支持直接把 manifest 放在 `plugins/<id>/plugin.json`；开发构建输出在 `dist/src-ts/plugins/<id>/index.js`
时，运行时会自动回退加载该文件。插件实现 `activate`、`deactivate`、`health`、`handle` 生命周期，
可以通过 `context.http.register` 注册原生 HTTP 路由。`abweb` 通过控制 API 操作其他插件，不直接加载
插件模块。

## 旧桥入口

仓库仍保留 Python bridge 作为兼容入口：

- `src/llprobe-qwen-bridge.py`：连接千问办公 CDP `9226`
- `src/llprobe-wb-bridge.py`：调用 CodeBuddy CLI

- `src/llprobe-qwen-bridge.py`：连接千问办公 CDP `9226`，默认身份 `qwenbg.agentid.cn`
- `src/llprobe-wb-bridge.py`：调用 CodeBuddy CLI

## 准备环境

在 Windows PowerShell 中执行：

```powershell
.\setup.ps1
```

脚本会创建 `.venv` 并安装 `fastaun` 与 `aiohttp`。CodeBuddy 桥还需要已登录的
`@tencent-ai/codebuddy-code` 和 PATH 中的 Node.js。若 CodeBuddy 不在默认 npm
目录，可设置：

```powershell
$env:CODEBUDDY_NPM_DIR = 'C:\path\to\node_modules\@tencent-ai\codebuddy-code'
```

千问工作区默认使用 `%APPDATA%\QwenWorkCN\workspace`，可用 `$env:QWEN_WORKSPACE`
覆盖；AUN 数据默认使用 `$env:EVOLCORE_HOME` 或用户目录下的 `.evolcore`。
千问 CDP 端口默认为 `9226`，也可用 `$env:QWEN_CDP_PORT` 覆盖。

## 自检与运行

```powershell
.\.venv\Scripts\python.exe src\llprobe-wb-bridge.py --test "你好"
.\.venv\Scripts\python.exe src\llprobe-qwen-bridge.py --probe
.\.venv\Scripts\python.exe src\llprobe-qwen-bridge.py --direct "hi"
.\.venv\Scripts\python.exe src\llprobe-wb-bridge.py --aid <AID>
.\.venv\Scripts\python.exe src\llprobe-qwen-bridge.py --aid <AID>
```

两个桥都只加载已有 AID；首次使用前请先在相同的 `EVOLCORE_HOME` 中注册身份。

## TypeScript 自检

```powershell
npm install
npm test
npm run self-test -- hi
```

Agents are registered through `AgentRegistry`; DSH is also available as a dynamic `dsh` plugin.
Set `DSH_INSTALL_DIR` when DeepSeek Harness is installed outside the default Windows locations.
