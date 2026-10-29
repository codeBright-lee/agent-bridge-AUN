import { AgentOperationError, type AgentRequest, type AgentResponse } from "../../agent";
import type { WorkbuddyClient } from "../workbuddy/cdp-client";

const editorSelector = '[data-testid="v4-composer-input"]';
const paneSelector = '[data-testid="v4-pane-shell-workspace-main"]';
const sessionSelector = '[data-testid="v4-session-pane-workspace-main"]';
const sendSelector = '[data-testid="v4-composer-send"]';
const busySelector = 'button[aria-label="停止生成"],button[aria-label="停止"],button[aria-label="Stop generating"],[data-testid="chat-loading"],[data-query-row-id][data-running="true"]';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Snapshot = {
  sessionId?: string; editor: boolean; draft: string; running: boolean; send: boolean; error: string;
  completed: boolean;
  rows: Array<{ id: string; role: "user" | "assistant"; text: string; finished?: boolean }>;
};

// shortcut: 依据 ZCode v4 的可测试 DOM 适配，桌面改版时需重新完成真机验收。
export const zcodeSnapshotScript = `(() => {
  const root = document.querySelector(${JSON.stringify(paneSelector)});
  const editor = root?.querySelector(${JSON.stringify(editorSelector)});
  const running = root?.closest('[data-testid="side-pane-full-view-host"]')?.getAttribute('data-running');
  const id = root?.querySelector(${JSON.stringify(sessionSelector)})?.getAttribute('data-session-id');
  const rows = [...(root?.querySelectorAll('[data-row-id]') || [])].flatMap(row => {
    const user = row.querySelector('[data-v4-user-input-collapsible-content]');
    const assistant = row.classList.contains('group/assistant-row') && row.querySelector('[data-conversation-selectable="true"]');
    const content = user || assistant;
    const id = row.getAttribute('data-row-id');
    return content && id ? [{ id, role: user ? 'user' : 'assistant', text: content.innerText.trim(),
      ...(assistant ? { finished: Boolean(root.querySelector('[data-testid="v4-feedback-like-' + id + '"]')) } : {}) }] : [];
  });
  return {
    sessionId: id && id !== 'draft' ? id : undefined,
    editor: Boolean(editor), draft: editor?.innerText.replace(/[\\uFEFF\\u200B]/g, '').trim() || '',
    running: running === 'true' || Boolean(root?.querySelector(${JSON.stringify(busySelector)})),
    send: Boolean(root?.querySelector(${JSON.stringify(sendSelector)})),
    error: root?.querySelector('[role="alert"],[data-testid="chat-error"],[data-testid="v4-session-quota-banner"]')?.innerText.trim() || '', rows,
    completed: running === 'false',
  };
})()`;

type Pending = { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout };
export interface ZcodeCdpOptions { port?: number; timeoutMs?: number; fetchImpl?: typeof fetch }

export class ZcodeCdpClient implements WorkbuddyClient {
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ZcodeCdpOptions = {}) {
    this.port = options.port ?? 9231;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }
  connected(): boolean { return this.socket?.readyState === WebSocket.OPEN; }

  async connect(): Promise<void> {
    if (this.connected()) return;
    this.close();
    const response = await this.fetchImpl(`http://127.0.0.1:${this.port}/json`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!response.ok) throw new Error(`ZCode CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Array<{ type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string }>;
    const page = Array.isArray(targets) ? targets.find(target => target.type === "page" && /zcode/i.test(`${target.title} ${target.url}`)) : undefined;
    if (!page?.webSocketDebuggerUrl) throw new Error(`未找到 ZCode 页面 target（端口 ${this.port}）`);
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    this.socket = socket;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ZCode CDP WebSocket 连接超时")), this.timeoutMs);
        const finish = (error?: Error) => { clearTimeout(timer); error ? reject(error) : resolve(); };
        socket.onopen = () => finish();
        socket.onerror = () => { finish(new Error("ZCode CDP WebSocket 连接失败")); if (this.socket === socket) this.close(); };
        socket.onclose = () => { finish(new Error("ZCode CDP 已断开")); if (this.socket === socket) this.close(); };
        socket.onmessage = event => {
          let message: any;
          try { message = JSON.parse(String(event.data)); } catch { return; }
          if (!message || typeof message !== "object") return;
          const pending = this.pending.get(message.id);
          if (!pending) return;
          this.pending.delete(message.id); clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error(`ZCode CDP 调用失败：${message.error.message ?? message.error.code}`));
          else pending.resolve(message.result);
        };
      });
    } catch (error) { this.close(); throw error; }
  }

  close(): void {
    const socket = this.socket;
    this.socket = undefined;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("ZCode CDP 已关闭")); }
    this.pending.clear();
    socket?.close();
  }

  async conversationId(): Promise<string | undefined> { return (await this.snapshot()).sessionId; }

  async createTask(): Promise<void> {
    if (!await this.clickIdle('[data-testid="task-new-button"]')) throw new Error("ZCode 新建任务入口未找到");
    await this.waitFor(async () => { const state = await this.snapshot(); return state.editor && !state.sessionId && !state.rows.length && !state.draft && !state.running; }, "ZCode 新任务状态校验失败");
  }

  async activateConversation(conversationId: string): Promise<void> {
    if (!conversationId.trim()) throw new Error("ZCode 会话标识不能为空");
    const selector = `[data-testid=${JSON.stringify(`task-item-${conversationId}`)}]`;
    if (!await this.clickIdle(selector)) throw new Error("ZCode 未找到原任务，请先在桌面任务列表中加载该任务");
    await this.waitFor(async () => (await this.snapshot()).sessionId === conversationId, "ZCode 原任务切换未完成");
  }

  async direct(text: string, timeoutMs?: number, expert?: string, newTask?: boolean): Promise<string> {
    return (await this.complete({ task: text, timeoutMs }, expert, newTask)).text;
  }

  async complete(request: AgentRequest, expert?: string, newTask = false, expectedConversationId?: string | null): Promise<AgentResponse> {
    let stage = "准备 ZCode 桌面任务";
    try {
      if (typeof request.task !== "string" || !request.task.trim()) throw new Error("ZCode 消息不能为空");
      if (request.attachments?.length) throw new Error("ZCode 当前仅支持文本消息");
      if (expert) throw new Error("ZCode 当前不支持 WorkBuddy 专家选择");
      request.signal?.throwIfAborted();
      if (newTask) await this.createTask();
      const before = await this.snapshot();
      this.assertIdle(before);
      if (expectedConversationId !== undefined && (before.sessionId ?? null) !== expectedConversationId) throw new Error("ZCode 桌面任务已切换，与逻辑会话预期任务不符，未输入消息");
      const beforeIds = new Set(before.rows.map(row => row.id));
      stage = "填写 ZCode 输入框";
      await this.evaluate(`document.querySelector(${JSON.stringify(paneSelector)}).querySelector(${JSON.stringify(editorSelector)}).focus()`);
      await this.cdp("Input.insertText", { text: request.task });
      const filled = await this.snapshot();
      if (filled.draft !== request.task.trim() || filled.sessionId !== before.sessionId) throw new Error("ZCode 输入内容或任务校验失败，未发送消息");
      request.signal?.throwIfAborted();
      stage = "向 ZCode 提交任务（尚未确认发送，请勿重复提交）";
      await this.waitFor(async () => Boolean(await this.evaluate(`(() => { const root = document.querySelector(${JSON.stringify(paneSelector)}); const button = root?.querySelector(${JSON.stringify(sendSelector)}); return button && !button.disabled; })()`)), "ZCode 发送按钮未就绪", request.signal);
      request.signal?.throwIfAborted();
      const sent = await this.evaluate(`(() => {
        const root = document.querySelector(${JSON.stringify(paneSelector)});
        const editor = root?.querySelector(${JSON.stringify(editorSelector)});
        const button = root?.querySelector(${JSON.stringify(sendSelector)});
        const id = root?.querySelector(${JSON.stringify(sessionSelector)})?.getAttribute('data-session-id');
        if (!button || button.disabled || root.closest('[data-testid="side-pane-full-view-host"]')?.getAttribute('data-running') === 'true' || root.querySelector(${JSON.stringify(busySelector)}) || editor?.innerText.trim() !== ${JSON.stringify(request.task.trim())} || (id && id !== 'draft' ? id : undefined) !== ${JSON.stringify(before.sessionId)}) return false;
        button.click(); return true;
      })()`);
      if (!sent) throw new Error("ZCode 页面或输入发生变化，未发送消息");
      stage = "等待 ZCode 回复（任务已提交，桌面未被停止，请勿重复提交）";
      const deadline = Date.now() + (request.timeoutMs ?? 3_600_000);
      let sessionId = before.sessionId;
      let previous = "";
      while (Date.now() < deadline) {
        request.signal?.throwIfAborted();
        await sleep(200);
        const current = await this.snapshot();
        request.signal?.throwIfAborted();
        if (current.error) throw new Error(current.error);
        if (sessionId && current.sessionId !== sessionId) throw new Error("ZCode 桌面任务已切换，未返回其他任务的消息");
        sessionId ??= current.sessionId;
        const userIndex = current.rows.findIndex(row => row.role === "user" && !beforeIds.has(row.id) && row.text === request.task.trim());
        const following = userIndex < 0 ? [] : current.rows.slice(userIndex + 1);
        if (following.some(row => row.role === "user")) throw new Error("ZCode 桌面追加了新的用户消息，未混入其他轮次回复");
        const reply = following.filter(row => row.role === "assistant" && !beforeIds.has(row.id)).at(-1);
        const completed = current.completed && reply?.finished;
        if (!current.running && current.send && completed && reply?.text && reply.text === previous) {
          return { text: reply.text };
        }
        previous = current.running || !completed ? "" : reply?.text ?? "";
      }
      throw new Error("ZCode 回复超时，未确认本轮任务完成；桌面任务未被停止，请勿重复提交");
    } catch (error) { throw new AgentOperationError("ZCODE_TASK_FAILED", stage, error); }
  }

  private assertIdle(state: Snapshot): void {
    if (state.error) throw new Error(state.error);
    if (!state.editor) throw new Error("ZCode 输入框未就绪，请先登录并打开主任务页面");
    if (state.draft) throw new Error("ZCode 有未发送的用户草稿，请先在桌面处理");
    if (state.running) throw new Error("ZCode 正在生成回复，请等待当前任务结束");
  }
  private async snapshot(): Promise<Snapshot> { return await this.evaluate(zcodeSnapshotScript) as Snapshot; }
  private async clickIdle(selector: string): Promise<boolean> {
    return await this.evaluate(`(() => {
      const state = ${zcodeSnapshotScript};
      if (state.error || !state.editor || state.draft || state.running) throw new Error('ZCode 有草稿、正在生成或页面未就绪，未切换任务');
      const item = document.querySelector(${JSON.stringify(selector)});
      if (!item || item.disabled || item.getAttribute('aria-disabled') === 'true') return false;
      item.click(); return true;
    })()`) as boolean;
  }
  private async waitFor(check: () => Promise<boolean>, message: string, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    do { signal?.throwIfAborted(); if (await check()) return; signal?.throwIfAborted(); await sleep(100); } while (Date.now() < deadline);
    throw new Error(message);
  }
  private async cdp(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!this.connected()) throw new Error("ZCode CDP 尚未连接");
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`ZCode CDP ${method} 超时`)); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket!.send(JSON.stringify({ id, method, params })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  private async evaluate(expression: string): Promise<unknown> {
    const result = await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(`ZCode 页面 JS 异常：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    return result.result?.value;
  }
}
