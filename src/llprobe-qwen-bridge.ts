#!/usr/bin/env node
/**
 * 千问办公 CDP/tRPC bridge，按 Python llprobe-qwen-bridge.py 的协议实现。
 * 不接入 AID：--direct 通过主窗口真实输入框发送文本，--send 走 electronTRPC。
 */

const PORT = Number(process.env.QWEN_CDP_PORT ?? '9226');
const SUBCHAT = process.env.QWEN_SUBCHAT ?? 'muj55ep9426gudjw';
const CHAT = process.env.QWEN_CHAT ?? 'muj55ep9u6wbv0eo';
const CWD = process.env.QWEN_WORKSPACE ?? `${process.env.APPDATA ?? ''}\\QwenWorkCN\\workspace`;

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
    const page = targets.find(target => target.type === 'page' && (target.url ?? '').includes('index.html'));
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
    const before = Number(await this.evaluate(`document.querySelectorAll(
      '[data-assistant-message-id] [data-message-id][data-part-type="text"]'
    ).length`));
    const focused = await this.evaluate(`(() => {
      const element = document.querySelector('.chat-input-editor-text');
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
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(2_000);
      const messages = await this.evaluate(`JSON.stringify([...document.querySelectorAll(
        '[data-assistant-message-id] [data-message-id][data-part-type="text"]'
      )].map(element => element.innerText))`) as string;
      const values = JSON.parse(messages || '[]') as string[];
      if (values.length > before && values.at(-1)?.trim()) return values.at(-1)!.trim();
    }
    throw new Error('千问办公 UI 超时未返回回复');
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const directIndex = args.indexOf('--direct');
  const sendIndex = args.indexOf('--send');
  const probe = args.includes('--probe');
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

