import { randomUUID } from "node:crypto";
import { recoverCdpDraft } from "../cdp-draft";

export const assistantMessageSelector = '[data-message-id][data-part-type="text"]:not([data-conversation-user-text="true"])';
export const inputSelector = '.chat-input-editor-text[contenteditable="true"]';

export interface AssistantMessage {
  id: string | null;
  text: string;
}

export function freshAssistantMessages(beforeIds: ReadonlySet<string>, messages: AssistantMessage[]): AssistantMessage[] {
  return messages.filter((message) => Boolean(message.id) && !beforeIds.has(message.id!) && Boolean(message.text?.trim()));
}

export function verifyQwenHeartbeatReply(expected: string, actual: string): true {
  if (!isQwenHeartbeatReplyComplete(actual, expected)) throw new Error(`真实对话心跳未通过：期望 ${expected}，实际 ${actual.slice(0, 120)}`);
  return true;
}

export function isQwenHeartbeatReplyComplete(reply: string, expected: string): boolean {
  return reply.trim() === expected;
}

export function isQwenApiUnavailableReply(reply: string): boolean {
  return /^(?:API|接口)\s*(?:暂时)?不可用[。.!！]?$/i.test(reply.trim());
}

/** 只识别桥接自己生成的健康检测提示，避免删除用户草稿。 */
export function isQwenBridgeHealthPrompt(text: string): boolean {
  return /^这是后台健康检测。请只回复 MAB_QWEN_[A-Z0-9]+，不要添加任何其它文字。$/.test(text.trim());
}

type Target = { type?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

export interface QwenCdpClientOptions {
  port?: number;
  subChatId?: string;
  chatId?: string;
  workspace?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  dataDir?: string;
}

export interface QwenClient {
  connect(): Promise<void>;
  close(): void;
  direct(text: string, timeoutMs?: number, signal?: AbortSignal, expectedReply?: string): Promise<string>;
  send(text: string): Promise<unknown>;
  connected(): boolean;
  healthCheck?(): Promise<void>;
  chatHeartbeat?(): Promise<void>;
  createSession?(name?: string): Promise<void>;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("请求已取消"));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("请求已取消"));
    }, { once: true });
  });
}

/** 千问桌面客户端的 CDP/tRPC 通信。 */
export class QwenCdpClient implements QwenClient {
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly options: Required<Pick<QwenCdpClientOptions, "port" | "subChatId" | "chatId" | "workspace" | "timeoutMs">> & Pick<QwenCdpClientOptions, "fetchImpl" | "dataDir">;

  constructor(options: QwenCdpClientOptions = {}) {
    this.options = {
      port: options.port ?? Number(process.env.QWEN_CDP_PORT ?? "9228"),
      subChatId: options.subChatId ?? process.env.QWEN_SUBCHAT ?? "muj55ep9426gudjw",
      chatId: options.chatId ?? process.env.QWEN_CHAT ?? "muj55ep9u6wbv0eo",
      workspace: options.workspace ?? `${process.env.APPDATA ?? ""}\\QwenWorkCN\\workspace`,
      timeoutMs: options.timeoutMs ?? 30_000,
      fetchImpl: options.fetchImpl,
      dataDir: options.dataDir,
    };
  }

  connected(): boolean { return this.socket?.readyState === WebSocket.OPEN; }

  async healthCheck(): Promise<void> {
    if (!this.socket) throw new Error("千问 CDP 尚未连接");
    const result = await this.evaluate(`(() => Boolean(window.electronTRPC && document.querySelector(${JSON.stringify(inputSelector)})))()`);
    if (result !== true) throw new Error("千问主页面或输入框无响应");
  }

  async chatHeartbeat(): Promise<void> {
    await this.healthCheck();
    const token = `MAB_QWEN_${randomUUID().slice(0, 8).toUpperCase()}`;
    const reply = await this.direct(`这是后台健康检测。请只回复 ${token}，不要添加任何其它文字。`, 45_000, undefined, token);
    verifyQwenHeartbeatReply(token, reply);
  }

  async createSession(_name?: string): Promise<void> {
    await this.ensureVisible();
    await this.recoverDraft();
    const snapshot = `(() => ({ url: location.href, messages: document.querySelectorAll('[data-message-id]').length, input: document.querySelector(${JSON.stringify(inputSelector)})?.innerText ?? null, blank: Boolean(document.querySelector('.new-task-model-selector')) }))()`;
    const before = await this.evaluate(snapshot) as { url: string; messages: number; input: string | null; blank: boolean };
    if (before.input?.trim()) throw new Error("千问输入框含有未发送内容，不能新建会话");
    if (before.input !== null && before.messages === 0 && before.blank) return;
    const clicked = await this.evaluate(`(() => { const button = document.querySelector('button[aria-label="新任务"]'); if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false; button.click(); return true; })()`);
    if (clicked !== true) throw new Error("千问新任务入口未找到或不可用");
    await this.waitFor(`(() => { const state = ${snapshot}; return state.input !== null && state.input.trim() === '' && state.messages === 0 && state.url !== ${JSON.stringify(before.url)}; })()`, "千问新会话状态校验失败");
  }

  async connect(): Promise<void> {
    if (this.connected()) return;
    this.close();
    const fetchImpl = this.options.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await fetchImpl(`http://127.0.0.1:${this.options.port}/json`, { signal: AbortSignal.timeout(this.options.timeoutMs) });
    } catch (error) {
      const code = (error as { cause?: { code?: string } })?.cause?.code ?? String(error);
      throw new Error(`无法连接千问办公 CDP 端口 ${this.options.port}（请先以 --remote-debugging-port=${this.options.port} 启动千问办公客户端）: ${code}`);
    }
    if (!response.ok) throw new Error(`CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Target[];
    const page = targets.find((target) => target.type === "page" && (target.url ?? "").includes("index.html#windowId=main"))
      ?? targets.find((target) => target.type === "page" && (target.url ?? "").includes("index.html"));
    if (!page?.webSocketDebuggerUrl) throw new Error(`未找到千问主窗口 target（客户端是否以 --remote-debugging-port=${this.options.port} 启动？）`);
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    this.socket = socket;
    socket.onmessage = (event) => this.onMessage(String(event.data));
    socket.onclose = () => { if (this.socket === socket) this.close(); };
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error("CDP WebSocket 连接超时")); }, this.options.timeoutMs);
        socket.onopen = () => { clearTimeout(timer); resolve(); };
        socket.onerror = () => { clearTimeout(timer); reject(new Error("CDP WebSocket 连接失败")); };
      });
      await this.evaluate(`(() => {
        if (!window.__ts_bridge_resps) {
          window.__ts_bridge_resps = [];
          window.electronTRPC.onMessage(message => window.__ts_bridge_resps.push(message));
        }
        return 'ok';
      })()`);
    } catch (error) { this.close(); throw error; }
  }

  close(): void {
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    for (const pending of this.pending.values()) pending.reject(new Error("CDP 已关闭"));
    this.pending.clear();
  }

  async send(text: string): Promise<unknown> {
    return this.trpc("agent.submitMessage", "mutation", {
      subChatId: this.options.subChatId,
      chatId: this.options.chatId,
      prompt: text,
      cwd: this.options.workspace,
    });
  }

  async direct(text: string, timeoutMs = 240_000, signal?: AbortSignal, expectedReply?: string): Promise<string> {
    if (expectedReply) {
      const draft = await this.evaluate(`document.querySelector(${JSON.stringify(inputSelector)})?.innerText ?? ''`);
      if (typeof draft === "string" && draft.trim() && !isQwenBridgeHealthPrompt(draft)) throw new Error("千问输入框有用户草稿，跳过后台健康检测");
    }
    await this.ensureVisible();
    await this.recoverDraft();
    const ready = await this.evaluate(`(() => { const input = document.querySelector(${JSON.stringify(inputSelector)}); return Boolean(input && !input.innerText.trim() && !document.querySelector('button[aria-label="停止生成"],button[aria-label="Stop generating"]')); })()`);
    if (!ready) throw new Error("千问输入框含有未发送内容或正在生成回复，未发送新消息");
    const snapshot = await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(assistantMessageSelector)})].map(element => ({ id: element.getAttribute('data-message-id'), text: element.innerText })))`) as string;
    const before = JSON.parse(snapshot || "[]") as AssistantMessage[];
    const beforeIds = new Set(before.map((message) => message.id).filter((id): id is string => Boolean(id)));
    const focused = await this.evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(inputSelector)});
      if (!element) return false;
      element.focus();
      return true;
    })()`);
    if (!focused) throw new Error("千问输入框未找到");
    await this.cdp("Input.insertText", { text });
    const sent = await this.evaluate(`(() => { const input = document.querySelector(${JSON.stringify(inputSelector)}); const button = document.querySelector('button[aria-label="发送消息"]'); if (!input || input.innerText.trim() !== ${JSON.stringify(text.trim())} || !button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false; button.click(); return true; })()`);
    if (sent !== true) throw new Error("千问发送按钮未就绪或输入校验失败，未发送消息");
    await this.waitFor(`(() => { const input = document.querySelector(${JSON.stringify(inputSelector)}); return Boolean(input && !input.innerText.trim()); })()`, "千问未确认消息已提交");
    let previousReply = "";
    let stablePolls = 0;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await wait(2_000, signal);
      const messagesJson = await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(assistantMessageSelector)})].map(element => ({ id: element.getAttribute('data-message-id'), text: element.innerText })))`) as string;
      const fresh = freshAssistantMessages(beforeIds, JSON.parse(messagesJson || "[]") as AssistantMessage[]);
      const reply = fresh.at(-1)?.text.trim() ?? "";
      stablePolls = reply && reply === previousReply ? stablePolls + 1 : 0;
      previousReply = reply;
      if (reply && stablePolls >= 3 && isQwenApiUnavailableReply(reply)) throw new Error("千问生成接口不可用");
      if (expectedReply ? isQwenHeartbeatReplyComplete(reply, expectedReply) && stablePolls >= 1 : reply && stablePolls >= 3) return reply;
    }
    throw new Error("千问办公 UI 超时未返回回复");
  }

  private onMessage(raw: string): void {
    let message: { id?: number };
    try { message = JSON.parse(raw) as { id?: number }; } catch { return; }
    if (message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.resolve(message);
  }

  private async ensureVisible(): Promise<void> {
    await this.evaluate(`(async () => {
      if (document.querySelector('button[aria-label="停止生成"],button[aria-label="Stop generating"]')) throw new Error('千问桌面端正在生成回复');
      // 隐藏窗口会暂停消息渲染，使桌面端的提交前检查一直等不到确认。
      if (document.hidden && typeof window.desktopApi?.focusMainWindow === 'function') await window.desktopApi.focusMainWindow();
    })()`);
  }

  private recoverDraft(): Promise<void> {
    return recoverCdpDraft(this.evaluate.bind(this), inputSelector, 'button[aria-label="停止生成"],button[aria-label="Stop generating"]', this.options.dataDir);
  }

  private async cdp(method: string, params: Record<string, unknown> = {}, timeoutMs = this.options.timeoutMs): Promise<any> {
    if (!this.socket) throw new Error("CDP 尚未连接");
    const id = ++this.sequence;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} 超时`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try { this.socket!.send(JSON.stringify({ id, method, params })); }
      catch (error) { this.pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }

  private async evaluate(expression: string): Promise<unknown> {
    const response = await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (response.result?.exceptionDetails) throw new Error(`页面 JS 异常: ${JSON.stringify(response.result.exceptionDetails).slice(0, 300)}`);
    return response.result?.result?.value;
  }

  private async trpc(path: string, type: "query" | "mutation", input: Record<string, unknown>): Promise<unknown> {
    const id = `ts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const operation = { id, type, path, input: { json: input, meta: {} } };
    await this.evaluate(`(() => { window.electronTRPC.sendMessage({ method: 'request', operation: ${JSON.stringify(operation)} }); return 'sent'; })()`);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await wait(400);
      const encoded = await this.evaluate(`(() => {
        const list = window.__ts_bridge_resps ?? [];
        const index = list.findIndex(message => message && message.id === ${JSON.stringify(id)});
        if (index < 0) return null;
        const [message] = list.splice(index, 1);
        return JSON.stringify(message);
      })()`);
      if (encoded && encoded !== "null") return JSON.parse(String(encoded));
    }
    throw new Error(`tRPC ${path} 超时`);
  }

  private async waitFor(expression: string, message: string): Promise<void> {
    const deadline = Date.now() + this.options.timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression)) return;
      await wait(200);
    }
    throw new Error(message);
  }
}
