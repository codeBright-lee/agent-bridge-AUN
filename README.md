# AUN LLM bridges

两个入口把 AUN/fastaun 消息转发到本机的千问办公或 CodeBuddy：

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

## TypeScript DSH bridge

The `feature/dsh-ts-bridge` branch contains the first TypeScript bridge implementation.

```powershell
npm install
npm test
npm run self-test -- hi
```

Agents are registered through `AgentRegistry`; DSH is the initial `dsh` agent. A future Qwen Office adapter can implement `Agent` and register its own name without changing the bridge router. Set `DSH_INSTALL_DIR` when DeepSeek Harness is installed outside the default Windows locations.

## 千问办公 TypeScript bridge

千问办公 TypeScript bridge 位于 `src-ts/llprobe-qwen-bridge.ts`，使用 CDP `9226`。
构建后可直接测试或启动 EvolCore 使用的 OpenAI 兼容接口：

```powershell
npm run build
npm run qwen -- --direct "hi"
npm run serve:qwen
```

HTTP 接口默认是 `http://127.0.0.1:17893/v1`，后端实际连接千问办公 `9226`；
可用 `QWEN_HTTP_PORT`、`QWEN_CDP_PORT` 覆盖端口。
