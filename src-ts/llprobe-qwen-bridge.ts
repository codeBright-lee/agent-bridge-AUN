#!/usr/bin/env node
/**
 * 千问办公 CDP/tRPC bridge，按 Python llprobe-qwen-bridge.py 的协议实现。
 * 不接入 AID：--direct 通过主窗口真实输入框发送文本，--send 走 electronTRPC。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.QWEN_CDP_PORT ?? '9226');
const SUBCHAT = process.env.QWEN_SUBCHAT ?? 'muj55ep9426gudjw';
const CHAT = process.env.QWEN_CHAT ?? 'muj55ep9u6wbv0eo';
const CWD = process.env.QWEN_WORKSPACE ?? `${process.env.APPDATA ?? ''}\\QwenWorkCN\\workspace`;
const HTTP_PORT = Number(process.env.QWEN_HTTP_PORT ?? '17893');

type Target = { type?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

function log(tag: string, text = ''): void {
  console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${tag} ${text}`.trim());
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

class QwenSide {
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly port = PORT) {}

  async connect(): Promise<void> {
    const response = await fetch(`http://127.0.0.1:${this.port}/json`);
    if (!response.ok) throw new Error(`CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Target[];
    const page = targets.find(target => target.type === 'page' && (target.url ?? '').includes('index.html#windowId=main'))
      ?? targets.find(target => target.type === 'page' && (target.url ?? '').includes('index.html'));
    if (!page?.webSocketDebuggerUrl) {
      throw new Error(`未找到千问主窗口 target（客户端是否以 --remote-debugging-port=${this.port} 启动？）`);
    }
    this.socket = new WebSocket(page.webSocketDebuggerUrl);
    this.socket.onmessage = event => this.onMessage(String(event.data));
    await new Promise<void>((resolve, reject) => {
      const socket = this.socket!;
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('CDP WebSocket 连接失败'));
    });
    await this.evaluate(`(() => {
      if (!window.__ts_bridge_resps) {
        window.__ts_bridge_resps = [];
        window.electronTRPC.onMessage(message => window.__ts_bridge_resps.push(message));
      }
      return 'ok';
    })()`);
  }

  close(): void {
    this.socket?.close();
    for (const pending of this.pending.values()) pending.reject(new Error('CDP 已关闭'));
    this.pending.clear();
  }

  private onMessage(raw: string): void {
    const message = JSON.parse(raw) as { id?: number };
    if (message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.resolve(message);
  }

  private async cdp(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<any> {
    if (!this.socket) throw new Error('CDP 尚未连接');
    const id = ++this.sequence;
    const result = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.socket.send(JSON.stringify({ id, method, params }));
    return Promise.race([
      result,
      sleep(timeoutMs).then(() => { throw new Error(`CDP ${method} 超时`); }),
    ]);
  }

  private async evaluate(expression: string): Promise<any> {
    const response = await this.cdp('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    const result = response.result?.result ?? {};
    if (response.result?.exceptionDetails) throw new Error(`页面 JS 异常: ${JSON.stringify(response.result.exceptionDetails).slice(0, 300)}`);
    return result.value;
  }

  private async trpc(path: string, type: 'query' | 'mutation', input: Record<string, unknown>): Promise<any> {
    const id = `ts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const operation = { id, type, path, input: { json: input, meta: {} } };
    await this.evaluate(`(() => {
      window.electronTRPC.sendMessage({ method: 'request', operation: ${JSON.stringify(operation)} });
      return 'sent';
    })()`);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await sleep(400);
      const encoded = await this.evaluate(`(() => {
        const list = window.__ts_bridge_resps ?? [];
        const index = list.findIndex(message => message && message.id === ${JSON.stringify(id)});
        if (index < 0) return null;
        const [message] = list.splice(index, 1);
        return JSON.stringify(message);
      })()`);
      if (encoded && encoded !== 'null') return JSON.parse(encoded);
    }
    throw new Error(`tRPC ${path} 超时`);
  }

  async send(text: string): Promise<any> {
    return this.trpc('agent.submitMessage', 'mutation', {
      subChatId: SUBCHAT, chatId: CHAT, prompt: text, cwd: CWD,
    });
  }

  async direct(text: string, timeoutMs = 240_000): Promise<string> {
    // QwenWorkCN versions differ: some wrap assistant parts with
    // data-assistant-message-id, while newer versions only mark user parts.
    // Count the assistant text parts directly so a valid reply is not missed.
    const selector = '[data-message-id][data-part-type="text"]:not([data-conversation-user-text="true"])';
    const snapshot = await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(selector)})].map(element => ({ id: element.getAttribute('data-message-id'), text: element.innerText })))`) as string;
    const beforeMessages = JSON.parse(snapshot || '[]') as Array<{ id: string | null; text: string }>;
    const beforeIds = new Set(beforeMessages.map(message => message.id).filter((id): id is string => Boolean(id)));
    log('QWEN', `提交消息，已有 assistant 文本 ${beforeMessages.length} 条`);
    const focused = await this.evaluate(`(() => {
      const element = document.querySelector('.chat-input-editor-text[contenteditable="true"]');
      if (!element) return false;
      element.focus();
      return true;
    })()`);
    if (!focused) throw new Error('千问输入框未找到');
    await this.cdp('Input.insertText', { text });
    for (const type of ['keyDown', 'keyUp']) {
      await this.cdp('Input.dispatchKeyEvent', {
        type, key: 'Enter', code: 'Enter', text: type === 'keyDown' ? '\\r' : '', unmodifiedText: type === 'keyDown' ? '\\r' : '', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
    }
    let previousReply = '';
    let stablePolls = 0;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(2_000);
      const messages = await this.evaluate(`JSON.stringify([...document.querySelectorAll(
        ${JSON.stringify(selector)}
      )].map(element => ({ id: element.getAttribute('data-message-id'), text: element.innerText })))`) as string;
      const values = JSON.parse(messages || '[]') as Array<{ id: string | null; text: string }>;
      const fresh = values.filter(message => message.id && !beforeIds.has(message.id) && message.text?.trim());
      log('QWEN', `轮询 assistant 文本 ${values.length} 条，新消息 ${fresh.length} 条`);
      const reply = fresh.at(-1)?.text.trim() ?? '';
      stablePolls = reply && reply === previousReply ? stablePolls + 1 : 0;
      previousReply = reply;
      if (reply && stablePolls >= 3) return reply;
    }
    throw new Error('千问办公 UI 超时未返回回复');
  }
}

type ChatRequest = {
  messages?: Array<{ role?: string; content?: unknown }>;
  model?: string;
  stream?: boolean;
};

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && 'text' in part) return String((part as { text?: unknown }).text ?? '');
      return '';
    }).join('');
  }
  return content == null ? '' : String(content);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > 2 * 1024 * 1024) throw new Error('请求体超过 2 MiB');
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function serveHttp(): Promise<number> {
  const qwen = new QwenSide();
  await qwen.connect();
  let queue = Promise.resolve();
  const server = createServer(async (req, res) => {
    log('HTTP', `${req.method ?? ''} ${req.url ?? ''}`);
    const requestPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === 'GET' && requestPath === '/v1/models') {
      json(res, 200, { object: 'list', data: [{ id: 'qwenwork', object: 'model', owned_by: 'qwenwork' }] });
      return;
    }
    if (req.method !== 'POST' || requestPath !== '/v1/chat/completions') {
      json(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
      return;
    }
    try {
      const payload = JSON.parse(await readBody(req)) as ChatRequest;
      const lastUser = [...(payload.messages ?? [])].reverse().find(message => message.role === 'user');
      const prompt = messageText(lastUser?.content);
      if (!prompt.trim()) {
        json(res, 400, { error: { message: 'messages 中没有 user 内容', type: 'invalid_request_error' } });
        return;
      }
      const task = queue.then(() => qwen.direct(prompt));
      queue = task.then(() => undefined, () => undefined);
      const content = await task;
      const now = Math.floor(Date.now() / 1000);
      const id = `chatcmpl-${randomUUID()}`;
      if (payload.stream) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: now, model: payload.model ?? 'qwenwork', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: now, model: payload.model ?? 'qwenwork', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      json(res, 200, {
        id,
        object: 'chat.completion', created: now, model: payload.model ?? 'qwenwork',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    } catch (error) {
      json(res, 500, { error: { message: error instanceof Error ? error.message : String(error), type: 'server_error' } });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(HTTP_PORT, '127.0.0.1', () => resolve());
  });
  log('✓', `OpenAI 兼容接口已监听 http://127.0.0.1:${HTTP_PORT}/v1（后端 CDP ${PORT}）`);
  await new Promise<void>(resolve => {
    const close = () => server.close(() => resolve());
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  });
  qwen.close();
  return 0;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const directIndex = args.indexOf('--direct');
  const sendIndex = args.indexOf('--send');
  const probe = args.includes('--probe');
  const serve = args.includes('--serve');
  if (serve) {
    try { return await serveHttp(); }
    catch (error) {
      log('✗', error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  const qwen = new QwenSide();
  try {
    await qwen.connect();
    log('✓', `千问 CDP 已连接（${PORT}）`);
    if (directIndex >= 0) {
      const reply = await qwen.direct(args[directIndex + 1] ?? 'hi');
      log('✓', `千问回复: ${reply}`);
    } else if (sendIndex >= 0) {
      log('✓', JSON.stringify(await qwen.send(args[sendIndex + 1] ?? 'hi'), null, 2));
    } else if (probe) {
      log('✓', 'CDP/tRPC 通道可用');
    } else {
      log('ℹ', '用法：node dist/llprobe-qwen-bridge.js --direct "hi"');
    }
    return 0;
  } catch (error) {
    log('✗', error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    qwen.close();
  }
}

void main().then(code => process.exitCode = code);
