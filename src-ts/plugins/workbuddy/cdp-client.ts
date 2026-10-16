function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
type Target = { type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
export interface WorkbuddyClient { connect(): Promise<void>; close(): void; direct(text: string, timeoutMs?: number, expert?: string, newTask?: boolean): Promise<string>; connected(): boolean; createTask?(name?: string): Promise<void>; }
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
  async createTask(): Promise<void> {
    const snapshot = `(() => { const selected = [...document.querySelectorAll('[data-conversation-id]')].find((item) => String(item.className).includes('_selected_')); return { url: location.href, conversationId: selected?.getAttribute('data-conversation-id') ?? null, messages: document.querySelectorAll('.cr-agent[data-message-id]').length, editor: document.querySelector(${JSON.stringify(editorSelector)})?.innerText ?? null }; })()`;
    const before = await this.evaluate(snapshot) as { url: string; conversationId: string | null; messages: number; editor: string | null };
    if (!await this.evaluate(`(() => { const button = [...document.querySelectorAll('button,[role="button"]')].find((item) => item.textContent?.trim() === '新建任务'); if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false; button.click(); return true; })()`)) throw new Error("WorkBuddy 新建任务入口未找到或不可用");
    // 空白编辑器和消息清空本身无法证明已离开旧任务，必须观察新任务 ID 或地址变化。
    await this.waitFor(`(() => { const state = ${snapshot}; return state.editor !== null && state.editor.trim() === '' && state.messages === 0 && ((state.conversationId && state.conversationId !== ${JSON.stringify(before.conversationId)}) || state.url !== ${JSON.stringify(before.url)}); })()`, "WorkBuddy 新任务状态校验失败");
  }
  async direct(text: string, timeoutMs = 240_000, expert?: string, newTask = false): Promise<string> {
    if (expert) await this.selectExpert(expert);
    else if (newTask) await this.createTask();
    await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(editorSelector)}))`, "WorkBuddy 输入框未就绪");
    const before = JSON.parse(String(await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(assistantSelector)})].map(element => ({ id: element.closest('.cr-agent')?.getAttribute('data-message-id'), text: element.innerText })))`))) as Array<{ id: string | null; text: string }>;
    const beforeIds = new Set(before.map((item) => item.id).filter((id): id is string => Boolean(id)));
    if (!await this.evaluate(`(() => { const element = document.querySelector(${JSON.stringify(editorSelector)}); if (!element) return false; element.focus(); const selection = window.getSelection(); const range = document.createRange(); range.selectNodeContents(element); selection?.removeAllRanges(); selection?.addRange(range); return true; })()`)) throw new Error("WorkBuddy 输入框未找到");
    await this.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace" });
    await this.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace" });
    await this.cdp("Input.insertText", { text });
    if (!await this.evaluate(`document.querySelector(${JSON.stringify(editorSelector)})?.innerText.trim() === ${JSON.stringify(text.trim())}`)) throw new Error("WorkBuddy 输入内容校验失败，未发送消息");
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
  private async selectExpert(name: string): Promise<void> {
    if (!await this.evaluate(`(() => { const element = [...document.querySelectorAll('button,[role="button"],a')].find((item) => item.textContent?.trim() === '专家·技能·连接器'); if (!element) return false; element.click(); return true; })()`)) throw new Error("WorkBuddy 专家入口未找到");
    await this.waitFor(`Boolean(document.querySelector('input[placeholder="搜索专家"]'))`, "WorkBuddy 专家搜索框未就绪");
    if (!await this.evaluate(`(() => { const element = document.querySelector('input[placeholder="搜索专家"]'); if (!element) return false; element.focus(); return true; })()`)) throw new Error("WorkBuddy 专家搜索框未找到");
    for (const query of [...new Set([name, name.replace(/专家(?:团)?$/, "")])]) {
      if (!await this.evaluate(`(() => { const element = document.querySelector('input[placeholder="搜索专家"]'); if (!element) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set; setter?.call(element, ''); element.dispatchEvent(new Event('input', { bubbles: true })); element.focus(); return true; })()`)) throw new Error("WorkBuddy 专家搜索框未找到");
      await this.cdp("Input.insertText", { text: query });
      await this.waitFor(`(() => { const input = document.querySelector('input[placeholder="搜索专家"]'); const cards = document.querySelectorAll('article[role="button"] button[data-track-id="expert_summon_click"]'); return input?.value === ${JSON.stringify(query)} && cards.length > 0; })()`, "WorkBuddy 专家搜索超时");
      const result = await this.evaluate(`(() => {
        const cards = [...document.querySelectorAll('article[role="button"]')].filter(card => card.querySelector('button[data-track-id="expert_summon_click"]'));
        const title = card => card.querySelector('[class*="_role_"]')?.textContent?.trim() || card.querySelector('img')?.alt || card.innerText.split('\\n').filter(Boolean)[1];
        const exact = cards.filter(card => title(card) === ${JSON.stringify(name)});
        const alias = cards.filter(card => card.querySelector('img')?.alt === ${JSON.stringify(name)} || card.querySelector('button[data-track-id="expert_summon_click"]')?.getAttribute('aria-label') === ${JSON.stringify(`召唤${name}`)});
        const related = cards.filter(card => title(card)?.includes(${JSON.stringify(name)}) || ${JSON.stringify(name)}.includes(title(card) || ''));
        const matches = exact.length ? exact : related.length === 1 ? related : alias.length === 1 ? alias : related;
        if (matches.length !== 1) return { names: matches.map(title) };
        const button = matches[0].querySelector('button[data-track-id="expert_summon_click"]');
        button.click(); return { selected: true };
      })()` ) as { selected?: boolean; names?: string[] };
      if (result.selected) return;
      if (result.names?.length) throw new Error(`WorkBuddy 专家匹配不唯一，请指定完整名称：${result.names.join("、")}`);
    }
    throw new Error(`未找到 WorkBuddy 专家：${name}`);
  }
  private async waitFor(expression: string, message: string): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression)) return;
      await sleep(200);
    }
    throw new Error(message);
  }
  private onMessage(raw: string): void { let message: { id?: number }; try { message = JSON.parse(raw) as { id?: number }; } catch { return; } if (message.id === undefined) return; const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id); pending.resolve(message); }
  private async cdp(method: string, params: Record<string, unknown> = {}): Promise<any> { if (!this.socket) throw new Error("WorkBuddy CDP 尚未连接"); const id = ++this.sequence; const result = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject })); this.socket.send(JSON.stringify({ id, method, params })); return Promise.race([result, sleep(this.timeoutMs).then(() => { throw new Error(`CDP ${method} 超时`); })]); }
  private async evaluate(expression: string): Promise<unknown> { const response = await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (response.result?.exceptionDetails) throw new Error(`WorkBuddy 页面 JS 异常：${JSON.stringify(response.result.exceptionDetails).slice(0, 300)}`); return response.result?.result?.value; }
}
