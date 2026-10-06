# 06 · WorkBuddy 适配器设计

> 上层：[架构设计](./架构设计.md) · [03-适配器接口规范](./03-适配器接口规范.md)
> 模块：`src/adapters/workbuddy/`
> 前置条件：WorkBuddy 以 `--remote-debugging-port=<port>` 启动

---

## 1. 接入原理

### 1.1 WorkBuddy 是 Electron 应用，走 CDP

WorkBuddy 是基于 Electron 的桌面应用。**所有 Electron 应用都支持通过启动参数开启 CDP 调试端口**：

```
<可执行文件> --remote-debugging-port=<端口号>
```

这是 Electron/Chromium 的标准特性，不是某个应用特有的。豆包用 `9226`，千问用 `9228`，WorkBuddy 用什么端口取决于你启动时传的参数。

WorkBuddy 的 CDP 接入机制与豆包完全一样：通过 CDP WebSocket 连接到渲染进程，注入 JS 执行业务操作。

> **这是之前文档的错误**：之前把 WorkBuddy 写成"子进程 CLI"是错的。WorkBuddy 走 CDP，CodeBuddy 才走 CLI。

### 1.2 WorkBuddy 的内部架构（参考）

```
WorkBuddy.exe（主进程，Electron）
    │
    ├── renderer（渲染进程）  ← CDP 注入的目标
    ├── daemon-app-server-entry.js --stdio  ← ACP over stdio（未来方向）
    ├── sidecar-entry.js --control-pipe-uuid  ← 命名管道 IPC
    └── edge-sync-server
```

v1 通过 CDP 注入渲染进程，与豆包/千问机制相同。

### 1.3 与豆包适配器的差异

WorkBuddy 和豆包都是 CDP 注入，但内部协议不同。需要在实际接入时通过以下方式探清 WorkBuddy 的业务接口：

1. 用 CDP Network 域抓取页面发出的请求
2. 或检查页面暴露的全局对象（`window.__xxx`）
3. 或参考 WorkBuddy 的 tRPC / IPC 接口（若与千问类似）

> ⚠️ **WorkBuddy 的具体注入协议需要实际探索后补充**。本文档记录架构框架，协议细节在开发阶段通过抓包/调试确认后回填。

---

## 2. CDP 启动方式

### 2.1 启动脚本示例

参考豆包的 `豆包.bat`，WorkBuddy 同理：

```bat
@echo off
taskkill /IM WorkBuddy.exe /F >nul 2>&1
timeout /t 3 /nobreak >nul
"C:\Users\agentcp\AppData\Local\Programs\WorkBuddy\WorkBuddy.exe" --remote-debugging-port=9229
```

端口号（此处示例 `9229`）由用户自己定，只要不与其他应用冲突即可。

### 2.2 验证 CDP 是否生效

```bash
curl http://127.0.0.1:9229/json/version
```

应返回类似：

```json
{
  "Browser": "Chrome/138.0.7204.251",
  "User-Agent": "... WorkBuddy/... Electron/37.10.3 ...",
  ...
}
```

---

## 3. 配置结构

```ts
export interface WorkBuddyConfig {
  /** CDP 调试端口（用户启动时 --remote-debugging-port 的值） */
  cdpPort: number;

  /**
   * target 匹配策略：从全部 CDP target 中选出正确的渲染页面。
   * 留空则用默认策略（type=page 且 URL 含 WorkBuddy 特征）。
   */
  targetUrlPattern?: string;

  /** 回复等待超时（ms） */
  replyTimeoutMs?: number;
}
```

### 3.1 默认值

```ts
export const WORKBUDDY_DEFAULTS = {
  cdpPort: 9229,        // 示例端口，实际由用户配置
  replyTimeoutMs: 240_000,
};
```

---

## 4. AdapterSession

每个 Agent（AID 身份）持有一个 `AdapterSession`，保存该身份在 WorkBuddy 内的工作上下文：

```ts
export interface WorkBuddySession {
  /** WorkBuddy 内部的会话 ID（具体格式待探索确认） */
  sessionId: string;
  /** 游标（具体结构待探索） */
  cursor?: Record<string, unknown>;
  boundAt: Date;
}
```

同一个 `WorkBuddyAdapter` 实例持有唯一一条 CDP 连接，多个 `AdapterSession` 共享这条连接，通过不同的 `sessionId` 区分。

---

## 5. WorkBuddyAdapter 实现框架

```ts
export class WorkBuddyAdapter extends BaseAdapter {
  readonly kind = 'workbuddy' as const;
  readonly capabilities = WORKBUDDY_CAPABILITIES;

  private transport: CdpTransport;
  private config: WorkBuddyConfig;
  // 管理多个 AdapterSession（key = agentId）
  private sessions = new Map<string, WorkBuddySession>();

  constructor(config: WorkBuddyConfig, ctx: AdapterContext) {
    super(ctx);
    this.config = { ...WORKBUDDY_DEFAULTS, ...config };
    this.transport = new CdpTransport({
      port: this.config.cdpPort,
      matchTarget: matchWorkBuddyWindow,
      reconnectDelayMs: 3000,
    }, {
      logger: ctx.logger,
      onDisconnected: (reason) => {
        this.connected = false;
        this.setHealth({ status: 'degraded', connected: false, detail: reason });
        this.emit('disconnected', reason);
      },
      onReconnected: () => {
        this.connected = true;
        this.setHealth({ status: 'healthy', connected: true });
        this.emit('recovered');
      },
    });
  }

  async validateConfig(config: unknown): Promise<void> {
    const c = config as Partial<WorkBuddyConfig>;
    if (c.cdpPort !== undefined) {
      if (!Number.isInteger(c.cdpPort) || c.cdpPort < 1024 || c.cdpPort > 65535) {
        throw new AdapterError('CONFIG_INVALID',
          `CDP 端口必须是 1024-65535 之间的整数，当前 ${c.cdpPort}`, this.kind, false);
      }
    }
  }

  async connect(): Promise<void> {
    const portOpen = await checkPortOpen('127.0.0.1', this.config.cdpPort);
    if (!portOpen) {
      throw new AdapterError('CLIENT_NOT_RUNNING',
        `WorkBuddy 调试端口 ${this.config.cdpPort} 未监听。\n`
        + `请以调试模式启动 WorkBuddy：\n`
        + `  WorkBuddy.exe --remote-debugging-port=${this.config.cdpPort}\n`
        + `（所有 Electron 应用均支持此参数）`,
        this.kind, false);
    }

    await this.transport.open();

    this.connected = true;
    this.setHealth({ status: 'healthy', connected: true, lastSuccessAt: new Date() });
    this.emit('connected');
    this.logger.info(`[WorkBuddy] 已连接 CDP ${this.config.cdpPort}`);
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    await this.transport.close();
    this.setHealth({ status: 'unreachable', connected: false });
    this.emit('disconnected', '主动断开');
  }

  async send(input: AdapterInput, opts?: SendOptions): Promise<AdapterReply> {
    if (!this.connected) {
      throw new AdapterError('NOT_CONNECTED', 'WorkBuddy 适配器未连接', this.kind, true);
    }
    // TODO: 根据探索到的 WorkBuddy 协议实现注入逻辑
    // 占位实现，与豆包/千问类似：evaluate/evaluateDetached
    throw new AdapterError('SEND_FAILED',
      'WorkBuddy 注入协议尚待探索，请先通过 CDP 抓包确认接口', this.kind, false);
  }

  async listSessions(): Promise<SessionInfo[]> {
    // TODO: 探索 WorkBuddy 的会话列表接口
    throw new AdapterError('CAPABILITY_UNSUPPORTED',
      'WorkBuddy 会话列表接口待探索', this.kind, false);
  }

  async newSession(opts?: NewSessionOptions): Promise<SessionInfo> {
    // TODO: 探索 WorkBuddy 的会话创建接口
    throw new AdapterError('CAPABILITY_UNSUPPORTED',
      'WorkBuddy 会话创建接口待探索', this.kind, false);
  }
}
```

### 5.1 target 匹配策略

```ts
function matchWorkBuddyWindow(targets: CdpTarget[]): CdpTarget | null {
  const pages = targets.filter(t => t.type === 'page');
  if (pages.length === 0) return null;

  // 优先：URL 或 title 含 WorkBuddy 特征
  const primary = pages.find(t =>
    /workbuddy/i.test(t.url + ' ' + t.title)
  );
  if (primary) return primary;

  // 次选：index.html 主页面
  const byIndex = pages.find(t => t.url.includes('index.html'));
  if (byIndex) return byIndex;

  // 兜底：只有一个 page 时用它
  if (pages.length === 1) return pages[0];

  return null;
}
```

---

## 6. 能力声明

```ts
export const WORKBUDDY_CAPABILITIES: AdapterCapabilities = {
  input: {
    text: true,
    image: false,      // 待探索
    file: false,       // 待探索
    voice: false,
    composite: false,
  },
  output: {
    text: true,
    image: false,
    file: false,
    streaming: false,  // 具体取决于 WorkBuddy 协议
    thought: false,
  },
  session: {
    canList: false,    // 待探索
    canCreate: false,  // 待探索
    canSwitch: true,   // 通过切换 sessionId 实现
    multiSession: true,  // 多个 AdapterSession 共享一条 CDP 连接
  },
};
```

---

## 7. 开发阶段：协议探索清单

**实现 `send()` 之前必须通过以下方式确认 WorkBuddy 的业务接口**：

```bash
# 1. 以调试模式启动 WorkBuddy
WorkBuddy.exe --remote-debugging-port=9229

# 2. 用浏览器打开 CDP 调试器
# 访问 http://127.0.0.1:9229 查看可用 target

# 3. 抓取请求
# 打开 Chrome DevTools → Network 标签
# 或用 CDP 的 Network.enable 域在 Gateway 侧监听

# 4. 在 WorkBuddy 里发一条消息，抓取对应的请求
# 关注：URL、请求体结构、响应结构

# 5. 检查页面暴露的全局对象
# 在 Console 里执行：Object.keys(window).filter(k => k.startsWith('__'))
# 看看有没有类似豆包的注入点或类似千问的 electronTRPC
```

探索结果回填到本文档 §8 后，再实现 `send()` 正式逻辑。

---

## 8. 协议探索结果（待填）

> **此节在开发阶段通过实测补充**

| 项 | 结果 |
|---|---|
| 调试端口示例值 | 待测 |
| 页面 target URL 特征 | 待测 |
| 发送消息的接口 | 待测（HTTP / tRPC / 其他） |
| 会话 ID 的字段名 | 待测 |
| 回复的获取方式 | 待测（SSE / 轮询 / 推送） |
| 游标相关字段 | 待测 |

---

## 9. 错误码映射

| 现象 | 错误码 | retryable | 说明 |
|---|---|---|---|
| 端口未监听 | `CLIENT_NOT_RUNNING` | ❌ | 提示用调试参数启动 WorkBuddy |
| 找不到 target | `CDP_TARGET_NOT_FOUND` | ✅ | 附带全部 target 列表 |
| CDP WS 断开 | `NOT_CONNECTED` | ✅ | 自动重连 |
| 注入超时 | `SEND_TIMEOUT` | ❌ | 不重试（防重复注入） |
| signal 中断 | `SEND_ABORTED` | ❌ | 主动中断 |

---

## 相关文档

- [03-适配器接口规范](./03-适配器接口规范.md) —— CdpTransport 定义
- [04-Doubao适配器](./04-Doubao适配器.md) —— 同为 CDP，可参考注入模式
- [05-Qwen适配器](./05-Qwen适配器.md) —— 同为 CDP，可参考 tRPC 模式
- [07-CodeBuddy适配器](./07-CodeBuddy适配器.md) —— CLI 子进程模式（与本文档不同）
- [11-部署与运维](./11-部署与运维.md) —— Electron 应用 CDP 启动方式
