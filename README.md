# Qwen TypeScript bridge

这是 `src/llprobe-qwen-bridge.py` 的 TypeScript 版本，保留相同的 CDP target、
Runtime.evaluate、`electronTRPC` tRPC 请求和 UI 键盘提交逻辑。

```powershell
npm install
npm run build
node dist/llprobe-qwen-bridge.js --direct "hi"
node dist/llprobe-qwen-bridge.js --send "hi"
node dist/llprobe-qwen-bridge.js --probe
```

默认连接 `127.0.0.1:9226`。可通过 `QWEN_CDP_PORT`、`QWEN_SUBCHAT`、`QWEN_CHAT`
和 `QWEN_WORKSPACE` 覆盖配置。该 bridge 不加载 AID；`--direct` 直接复用千问办公
主窗口当前会话，`--send` 按 Python 版本的固定 tRPC 会话提交。
