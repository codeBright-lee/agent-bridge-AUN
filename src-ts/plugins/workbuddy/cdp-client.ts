function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
type Target = { type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
export interface WorkbuddyClient { connect(): Promise<void>; close(): void; direct(text: string, timeoutMs?: number): Promise<string>; connected(): boolean; }
export interface WorkbuddyCdpOptions { port?: number; timeoutMs?: number; fetchImpl?: typeof fetch }
export const editorSelector = '[data-slate-editor][contenteditable="true"]';
export const assistantSelector = '.cr-agent[data-message-id] [data-assistant-content]';
export class WorkbuddyCdpClient implements WorkbuddyClient {
  private socket?: WebSocket; private sequence = 0; private readonly pending = new Map<number, Pending>();
  private readonly port: number; private readonly timeoutMs: number; private readonly fetchImpl: typeof fetch;
  constructor(options: WorkbuddyCdpOptions = {}) { this.port = options.port ?? Number(process.env.WORKBUDDY_CDP_PORT ?? "9229"); this.timeoutMs = options.timeoutMs ?? 30_000; this.fetchImpl = options.fetchImpl ?? fetch; }
  connected(): boolean { return Boolean(this.socket); }
  async connect(): Promise<void> {
    if (this.socket) return;
    const response = await this.fetchImpl(`http://127.0.0.1:${this.port}/json`);
    if (!response.ok) throw new Error(`WorkBuddy CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Target[];
    const page = targets.find((target) => target.type === "page" && /workbuddy/i.test(`${target.title} ${target.url}`));
    if (!page?.webSocketDebuggerUrl) throw new Error(`未找到 WorkBuddy 页面 target（端口 ${this.port}）`);
    this.socket = new WebSocket(page.webSocketDebuggerUrl); this.socket.onmessage = (event) => this.onMessage(String(event.data));
    try { await new Promise<void>((resolve, reject) => { const socket = this.socket!; socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("WorkBuddy CDP WebSocket 连接失败")); }); } catch (error) { this.close(); throw error; }
  }
  close(): void { this.socket?.close(); this.socket = undefined; for (const pending of this.pending.values()) pending.reject(new Error("WorkBuddy CDP 已关闭")); this.pending.clear(); }
  async direct(text: string, timeoutMs = 240_000): Promise<string> {
    const before = JSON.parse(String(await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(assistantSelector)})].map(element => ({ id: element.closest('.cr-agent')?.getAttribute('data-message-id'), text: element.innerText })))`))) as Array<{ id: string | null; text: string }>;
    const beforeIds = new Set(before.map((item) => item.id).filter((id): id is string => Boolean(id)));
    if (!await this.evaluate(`(() => { const element = document.querySelector(${JSON.stringify(editorSelector)}); element?.focus(); return Boolean(element); })()`)) throw new Error("WorkBuddy 输入框未找到");
    await this.cdp("Input.insertText", { text });
    if (!await this.evaluate(`(() => { const button = document.querySelector('button[aria-label="发送"]'); if (!button || button.disabled) return false; button.click(); return true; })()`)) throw new Error("WorkBuddy 发送按钮不可用");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(1_000);
      const current = JSON.parse(String(await this.evaluate(`JSON.stringify([...document.querySelectorAll('.cr-agent[data-message-id]')].map(element => ({ id: element.getAttribute('data-message-id'), text: element.querySelector('[data-assistant-content]')?.innerText, finished: Boolean(element.querySelector('[data-testid="conversation-finished-footer"]')) })))`))) as Array<{ id: string | null; text?: string; finished: boolean }>;
      const reply = current.filter((item) => item.id && !beforeIds.has(item.id) && item.text?.trim() && item.finished).at(-1)?.text?.trim();
      if (reply) return reply;
    }
    throw new Error("WorkBuddy UI 回复超时");
  }
  private onMessage(raw: string): void { let message: { id?: number }; try { message = JSON.parse(raw) as { id?: number }; } catch { return; } if (message.id === undefined) return; const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id); pending.resolve(message); }
  private async cdp(method: string, params: Record<string, unknown> = {}): Promise<any> { if (!this.socket) throw new Error("WorkBuddy CDP 尚未连接"); const id = ++this.sequence; const result = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject })); this.socket.send(JSON.stringify({ id, method, params })); return Promise.race([result, sleep(this.timeoutMs).then(() => { throw new Error(`CDP ${method} 超时`); })]); }
  private async evaluate(expression: string): Promise<unknown> { const response = await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (response.result?.exceptionDetails) throw new Error(`WorkBuddy 页面 JS 异常：${JSON.stringify(response.result.exceptionDetails).slice(0, 300)}`); return response.result?.result?.value; }
}
