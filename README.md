# Qwen TypeScript bridge

这是 `src/llprobe-qwen-bridge.py` 的 TypeScript 版本，保留相同的 CDP target、
Runtime.evaluate、`electronTRPC` tRPC 请求和 UI 键盘提交逻辑。

```powershell
npm install
npm run build
node dist/llprobe-qwen-bridge.js --direct "hi"
node dist/llprobe-qwen-bridge.js --send "hi"
node dist/llprobe-qwen-bridge.js --probe
node dist/llprobe-qwen-bridge.js --serve
```

默认连接 `127.0.0.1:9226`。可通过 `QWEN_CDP_PORT`、`QWEN_SUBCHAT`、`QWEN_CHAT`
和 `QWEN_WORKSPACE` 覆盖配置。该 bridge 不加载 AID；`--direct` 直接复用千问办公
主窗口当前会话，`--send` 按 Python 版本的固定 tRPC 会话提交。

`--serve` 启动 OpenAI 兼容接口，默认监听 `http://127.0.0.1:17893/v1`，内部通过
千问办公 CDP `9226` 执行请求，支持非流式和单次结果的 SSE 流式响应。这样 EvolCore
的 qwenwork 配置可以继续使用该 URL，无需把 HTTP 请求误发到仅提供 CDP 协议的
`9226` 端口。HTTP 端口可通过
`QWEN_HTTP_PORT` 覆盖。EvolCore 源码参考路径为
`D:\work\src\acp_proj\evolcore`。
