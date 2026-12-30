import type { DesktopCdpConnection, DesktopCdpOptions } from "../../desktop-cdp";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AgentAttachment, AgentResponse } from "../../agent";
import type { SessionHistoryTurn } from "../../session-history";
import { attachmentFilename, detectImageContentType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../../attachments";
import { validSession, type ChatgptSession } from "./session-store";
import { recoverCdpDraft } from "../cdp-draft";
import { buildControlProbeExpression, buildControlSelector } from "../../desktop-layouts/controls";
import type { LayoutIdentity, LayoutOperation, LayoutProbe, LayoutProfile } from "../../desktop-layouts/profile";

type Target = { type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
type ArtifactMessage = { conversationId: string; messageId: string };

export function chatgptAttachmentPath(href: string, outputDirectory: string): string | undefined {
  let path: string;
  try {
    if (decodeURIComponent(href).split(/[\\/]/).some(part => part === "." || part === "..")) return;
    if (href.startsWith("file://")) {
      const url = new URL(href);
      if (url.hostname || url.search || url.hash || url.username || url.password) return;
      path = decodeURIComponent(url.pathname);
    } else if (href.startsWith("sandbox:/")) path = decodeURIComponent(href.slice("sandbox:".length));
    else if (href.startsWith("/") || /^[a-z]:\//i.test(href)) path = decodeURIComponent(href);
    else return;
  } catch { return; }
  if (/[%?#\u0000-\u001f\u007f]/.test(path) || path.startsWith("//") || path.includes("\\")) return;
  if (path.split("/").some(part => part === "." || part === "..")) return;
  const normalized = /^\/[a-z]:\//i.test(path) ? path.slice(1) : path;
  const unixRoot = `/tmp/${outputDirectory}/`;
  const windowsRoot = normalized.match(/^[a-z]:\/Users\/[^/]+\/AppData\/Local\/Temp\//i)?.[0];
  const prefix = normalized.startsWith(unixRoot) ? unixRoot : windowsRoot && normalized.startsWith(`${windowsRoot}${outputDirectory}/`) ? `${windowsRoot}${outputDirectory}/` : undefined;
  if (!prefix || normalized.slice(prefix.length).split("/").some(part => !part || part.startsWith("."))) return;
  return normalized;
}

export interface ChatgptClient {
  desktopIdentity?(): Promise<LayoutIdentity | undefined>;
  captureLayout?(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined>;
  probeLayout?(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe>;
  setLayoutProfile?(profile?: LayoutProfile): void;
  connect(signal?: AbortSignal): Promise<void>;
  healthCheck?(): Promise<void>;
  close(): void;
  connected(): boolean;
  setPort?(port: number): void;
  readonly attachmentInput?: boolean;
  direct(text: string, timeoutMs?: number, attachments?: readonly AgentAttachment[], signal?: AbortSignal, preserveDraft?: boolean, expectedSession?: ChatgptSession | null, expectedBlankTaskToken?: string): Promise<string | AgentResponse>;
  listSessions?(): Promise<ChatgptSession[]>;
  activeSession?(): Promise<ChatgptSession | undefined>;
  switchSession?(session: ChatgptSession, preserveDraft?: boolean): Promise<void>;
  createSession?(name?: string, preserveDraft?: boolean): Promise<ChatgptSession | undefined>;
  blankTaskToken?(): Promise<string | undefined>;
  historyBusy?(): Promise<boolean>;
  readSessionHistory?(session: ChatgptSession): Promise<{ supported: true; turns: SessionHistoryTurn[]; complete: boolean; missingReasons: string[] } | { supported: false; reason: string }>;
}

export interface ChatgptCdpOptions {
  port?: number;
  timeoutMs?: number;
  connectionTimeoutMs?: number;
  dataDir?: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: URL) => WebSocket;
  ssh?: SshOptions;
  createCdp?: (options: DesktopCdpOptions) => DesktopCdpConnection;
  windowsExecutable?: DesktopCdpOptions["windowsExecutable"];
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
const stopButtonSelector = currentSelector('button[aria-label="Stop"], button[aria-label="停止"]');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sidebarSelector = "[data-app-action-sidebar-thread-id]";
const newSessionSelector = 'button,[role="button"]';

// Codex 首页会保留隐藏的旧会话及输入框，定位必须排除这些缓存节点。
function currentSelector(selector: string): string {
  const hidden = ':is([hidden],[aria-hidden="true"],[inert],[style*="display: none"],[style*="display:none"])';
  return `:is(${selector}):not(${hidden}, ${hidden} *)`;
}

export class ChatgptCdpClient implements ChatgptClient {
  readonly attachmentInput = true;
  private layoutProfile?: LayoutProfile;
  // 已证明的正式 ID 对外保持稳定，侧栏尚未替换临时 ID 时只在当前客户端内保留定位别名。
  private readonly sessionAliases = new Map<string, string>();
  private normalizeSession(session: ChatgptSession): ChatgptSession {
    const id = session.host === "local" ? this.sessionAliases.get(session.id) : undefined;
    return id ? { ...session, id } : session;
  }
  private sidebarIds(session: ChatgptSession): string[] {
    return [session.id, ...[...this.sessionAliases].filter(([, id]) => session.host === "local" && id === session.id).map(([id]) => id)];
  }
  setLayoutProfile(profile?: LayoutProfile): void {
    if (profile && profile.identity.pluginId !== "chatgpt") throw new Error("不能将其他插件布局应用到 ChatGPT");
    this.layoutProfile = profile ? structuredClone(profile) : undefined;
  }
  private selector(name: string, fallback: string): string { return currentSelector(this.layoutProfile?.controls[name] ? buildControlSelector(this.layoutProfile.controls[name]) : fallback); }
  async desktopIdentity(): Promise<LayoutIdentity | undefined> {
    if (!this.connected() || this.ssh) return;
    const ua = await this.evaluate("window.electronBridge?.desktopUserAgent || navigator.userAgent");
    const version = typeof ua === "string" ? /(?:Codex(?: Desktop)?|ChatGPT)\/([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)/.exec(ua)?.[1] : undefined;
    if (!version) return;
    return { pluginId: "chatgpt", desktopVersion: version, platform: /Windows NT/.test(String(ua)) ? "win32" : /Mac OS X/.test(String(ua)) ? "darwin" : "linux", channel: "stable", language: "zh-CN" };
  }
  async probeLayout(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe> {
    signal?.throwIfAborted(); const controls: LayoutProbe["controls"] = {};
    if (profile.identity.pluginId !== "chatgpt" || !this.connected() || this.ssh || !["chat", "attachment", "new-session", "resume-session"].includes(operation)) return { ok: false, reason: "ChatGPT 布局身份、连接或操作不符", controls };
    for (const name of ["input", "send"]) {
      if (!profile.controls[name]) return { ok: false, reason: `ChatGPT 布局缺少控件：${name}`, controls };
      controls[name] = await this.evaluate(buildControlProbeExpression(profile.controls[name], currentSelector(buildControlSelector(profile.controls[name])))) as LayoutProbe["controls"][string];
      signal?.throwIfAborted();
    }
    const nativeSession = await this.activeSession();
    const state = await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(currentSelector(buildControlSelector(profile.controls.input)))});
      const selected = [...document.querySelectorAll('[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-active="true"]')];
      const id = selected[0]?.getAttribute('data-app-action-sidebar-thread-id');
      const host = selected[0]?.getAttribute('data-app-action-sidebar-thread-host-id');
      const blank = selected.length === 0 && !document.querySelectorAll(${JSON.stringify(currentSelector(turnSelector + ', [data-content-search-turn-key]'))}).length;
      return { blank, matches: [...document.querySelectorAll(${JSON.stringify(currentSelector(buildControlSelector(profile.controls.input)))})].length,
        identity: selected.length === 1 && Boolean(id && host) && ${JSON.stringify(nativeSession ? this.sidebarIds(nativeSession) : [])}.includes(id) && host === ${JSON.stringify(nativeSession?.host ?? "")},
        draft: editor?.innerText?.replace(/[\\u200b\\ufeff]/g, '').trim() || '',
        busy: Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)})),
        attachments: Boolean(editor?.parentElement?.querySelector('[aria-label^="Remove "]')) };
    })()`) as { blank: boolean; matches: number; identity: boolean; draft: string; busy: boolean; attachments: boolean };
    signal?.throwIfAborted();
    const ok = Boolean((nativeSession ? state.identity : state.blank) && state.matches === 1 && !state.draft && !state.busy && !state.attachments) && Object.entries(controls).every(([name, item]) => item.matches === 1 && item.visible && (name === "send" || !item.blocked));
    return { ok, reason: ok ? "ChatGPT 侧栏会话身份和空闲状态通过只读检查" : "ChatGPT 草稿、生成、附件或原生会话身份检查未通过", controls };
  }
  async captureLayout(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined> {
    const identity = await this.desktopIdentity(); if (!identity) return;
    for (const label of ["Send", "发送"]) {
      const controls: LayoutProfile["controls"] = { input: { attributes: { "data-codex-composer": "true", contenteditable: "true" } }, send: { tag: "button", attributes: { "aria-label": label } } };
      const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity, revision: 1, min_plugin_version: "0.0.0", controls };
      if ((await this.probeLayout(profile, "chat", signal)).ok) return controls;
    }
  }
  private socket?: WebSocket;
  private tunnel?: ChildProcess;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private port: number;
  private readonly timeoutMs: number;
  private readonly connectionTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: URL) => WebSocket;
  private readonly ssh?: SshOptions;
  private readonly dataDir?: string;
  private readonly transport?: DesktopCdpConnection;
  private tunnelOpening?: Promise<void>;

  constructor(options: ChatgptCdpOptions = {}) {
    this.port = options.ssh?.localPort ?? options.port ?? 9230;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? Math.min(this.timeoutMs, 30_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url));
    this.ssh = options.ssh;
    this.dataDir = options.dataDir;
    this.transport = options.createCdp?.({
      label: "ChatGPT", port: this.port, forwardedPort: this.ssh?.remotePort, windowsExecutable: this.ssh ? undefined : options.windowsExecutable,
      fetchImpl: this.fetchImpl, webSocket: url => this.webSocketFactory(new URL(url)), select: targets => this.selectPage(targets),
      initialize: (signal, command) => this.waitForEditor(signal, command),
    });
  }

  connected(): boolean { return this.transport?.connected() ?? Boolean(this.socket); }
  setPort(port: number): void { this.transport?.setPort(port); this.port = port; }

  async healthCheck(): Promise<void> {
    if (await this.evaluate("document.readyState !== 'loading'") !== true) throw new Error("ChatGPT 页面尚未就绪");
  }

  async listSessions(): Promise<ChatgptSession[]> {
    const entries = await this.evaluate(`(() => {
      return [...document.querySelectorAll(${JSON.stringify(sidebarSelector)})].map(item => ({
        id: item.getAttribute('data-app-action-sidebar-thread-id'),
        host: item.getAttribute('data-app-action-sidebar-thread-host-id'),
        title: item.getAttribute('data-app-action-sidebar-thread-title')
      }));
    })()`);
    if (!Array.isArray(entries)) throw new Error("ChatGPT 侧栏会话列表格式无效");
    return [...new Map(entries.filter(validSession).map(item => this.normalizeSession(item)).map(item => [JSON.stringify([item.host, item.id]), item])).values()];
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
    return validSession(entry) ? this.normalizeSession(entry) : undefined;
  }

  async blankTaskToken(): Promise<string | undefined> {
    const token = randomUUID();
    return await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(this.selector("input", editorSelector))});
      if (!editor || editor.innerText.trim() || document.querySelector('[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-active="true"]') || document.querySelector(${JSON.stringify(stopButtonSelector)}) || document.querySelectorAll(${JSON.stringify(currentSelector(turnSelector + ', [data-content-search-turn-key]'))}).length) return undefined;
      const previous = globalThis.__agentBridgeChatgptBlankTask;
      if (previous?.editor === editor) return previous.token;
      previous?.clear();
      const reservation = { token: ${JSON.stringify(token)}, editor, clear: () => {
        if (reservation.sending) return;
        if (globalThis.__agentBridgeChatgptBlankTask === reservation) delete globalThis.__agentBridgeChatgptBlankTask;
        document.removeEventListener('click', reservation.clear, true);
      } };
      globalThis.__agentBridgeChatgptBlankTask = reservation;
      document.addEventListener('click', reservation.clear, true);
      return reservation.token;
    })()`) as string | undefined;
  }

  async historyBusy(): Promise<boolean> {
    return Boolean(await this.evaluate(`Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)}))`));
  }

  async readSessionHistory(session: ChatgptSession): Promise<{ supported: true; turns: SessionHistoryTurn[]; complete: boolean; missingReasons: string[] } | { supported: false; reason: string }> {
    if (!this.connected()) return { supported: false, reason: "ChatGPT CDP 当前未连接" };
    const before = await this.activeSession();
    if (!before || before.id !== session.id || before.host !== session.host) return { supported: false, reason: "当前活动会话身份与请求不一致" };
    if (await this.historyBusy()) return { supported: false, reason: "ChatGPT 正在生成回复，暂不读取历史" };
    const raw = await this.evaluate(`(() => {
      const selected = document.querySelector('[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-active="true"]');
      if (!${JSON.stringify(this.sidebarIds(session))}.includes(selected?.getAttribute('data-app-action-sidebar-thread-id'))
        || selected?.getAttribute('data-app-action-sidebar-thread-host-id') !== ${JSON.stringify(session.host)}) return { supported: false, reason: '读取期间活动会话身份发生变化' };
      if (document.querySelector(${JSON.stringify(stopButtonSelector)})) return { supported: false, reason: 'ChatGPT 正在生成回复，暂不读取历史' };
      const legacyTurns = [...document.querySelectorAll(${JSON.stringify(currentSelector(turnSelector))})];
      const turns = legacyTurns.length ? legacyTurns : [...document.querySelectorAll(${JSON.stringify(currentSelector('[data-content-search-turn-key]'))})];
      const output = [];
      const missingReasons = [];
      let chars = 0;
      const collect = (role, text) => {
        chars += text.length;
        if (chars > 60000) throw new Error('ChatGPT 会话正文超过 60,000 字符上限');
        output.push({ role, text });
      };
      for (const turn of turns) {
        const turnId = turn.getAttribute(${JSON.stringify(turnIdAttribute)}) || turn.getAttribute('data-content-search-turn-key');
        if (!turnId) {
          missingReasons.push('部分消息缺少可验证的 turn 身份');
          continue;
        }
        const users = [...turn.querySelectorAll(${JSON.stringify(userBubbleSelector)})];
        for (const item of users) {
          const body = item.querySelector('[data-markdown-text-tone="user-message"]');
          if (!body) {
            missingReasons.push('部分用户消息缺少专用正文标记，已跳过');
            continue;
          }
          const text = body.innerText?.trim();
          if (text) collect('user', text);
        }
        const assistants = [...turn.querySelectorAll(${JSON.stringify(assistantMessageSelector)})];
        for (const item of assistants) {
          const marker = item.closest('[data-response-annotation-target][data-response-annotation-conversation]');
          const excluded = item.closest('[data-message-author-role="tool"], [data-message-author-role="system"], [data-message-channel="analysis"], [data-message-channel="commentary"], [data-reasoning], [data-is-streaming="true"], [data-streaming="true"], [aria-busy="true"]');
          const text = item.innerText?.trim();
          if (marker?.getAttribute('data-response-annotation-conversation') === ${JSON.stringify(session.id.replace(/^local:/, ""))}
            && marker.getAttribute('data-response-annotation-target') && !excluded && text) collect('assistant', text);
        }
      }
      return { supported: true, turns: output, missingReasons };
    })()`);
    const after = await this.activeSession();
    if (!after || after.id !== session.id || after.host !== session.host) return { supported: false, reason: "读取期间活动会话身份发生变化" };
    if (await this.historyBusy()) return { supported: false, reason: "ChatGPT 正在生成回复，暂不读取历史" };
    const result = raw as { supported?: unknown; reason?: unknown; turns?: unknown; missingReasons?: unknown } | null;
    if (result?.supported === false && typeof result.reason === "string") return { supported: false, reason: result.reason };
    if (!result || !Array.isArray(result.turns) || !result.turns.every((turn: unknown) => {
      if (!turn || typeof turn !== "object") return false;
      const value = turn as Record<string, unknown>;
      return (value.role === "user" || value.role === "assistant") && typeof value.text === "string";
    })) {
      return { supported: false, reason: "ChatGPT 会话正文格式无法验证" };
    }
    const missingReasons = Array.isArray(result.missingReasons) ? result.missingReasons.filter((item): item is string => typeof item === "string") : [];
    missingReasons.push("仅包含当前页面已加载的可验证正文，页面虚拟化或未加载历史导致完整性无法确认");
    return { supported: true, turns: result.turns as SessionHistoryTurn[], complete: false, missingReasons };
  }

  async switchSession(session: ChatgptSession, preserveDraft = false): Promise<void> {
    if (!preserveDraft) { await this.waitForGeneration(); await this.recoverDraft(); }
    const locate = `[...document.querySelectorAll(${JSON.stringify(sidebarSelector)})].find(item =>
      ${JSON.stringify(this.sidebarIds(session))}.includes(item.getAttribute('data-app-action-sidebar-thread-id'))
      && item.getAttribute('data-app-action-sidebar-thread-host-id') === ${JSON.stringify(session.host)})`;
    const clicked = await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(this.selector("input", editorSelector))});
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
        && Boolean(document.querySelector(${JSON.stringify(this.selector("input", editorSelector))}));
    })()`, "ChatGPT 会话切换未确认，未发送消息");
  }

  async createSession(_name?: string, preserveDraft = false): Promise<ChatgptSession | undefined> {
    if (!preserveDraft) { await this.waitForGeneration(); await this.recoverDraft(); }
    const before = await this.activeSession();
    const state = await this.evaluate(`JSON.stringify({ editor: document.querySelector(${JSON.stringify(this.selector("input", editorSelector))})?.innerText ?? null, turns: document.querySelectorAll(${JSON.stringify(currentSelector(turnSelector + ', [data-content-search-turn-key]'))}).length, generating: Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)})) })`);
    const initial = JSON.parse(String(state)) as { editor: string | null; turns: number; generating: boolean };
    if (initial.editor?.trim() || initial.generating) throw new Error("ChatGPT 当前有未发送内容或正在生成回复，不能新建会话");
    const clicked = await this.evaluate(`(() => {
      if (document.querySelector(${JSON.stringify(this.selector("input", editorSelector))})?.innerText.trim() || document.querySelector(${JSON.stringify(stopButtonSelector)})) throw new Error('ChatGPT 当前有未发送内容或正在生成回复，不能新建会话');
      const labels = /^(?:新聊天|新对话|在项目外开启新聊天|new chat|new conversation)$/i;
      const item = [...document.querySelectorAll(${JSON.stringify(newSessionSelector)})].find((node) => {
        return [node.getAttribute('aria-label'), node.getAttribute('title'), node.textContent].some(label => label && labels.test(label.trim()));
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
      const editor = document.querySelector(${JSON.stringify(this.selector("input", editorSelector))});
      const turns = document.querySelectorAll(${JSON.stringify(currentSelector(turnSelector + ', [data-content-search-turn-key]'))}).length;
      return Boolean(editor && !editor.innerText.trim() && turns === 0 && (!beforeId || id !== beforeId));
    })()`, "ChatGPT 新会话状态校验失败");
    return this.activeSession();
  }

  async connect(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.transport) {
      if (this.ssh && (!this.tunnel || this.tunnelOpening)) {
        this.tunnelOpening ??= this.startTunnel().finally(() => { this.tunnelOpening = undefined; });
        await this.tunnelOpening;
        signal?.throwIfAborted();
      }
      const deadline = AbortSignal.timeout(this.connectionTimeoutMs);
      await this.transport.connect({ timeoutMs: this.connectionTimeoutMs,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline, attempts: Math.ceil(this.connectionTimeoutMs / 500),
        retryDelayMs: 500, retry: () => true,
      });
      return;
    }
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
        const timer = setTimeout(() => reject(new Error("ChatGPT CDP WebSocket 连接超时")), this.connectionTimeoutMs);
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
      await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(this.selector("input", editorSelector))}))`, "ChatGPT 桌面端界面输入框未就绪", this.connectionTimeoutMs);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private selectPage(targets: readonly Target[]): Target | undefined {
    return targets.find(target => target.type === "page" && (/chatgpt|codex/i.test(`${target.title} ${target.url}`) || target.url === "app://-/index.html"));
  }

  private async waitForEditor(signal: AbortSignal, command?: DesktopCdpConnection["command"]): Promise<void> {
    const expression = `Boolean(document.querySelector(${JSON.stringify(this.selector("input", editorSelector))}))`;
    while (!signal.aborted) {
      const value = command
        ? (await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, this.connectionTimeoutMs, signal)).result?.result?.value
        : await this.evaluate(expression);
      if (value === true) return;
      await sleep(100);
    }
    signal.throwIfAborted();
  }

  private async findPage(): Promise<Target> {
    const deadline = Date.now() + this.connectionTimeoutMs;
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        const response = await this.fetchImpl(`http://127.0.0.1:${this.port}/json`, {
          signal: AbortSignal.timeout(Math.min(this.connectionTimeoutMs, 3_000)),
        });
        if (!response.ok) throw new Error(`ChatGPT CDP /json HTTP ${response.status}`);
        const targets = await response.json() as Target[];
        const page = this.selectPage(targets);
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
    this.transport?.disconnect();
    this.socket?.close();
    this.socket = undefined;
    this.tunnel?.kill();
    this.tunnel = undefined;
    this.rejectPending(new Error("ChatGPT CDP 已关闭"));
  }

  async direct(text: string, timeoutMs = 240_000, attachments?: readonly AgentAttachment[], signal?: AbortSignal, preserveDraft = false, expectedSession?: ChatgptSession | null, expectedBlankTaskToken?: string): Promise<string | AgentResponse> {
    validateAttachments(attachments);
    const slot = `__agentBridgeChatgpt_${randomUUID().replaceAll("-", "")}`;
    const outputDirectory = `agent-bridge-chatgpt-${randomUUID()}`;
    const startedAt = Date.now();
    const instruction = `附件回传约定：如果本轮需要返回文件、图片或视频，请把要返回的文件副本写入本轮新建的临时目录（Linux/macOS：/tmp/${outputDirectory}；Windows：C:/Users/<当前用户>/AppData/Local/Temp/${outputDirectory}），并在最终回复给出文件链接。仅需文字时无需创建目录。`;
    let failure: unknown;
    try {
      return await this.directTurn(preserveDraft ? text : `${text} ${instruction}`, timeoutMs, attachments, slot, outputDirectory, startedAt, signal, preserveDraft, expectedSession, expectedBlankTaskToken);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (attachments?.length) {
        try { await this.evaluate(`(async () => {
          const state = globalThis[${JSON.stringify(slot)}];
          if (!state) return;
          state.observer?.disconnect();
          for (const button of state.buttons ?? []) if (button.isConnected) button.click();
          try { await Promise.all(state.paths.map(path => state.services.workspaceFiles.releaseTemporaryFile({ path }))); }
          finally { delete globalThis[${JSON.stringify(slot)}]; }
        })()`); }
        catch (cleanupError) {
          if (failure === undefined) throw cleanupError;
          throw new AggregateError([failure, cleanupError], `${failure instanceof Error ? failure.message : String(failure)}；临时附件清理失败`, { cause: failure });
        }
      }
    }
  }

  private async directTurn(text: string, timeoutMs: number, attachments: readonly AgentAttachment[] | undefined, slot: string, outputDirectory: string, startedAt: number, signal?: AbortSignal, preserveDraft = false, expectedSession?: ChatgptSession | null, expectedBlankTaskToken?: string): Promise<string | AgentResponse> {
    await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(this.selector("input", editorSelector))}))`, "ChatGPT 桌面端输入框未就绪");
    if (!preserveDraft) { await this.waitForGeneration(); await this.recoverDraft(); }
    const selected = `document.querySelector('[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-active="true"]')`;
    const matches = expectedSession === undefined ? "true" : expectedSession === null ? `!${selected}` : `${JSON.stringify(this.sidebarIds(expectedSession))}.includes((${selected})?.getAttribute('data-app-action-sidebar-thread-id')) && (${selected})?.getAttribute('data-app-action-sidebar-thread-host-id') === ${JSON.stringify(expectedSession.host)}`;
    const guard = `if (!(${matches})${expectedBlankTaskToken ? ` || globalThis.__agentBridgeChatgptBlankTask?.token !== ${JSON.stringify(expectedBlankTaskToken)} || globalThis.__agentBridgeChatgptBlankTask.editor !== document.querySelector(${JSON.stringify(this.selector("input", editorSelector))})` : ""}) throw new Error('ChatGPT 任务或空白页身份已变化，未输入或发送消息');`;
    const beforeTurnsJson = await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(currentSelector(turnSelector + ", [data-content-search-turn-key]"))})].map(turn => ({ id: turn.getAttribute(${JSON.stringify(turnIdAttribute)}) || turn.getAttribute('data-content-search-turn-key'), users: turn.querySelectorAll(${JSON.stringify(userBubbleSelector)}).length })))`);
    const beforeTurns = JSON.parse(String(beforeTurnsJson || "[]")) as Array<{ id: string | null; users: number }>;
    const beforeAssistantCount = Number(await this.evaluate(`document.querySelectorAll(${JSON.stringify(currentSelector(assistantMessageSelector))}).length`));
    const baseline = await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(currentSelector(assistantMessageSelector))})].map(node => {
      const message = node.closest('[data-response-annotation-target][data-response-annotation-conversation]');
      return message ? [message.getAttribute('data-response-annotation-conversation'), message.getAttribute('data-response-annotation-target')] : null;
    }).filter(Boolean))`);
    const beforeMessages = JSON.parse(String(baseline || "[]"));
    const origin = await this.activeSession();

    const ready = await this.evaluate(`(() => {
      ${guard}
      const editor = document.querySelector(${JSON.stringify(this.selector("input", editorSelector))});
      if (!editor || editor.innerText.trim() || document.querySelector('button[aria-label^="Remove "]')) return false;
      const findButton = () => {
        for (let parent = editor; parent && parent !== document.body; parent = parent.parentElement) {
          const buttons = [...parent.querySelectorAll(${JSON.stringify(this.selector("send", sendButtonSelector))})];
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
    signal?.throwIfAborted();
    if (preserveDraft) {
      const inserted = await this.evaluate(`(() => {
        ${guard}
        const editor = document.querySelector(${JSON.stringify(this.selector("input", editorSelector))});
        if (!editor) return false;
        const empty = () => !editor.innerText.trim();
        if (!empty()) return false;
        editor.focus();
        const selection = window.getSelection(); const range = document.createRange();
        range.selectNodeContents(editor); range.collapse(false);
        selection?.removeAllRanges(); selection?.addRange(range);
        if (!empty() || !(${matches})) return false;
        return document.execCommand('insertText', false, ${JSON.stringify(text)});
      })()`);
      if (!inserted) throw new Error("ChatGPT 输入框出现用户草稿、任务变化或输入失败，未覆盖草稿");
    } else {
      if (expectedSession !== undefined) await this.evaluate(`(() => { ${guard} })()`);
      await this.cdp("Input.insertText", { text });
    }
    const inputMatches = await this.evaluate(`document.querySelector(${JSON.stringify(this.selector("input", editorSelector))})?.innerText.trim() === ${JSON.stringify(text.trim())}`);
    if (!inputMatches) throw new Error("ChatGPT 输入内容校验失败，未发送消息");

    signal?.throwIfAborted();
    const sent = await this.evaluate(`(() => {
      ${guard}
      const editor = document.querySelector(${JSON.stringify(this.selector("input", editorSelector))});
      if (${preserveDraft} && editor?.innerText.trim() !== ${JSON.stringify(text.trim())}) throw new Error('ChatGPT 输入框出现或修改了用户草稿，未发送远程任务');
      const findButton = () => {
        for (let parent = editor; parent && parent !== document.body; parent = parent.parentElement) {
          const buttons = [...parent.querySelectorAll(${JSON.stringify(this.selector("send", sendButtonSelector))})];
          if (buttons.length === 1) return buttons[0];
        }
        return null;
      };
      const button = findButton();
      if (!button || button.disabled) return false;
      const reservation = ${expectedBlankTaskToken ? "globalThis.__agentBridgeChatgptBlankTask" : "undefined"};
      if (reservation) reservation.sending = true;
      try { button.click(); } finally { if (reservation) reservation.sending = false; }
      return true;
    })()`).catch(error => {
      if (!(error instanceof Error) || error.name !== "DesktopCdpTransportError") throw error;
      return true; // 发送可能已执行，只回查本轮新用户消息，不能再次点击。
    });
    if (!sent) throw new Error("ChatGPT 桌面端发送按钮不可用，未确认消息已发送");

    let deadline = Date.now() + timeoutMs;
    let previous = "";
    let stable = 0;
    let seenActive = false;
    let inactivePolls = 0;
    let verifiedSession = expectedSession ?? undefined;
    const evaluate = (expression: string) => this.transport
      ? this.transport.read(() => this.evaluate(expression), this.connectionTimeoutMs) : this.evaluate(expression);
    while (Date.now() < deadline || signal?.aborted) {
      await sleep(800);
      const raw = await evaluate(`(() => {
        const selected = ${selected};
        const sidebarId = selected?.getAttribute('data-app-action-sidebar-thread-id');
        const host = selected?.getAttribute('data-app-action-sidebar-thread-host-id');
        const aliases = ${JSON.stringify(Object.fromEntries(this.sessionAliases))};
        const session = selected ? { id: host === 'local' ? aliases[sidebarId] ?? sidebarId : sidebarId, host, title: selected.getAttribute('data-app-action-sidebar-thread-title') } : undefined;
        const pinned = ${JSON.stringify(verifiedSession ?? null)};
        if (pinned && (session?.id !== pinned.id || session?.host !== pinned.host)${expectedBlankTaskToken ? ` || globalThis.__agentBridgeChatgptBlankTask?.token !== ${JSON.stringify(expectedBlankTaskToken)}` : ""}) throw new Error('ChatGPT 生成期间任务身份发生变化，未返回其他任务内容');
        const previous = new Set(${JSON.stringify(Array.isArray(beforeMessages) ? beforeMessages : [])}.map(item => JSON.stringify(item)));
        let hasArtifacts = false;
        const artifacts = [...document.querySelectorAll(${JSON.stringify(currentSelector(assistantMessageSelector))})].flatMap(node => {
          const message = node.closest('[data-response-annotation-target][data-response-annotation-conversation]');
          if (!message) return [];
          const conversationId = message.getAttribute('data-response-annotation-conversation');
          const messageId = message.getAttribute('data-response-annotation-target');
          if (!conversationId || !messageId || previous.has(JSON.stringify([conversationId, messageId]))) return [];
          hasArtifacts ||= Boolean(node.querySelector('a[href], img[src], video[src], source[src], [data-file-reference][data-prompt-link-href]'));
          return [{ conversationId, messageId }];
        });
        const before = ${JSON.stringify(beforeTurns)};
        const legacyTurns = [...document.querySelectorAll(${JSON.stringify(currentSelector(turnSelector))})];
        const turns = legacyTurns.length ? legacyTurns : [...document.querySelectorAll(${JSON.stringify(currentSelector('[data-content-search-turn-key]'))})];
        const userText = node => (node?.querySelector('[data-markdown-text-tone="user-message"]') ?? node)?.innerText.trim().replace(/\\s+/g, ' ');
        const expectedUserText = ${JSON.stringify(text.trim().replace(/\s+/g, " "))};
        const turn = turns.findLast((item, index) => {
          const id = item.getAttribute(${JSON.stringify(turnIdAttribute)}) || item.getAttribute('data-content-search-turn-key');
          const oldIndex = before.findIndex(entry => entry.id === id);
          const old = oldIndex < 0 ? undefined : before[oldIndex];
          const users = item.querySelectorAll(${JSON.stringify(userBubbleSelector)});
          const fresh = oldIndex < 0 || index >= before.length || users.length > (old?.users ?? 0);
          return fresh && userText(users.item(users.length - 1)) === expectedUserText;
        });
        if (!turn) {
          const assistants = [...document.querySelectorAll(${JSON.stringify(currentSelector(assistantMessageSelector))})];
          const fallback = assistants.length > ${beforeAssistantCount}
            ? assistants.at(-1)?.innerText.trim() ?? ""
            : "";
          const submitted = [...document.querySelectorAll(${JSON.stringify(currentSelector(userBubbleSelector))})].some(node => userText(node) === expectedUserText);
          return JSON.stringify({ reply: fallback, artifacts, hasArtifacts, submitted, active: Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)})) });
        }
        const user = turn.querySelectorAll(${JSON.stringify(userBubbleSelector)}).item(turn.querySelectorAll(${JSON.stringify(userBubbleSelector)}).length - 1);
        const unit = user?.closest(${JSON.stringify(contentUnitSelector)});
        const units = [...turn.querySelectorAll(${JSON.stringify(contentUnitSelector)})];
        const index = unit ? units.indexOf(unit) : -1;
        const replies = index < 0 ? [] : units.slice(index + 1).map(item => item.innerText.trim()).filter(Boolean);
        const legacyReplies = [...turn.querySelectorAll('[data-message-author-role="assistant"]')].map(item => item.innerText.trim()).filter(Boolean);
        const assistantNodes = [...turn.querySelectorAll(${JSON.stringify(assistantMessageSelector)})];
        const assistantReplies = assistantNodes.filter(node => {
          const message = node.closest('[data-response-annotation-target][data-response-annotation-conversation]');
          return message && artifacts.some(item => item.conversationId === message.getAttribute('data-response-annotation-conversation') && item.messageId === message.getAttribute('data-response-annotation-target'))
            && !node.closest('[data-message-author-role="tool"], [data-message-author-role="system"], [data-message-channel="analysis"], [data-message-channel="commentary"], [data-reasoning]');
        }).map(node => node.innerText.trim()).filter(Boolean);
        const reply = assistantReplies.at(-1) ?? replies.at(-1) ?? legacyReplies.at(-1) ?? "";
        const active = Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)}));
        // Codex 侧栏可能保留临时 ID，只接受本轮新用户 turn 内唯一的新回复会话标记。
        const turnArtifacts = assistantNodes.flatMap(node => {
          const message = node.closest('[data-response-annotation-target][data-response-annotation-conversation]');
          const conversationId = message?.getAttribute('data-response-annotation-conversation');
          const messageId = message?.getAttribute('data-response-annotation-target');
          return conversationId && messageId ? [{ conversationId, messageId }] : [];
        });
        const provisional = session?.host === 'local' && /^local:client-new-thread:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(session.id);
        const provisionalIds = [...new Set(turnArtifacts.filter(item => artifacts.some(artifact => artifact.conversationId === item.conversationId && artifact.messageId === item.messageId)).map(item => item.conversationId))];
        const verifiedSession = session && artifacts.some(item => item.conversationId === session.id?.replace(/^local:/, '')) ? session
          : provisional && provisionalIds.length === 1 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(provisionalIds[0]) ? { ...session, id: 'local:' + provisionalIds[0] } : undefined;
        return JSON.stringify({ reply, active, artifacts, hasArtifacts, submitted: true, verifiedSession, sidebarId });
      })()`);
      const state = JSON.parse(String(raw)) as { reply: string; active: boolean; artifacts?: ArtifactMessage[]; hasArtifacts?: boolean; submitted?: boolean; verifiedSession?: ChatgptSession; sidebarId?: string };
      if (validSession(state.verifiedSession)) {
        verifiedSession = state.verifiedSession;
        if (state.sidebarId && state.sidebarId !== verifiedSession.id) this.sessionAliases.set(state.sidebarId, verifiedSession.id);
      }
      const reply = state.reply.trim();
      seenActive ||= state.active === true;
      inactivePolls = seenActive && state.submitted === true && state.active === false ? inactivePolls + 1 : 0;
      if (signal?.aborted && inactivePolls >= 2 && state.artifacts?.length && !reply && !state.hasArtifacts) {
        throw new Error("ChatGPT 请求已取消，已确认本轮桌面生成结束，未返回正文或附件");
      }
      const signature = JSON.stringify([reply, state.artifacts, state.hasArtifacts]);
      if (signature !== previous && (reply || state.hasArtifacts)) deadline = Date.now() + timeoutMs;
      stable = (reply || state.hasArtifacts) && signature === previous ? stable + 1 : 0;
      previous = signature;
      if ((reply || state.hasArtifacts) && stable >= 2 && !state.active) {
        if (expectedSession !== undefined && !verifiedSession) throw new Error("ChatGPT 首轮提交归属无法确认，未接受当前页面的其他任务内容");
        const output = state.hasArtifacts && state.artifacts?.length ? await this.readArtifacts(state.artifacts, origin, outputDirectory, startedAt, state.submitted) : [];
        if (expectedSession !== undefined) return { text: reply, ...(output.length ? { attachments: output } : {}), sessionId: JSON.stringify([verifiedSession!.host, verifiedSession!.id]) };
        if (output.length) return { text: reply, attachments: output };
        if (reply) return reply;
      }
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
        if (this.tunnel === tunnel) {
          this.tunnel = undefined;
          this.transport?.disconnect(error);
          this.socket?.close();
          this.socket = undefined;
          this.rejectPending(error);
        }
        if (!ready) reject(error);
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
    await this.evaluate(String.raw`(async () => {
      const editor = document.querySelector(${JSON.stringify(this.selector("input", editorSelector))});
      if (!editor || document.querySelector('button[aria-label^="Remove "]')) throw new Error('ChatGPT 输入框已有附件或未就绪，未发送消息');
      const entry = [...document.scripts].find(script => /\/assets\/index-[^/]+\.js$/.test(script.src));
      if (!entry) throw new Error('ChatGPT 桌面原生接口入口未找到');
      const source = await (await fetch(entry.src)).text();
      const rpc = source.match(/["'](\.\/rpc-[\w-]+\.js)["']/);
      if (!rpc) throw new Error('ChatGPT 桌面原生附件接口未找到');
      const { appServices: services } = await import(new URL(rpc[1], entry.src).href);
      const state = { services, paths: [], buttons: new Set(), observer: null }; globalThis[${JSON.stringify(slot)}] = state;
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
      const names = ${JSON.stringify(files.map(file => `Remove ${file.filename}`))};
      const capture = () => {
        for (const button of document.querySelectorAll('button[aria-label^="Remove "]')) {
          if (names.includes(button.getAttribute('aria-label'))) state.buttons.add(button);
        }
      };
      state.observer = new MutationObserver(capture);
      state.observer.observe(document.body, { childList: true, subtree: true });
      editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
      capture();
    })()`);
    await this.waitFor(`(() => {
      const names = ${JSON.stringify(files.map(file => `Remove ${file.filename}`))};
      const current = [...document.querySelectorAll('button[aria-label^="Remove "]')].map(node => node.getAttribute('aria-label'));
      const ready = current.length === names.length && names.every(name => current.filter(value => value === name).length === names.filter(value => value === name).length);
      if (ready) globalThis[${JSON.stringify(slot)}]?.observer?.disconnect();
      return ready;
    })()`, "ChatGPT 附件上传未确认");
  }

  private async readArtifacts(messages: ArtifactMessage[], origin: ChatgptSession | undefined, outputDirectory: string, startedAt: number, submitted = false): Promise<AgentAttachment[]> {
    const active = await this.activeSession();
    if (!origin || !active || active.host !== origin.host) throw new Error("ChatGPT 附件所属会话无法确认");
    if (active.id !== origin.id) throw new Error("ChatGPT 会话已变化，未读取输出附件");
    let conversationId = active.id.replace(/^local:/, "");
    if (conversationId.startsWith("client-new-thread:")) {
      const ids = [...new Set(messages.map(message => message.conversationId))];
      if (active.id !== origin.id || !submitted || ids.length !== 1 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(ids[0])) throw new Error("ChatGPT 新会话身份尚未确认，未读取输出附件");
      conversationId = ids[0];
    }
    const scoped = messages.filter(message => typeof message.conversationId === "string" && typeof message.messageId === "string"
      && message.conversationId === conversationId);
    const sessionGuard = `const selected = document.querySelector('[data-app-action-sidebar-thread-selected="true"], [data-app-action-sidebar-thread-active="true"]');
      if (!${JSON.stringify(this.sidebarIds(active))}.includes(selected?.getAttribute('data-app-action-sidebar-thread-id'))
        || selected?.getAttribute('data-app-action-sidebar-thread-host-id') !== ${JSON.stringify(active.host)}) throw new Error('ChatGPT 会话已变化，未读取输出附件');`;
    const references = await this.evaluate(`(() => {
      ${sessionGuard}
      const messages = ${JSON.stringify(scoped)};
      const references = [];
      for (const node of document.querySelectorAll(${JSON.stringify(currentSelector(assistantMessageSelector))})) {
        const message = node.closest('[data-response-annotation-target][data-response-annotation-conversation]');
        if (!message || !messages.some(item => item.conversationId === message.getAttribute('data-response-annotation-conversation') && item.messageId === message.getAttribute('data-response-annotation-target'))) continue;
        for (const link of node.querySelectorAll('a[href], img[src], video[src], source[src], [data-file-reference][data-prompt-link-href]')) {
          const href = link.getAttribute('href') ?? link.getAttribute('src') ?? link.getAttribute('data-prompt-link-href');
          if (href) references.push(href);
        }
      }
      return references;
    })()`) as string[];
    const paths = [...new Set(references.map(href => chatgptAttachmentPath(href, outputDirectory)).filter((path): path is string => Boolean(path)))];
    if (paths.length > MAX_ATTACHMENTS) throw new Error("单条消息最多包含 8 个附件");
    const output: AgentAttachment[] = [];
    let total = 0;
    for (const path of paths) {
      const fileSlot = `__agentBridgeChatgptOutput_${randomUUID().replaceAll("-", "")}`;
      let file: { contentsBase64: string; size: number; mimeType?: string };
      let readFailure: unknown;
      try {
        const metadata = await this.evaluate(`(async () => {
        ${sessionGuard}
        globalThis[${JSON.stringify(fileSlot)}] = '';
        const call = (name, params) => new Promise((resolve, reject) => {
          const requestId = crypto.randomUUID();
          const finish = () => { clearTimeout(timer); window.removeEventListener('message', receive); };
          const receive = event => {
            const response = event.data;
            if ((event.source !== window && !(event.source === null && event.origin === '')) || response?.type !== 'fetch-response' || response.requestId !== requestId) return;
            finish();
            if (response.responseType !== 'success' || response.status !== 200) { reject(new Error('ChatGPT 输出附件读取失败')); return; }
            try { resolve(JSON.parse(response.bodyJsonString)); } catch { reject(new Error('ChatGPT 输出附件响应无效')); }
          };
          const timer = setTimeout(() => { finish(); reject(new Error('ChatGPT 输出附件读取超时')); }, ${this.timeoutMs});
          window.addEventListener('message', receive);
          try { window.electronBridge.sendMessageFromView({ type: 'fetch', requestId, method: 'POST', url: 'vscode://codex/' + name, body: JSON.stringify(params) }); }
          catch (error) { finish(); reject(error); }
        });
        const params = { hostId: ${JSON.stringify(active.host)}, path: ${JSON.stringify(path)} };
        const metadata = await call('read-file-metadata', params);
        if (!metadata.isFile || !Number.isSafeInteger(metadata.sizeBytes) || metadata.sizeBytes <= 0) throw new Error('ChatGPT 输出附件元数据无效');
        if (!Number.isFinite(metadata.createdAtMs) || metadata.createdAtMs < ${startedAt - 5000}) throw new Error('ChatGPT 输出附件不是本轮创建的文件');
        if (metadata.sizeBytes > ${MAX_ATTACHMENT_BYTES}) throw new Error('单个附件不能超过 32 MiB');
        if (metadata.sizeBytes > ${MAX_TOTAL_ATTACHMENT_BYTES - total}) throw new Error('单条消息附件总大小不能超过 64 MiB');
        { ${sessionGuard} }
        const entry = [...document.scripts].find(script => /\\/assets\\/index-[^/]+\\.js$/.test(script.src));
        if (!entry) throw new Error('ChatGPT 桌面原生接口入口未找到');
        const source = await (await fetch(entry.src)).text();
        const rpc = source.match(/["'](\\.\\/rpc-[\\w-]+\\.js)["']/);
        if (!rpc) throw new Error('ChatGPT 桌面原生附件接口未找到');
        const { appServices: services } = await import(new URL(rpc[1], entry.src).href);
        { ${sessionGuard} }
        const file = await services.workspaceFiles.read({ ...params, representation: 'blob' });
        { ${sessionGuard} }
        if (globalThis[${JSON.stringify(fileSlot)}] !== '') throw new Error('ChatGPT 输出附件读取已取消');
        if (typeof file.blob !== 'string' || file.blob.length !== Math.ceil(metadata.sizeBytes / 3) * 4) throw new Error('ChatGPT 输出附件内容无效');
        globalThis[${JSON.stringify(fileSlot)}] = file.blob;
        return { length: file.blob.length, size: metadata.sizeBytes };
      })()`) as { length: number; size: number; mimeType?: string };
        if (!Number.isSafeInteger(metadata.length) || metadata.length <= 0 || metadata.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) throw new Error("ChatGPT 输出附件内容无效");
        const chunks: string[] = [];
        for (let offset = 0; offset < metadata.length; offset += 256 * 1024) {
          const chunk = await this.evaluate(`(() => { ${sessionGuard} return globalThis[${JSON.stringify(fileSlot)}]?.slice(${offset}, ${offset + 256 * 1024}); })()`);
          if (typeof chunk !== "string" || chunk.length !== Math.min(256 * 1024, metadata.length - offset)) throw new Error("ChatGPT 输出附件分块读取失败");
          chunks.push(chunk);
        }
        file = { ...metadata, contentsBase64: chunks.join("") };
      } catch (error) {
        readFailure = error;
        throw error;
      } finally {
        try { await this.evaluate(`delete globalThis[${JSON.stringify(fileSlot)}]`); }
        catch (cleanupError) {
          if (readFailure === undefined) throw cleanupError;
          throw new AggregateError([readFailure, cleanupError], `${readFailure instanceof Error ? readFailure.message : String(readFailure)}；输出附件缓存清理失败`, { cause: readFailure });
        }
      }
      if (typeof file.contentsBase64 !== "string" || file.contentsBase64.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) throw new Error("ChatGPT 输出附件内容无效");
      const data = Buffer.from(file.contentsBase64, "base64");
      if (data.toString("base64") !== file.contentsBase64 || data.byteLength !== file.size) throw new Error("ChatGPT 输出附件大小或编码不一致");
      const filename = attachmentFilename(path);
      const imageType = detectImageContentType(data);
      const types: Record<string, string> = { txt: "text/plain", md: "text/markdown", pdf: "application/pdf", json: "application/json", zip: "application/zip", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mp3: "audio/mpeg", wav: "audio/wav" };
      const contentType = imageType ?? file.mimeType ?? types[filename.split(".").at(-1)?.toLowerCase() ?? ""] ?? "application/octet-stream";
      output.push({ kind: imageType ? "image" : "file", data, filename, contentType });
      total += data.byteLength;
      validateAttachments(output);
    }
    return output;
  }

  private async waitFor(expression: string, message: string, timeoutMs = this.timeoutMs): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression)) return;
      await sleep(200);
    }
    throw new Error(message);
  }

  private waitForGeneration(): Promise<void> {
    return this.waitFor(`!Boolean(document.querySelector(${JSON.stringify(stopButtonSelector)}))`, "ChatGPT 桌面端仍在生成回复，等待超时；未清理输入或切换会话");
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
    if (this.transport) {
      const response = await this.transport.command(method, params, this.timeoutMs);
      if (response.error) throw new Error(response.error.message ?? "CDP 调用失败");
      return response;
    }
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
