import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AgentAttachment, AgentResponse } from "../../agent";
import { attachmentFilename, validateAttachments } from "../../attachments";
import { validSession, type ChatgptSession } from "./session-store";
import { recoverCdpDraft } from "../cdp-draft";

type Target = { type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

export interface ChatgptClient {
  connect(): Promise<void>;
  close(): void;
  connected(): boolean;
  readonly attachmentInput?: boolean;
  direct(text: string, timeoutMs?: number, attachments?: readonly AgentAttachment[]): Promise<string | AgentResponse>;
  listSessions?(): Promise<ChatgptSession[]>;
  activeSession?(): Promise<ChatgptSession | undefined>;
  switchSession?(session: ChatgptSession): Promise<void>;
  createSession?(name?: string): Promise<ChatgptSession | undefined>;
}

export interface ChatgptCdpOptions {
  port?: number;
  timeoutMs?: number;
  dataDir?: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: URL) => WebSocket;
  ssh?: SshOptions;
}

export interface SshOptions {
  host: string;
  user: string;
  port?: number;
  keyPath?: string;
  remotePort: number;
  localPort: number;
}

export const editorSelector = '[data-codex-composer="true"][contenteditable="true"]';
export const turnSelector = '[data-chatgpt-conversation-turn="true"]';
export const userBubbleSelector = "[data-user-message-bubble]";
const assistantMessageSelector = '[data-markdown-text-style="assistant-message"]';
const turnIdAttribute = "data-chatgpt-conversation-turn-id";
const contentUnitSelector = "[data-content-search-unit-key]";
const sendButtonSelector = 'button[aria-label="Send"], button[aria-label="发送"]';
const stopButtonSelector = 'button[aria-label="Stop"], button[aria-label="停止"]';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sidebarSelector = "[data-app-action-sidebar-thread-id]";
const newSessionSelector = 'button,[role="button"]';

export class ChatgptCdpClient implements ChatgptClient {
  readonly attachmentInput = true;
  private socket?: WebSocket;
  private tunnel?: ChildProcess;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: URL) => WebSocket;
  private readonly ssh?: SshOptions;
  private readonly dataDir?: string;

  constructor(options: ChatgptCdpOptions = {}) {
    this.port = options.port ?? options.ssh?.localPort ?? 9230;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url));
    this.ssh = options.ssh;
    this.dataDir = options.dataDir;
  }

  connected(): boolean { return Boolean(this.socket); }

  async listSessions(): Promise<ChatgptSession[]> {
    const entries = await this.evaluate(`(() => {
      return [...document.querySelectorAll(${JSON.stringify(sidebarSelector)})].map(item => ({
        id: item.getAttribute('data-app-action-sidebar-thread-id'),
        host: item.getAttribute('data-app-action-sidebar-thread-host-id'),
        title: item.getAttribute('data-app-action-sidebar-thread-title')
      }));
    })()`);
    if (!Array.isArray(entries)) throw new Error("ChatGPT 侧栏会话列表格式无效");
    return [...new Map(entries.filter(validSession).map(item => [JSON.stringify([item.host, item.id]), item])).values()];
  }

  async activeSession(): Promise<ChatgptSession | undefined> {
    const entry = await this.evaluate(`(() => {
      const item = document.querySelector('[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-active="true"]');
      return item ? {
        id: item.getAttribute('data-app-action-sidebar-thread-id'),
        host: item.getAttribute('data-app-action-sidebar-thread-host-id'),
        title: item.getAttribute('data-app-action-sidebar-thread-title')
      } : null;
    })()`);
    return validSession(entry) ? entry : undefined;
  }

  async switchSession(session: ChatgptSession): Promise<void> {
    await this.recoverDraft();
    const locate = `[...document.querySelectorAll(${JSON.stringify(sidebarSelector)})].find(item =>
      item.getAttribute('data-app-action-sidebar-thread-id') === ${JSON.stringify(session.id)}
      && item.getAttribute('data-app-action-sidebar-thread-host-id') === ${JSON.stringify(session.host)})`;
    const clicked = await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(editorSelector)});
      if (editor?.innerText.trim() || document.querySelector(${JSON.stringify(stopButtonSelector)})) {
        throw new Error('当前会话有未发送内容或正在生成回复，不能切换');
      }
      const item = ${locate};
      if (!item) return false;
      item.click();
      return true;
    })()`);
    if (!clicked) throw new Error("ChatGPT 侧栏中找不到目标会话");
    await this.waitFor(`(() => {
      const item = ${locate};
      return (item?.getAttribute('data-app-action-sidebar-thread-selected') === 'true' || item?.getAttribute('data-app-action-sidebar-thread-active') === 'true')
        && Boolean(document.querySelector(${JSON.stringify(editorSelector)}));
    })()`, "ChatGPT 会话切换未确认，未发送消息");
  }

  async createSession(_name?: string): Promise<ChatgptSession | undefined> {
    await this.recoverDraft();
    const before = await this.activeSession();
    const state = await this.evaluate(`JSON.stringify({ editor: document.querySelector(${JSON.stringify(editorSelector)})?.innerText ?? null, turns: document.querySelectorAll(${JSON.stringify(turnSelector)}).length, generating: Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)})) })`);
    const initial = JSON.parse(String(state)) as { editor: string | null; turns: number; generating: boolean };
    if (initial.editor?.trim() || initial.generating) throw new Error("ChatGPT 当前有未发送内容或正在生成回复，不能新建会话");
    const clicked = await this.evaluate(`(() => {
      const labels = /^(?:新聊天|新对话|new chat|new conversation)$/i;
      const item = [...document.querySelectorAll(${JSON.stringify(newSessionSelector)})].find((node) => {
        const label = [node.getAttribute('aria-label'), node.getAttribute('title'), node.textContent].filter(Boolean).join(' ').trim();
        return labels.test(label);
      });
      if (!item || item.getAttribute('disabled') !== null || item.getAttribute('aria-disabled') === 'true') return false;
      item.click();
      return true;
    })()`);
    if (!clicked) throw new Error("ChatGPT 新聊天入口未找到或不可用");
    await this.waitFor(`(() => {
      const selected = document.querySelector('[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-active="true"]');
      const id = selected?.getAttribute('data-app-action-sidebar-thread-id');
      const beforeId = ${JSON.stringify(before?.id ?? null)};
      const editor = document.querySelector(${JSON.stringify(editorSelector)});
      const turns = document.querySelectorAll(${JSON.stringify(turnSelector)}).length;
      return Boolean(editor && !editor.innerText.trim() && turns === 0 && (!beforeId || id !== beforeId));
    })()`, "ChatGPT 新会话状态校验失败");
    return this.activeSession();
  }

  async connect(): Promise<void> {
    if (this.socket) return;
    try {
      if (this.ssh) {
        await this.startTunnel();
      }
      const page = await this.findPage();
      if (!page.webSocketDebuggerUrl) throw new Error("ChatGPT CDP target 缺少 WebSocket 地址");
      const socketUrl = new URL(page.webSocketDebuggerUrl);
      if (this.ssh) {
        socketUrl.hostname = "127.0.0.1";
        socketUrl.port = String(this.port);
      }

      const socket = this.webSocketFactory(socketUrl);
      this.socket = socket;
      let opened = false;
      let rejectOpening: ((error: Error) => void) | undefined;
      socket.onmessage = (event) => this.onMessage(String(event.data));
      socket.onclose = () => {
        if (this.socket === socket) {
          this.socket = undefined;
          this.tunnel?.kill();
          this.tunnel = undefined;
        }
        if (!opened) rejectOpening?.(new Error("ChatGPT CDP WebSocket 连接已关闭"));
        this.rejectPending(new Error("ChatGPT CDP 连接已关闭"));
      };
      await new Promise<void>((resolve, reject) => {
        rejectOpening = reject;
        const timer = setTimeout(() => reject(new Error("ChatGPT CDP WebSocket 连接超时")), this.timeoutMs);
        socket.onopen = () => {
          opened = true;
          clearTimeout(timer);
          resolve();
        };
        socket.onerror = () => {
          clearTimeout(timer);
          reject(new Error("ChatGPT CDP WebSocket 连接失败"));
        };
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private async findPage(): Promise<Target> {
    const deadline = Date.now() + this.timeoutMs;
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        const response = await this.fetchImpl(`http://127.0.0.1:${this.port}/json`, {
          signal: AbortSignal.timeout(Math.min(this.timeoutMs, 3_000)),
        });
        if (!response.ok) throw new Error(`ChatGPT CDP /json HTTP ${response.status}`);
        const targets = await response.json() as Target[];
        const page = targets.find((target) => target.type === "page" && (
          /chatgpt|codex/i.test(`${target.title} ${target.url}`)
          || target.url === "app://-/index.html"
        ));
        if (page?.webSocketDebuggerUrl) return page;
        last = new Error(`未找到 ChatGPT/Codex 页面 target（端口 ${this.port}）`);
      } catch (error) {
        last = error;
      }
      await sleep(500);
    }
    throw new Error(`ChatGPT CDP 连接超时：${last instanceof Error ? last.message : String(last ?? "端口不可达")}`, { cause: last });
  }

  close(): void {
    this.socket?.close();
    this.socket = undefined;
    this.tunnel?.kill();
    this.tunnel = undefined;
    this.rejectPending(new Error("ChatGPT CDP 已关闭"));
  }

  async direct(text: string, timeoutMs = 240_000, attachments?: readonly AgentAttachment[]): Promise<string | AgentResponse> {
    validateAttachments(attachments);
    const slot = `__agentBridgeChatgpt_${randomUUID().replaceAll("-", "")}`;
    try {
      return await this.directTurn(text, timeoutMs, attachments, slot);
    } finally {
      if (attachments?.length) await this.evaluate(`(async () => {
        const state = globalThis[${JSON.stringify(slot)}];
        if (!state) return;
        try { await Promise.all(state.paths.map(path => state.services.workspaceFiles.releaseTemporaryFile({ path }))); }
        finally { delete globalThis[${JSON.stringify(slot)}]; }
      })()`);
    }
  }

  private async directTurn(text: string, timeoutMs: number, attachments: readonly AgentAttachment[] | undefined, slot: string): Promise<string | AgentResponse> {
    await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(editorSelector)}))`, "ChatGPT 桌面端输入框未就绪");
    await this.recoverDraft();
    const beforeTurnsJson = await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(turnSelector)})].map(turn => ({ id: turn.getAttribute(${JSON.stringify(turnIdAttribute)}), users: turn.querySelectorAll(${JSON.stringify(userBubbleSelector)}).length })))`);
    const beforeTurns = JSON.parse(String(beforeTurnsJson || "[]")) as Array<{ id: string | null; users: number }>;
    const beforeAssistantCount = Number(await this.evaluate(`document.querySelectorAll(${JSON.stringify(assistantMessageSelector)}).length`));

    const ready = await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(editorSelector)});
      if (!editor || editor.innerText.trim()) return false;
      const findButton = () => {
        for (let parent = editor; parent && parent !== document.body; parent = parent.parentElement) {
          const buttons = [...parent.querySelectorAll(${JSON.stringify(sendButtonSelector)})];
          if (buttons.length === 1) return buttons[0];
        }
        return null;
      };
      const button = findButton();
      if (!button) return false;
      editor.focus();
      return document.activeElement === editor;
    })()`);
    if (!ready) throw new Error("ChatGPT 输入框含有未发送内容，或桌面端发送按钮未就绪");

    if (attachments?.length) await this.injectAttachments(attachments, slot);
    await this.cdp("Input.insertText", { text });
    const inputMatches = await this.evaluate(`document.querySelector(${JSON.stringify(editorSelector)})?.innerText.trim() === ${JSON.stringify(text.trim())}`);
    if (!inputMatches) throw new Error("ChatGPT 输入内容校验失败，未发送消息");

    const sent = await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(editorSelector)});
      const findButton = () => {
        for (let parent = editor; parent && parent !== document.body; parent = parent.parentElement) {
          const buttons = [...parent.querySelectorAll(${JSON.stringify(sendButtonSelector)})];
          if (buttons.length === 1) return buttons[0];
        }
        return null;
      };
      const button = findButton();
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`);
    if (!sent) throw new Error("ChatGPT 桌面端发送按钮不可用，未确认消息已发送");

    const deadline = Date.now() + timeoutMs;
    let previous = "";
    let stable = 0;
    while (Date.now() < deadline) {
      await sleep(800);
      const raw = await this.evaluate(`(() => {
        const before = ${JSON.stringify(beforeTurns)};
        const turns = [...document.querySelectorAll(${JSON.stringify(turnSelector)})];
        const turn = turns.findLast((item, index) => {
          const id = item.getAttribute(${JSON.stringify(turnIdAttribute)});
          const oldIndex = before.findIndex(entry => entry.id === id);
          const old = oldIndex < 0 ? undefined : before[oldIndex];
          const users = item.querySelectorAll(${JSON.stringify(userBubbleSelector)});
          const fresh = oldIndex < 0 || index >= before.length || users.length > (old?.users ?? 0);
          return fresh && users.item(users.length - 1)?.innerText.trim() === ${JSON.stringify(text.trim())};
        });
        if (!turn) {
          const assistants = [...document.querySelectorAll(${JSON.stringify(assistantMessageSelector)})];
          const fallback = assistants.length > ${beforeAssistantCount}
            ? assistants.at(-1)?.innerText.trim() ?? ""
            : "";
          return JSON.stringify({ reply: fallback, active: Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)})) });
        }
        const user = turn.querySelectorAll(${JSON.stringify(userBubbleSelector)}).item(turn.querySelectorAll(${JSON.stringify(userBubbleSelector)}).length - 1);
        const unit = user?.closest(${JSON.stringify(contentUnitSelector)});
        const units = [...turn.querySelectorAll(${JSON.stringify(contentUnitSelector)})];
        const index = unit ? units.indexOf(unit) : -1;
        const replies = index < 0 ? [] : units.slice(index + 1).map(item => item.innerText.trim()).filter(Boolean);
        const legacyReplies = [...turn.querySelectorAll('[data-message-author-role="assistant"]')].map(item => item.innerText.trim()).filter(Boolean);
        const reply = replies.at(-1) ?? legacyReplies.at(-1) ?? "";
        const active = Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)}));
        return JSON.stringify({ reply, active });
      })()`);
      const state = JSON.parse(String(raw)) as { reply: string; active: boolean };
      const reply = state.reply.trim();
      stable = reply && reply === previous ? stable + 1 : 0;
      previous = reply;
      if (reply && stable >= 2 && !state.active) return reply;
    }
    throw new Error("ChatGPT UI 回复超时");
  }

  private async startTunnel(): Promise<void> {
    const ssh = this.ssh!;
    const args = [
      "-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=10",
      "-L", `${ssh.localPort}:127.0.0.1:${ssh.remotePort}`, "-p", String(ssh.port ?? 22),
    ];
    if (ssh.keyPath) args.push("-i", ssh.keyPath);
    args.push(`${ssh.user}@${ssh.host}`);
    this.tunnel = spawn("ssh", args, { stdio: "ignore", windowsHide: true });
    const tunnel = this.tunnel;
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      const fail = (error: Error) => {
        if (!ready) reject(error);
        else if (this.tunnel === tunnel) {
          this.tunnel = undefined;
          this.socket?.close();
          this.socket = undefined;
          this.rejectPending(error);
        }
      };
      const timer = setTimeout(() => {
        ready = true;
        resolve();
      }, 500);
      tunnel.once("error", (error) => {
        clearTimeout(timer);
        fail(error);
      });
      tunnel.once("exit", () => {
        clearTimeout(timer);
        fail(new Error("SSH CDP 隧道已关闭，请检查远程连接"));
      });
    });
  }

  private recoverDraft(): Promise<void> {
    return recoverCdpDraft(this.evaluate.bind(this), editorSelector, stopButtonSelector, this.dataDir);
  }

  private async injectAttachments(items: readonly AgentAttachment[], slot: string): Promise<void> {
    const files = items.map(item => ({ filename: attachmentFilename(item.filename), contentType: item.contentType, data: Buffer.from(item.data).toString("base64") }));
    await this.evaluate(`(async () => {
      const editor = document.querySelector(${JSON.stringify(editorSelector)});
      if (!editor || document.querySelector('button[aria-label^="Remove "]')) throw new Error('ChatGPT 输入框已有附件或未就绪，未发送消息');
      const entry = [...document.scripts].find(script => /\/assets\/index-[^/]+\.js$/.test(script.src));
      if (!entry) throw new Error('ChatGPT 桌面原生接口入口未找到');
      const source = await (await fetch(entry.src)).text();
      const rpc = source.match(/["'](\.\/rpc-[\w-]+\.js)["']/);
      if (!rpc) throw new Error('ChatGPT 桌面原生附件接口未找到');
      const { appServices: services } = await import(new URL(rpc[1], entry.src).href);
      const state = { services, paths: [] }; globalThis[${JSON.stringify(slot)}] = state;
      const transfer = new DataTransfer();
      for (const item of ${JSON.stringify(files)}) {
        const binary = atob(item.data); const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        const result = await services.workspaceFiles.createTemporaryFile({ bytes, fileName: item.filename });
        if (!result?.path) throw new Error('ChatGPT 临时附件创建失败');
        state.paths.push(result.path);
        const file = new File([bytes], item.filename, { type: item.contentType });
        Object.defineProperty(file, 'path', { value: result.path }); transfer.items.add(file);
      }
      editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
    })()`);
    await this.waitFor(`(() => {
      const names = ${JSON.stringify(files.map(file => `Remove ${file.filename}`))};
      const current = [...document.querySelectorAll('button[aria-label^="Remove "]')].map(node => node.getAttribute('aria-label'));
      return current.length === names.length && names.every(name => current.filter(value => value === name).length === names.filter(value => value === name).length);
    })()`, "ChatGPT 附件上传未确认");
  }

  private async waitFor(expression: string, message: string): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression)) return;
      await sleep(200);
    }
    throw new Error(message);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private onMessage(raw: string): void {
    let message: { id?: number; error?: { message?: string } };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message ?? "CDP 调用失败"));
    else pending.resolve(message);
  }

  private async cdp(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!this.socket) throw new Error("ChatGPT CDP 尚未连接");
    const id = ++this.sequence;
    const socket = this.socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  private async evaluate(expression: string): Promise<unknown> {
    const response = await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (response.result?.exceptionDetails) {
      throw new Error(`ChatGPT 页面 JS 异常：${JSON.stringify(response.result.exceptionDetails).slice(0, 300)}`);
    }
    return response.result?.result?.value;
  }
}
