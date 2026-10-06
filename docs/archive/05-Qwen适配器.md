# 05 · 千问办公适配器设计

> 上层：[架构设计](./架构设计.md) · [03-适配器接口规范](./03-适配器接口规范.md)
> 模块：`src/adapters/qwen/`
> 前置条件：千问办公客户端以 `--remote-debugging-port=9228` 启动

---

## 1. 接入原理

### 1.1 与豆包的关键差异

| 维度 | 豆包 | 千问办公 |
|---|---|---|
| **应用类型** | Electron（改造过 UA） | Electron 37.10.3（原生 UA） |
| **默认端口** | 9226 | **9228**（历史为 9227） |
| **通信方式** | 页面 `fetch` 打 HTTP 接口 | 页面 `electronTRPC.sendMessage` 走 IPC |
| **协议** | 私有 HTTP + SSE | **tRPC over Electron IPC** |
| **取回复** | 解析 SSE 流 | **轮询数据库** |
| **流式** | ✅ 天然 | ❌ 无 |

### 1.2 为什么千问不能直接 fetch

千问办公的业务接口**不是 HTTP**，而是通过 Electron 的 **tRPC**（`electronTRPC`）在渲染进程与主进程之间通信：

```
渲染进程（页面 JS）
    │
    │  window.electronTRPC.sendMessage({ method:'request', operation })
    ▼
Electron IPC
    │
    ▼
主进程
    │
    ▼
千问服务端
```

因此注入方式不是"打 HTTP 接口"，而是**调用页面暴露的 `electronTRPC` 对象**。

### 1.3 端口变迁（重要历史）

| 时间 | 端口 | 证据 |
|---|---|---|
| 2026-09-26（早期） | **9227** | `qwen-doubao-bridge.py:13` / `llprobe-qwen-bridge.py:50` 早期版本 |
| 2026-09-29（当前） | **9228** | `llprobe-qwen-bridge.py:50` `QWEN_CDP = 9228` |

> ⚠️ 本机实测：`9227` 现在是个**僵尸 socket**（监听 PID 已查不到进程），是千问旧端口遗留。`9228` 是当前活跃端口（`QwenWorkCN.exe`，`Chrome/138.0.7204.251 Electron/37.10.3`）。

---

## 2. 常量与配置

### 2.1 配置结构

```ts
export interface QwenConfig {
  /** CDP 调试端口 */
  cdpPort: number;

  /** 目标子会话 ID（subChatId） */
  subChatId: string;

  /** 所属会话 ID（chatId） */
  chatId: string;

  /** 工作目录（tRPC 请求参数） */
  cwd: string;

  /** 注入前缀（可选） */
  tag?: string;

  /** 等待回复超时（ms） */
  replyTimeoutMs?: number;

  /** 轮询间隔（ms） */
  pollIntervalMs?: number;

  /** 文本稳定判定轮数 */
  stableRounds?: number;
}
```

### 2.2 默认值

```ts
export const QWEN_DEFAULTS = {
  cdpPort: 9228,
  tag: '',
  replyTimeoutMs: 240_000,
  pollIntervalMs: 2000,
  stableRounds: 3,
  cwd: 'C:\\Users\\agentcp\\AppData\\Roaming\\QwenWorkCN\\workspace',
};
```

### 2.3 已知的测试会话 ID

```ts
/** 独立测试会话（原脚本使用，不污染生产会话） */
export const QWEN_TEST_SESSION = {
  subChatId: 'muj55ep9426gudjw',
  chatId: 'muj55ep9u6wbv0eo',
};
```

> ⚠️ **会话 ID 应通过控制台的会话列表选取，不要硬编码**。这里的常量只作为默认值和测试用。

---

## 3. tRPC 调用机制

### 3.1 页面侧初始化

连接建立后，先在页面注册响应收集器：

```ts
export const QWEN_INIT_JS = `
(function(){
  if (!window.__ext_resps) {
    window.__ext_resps = [];
    window.electronTRPC.onMessage((msg) => {
      window.__ext_resps.push(msg);
    });
  }
  return 'ok';
})()
`;
```

**关键点**：
- `window.__ext_resps` 是**响应缓冲区**，所有 tRPC 响应都进这个数组
- 用 `onMessage` 注册回调，**只注册一次**（用 `if (!window.__ext_resps)` 幂等保护）

### 3.2 发起请求

```ts
export function buildTrpcRequestJs(opId: string, operation: {
  id: string;
  type: string;
  path: string;
  input: unknown;
}): string {
  return `
(() => {
  window.electronTRPC.sendMessage({
    method: 'request',
    operation: ${JSON.stringify(operation)}
  });
  return 'sent';
})()
`;
}
```

### 3.3 收割响应

```ts
export function buildTrpcHarvestJs(opId: string): string {
  return `
(() => {
  const arr = window.__ext_resps;
  const hit = arr.findIndex(m => m && m.id === ${JSON.stringify(opId)});
  if (hit >= 0) {
    const m = arr[hit];
    arr.splice(hit, 1);           // ← 取出即删除，防重复消费
    return JSON.stringify(m);
  }
  return null;
})()
`;
}
```

### 3.4 完整调用流程

```ts
/**
 * 调用一个 tRPC 方法并等待响应。
 *
 * 机制：
 *  1. 生成唯一 opId
 *  2. 注入 JS 发送请求（立即返回）
 *  3. 轮询页面缓冲区，找到 opId 对应的响应
 *  4. 取回并从缓冲区删除
 */
async function callTrpc(
  transport: CdpTransport,
  path: string,
  type: 'query' | 'mutation',
  input: Record<string, unknown>,
  waitMs = 20_000
): Promise<unknown> {
  // ⚠️ opId 必须唯一
  const opId = generateOpId();

  const operation = {
    id: opId,
    type,
    path,
    input: { json: input, meta: {} },
  };

  await transport.evaluate(buildTrpcRequestJs(opId, operation), { timeoutMs: 5000 });

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(400);
    const raw = await transport.evaluate<string | null>(
      buildTrpcHarvestJs(opId), { timeoutMs: 5000 }
    );
    if (raw && raw !== 'null') {
      return JSON.parse(raw);
    }
  }

  return { timeout: true };
}
```

### 3.5 ⚠️ opId 的生成（原脚本的缺陷）

原 Python 脚本的写法：

```python
op_id = "ext-" + str(time.time_ns())[-10:]
```

**问题**：取纳秒时间戳的后 10 位。在高频调用下（同一毫秒内多次），**可能产生相同的 ID**，导致：
- 响应被错误路由到另一个调用
- 或者响应被错误地删除（`splice` 后另一个调用再也收不到）

**本项目的改进**：

```ts
let opCounter = 0;

function generateOpId(): string {
  // 进程内递增计数器 + 随机后缀，彻底避免碰撞
  opCounter = (opCounter + 1) % Number.MAX_SAFE_INTEGER;
  const rand = Math.random().toString(36).slice(2, 8);
  return `ext-${Date.now().toString(36)}-${opCounter.toString(36)}-${rand}`;
}
```

**另外的改进**：缓冲区清理。若某个请求超时未收到响应，其响应可能**之后**到达并永久留在 `arr` 里（内存泄漏）。加清理逻辑：

```ts
/** 清理缓冲区里的孤儿响应（超过 5 分钟的） */
async function pruneStaleResponses(transport: CdpTransport): Promise<void> {
  await transport.evaluate(`
    (() => {
      const arr = window.__ext_resps;
      if (!Array.isArray(arr)) return 0;
      const cutoff = Date.now() - 300000;
      const before = arr.length;
      // 只清理能解析出时间戳的；不能判断的保守保留
      for (let i = arr.length - 1; i >= 0; i--) {
        const m = arr[i];
        const ts = m && (m._receivedAt || m.timestamp);
        if (typeof ts === 'number' && ts < cutoff) arr.splice(i, 1);
      }
      return before - arr.length;
    })()
  `).catch(() => {});
}
```

> 💡 更彻底的做法是在初始化时给每个响应打时间戳（`window.electronTRPC.onMessage` 回调里加 `msg._receivedAt = Date.now()`）。

---

## 4. 业务方法

### 4.1 提交消息

```ts
const QWEN_METHODS = {
  submitMessage: { path: 'agent.submitMessage', type: 'mutation' as const },
  listBySubChat: { path: 'chats.listBySubChat', type: 'query' as const },
};

async function submitMessage(
  transport: CdpTransport,
  config: QwenConfig,
  text: string
): Promise<{ queued?: boolean }> {
  const res = await callTrpc(transport, 'agent.submitMessage', 'mutation', {
    subChatId: config.subChatId,
    chatId: config.chatId,
    prompt: config.tag ? `${config.tag} ${text}` : text,
    cwd: config.cwd,
  });

  // 响应结构：{ result: { data: { json: { queued: boolean } } } }
  const queued = (res as any)?.result?.data?.json?.queued;
  return { queued };
}
```

**响应路径**：`result.data.json.<payload>`

### 4.2 列出消息

```ts
async function listMessages(
  transport: CdpTransport,
  config: QwenConfig,
  limit = 50
): Promise<QwenMessage[]> {
  const res = await callTrpc(transport, 'chats.listBySubChat', 'query', {
    subChatId: config.subChatId,
    limit,
  });

  try {
    return (res as any).result.data.json.messages ?? [];
  } catch {
    // ⚠️ 原脚本的问题：任何解析失败都静默返回空数组
    //    后果：base_seq 变成 -1，后续等待逻辑失效，最终超时
    //    本项目：抛错，让上层知道 tRPC 通道有问题
    throw new AdapterError('REPLY_PARSE_FAILED',
      `listBySubChat 响应结构异常: ${JSON.stringify(res).slice(0, 300)}`,
      'qwen', true);
  }
}
```

> ⚠️ **这是原脚本的一个严重缺陷**：`except: return []` 把 tRPC 故障伪装成"没有消息"。本项目改为**向上抛错**，避免静默失效。

### 4.3 消息结构

```ts
export interface QwenMessage {
  role: 'user' | 'assistant' | string;
  sequence: number;
  parts: Array<{
    type: string;      // 'text' | ...
    text?: string;
  }>;
  // ... 其他字段
}

function textOf(m: QwenMessage): string {
  return (m.parts ?? [])
    .filter(p => p.type === 'text')
    .map(p => p.text ?? '')
    .join(' ')
    .trim();
}
```

---

## 5. 取回复机制

### 5.1 为什么是轮询

千问的 tRPC 是**请求/响应**模型：
- `agent.submitMessage` 返回 `{ queued: true }` —— 只表示"已入队"
- **没有推送通道**可以订阅回复

因此只能**轮询 `chats.listBySubChat`** 检查是否出现了新的 assistant 消息。

### 5.2 基线 + 稳定判定

```ts
/**
 * 等待 seq > baseSeq 的千问回复。
 *
 * 双重条件：
 *  ① seq 大于基线（说明是新消息）
 *  ② 文本连续 stableRounds 轮不变（说明流式输出已结束）
 *
 * ⚠️ 条件②是必需的：千问的消息是逐渐填充的，
 *    只看"出现了 assistant 消息"会拿到半截内容。
 */
async function waitReplyAfter(
  transport: CdpTransport,
  config: QwenConfig,
  baseSeq: number,
  opts: { timeoutMs: number; pollIntervalMs: number; stableRounds: number },
  signal?: AbortSignal
): Promise<string> {
  const deadline = Date.now() + opts.timeoutMs;
  let last = '';
  let stable = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new AdapterError('SEND_ABORTED', '发送被中断', 'qwen', false);
    }

    await sleep(opts.pollIntervalMs);

    let msgs: QwenMessage[];
    try {
      msgs = await listMessages(transport, config, 50);
    } catch (err) {
      // ⚠️ 轮询期间的临时错误不应中断整个等待
      logger.warn(`[千问] list 失败，继续等待: ${err}`);
      continue;
    }

    // 取 seq > baseSeq 的**最后一条** assistant 消息
    let cur = '';
    for (const m of msgs) {
      if (m.role === 'assistant' && m.sequence > baseSeq) {
        const t = textOf(m);
        if (t) cur = t;
      }
    }

    if (cur && cur === last) {
      stable += 1;
      if (stable >= opts.stableRounds) return cur;
    } else if (cur) {
      last = cur;
      stable = 0;
    }
    // cur 为空 → 继续等，不改 stable（回复还没出现）
  }

  return last;   // 超时返回最后拿到的内容（可能不完整）
}
```

### 5.3 稳定判定的参数取舍

| 参数 | 值 | 理由 |
|---|---|---|
| `pollIntervalMs` | 2000 | 千问消息更新不频繁，2s 足够且不浪费 |
| `stableRounds` | 3 | 3 轮不变 = 6 秒无变化，基本可确认结束 |

**代价**：每次回复至少多等 **6 秒**（3 轮 × 2s）。这是轮询模型的固有成本。

**优化空间**（v2）：
- 若消息里有 `status: 'finished'` 之类的字段，可直接判定
- 若 `parts` 的 `type` 有 `tool_call` / `tool_result`，可据此判断还在执行中

> ⚠️ **若千问一轮回复了多条 assistant 消息**（如工具调用 + 最终文本分两条），原脚本只保留**最后一条**，前面的内容丢失。本项目 v1 保持同样行为，但在文档中记录为已知限制。

---

## 6. QwenAdapter 实现

### 6.1 类结构

```ts
export class QwenAdapter extends BaseAdapter {
  readonly kind = 'qwen' as const;
  readonly capabilities = QWEN_CAPABILITIES;

  private transport: CdpTransport;
  private config: QwenConfig;
  private lastSequence = -1;

  constructor(config: QwenConfig, ctx: AdapterContext) {
    super(ctx);
    this.config = { ...QWEN_DEFAULTS, ...config };
    this.transport = new CdpTransport({
      port: this.config.cdpPort,
      matchTarget: matchQwenWindow,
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

  async connect(): Promise<void> {
    // ① 检查端口
    const portOpen = await checkPortOpen('127.0.0.1', this.config.cdpPort);
    if (!portOpen) {
      throw new AdapterError('CLIENT_NOT_RUNNING',
        `千问办公调试端口 ${this.config.cdpPort} 未监听。\n`
        + `请确认千问办公客户端以 --remote-debugging-port=${this.config.cdpPort} 启动。`,
        this.kind, false);
    }

    // ② 建立 CDP
    await this.transport.open();

    // ③ 初始化 tRPC 响应收集器
    const initResult = await this.transport.evaluate<string>(
      QWEN_INIT_JS, { timeoutMs: 10_000 }
    );
    if (initResult !== 'ok') {
      throw new AdapterError('CONNECT_FAILED',
        `electronTRPC 初始化失败，客户端可能不是预期的千问办公版本。返回: ${initResult}`,
        this.kind, false);
    }

    // ④ 探测 electronTRPC 是否存在
    const hasTrpc = await this.transport.evaluate<boolean>(
      `typeof window.electronTRPC !== 'undefined' && typeof window.electronTRPC.sendMessage === 'function'`,
      { timeoutMs: 5000 }
    );
    if (!hasTrpc) {
      throw new AdapterError('CONNECT_FAILED',
        '页面里找不到 electronTRPC，可能是页面结构变化或选错了 target。',
        this.kind, false);
    }

    // ⑤ 绑定会话 + 建立基线
    if (!this.exportBinding()) {
      await this.importBinding({
        sessionId: this.config.subChatId,
        boundAt: new Date(),
        cursor: { lastSequence: -1 },
      });
    }
    await this.refreshBaseline();

    this.connected = true;
    this.setHealth({ status: 'healthy', connected: true, lastSuccessAt: new Date() });
    this.emit('connected');
    this.logger.info(`[千问] 已连接 CDP ${this.config.cdpPort}，subChat=${this.config.subChatId}`);
  }

  /** 刷新基线：当前最大 sequence */
  private async refreshBaseline(): Promise<void> {
    try {
      const msgs = await listMessages(this.transport, this.config, 50);
      this.lastSequence = Math.max(-1, ...msgs.map(m => m.sequence ?? -1));
      this.ctx.logger.debug(`[千问] 基线 sequence = ${this.lastSequence}`);
    } catch (err) {
      this.ctx.logger.warn(`[千问] 基线获取失败，从 -1 开始: ${err}`);
      this.lastSequence = -1;
    }
  }

  async send(input: AdapterInput, opts?: SendOptions): Promise<AdapterReply> {
    if (!this.connected) {
      throw new AdapterError('NOT_CONNECTED', '千问适配器未连接', this.kind, true);
    }
    if (input.kind !== 'text') {
      throw new AdapterError('CAPABILITY_UNSUPPORTED',
        `千问适配器 v1 只支持文本输入，收到 ${input.kind}`, this.kind, false);
    }

    const started = Date.now();

    // ① 记录基线（每次 send 前重新取，保证准确）
    let baseSeq = this.lastSequence;
    try {
      const msgs = await listMessages(this.transport, this.config, 50);
      baseSeq = Math.max(-1, ...msgs.map(m => m.sequence ?? -1));
    } catch (err) {
      this.ctx.logger.warn(`[千问] 基线获取失败，沿用上次值 ${baseSeq}: ${err}`);
    }

    // ② 提交
    const { queued } = await submitMessage(this.transport, this.config, input.text);
    this.ctx.logger.debug(`[千问] 已提交 (queued=${queued})，等待回复...`);

    // ③ 等待回复
    const replyText = await waitReplyAfter(
      this.transport, this.config, baseSeq,
      {
        timeoutMs: opts?.timeoutMs ?? this.config.replyTimeoutMs!,
        pollIntervalMs: this.config.pollIntervalMs!,
        stableRounds: this.config.stableRounds!,
      },
      opts?.signal
    );

    if (!replyText) {
      throw new AdapterError('SEND_TIMEOUT',
        `千问在 ${(opts?.timeoutMs ?? this.config.replyTimeoutMs)! / 1000} 秒内未返回内容`,
        this.kind, false);
    }

    // ④ 更新基线
    try {
      const msgs = await listMessages(this.transport, this.config, 50);
      this.lastSequence = Math.max(this.lastSequence, ...msgs.map(m => m.sequence ?? -1));
      this.updateCursor({ lastSequence: this.lastSequence });
    } catch { /* 非致命 */ }

    this.setHealth({ status: 'healthy', connected: true, lastSuccessAt: new Date() });

    return {
      parts: [{ kind: 'text', text: replyText, format: 'markdown' }],
      durationMs: Date.now() - started,
    };
  }

  async listSessions(): Promise<SessionInfo[]> {
    // 千问的 listBySubChat 是按 subChat 查消息，
    // 查"会话列表"需要另一个 tRPC 方法 —— v1 未打通
    throw new AdapterError('CAPABILITY_UNSUPPORTED',
      '千问适配器 v1 不支持列出全部会话（需要 chats.list 之类的 tRPC 方法，尚未探索）',
      this.kind, false);
  }

  async newSession(opts?: NewSessionOptions): Promise<SessionInfo> {
    throw new AdapterError('CAPABILITY_UNSUPPORTED',
      '千问适配器 v1 不支持新建会话（需协议探索）', this.kind, false);
  }
}
```

### 6.2 target 匹配（改进原脚本）

原脚本的匹配策略：

```python
page = next((t for t in targets if t.get("type") == "page" and "index.html" in (t.get("url") or "")), None)
```

**问题**：只检查 URL 含 `index.html`。若客户端有多个窗口（设置页、帮助页），可能取错 target。

**改进**：

```ts
function matchQwenWindow(targets: CdpTarget[]): CdpTarget | null {
  const pages = targets.filter(t => t.type === 'page');
  if (pages.length === 0) return null;

  // 优先 1：URL 含 index.html 且 title 或 URL 含千问特征
  const primary = pages.find(t =>
    t.url.includes('index.html') && /千问|qwen/i.test(t.title + ' ' + t.url)
  );
  if (primary) return primary;

  // 优先 2：URL 含 index.html
  const byIndex = pages.find(t => t.url.includes('index.html'));
  if (byIndex) return byIndex;

  // 优先 3：明确的 QwenWorkCN 域名/路径
  const byPath = pages.find(t => /qwen/i.test(t.url));
  if (byPath) return byPath;

  // 兜底：只有一个 page 时用它
  if (pages.length === 1) return pages[0];

  return null;   // 多个候选且无特征 → 报错而非瞎猜
}
```

配套的 `connect()` 诊断：匹配失败时**列出全部 target** 帮助排查。

```ts
const targets = await this.transport.listTargets();
throw new AdapterError('CDP_TARGET_NOT_FOUND',
  `找不到千问办公主窗口 target。当前 ${targets.length} 个 target：\n`
  + targets.map(t => `  [${t.type}] ${t.title} — ${t.url.slice(0, 100)}`).join('\n')
  + `\n请确认客户端主窗口已打开。`,
  this.kind, true);
```

---

## 7. 断线重连（原脚本的最大缺陷）

### 7.1 原脚本的行为

**`QwenSide` 完全没有重连机制**：

```python
async def _read_loop(self):
    try:
        while True:
            msg = await self._ws.receive(timeout=120)
            ...
    except Exception as e:
        log("QWEN-READ", f"退出: {e}")     # ← 打印日志就结束了
# 之后所有 _eval 调用都会失败，桥永久失效，必须手工重启脚本
```

### 7.2 本项目的方案

**重连在 `CdpTransport` 层实现**，适配器只响应事件：

```ts
// CdpTransport 内部重连循环
private reconnectLoop(): void {
  if (this.reconnectTimer) return;

  this.reconnectTimer = setTimeout(async () => {
    if (this.closed) return;
    this.reconnectAttempts += 1;
    this.logger.warn(`CDP 重连尝试 #${this.reconnectAttempts}（端口 ${this.opts.port}）`);

    try {
      await this.doOpen();
      this.reconnectAttempts = 0;
      this.logger.info(`CDP 重连成功（端口 ${this.opts.port}）`);
      this.deps.onReconnected?.();
      this.reconnectTimer = undefined;
    } catch (err) {
      this.logger.debug(`CDP 重连失败: ${err}`);
      // 指数退避：3s → 6s → 12s → ... 最大 60s
      const delay = Math.min(
        this.opts.reconnectDelayMs * Math.pow(2, Math.min(this.reconnectAttempts - 1, 5)),
        60_000
      );
      this.reconnectTimer = setTimeout(() => this.reconnectLoop(), delay);
    }
  }, this.opts.reconnectDelayMs);
}
```

**适配器侧响应**：

```ts
onDisconnected: (reason) => {
  this.connected = false;
  this.setHealth({ status: 'degraded', connected: false, detail: reason });
  this.emit('degraded', reason);
  // 不抛错、不退出，等待 Transport 自动重连
},

onReconnected: () => {
  this.connected = true;
  this.setHealth({ status: 'healthy', connected: true, detail: undefined });
  this.emit('recovered');
  // ⚠️ 重连后必须重新初始化页面侧状态！
  void this.reinitialize();
},

private async reinitialize(): Promise<void> {
  try {
    // ① 重新注册 tRPC 收集器（页面可能已重载）
    await this.transport.evaluate(QWEN_INIT_JS, { timeoutMs: 10_000 });
    // ② 重新建立基线（客户端可能重启，sequence 从 0 开始）
    await this.refreshBaseline();
    this.logger.info('[千问] 重连后已重新初始化');
  } catch (err) {
    this.logger.error(`[千问] 重连后初始化失败: ${err}`);
  }
}
```

> ⚠️ **重连后重新建立基线是必须的**。客户端若重启，`sequence` 会从头开始（新会话），旧的 `lastSequence` 会导致等待逻辑永远等不到回复。

### 7.3 客户端重启的识别

```ts
/**
 * 检测客户端是否重启过。
 * 依据：页面 target 的 id 会变（每次启动重新生成）。
 */
private async detectClientRestart(): Promise<boolean> {
  const targets = await this.transport.listTargets();
  const current = targets.find(t => t.type === 'page' && t.url.includes('index.html'));
  if (!current) return false;
  if (this.lastTargetId && this.lastTargetId !== current.id) {
    this.logger.warn(`[千问] 检测到客户端重启（target id 变化）`);
    return true;
  }
  this.lastTargetId = current.id;
  return false;
}
```

---

## 8. 已知限制与 v2 方向

| 限制 | 影响 | v2 方向 |
|---|---|---|
| **轮询模型，每次至少 +6 秒延迟** | 体验慢 | 探索是否有推送通道或消息状态字段 |
| **只取最后一条 assistant 消息** | 多段回复会丢内容 | 拼接所有 `seq > baseSeq` 的片段 |
| **不支持列出会话** | 配置需手工填 subChatId | 探索 `chats.list` 类 tRPC 方法 |
| **不支持新建会话** | 无法从控制台开新对话 | 探索会话创建方法 |
| **不支持图片** | 图片消息被拒 | 探索 `submitMessage` 的附件参数 |
| **tRPC 方法名硬编码** | 客户端升级可能失效 | 抽出到配置文件 |

---

## 9. 错误码映射

| 现象 | 错误码 | retryable | 说明 |
|---|---|---|---|
| 端口未监听 | `CLIENT_NOT_RUNNING` | ❌ | 提示启动客户端 |
| 找不到 target | `CDP_TARGET_NOT_FOUND` | ✅ | 附带全部 target 列表 |
| `electronTRPC` 不存在 | `CONNECT_FAILED` | ❌ | 版本不符或选错 target |
| `listBySubChat` 响应异常 | `REPLY_PARSE_FAILED` | ✅ | **不再静默返回空** |
| tRPC 调用超时 | `SEND_FAILED` | ✅ | 20s 无响应 |
| 轮询超时无新消息 | `SEND_TIMEOUT` | ❌ | 不重试（防重复提交） |
| signal 中断 | `SEND_ABORTED` | ❌ | 主动中断 |

---

## 10. 测试要点

| 测试项 | 方法 |
|---|---|
| **opId 唯一性** | 快速生成 10000 个，断言无重复 |
| **缓冲区消费** | 断言响应取出后被删除 |
| **孤儿响应清理** | 注入一个老时间戳的响应，断言被清理 |
| **稳定判定** | mock 序列：A→A→A→B→B→B，断言在 3 轮稳定后返回 |
| **基线正确性** | 断言 `baseSeq` 取的是 max(sequence) |
| **不从空数组静默** | mock `listBySubChat` 返回异常结构，断言抛 `REPLY_PARSE_FAILED` |
| **重连后重建基线** | mock 客户端重启，断言重新取基线 |
| **target 匹配** | 构造多窗口场景，断言选中有千问特征的 |
| **超时不重试** | 断言 `SEND_TIMEOUT` 的 `retryable: false` |
| **中断响应** | 传 aborted signal，断言立即抛 `SEND_ABORTED` |

**集成测试**（需真实客户端）：

| 测试项 | 方法 |
|---|---|
| 短回复 | 发"1+1"，断言含"2" |
| 多轮上下文 | 连发 3 条相关消息，断言第 3 条引用前文 |
| 长回复完整 | 发"写 300 字"，断言内容完整 |
| 断线重连 | 重启千问客户端，断言适配器自愈 |

---

## 相关文档

- [03-适配器接口规范](./03-适配器接口规范.md) —— Adapter 接口定义
- [04-Doubao适配器](./04-Doubao适配器.md) —— 同为 CDP，但用 HTTP + SSE
- [11-部署与运维](./11-部署与运维.md) —— 客户端启动与端口管理
