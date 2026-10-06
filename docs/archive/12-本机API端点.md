# 12 · 本机 HTTP API 端点

> 上层：[架构设计](./架构设计.md) · 模块：`src/console/api/chat.ts`

---

## 1. 设计定位

每个 Agent（AID 身份）在本机暴露一个 HTTP API 端点。本机其他程序可以直接 POST 到这个端点与 baseagent 交互，**不需要经过 AUN 网络**。

关键点：**AUN Gateway 自身也用这个 API 与 baseagent 交互**。收到 AUN 网络消息后，Gateway 内部调用这个 API 完成与 baseagent 的对话，再把回复发回给对端。这样 AUN 通道和本机 HTTP 通道走的是同一套逻辑，不重复实现。

```
本机其他程序
    │ HTTP POST /api/agents/:id/chat
    ▼
┌───────────────────────────────────────────┐
│  AUN Gateway HTTP API                      │
│                                            │
│  AUN 网络消息也走这里 ──────────────────┐   │
│                                         │  │
│  同一个 chatHandler()                   │  │
│         │                               │  │
│         ▼                               │  │
│  AdapterSession → Adapter.send()        │  │
│         │                               │  │
│         ▼                               │  │
│  baseagent（豆包/千问/WorkBuddy/CodeBuddy）│  │
└───────────────────────────────────────────┘
```

---

## 2. 端点设计

### 2.1 基本路径

```
POST /api/agents/:agentId/chat
```

### 2.2 三种调用模式

#### 模式一：长轮询（默认）

```http
POST /api/agents/agent-a1b2c3/chat
Content-Type: application/json

{
  "text": "你好",
  "identitySessionId": "isess-001"   // 可选，不传则用当前活跃话题
}
```

连接保持到 baseagent 回复或超时（最长 240s）。

```jsonc
// 200 回复成功
{
  "reply": "你好！我是豆包...",
  "durationMs": 8234,
  "identitySessionId": "isess-001",
  "basesessionId": "38444077470485762"
}

// 504 超时（baseagent 未在限定时间内回复）
{
  "error": { "code": "REPLY_TIMEOUT", "message": "baseagent 未在 240 秒内回复" }
}
```

#### 模式二：异步任务

加 Header `Prefer: respond-async` 立即返回任务 ID，客户端自行轮询。

```http
POST /api/agents/agent-a1b2c3/chat
Prefer: respond-async
Content-Type: application/json

{ "text": "帮我写一个排序算法" }
```

```jsonc
// 202 已接受
{
  "taskId": "task-b2c3d4",
  "status": "pending",
  "pollUrl": "/api/agents/agent-a1b2c3/tasks/task-b2c3d4"
}
```

```http
GET /api/agents/agent-a1b2c3/tasks/task-b2c3d4
```

```jsonc
// 还在处理
{ "taskId": "task-b2c3d4", "status": "pending", "startedAt": "2026-09-29T12:00:00Z" }

// 完成
{
  "taskId": "task-b2c3d4",
  "status": "done",
  "reply": "这是一个快速排序实现...",
  "durationMs": 15200,
  "identitySessionId": "isess-001"
}

// 失败
{
  "taskId": "task-b2c3d4",
  "status": "failed",
  "error": { "code": "SEND_TIMEOUT", "message": "..." }
}
```

#### 模式三：SSE 流式推送

加 Header `Accept: text/event-stream`，服务端在处理过程中推送进度事件，最后推送结果。

```http
POST /api/agents/agent-a1b2c3/chat
Accept: text/event-stream
Content-Type: application/json

{ "text": "给我讲一个故事" }
```

```
event: accepted
data: {"taskId":"task-xxx","identitySessionId":"isess-001"}

event: progress
data: {"stage":"injecting","message":"正在向豆包注入消息..."}

event: progress
data: {"stage":"waiting","message":"等待 baseagent 回复...","elapsedMs":1200}

event: result
data: {"reply":"从前有座山...","durationMs":8234}

event: done
data: {}
```

---

## 3. 请求体字段

```ts
export interface ChatRequest {
  /** 消息文本 */
  text: string;

  /**
   * 身份会话 ID（话题）。
   * 不传则使用该 Agent 的当前活跃身份会话。
   */
  identitySessionId?: string;

  /**
   * 覆盖使用的 baseagent 会话 ID。
   * 通常不需要传，网关自动从身份会话的绑定里取。
   * 传了则临时使用这个 ID，不影响持久化的绑定。
   */
  basesessionId?: string;

  /** 覆盖超时（ms），不传则用 Agent 配置的默认值 */
  timeoutMs?: number;
}
```

---

## 4. 内部实现：统一 chatHandler

AUN 网络消息和 HTTP 请求**共用同一个处理函数**：

```ts
/**
 * 统一的消息处理入口。
 * AUN 网络消息和本机 HTTP 请求都走这里。
 */
async function chatHandler(
  agent: AgentInfo,
  req: ChatRequest,
  signal?: AbortSignal
): Promise<ChatResult> {
  // ① 确定使用的身份会话
  const identitySessionId = req.identitySessionId
    ?? agent.state.currentIdentitySessionId;

  const identitySession = agent.state.identitySessions[identitySessionId];
  if (!identitySession) {
    throw new GatewayError('SESSION_NOT_FOUND',
      `身份会话 ${identitySessionId} 不存在`);
  }

  // ② 取 baseagent 会话 ID
  const basesessionId = req.basesessionId
    ?? identitySession.binding?.basesessionId;

  if (!basesessionId) {
    throw new GatewayError('SESSION_NOT_BOUND',
      `身份会话 ${identitySessionId} 还未绑定 baseagent 会话，`
      + `请先在控制台配置或发送第一条消息时自动绑定`);
  }

  // ③ 调用适配器
  const input: AdapterInput = { kind: 'text', text: req.text, format: 'plain' };
  const reply = await agent.adapter.send(input, {
    sessionId: basesessionId,
    signal,
    timeoutMs: req.timeoutMs,
  });

  // ④ 落盘游标（send 成功后才更新）
  if (reply.cursor) {
    agent.state.identitySessions[identitySessionId].binding!.cursor = reply.cursor;
    await stateStore.flushOne(agent.id);
  }

  return {
    reply: extractText(reply),
    durationMs: reply.durationMs,
    identitySessionId,
    basesessionId,
  };
}
```

**AUN 网络消息入口**：

```ts
// AUNClient.on('message.received') 的处理链末端
await taskQueue.enqueue(`${agent.id}:${senderAid}`, async (signal) => {
  const result = await chatHandler(agent, { text: normalizedText }, signal);
  await client.call('message.send', {
    to: senderAid,
    payload: { type: 'text', text: result.reply, format: 'markdown' },
    message_id: uuid(),
  });
});
```

**HTTP 长轮询入口**：

```ts
async function handleChatHttp(req: Request, res: Response) {
  const agent = agentManager.get(req.params.agentId);
  if (!agent) return res.status(404).json({ error: { code: 'AGENT_NOT_FOUND' } });

  const ac = new AbortController();
  // 客户端断开时中断
  req.on('close', () => ac.abort());

  const timeoutMs = Number(req.body.timeoutMs) || agent.config.adapterConfig.replyTimeoutMs || 240_000;
  const timer = setTimeout(() => ac.abort(new Error('HTTP_TIMEOUT')), timeoutMs + 5000);

  try {
    const result = await chatHandler(agent, req.body, ac.signal);
    clearTimeout(timer);
    res.json(result);
  } catch (err) {
    clearTimeout(timer);
    if (ac.signal.aborted) {
      res.status(504).json({ error: { code: 'REPLY_TIMEOUT', message: String(err) } });
    } else {
      res.status(500).json({ error: { code: 'INTERNAL', message: String(err) } });
    }
  }
}
```

---

## 5. 任务管理（模式二）

```ts
export class TaskStore {
  private tasks = new Map<string, TaskRecord>();
  private readonly MAX_TASKS = 1000;
  private readonly TTL_MS = 10 * 60 * 1000;   // 10 分钟

  create(agentId: string): TaskRecord {
    this.evict();   // 清理过期任务
    const id = `task-${nanoid(8)}`;
    const record: TaskRecord = {
      id, agentId,
      status: 'pending',
      startedAt: new Date(),
    };
    this.tasks.set(id, record);
    return record;
  }

  complete(id: string, reply: string, durationMs: number): void {
    const t = this.tasks.get(id);
    if (t) { t.status = 'done'; t.reply = reply; t.durationMs = durationMs; t.finishedAt = new Date(); }
  }

  fail(id: string, error: string): void {
    const t = this.tasks.get(id);
    if (t) { t.status = 'failed'; t.error = error; t.finishedAt = new Date(); }
  }

  get(id: string): TaskRecord | undefined {
    return this.tasks.get(id);
  }

  private evict(): void {
    const cutoff = Date.now() - this.TTL_MS;
    for (const [id, t] of this.tasks) {
      if (t.startedAt.getTime() < cutoff) this.tasks.delete(id);
    }
    // 超上限时删最旧的
    while (this.tasks.size >= this.MAX_TASKS) {
      const oldest = [...this.tasks.keys()][0];
      this.tasks.delete(oldest);
    }
  }
}
```

---

## 6. SSE 实现（模式三）

```ts
async function handleChatSse(req: Request, res: Response) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const agent = agentManager.get(req.params.agentId);
  if (!agent) {
    send('error', { code: 'AGENT_NOT_FOUND' });
    return res.end();
  }

  const taskId = `task-${nanoid(8)}`;
  const ac = new AbortController();
  req.on('close', () => ac.abort());

  send('accepted', { taskId, identitySessionId: req.body.identitySessionId });

  // 进度心跳（每 3s 一次）
  const heartbeat = setInterval(() => {
    send('progress', { stage: 'waiting', elapsedMs: Date.now() - Date.now() });
  }, 3000);

  try {
    send('progress', { stage: 'injecting', message: '正在向 baseagent 注入消息...' });
    const result = await chatHandler(agent, req.body, ac.signal);
    clearInterval(heartbeat);
    send('result', result);
    send('done', {});
  } catch (err) {
    clearInterval(heartbeat);
    send('error', { code: (err as any).code ?? 'INTERNAL', message: String(err) });
  } finally {
    res.end();
  }
}
```

---

## 7. 路由注册

```ts
// src/console/router.ts

// 自动选择模式：看 Accept 和 Prefer header
router.post('/agents/:agentId/chat', (req, res) => {
  const accept = req.headers['accept'] ?? '';
  const prefer = req.headers['prefer'] ?? '';

  if (accept.includes('text/event-stream')) {
    return handleChatSse(req, res);
  }
  if (prefer.includes('respond-async')) {
    return handleChatAsync(req, res);
  }
  return handleChatHttp(req, res);
});

// 任务查询（模式二）
router.get('/agents/:agentId/tasks/:taskId', handleTaskGet);
```

---

## 8. 并发与队列

**本机 HTTP 请求也要走 TaskQueue**，否则与 AUN 网络消息会互相竞争同一个适配器连接：

```ts
async function handleChatHttp(req: Request, res: Response) {
  // ...

  const conversationKey = `${agent.id}:http:${req.ip}`;

  const accepted = await taskQueue.enqueue(conversationKey, async (signal) => {
    const result = await chatHandler(agent, req.body, signal);
    res.json(result);
  });

  if (!accepted) {
    res.status(429).json({
      error: { code: 'QUEUE_FULL', message: '该 Agent 当前有太多待处理任务，请稍后重试' }
    });
  }
}
```

> ⚠️ **HTTP 请求与 AUN 消息用不同的队列 key**（`http:${ip}` vs AUN 对端 AID），所以两者之间不互相排队，但各自内部串行。若需要严格的全局串行（比如 baseagent 不支持并发），可改成统一用 `agent.id` 作为 key。

---

## 9. 身份会话自动绑定

第一次给某个身份会话发消息时，若该话题还没绑定 baseagent 会话，**自动绑定到配置里的默认 baseagent 会话 ID**：

```ts
// chatHandler 里的步骤 ②
let basesessionId = req.basesessionId ?? identitySession.binding?.basesessionId;

if (!basesessionId) {
  // 从 Agent 配置里取默认 baseagent 会话 ID
  basesessionId = extractDefaultSessionId(agent.config);
  if (!basesessionId) {
    throw new GatewayError('SESSION_NOT_BOUND', '...');
  }
  // 建立绑定并落盘
  identitySession.binding = {
    basesessionId,
    boundAt: new Date(),
    cursor: {},
  };
  await stateStore.flushOne(agent.id);
  logger.info(`[${agent.id}] 身份会话 ${identitySessionId} 已自动绑定到 ${basesessionId}`);
}
```

---

## 10. 安全

- 端点仅监听 `127.0.0.1`（与控制台同端口），不对外暴露
- 无鉴权（本机访问，信任本机程序）
- 若将来需要鉴权，加 `X-Gateway-Token` header，token 存配置文件

---

## 11. 测试要点

| 测试项 | 方法 |
|---|---|
| 长轮询成功 | POST → 等回复 → 断言 200 + reply |
| 长轮询超时 | mock adapter 超时，断言 504 |
| 客户端断开 | 模拟 `req.close`，断言 AbortSignal 触发 |
| 异步任务轮询 | POST（Prefer: respond-async）→ GET 轮询 → done |
| SSE 事件序列 | 断言 accepted / progress / result / done 顺序 |
| 队列保护 | 并发 30 个请求，断言超出队列上限的返回 429 |
| 与 AUN 消息不互斥 | HTTP 和 AUN 消息同时进来，断言各自串行、两者可并行 |
| 身份会话自动绑定 | 无 binding 的话题首次发消息，断言自动绑定并落盘 |
| 统一 handler | 断言 AUN 路径和 HTTP 路径调用的是同一个 chatHandler |

---

## 相关文档

- [01-运行时核心](./01-运行时核心.md) —— TaskQueue 设计
- [09-控制台设计](./09-控制台设计.md) —— 同端口暴露
- [10-持久化与状态](./10-持久化与状态.md) —— 身份会话绑定的落盘
- [03-适配器接口规范](./03-适配器接口规范.md) —— AdapterSession
