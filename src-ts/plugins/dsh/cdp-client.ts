import type { DesktopCdpConnection, DesktopCdpOptions } from "../../desktop-cdp";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import type { AgentAttachment, AgentRequest, AgentResponse } from "../../agent";
import { attachmentFilename, validateAttachments } from "../../attachments";
import { readPresentedFiles } from "../../dsh-agent";
import type { DshFailureDiagnostic, DshTaskState } from "./session-history";
import type { SessionHistoryTurn } from "../../session-history";
import { mabDshQuestion } from "./native-question";
import { buildControlProbeExpression, buildControlSelector } from "../../desktop-layouts/controls";
import type { DesktopLayoutsContext } from "../../desktop-layouts/service";
import type { LayoutIdentity, LayoutOperation, LayoutProbe, LayoutProfile } from "../../desktop-layouts/profile";

type Target = { type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve(value: any): void; reject(error: Error): void };
export type DshDeliveryState = { cwd: string; sequence: number; presented: Array<{ sequence: number; cwd?: string; paths: string[] }> };
export interface DshDesktopSession { id: string; title: string; active: boolean; updatedLabel?: string; }
export interface DshDesktopClient {
  desktopIdentity?(): Promise<LayoutIdentity | undefined>;
  captureLayout?(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined>;
  probeLayout?(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe>;
  setDesktopLayouts?(context?: DesktopLayoutsContext): void;
  connect(signal?: AbortSignal, sameTarget?: true): Promise<void>;
  setPort?(port: number): void;
  close(): void;
  connected(): boolean;
  healthCheck?(): Promise<void>;
  activeSession(): Promise<string>;
  createSession(forceNew?: boolean): Promise<string>;
  activateSession(sessionId: string): Promise<void>;
  listSessions?(): Promise<DshDesktopSession[]>;
  readSessionHistory?(sessionId: string): Promise<SessionHistoryTurn[]>;
  complete(request: AgentRequest): Promise<AgentResponse>;
}
export interface DshCdpOptions {
  createCdp?: (options: DesktopCdpOptions) => DesktopCdpConnection;
  windowsExecutable?: DesktopCdpOptions["windowsExecutable"];
  port?: number;
  pageUrlPrefix?: string;
  timeoutMs?: number;
  connectionTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocket;
  readDeliveryState?(sessionId: string): Promise<DshDeliveryState>;
  readTaskState?(sessionId: string, after: number, task: string, inputPaths?: readonly string[]): Promise<DshTaskState>;
  onTaskFailure?(diagnostic: { sessionId: string; diagnosticReadError?: string } & Partial<DshFailureDiagnostic>): void;
  onTaskCompleted?(result: { sessionId: string; turn: number; endSequence?: number; replyChars: number }): void;
}

type PageState = { sessionId: string; editorText: string; conversationText: string; progressText: string; taskError: string; busy: boolean; turnCount: number; blank: boolean; pendingAttachments: string[]; sendEnabled: boolean; attachmentError: string };
const stateExpression = `JSON.stringify((() => {
  const content = document.querySelector('[data-conversation-content][data-conversation-session]');
  const editor = document.querySelector('[data-composer-input][contenteditable="true"]');
  const plain = editor?.cloneNode(true);
  plain?.querySelectorAll('[data-composer-chip="reference"]').forEach(node => node.remove());
  plain?.querySelectorAll('br').forEach(node => node.replaceWith('\\n'));
  plain?.querySelectorAll('p').forEach(node => node.append('\\n'));
  const transcript = [...(content?.querySelectorAll('[data-chat-flow-kind="user"], [data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"])') || [])].map(node => node.getAttribute('data-chat-flow-kind') === 'user' ? node.querySelector('[data-slot="conversation.user.text.node"]')?.innerText.trim() || '' : node.innerText.trim()).filter(Boolean).join('\\n\\n');
  const currentTurn = [...(content?.querySelectorAll('[data-chat-flow-kind="user"][data-chat-turn]') || [])].at(-1)?.getAttribute('data-chat-turn');
  // 只读取当前轮次的原生错误，历史失败不能污染后续成功回复。
  const taskError = currentTurn ? [...(content?.querySelectorAll('[data-chat-flow-kind="turn-error"][data-chat-turn]') || [])]
    .filter(node => node.getAttribute('data-chat-turn') === currentTurn).map(node => node.innerText.trim()).filter(Boolean).join('\\n') : '';
  const inCurrentTurn = node => !currentTurn || node.closest('[data-chat-turn]')?.getAttribute('data-chat-turn') === currentTurn;
  const progress = [...(content?.querySelectorAll('[data-chat-flow-kind="assistant-step"], [data-tool]') || [])].filter(inCurrentTurn).map(node => {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[data-clock], [role="timer"]').forEach(item => item.remove());
    return [node.getAttribute('data-tool'), node.getAttribute('data-state'), copy.innerText || copy.textContent].filter(Boolean).join(':').trim();
  }).filter(Boolean).join('\\n\\n');
  const toolProgress = [...(content?.querySelectorAll('[data-turn-process]') || [])].filter(inCurrentTurn).map(node => ['data-turn-process', 'data-turn-process-messages', 'data-turn-process-tool-calls', 'data-turn-process-subagents'].map(key => node.getAttribute(key)).join(':')).join(';');
  const labels = button => [button.getAttribute('aria-label'), button.title, button.innerText].filter(Boolean).join(' ').trim();
  // 历史中的“已停止”和隐藏按钮不是当前任务的停止入口。
  const busy = [...document.querySelectorAll('button,[role="button"]')].some(button => {
    const names = [button.getAttribute('aria-label'), button.title, button.innerText].filter(Boolean).map(text => text.trim());
    const visible = button.getClientRects().length > 0 && !button.closest('[hidden],[inert],[aria-hidden="true"]')
      && getComputedStyle(button).visibility !== 'hidden' && getComputedStyle(button).visibility !== 'collapse';
    return visible && names.some(text => /^(?:停止(?:生成|回复|响应|任务|执行)?|中断(?:生成|回复|任务|执行)?|stop(?: generating| generation| response| task)?|interrupt)$/i.test(text))
      && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  });
  const pending = document.querySelector('[data-composer-seat] [role="group"][aria-label*="Pending attachments"], [data-composer-seat] [role="group"][aria-label*="待发送附件"]');
  const pendingAttachments = [...(pending?.querySelectorAll('[title],[alt]') || []), ...(editor?.querySelectorAll('[data-composer-chip="reference"] [title]') || [])].flatMap(item => [item.getAttribute('title'), item.getAttribute('alt')]).filter(Boolean);
  const send = [...document.querySelectorAll('[data-composer-seat] button')].find(button => /^(发送消息|Send message)$/i.test(labels(button)));
  const attachmentError = /上传失败|upload failed/i.test(pending?.innerText || '') ? pending.innerText : '';
  return {
    sessionId: content?.getAttribute('data-conversation-session') || '',
    editorText: (plain?.textContent || '').replace(/[\\u200b\\ufeff]/g, '').trim(),
    conversationText: transcript,
    progressText: progress + toolProgress,
    taskError,
    busy,
    turnCount: content?.querySelectorAll('[data-turn-tail]').length || 0,
    blank: content?.getAttribute('data-content-phase') === 'hero',
    pendingAttachments,
    sendEnabled: Boolean(send && !send.disabled && send.getAttribute('aria-disabled') !== 'true'),
    attachmentError,
  };
})())`;

function sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }
function normalize(value: string): string { return value.replace(/[\u200b\ufeff]/g, "").replace(/\s+/g, " ").trim(); }

export class DshCdpClient implements DshDesktopClient {
  private layoutProfile?: LayoutProfile;
  private layouts?: DesktopLayoutsContext;
  setDesktopLayouts(context?: DesktopLayoutsContext): void { this.layouts = context; this.layoutProfile = undefined; }
  private layoutScript(expression: string, profile = this.layoutProfile): string {
    if (!profile) return expression;
    for (const [name, selector] of [["input", '[data-composer-input][contenteditable="true"]'], ["session", '[data-conversation-content][data-conversation-session]']]) {
      if (profile.controls[name]) expression = expression.replaceAll(`'${selector}'`, JSON.stringify(buildControlSelector(profile.controls[name])));
    }
    return expression;
  }
  private selector(name: string, fallback: string): string {
    return this.layoutProfile?.controls[name] ? buildControlSelector(this.layoutProfile.controls[name]) : fallback;
  }
  async desktopIdentity(): Promise<LayoutIdentity | undefined> {
    if (!this.connected()) return;
    const ua = await this.evaluate("navigator.userAgent");
    const desktop = this.pageUrlPrefix.startsWith("dsh-app:");
    const product = desktop ? ua : (await this.cdp("Browser.getVersion")).product;
    const version = typeof product === "string" ? (desktop ? /(?:@deepseek-ai\/dsh-desktop|dsh-desktop-next|DSHNEXT)\/([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)/ : /^(?:Headless)?Chrome\/([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)$/).exec(product)?.[1] : undefined;
    if (!version) return;
    return { pluginId: desktop ? "dsh" : "dsh-chrome", desktopVersion: version, platform: /Windows NT/.test(String(ua)) ? "win32" : /Mac OS X/.test(String(ua)) ? "darwin" : "linux", channel: desktop ? "stable" : "browser", language: "zh-CN" };
  }
  async probeLayout(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe> {
    signal?.throwIfAborted();
    const controls: LayoutProbe["controls"] = {};
    const pluginId = this.pageUrlPrefix.startsWith("dsh-app:") ? "dsh" : "dsh-chrome";
    if (profile.identity.pluginId !== pluginId || !this.connected()) return { ok: false, reason: "DSH 布局与连接的桌面身份不符", controls };
    if (operation !== "chat" && operation !== "attachment") return { ok: false, reason: "该 DSH 操作尚未接入布局验收", controls };
    for (const name of ["input", "session"]) {
      if (!profile.controls[name]) return { ok: false, reason: `DSH 布局缺少控件：${name}`, controls };
      controls[name] = await this.evaluate(buildControlProbeExpression(profile.controls[name])) as LayoutProbe["controls"][string];
      signal?.throwIfAborted();
    }
    const state = await this.state(profile);
    const question = state.sessionId ? await this.question(state.sessionId) : undefined;
    signal?.throwIfAborted();
    const ok = Boolean(state.sessionId && !state.editorText && !state.busy && !state.pendingAttachments.length && !question) && Object.values(controls).every(item => item.matches === 1 && item.visible && !item.blocked);
    return { ok, reason: ok ? "DSH 控件、会话和空闲状态通过只读检查" : "DSH 会话、草稿、附件、问题或控件唯一性未通过检查", controls };
  }
  async captureLayout(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined> {
    const identity = await this.desktopIdentity();
    if (!identity) return;
    // DSH 已发布页面中既有空属性，也有字符串 true；描述符按实际值精确匹配。
    for (const value of ["true", ""]) {
      const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity, revision: 1, min_plugin_version: "0.0.0", controls: {
        input: { attributes: { "data-composer-input": value, contenteditable: "true" } }, session: { attributes: { "data-conversation-content": "" } },
      } };
      if ((await this.probeLayout(profile, "chat", signal)).ok) return profile.controls;
    }
    return undefined;
  }
  private async prepareLayout(operation: LayoutOperation, signal?: AbortSignal): Promise<{ identity: LayoutIdentity; hash: string } | undefined> {
    if (!this.layouts || await this.layouts.enabled?.() === false) { this.layoutProfile = undefined; return; }
    const identity = await this.desktopIdentity();
    if (!identity) throw new Error("无法确认 DSH 桌面运行版本，未提交任务");
    const result = await this.layouts.resolve(identity, signal);
    if (result.status === "disabled") { this.layoutProfile = undefined; return; }
    for (const candidate of result.candidates) {
      if ((await this.probeLayout(candidate.profile, operation, signal)).ok) {
        this.layoutProfile = structuredClone(candidate.profile);
        if (result.newVersion) await this.layouts.report({ identity, kind: "compatible-new-version", latestVerifiedVersion: result.latestVerifiedVersion, profileHashes: [candidate.sha256], missingControls: [], errorCode: "LAYOUT_COMPATIBLE_NEW_VERSION" }, signal);
        return { identity, hash: candidate.sha256 };
      }
    }
    this.layoutProfile = undefined;
    await this.layouts.report({ identity, kind: result.newVersion ? "adaptation-needed" : result.candidates.some(item => item.source !== "builtin" && item.profile.identity.desktopVersion === identity.desktopVersion) ? "known-version-regression" : "version-unknown", profileHashes: result.candidates.map(item => item.sha256), missingControls: [], errorCode: result.errorCode ?? "LAYOUT_PROBE_FAILED" }, signal);
    throw new Error(result.guidance === "upgrade-required" ? `请升级 DSH 桌面程序，建议版本：${result.latestVerifiedVersion ?? "受支持版本"}` : `DSH 布局未通过兼容检查：${result.errorCode ?? "控件或原生会话不符"}`);
  }
  private port: number;
  private readonly pageUrlPrefix: string;
  private readonly timeoutMs: number;
  private readonly connectionTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocket;
  private socket?: WebSocket;
  private readonly transport?: DesktopCdpConnection;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly options: DshCdpOptions = {}) {
    this.port = options.port ?? 9226;
    this.pageUrlPrefix = options.pageUrlPrefix ?? "dsh-app://app/";
    this.timeoutMs = options.timeoutMs ?? 240_000;
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory = options.webSocketFactory ?? (url => new WebSocket(url));
    this.transport = options.createCdp?.({
      label: "DSH", port: this.port, fetchImpl: this.fetchImpl, webSocket: this.webSocketFactory,
      windowsExecutable: options.windowsExecutable, select: targets => this.selectPage(targets),
      initialize: async (signal, command) => this.initializeConnection(signal, command),
    });
  }

  connected(): boolean { return this.transport?.connected() ?? this.socket?.readyState === 1; }
  async healthCheck(): Promise<void> {
    if (!this.connected()) throw new Error("DSH CDP 未连接");
    const ready = await this.evaluate("document.readyState !== 'loading'");
    if (ready !== true) throw new Error("DSH 页面尚未就绪");
  }

  setPort(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("DSH CDP 端口无效");
    if (this.transport) this.transport.setPort(port);
    else if (this.port !== port) this.close();
    this.port = port;
  }

  private selectPage(targets: readonly Target[]): Target | undefined {
    let expected: URL | undefined;
    try { expected = new URL(this.pageUrlPrefix); } catch { throw new Error("DSH Chrome 页面地址配置无效"); }
    const pages = targets.filter(item => {
      if (item.type !== "page" || !item.url || !item.webSocketDebuggerUrl) return false;
      try { const actual = new URL(item.url); return actual.origin === expected!.origin && actual.pathname === expected!.pathname; }
      catch { return false; }
    });
    if (pages.length > 1) throw new Error(`发现多个 DSH 页面标签（CDP ${this.port}），请只保留一个目标页面`);
    return pages[0];
  }

  private async initializeConnection(signal?: AbortSignal, command?: DesktopCdpConnection["command"]): Promise<void> {
    if (command) await command("Runtime.enable", {}, this.connectionTimeoutMs, signal);
    else await this.cdp("Runtime.enable");
    await this.waitForState(state => Boolean(state.sessionId), "DSH 桌面会话标识未就绪", this.connectionTimeoutMs, command);
  }

  async connect(signal?: AbortSignal, sameTarget?: true): Promise<void> {
    signal?.throwIfAborted();
    if (this.transport) return this.transport.connect({ timeoutMs: this.connectionTimeoutMs, signal, sameTarget });
    if (this.connected()) return;
    this.close();
    const response = await this.fetchImpl(`http://127.0.0.1:${this.port}/json`, { signal: AbortSignal.timeout(this.connectionTimeoutMs) });
    if (!response.ok) throw new Error(`DSH CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Target[];
    const page = this.selectPage(targets);
    if (!page?.webSocketDebuggerUrl) throw new Error(`未找到 DSH 桌面会话页（CDP ${this.port}）`);
    const socket = this.webSocketFactory(page.webSocketDebuggerUrl);
    this.socket = socket;
    let opened = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("DSH CDP WebSocket 连接超时")), this.connectionTimeoutMs);
        socket.onopen = () => { opened = true; clearTimeout(timer); resolve(); };
        socket.onerror = () => { clearTimeout(timer); reject(new Error("DSH CDP WebSocket 连接失败")); };
        socket.onclose = () => {
          if (this.socket === socket) {
            this.socket = undefined;
            this.rejectPending(new Error("DSH CDP WebSocket 已关闭"));
          }
          if (!opened) { clearTimeout(timer); reject(new Error("DSH CDP WebSocket 已关闭")); }
        };
        socket.onerror = () => {
          if (this.socket === socket) this.rejectPending(new Error("DSH CDP WebSocket 连接错误"));
          if (!opened) { clearTimeout(timer); reject(new Error("DSH CDP WebSocket 连接失败")); }
        };
        socket.onmessage = event => this.onMessage(String(event.data));
      });
      await this.initializeConnection();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  async activeSession(): Promise<string> { return (await this.state()).sessionId; }

  async listSessions(): Promise<DshDesktopSession[]> {
    const before = await this.state();
    const value = await this.evaluate(`(() => {
      const entries = [...document.querySelectorAll('[data-row-key^="session:"]')].map(item => {
        const lines = item.innerText.split('\\n').map(text => text.trim()).filter(Boolean);
        const label = item.querySelector('button[aria-label]')?.getAttribute('aria-label') || '';
        return { id: item.getAttribute('data-row-key').slice(8), title: label.match(/^会话“([\\s\\S]*)”的操作$/)?.[1] || lines[0] || '',
          ...(lines.length > 1 ? { updatedLabel: lines.at(-1) } : {}) };
      });
      return entries;
    })()`);
    if (!Array.isArray(value) || value.length > 10_000 || value.some(item => !item || typeof item.id !== "string" || !item.id.trim() || item.id.length > 512 || /[\u0000-\u001f]/.test(item.id) || typeof item.title !== "string" || !item.title.trim() || item.title.length > 2_000 || item.updatedLabel !== undefined && (typeof item.updatedLabel !== "string" || item.updatedLabel.length > 512))) throw new Error("DSH 侧栏任务目录格式无效");
    if (!value.length) throw new Error("DSH 侧栏没有可验证的任务条目，请展开工作区或等待列表加载后重试");
    const after = await this.state();
    if (after.sessionId !== before.sessionId) throw new Error("DSH 列表读取期间当前会话发生变化，请重新查询");
    return [...new Map(value.map(item => [item.id, { ...item, active: item.id === after.sessionId }])).values()];
  }

  async readSessionHistory(sessionId: string): Promise<SessionHistoryTurn[]> {
    const before = await this.state();
    if (!sessionId || before.sessionId !== sessionId) throw new Error("DSH 网页只支持读取当前活动会话，请先调用 agent/task/switch");
    if (before.busy) throw new Error("DSH 正在生成回复，暂不读取任务正文");
    const turns = await this.evaluate(`(() => {
      const content = document.querySelector(${JSON.stringify(this.selector("session", '[data-conversation-content][data-conversation-session]'))});
      if (content?.getAttribute('data-conversation-session') !== ${JSON.stringify(sessionId)}) throw new Error('DSH 任务身份不一致');
      const turns = [...content.querySelectorAll('[data-chat-flow-kind="user"], [data-chat-flow-kind="assistant-step"][data-chat-group-part="response"]')].map(item => {
        const user = item.getAttribute('data-chat-flow-kind') === 'user';
        return { role: user ? 'user' : 'assistant', text: (user ? item.querySelector('[data-slot="conversation.user.text.node"]')?.innerText || '' : item.innerText).trim() };
      }).filter(turn => turn.text);
      return turns;
    })()`);
    const after = await this.state();
    if (after.sessionId !== sessionId || after.busy || after.turnCount !== before.turnCount || after.progressText !== before.progressText) throw new Error("DSH 任务读取期间身份或正文发生变化，请重新读取");
    if (!Array.isArray(turns) || turns.length > 100_000 || turns.some(turn => !turn || !["user", "assistant"].includes(turn.role) || typeof turn.text !== "string" || !turn.text)) throw new Error("DSH 任务正文格式无效");
    if (!turns.length && !after.blank) throw new Error("DSH 当前任务没有可验证的文字正文，未返回空历史");
    return turns;
  }

  async createSession(forceNew = false): Promise<string> {
    const current = await this.state();
    const before = await this.waitUntilIdle(current, "新建会话");
    this.assertIdle(before, "新建会话");
    if (!forceNew && before.blank && before.turnCount === 0 && !before.editorText && !before.pendingAttachments.length) return before.sessionId;
    // DSH 的新建入口会复用同工作区的空白页，不能借此接管其他通道。
    if (forceNew && before.blank && before.turnCount === 0) throw new Error("DSH 当前空白会话已绑定其他通道，请先在原通道发送消息或选择其他工作区后重试，未发送消息");
    const clicked = await this.evaluate(`(() => {
      const labels = /^(?:新建会话|新会话|new session|new chat)$/i;
      const button = [...document.querySelectorAll('button,[role="button"]')].find(item => {
        const label = [item.getAttribute('aria-label'), item.title, item.innerText].filter(Boolean).join(' ').trim();
        return labels.test(label) && !item.disabled && item.getAttribute('aria-disabled') !== 'true';
      });
      if (!button) return false;
      button.click(); return true;
    })()`);
    if (clicked !== true) throw new Error("DSH 桌面未找到可用的新建会话入口");
    const state = await this.waitForState(value => value.sessionId !== before.sessionId && value.blank && !value.busy && !value.editorText && value.turnCount === 0 && !value.pendingAttachments.length, "DSH 新会话状态未确认：点击新建后未得到新的空白会话，请在桌面检查是否复用了已有草稿会话；未发送消息", Math.max(this.connectionTimeoutMs, 30_000));
    if (!state.sessionId) throw new Error("DSH 未返回真实新会话标识");
    return state.sessionId;
  }

  async activateSession(sessionId: string): Promise<void> {
    if (!sessionId.trim()) throw new Error("DSH 会话标识不能为空");
    const before = await this.state();
    if (before.sessionId === sessionId) return;
    await this.waitUntilIdle(before, "切换会话", sessionId);
    const deadline = Date.now() + this.connectionTimeoutMs;
    let expanded = false;
    while (Date.now() < deadline) {
      const state = await this.waitUntilIdle(await this.state(), "切换会话", sessionId);
      if (state.sessionId === sessionId) return;
      this.assertIdle(state, "切换会话");
      const clicked = await this.evaluate(`(() => {
        const id = ${JSON.stringify(sessionId)};
        const item = [...document.querySelectorAll('[data-row-key],[data-session-id],[data-session],[data-conversation-session]')]
          .find(node => node.getAttribute('data-row-key') === 'session:' + id
            || ['data-session-id', 'data-session', 'data-conversation-session'].some(key => node.getAttribute(key) === id));
        const button = item?.matches('button,[role="button"],[role="treeitem"],a') ? item : item?.closest('button,[role="button"],[role="treeitem"],a');
        if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') {
          button.click(); return true;
        }
        // 旧会话可能尚未渲染，先展开工作区和分批显示的历史列表。
        const expand = [...document.querySelectorAll('[data-row-key^="workspace:"][aria-expanded="false"]'),
          ...document.querySelectorAll('[data-row-key^="overflow:"][aria-expanded="false"]')]
          .find(node => !node.disabled && node.getAttribute('aria-disabled') !== 'true');
        if (!expand) return false;
        expand.click(); return "expanded";
      })()`);
      if (clicked === true) {
        await this.waitForState(state => state.sessionId === sessionId, "DSH 会话切换未确认，未发送消息", this.connectionTimeoutMs);
        return;
      }
      if (clicked === "expanded") expanded = true;
      else if (!expanded) break;
      await sleep(250);
    }
    throw new Error(`DSH 桌面未找到可切换的会话 ${sessionId}，请确认会话未被删除、归档或筛选隐藏，未发送消息`);
  }

  async complete(request: AgentRequest): Promise<AgentResponse> {
    const operation = request.attachments?.length ? "attachment" : "chat";
    let selected: { identity: LayoutIdentity; hash: string } | undefined;
    if (this.layouts && await this.layouts.enabled?.() !== false) {
      const state = await this.state();
      // 原生问题继续使用当前任务快照，不能切换候选或重新创建任务。
      if (!await this.question(state.sessionId)) selected = await this.prepareLayout(operation, request.signal);
    }
    const response = await this.completeNative(request);
    if (selected) await this.layouts?.applied?.(selected.identity, selected.hash, operation);
    return response;
  }
  private taskFailure(sessionId: string, message: string, failure?: DshFailureDiagnostic, readError?: string): Error {
    const diagnostic = { sessionId, ...(failure ?? { diagnosticReadError: readError || "原任务日志未包含结构化失败记录" }) };
    // 诊断失败不能覆盖原模型错误，更不能重新发送任务。
    try { this.options.onTaskFailure?.(diagnostic); } catch { /* 保留原错误 */ }
    const detail = failure ? `；${failure.code}，Provider=${failure.provider ?? "未记录"}，Model=${failure.model ?? "未记录"}，turn=${failure.turn}，step=${failure.step}${failure.httpStatus ? `，HTTP=${failure.httpStatus}` : ""}` : "";
    return new Error(`${message}${detail}；任务已提交，未重发（会话 ${sessionId}）`);
  }
  private async completeNative(request: AgentRequest): Promise<AgentResponse> {
    if (!request.task.trim()) throw new Error("DSH 消息内容不能为空");
    request.signal?.throwIfAborted();
    validateAttachments(request.attachments);
    const before = await this.state();
    if (!before.sessionId) throw new Error("DSH 当前没有可用会话");
    if (request.sessionId?.trim() && request.sessionId.trim() !== before.sessionId) throw new Error("DSH 目标任务与当前会话不一致，未发送消息");
    const pendingQuestion = await this.question(before.sessionId);
    if (pendingQuestion && (request.newSession || request.sessionId !== before.sessionId)) throw new Error("DSH_QUESTION_OWNER_REQUIRED：原会话正在等待回答，请在发起问题的 AUN 对话回复，未提交其他会话的答案");
    if (pendingQuestion && request.attachments?.length) return { text: `请以文字回答当前问题，尚未提交附件。\n\n${pendingQuestion.text}`, sessionId: before.sessionId };
    if (!pendingQuestion) this.assertIdle(before, "发送消息");
    const taskBefore = await this.options.readTaskState?.(before.sessionId, -1, "");
    const deliveryBefore = request.attachmentOutput ? await this.readDeliveryState(before.sessionId) : undefined;
    const workDirectory = request.attachments?.length ? await mkdtemp(join(tmpdir(), "agent-bridge-dsh-cdp-")) : undefined;
    const inputPaths: string[] = [];
    try {
      request.signal?.throwIfAborted();
      const task = request.task;
      if (pendingQuestion) {
        const result = await this.question(before.sessionId, task, pendingQuestion.key);
        if (!result?.accepted) return { text: result?.text ?? "DSH 原问题已失效，未发送新任务", sessionId: before.sessionId };
      } else {
        const focused = await this.evaluate(`(() => { const editor = document.querySelector(${JSON.stringify(this.selector("input", '[data-composer-input][contenteditable="true"]'))}); if (!editor || editor.innerText.trim()) return false; editor.focus(); return document.activeElement === editor; })()`);
        if (focused !== true) throw new Error("DSH 输入框不可用或已有草稿，未发送消息");
        try {
          await this.cdp("Input.insertText", { text: task });
        } catch (error) {
          // CDP 命令的回执可能丢失，但页面已经完成了输入。此时先重连并只读核对
          // 当前会话和草稿；确认原文已在输入框后继续提交，避免把同一任务再次插入。
          if (!(error instanceof Error) || !/DSH CDP Input\.insertText 超时/.test(error.message)) throw error;
          request.signal?.throwIfAborted();
          await this.connect(request.signal, true);
          const recovered = await this.state();
          if (recovered.sessionId !== before.sessionId || request.sessionId?.trim() && recovered.sessionId !== request.sessionId.trim()) {
            throw new Error("DSH 输入回执丢失且当前会话已变化，未发送消息", { cause: error });
          }
          if (normalize(recovered.editorText) !== normalize(task)) {
            throw new Error("DSH 输入回执丢失且草稿内容未确认，未重试输入或发送消息", { cause: error });
          }
          if (recovered.busy || recovered.turnCount !== before.turnCount || recovered.conversationText !== before.conversationText || recovered.pendingAttachments.length) {
            throw new Error("DSH 输入回执丢失且原任务状态已变化，未发送消息", { cause: error });
          }
        }

        const filenames: string[] = [];
        if (request.attachments?.length && workDirectory) {
          const paths: string[] = [];
          for (const [index, item] of request.attachments.entries()) {
            const filename = attachmentFilename(item.filename);
            filenames.push(filename);
            const directory = join(workDirectory, String(index));
            await mkdir(directory, { mode: 0o700 });
            const path = join(directory, filename);
            await writeFile(path, item.data, { mode: 0o600, flag: "wx" });
            paths.push(path);
            if (!item.contentType.startsWith("image/")) inputPaths.push(path);
          }
          await this.setFiles(paths);
          await this.waitForState(state => {
            if (state.sessionId !== before.sessionId) throw new Error("DSH 附件上传期间会话发生变化，未发送消息");
            if (state.attachmentError) throw new Error(`DSH 附件上传失败：${state.attachmentError}`);
            return filenames.every(filename => state.pendingAttachments.includes(filename)) && state.sendEnabled;
          }, "DSH 未确认收到上传附件");
        }

        const entered = await this.state();
        if (entered.sessionId !== before.sessionId || request.sessionId?.trim() && entered.sessionId !== request.sessionId.trim()) throw new Error("DSH 输入期间会话发生变化，未发送消息");
        if (normalize(entered.editorText) !== normalize(task)) throw new Error("DSH 输入框内容校验失败，未发送消息");
        if (!entered.sendEnabled) throw new Error("DSH 发送按钮尚未就绪，未发送消息");
        request.signal?.throwIfAborted();
        try {
          await this.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
          await this.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "DesktopCdpTransportError") throw error;
          // Enter 可能已提交，只继续核对原会话的新轮次，不补发按键。
        }
      }

      const turnCount = before.turnCount;
      let deadline = Date.now() + (request.timeoutMs ?? this.timeoutMs);
      let stable = 0;
      let previous = "";
      let observed = "";
      let previousProgress = before.progressText;
      let detached = false;
      let lastSequence = taskBefore?.sequence;
      let lastReadError = "";
      const forwarded = new Set<string>();
      while (true) {
        request.signal?.throwIfAborted();
        await sleep(600);
        const state = await this.state();
        detached ||= state.sessionId !== before.sessionId;
        // 原生日志按会话、提交前游标和原文匹配本轮，同一页面也不能只靠结束标记。
        if (taskBefore && this.options.readTaskState) {
          let persisted: DshTaskState | undefined;
          try { persisted = await this.options.readTaskState(before.sessionId, taskBefore.sequence, task, inputPaths); lastReadError = ""; }
          catch (error) { lastReadError = error instanceof Error ? error.message : String(error); }
          if (persisted && persisted.sequence !== lastSequence) { lastSequence = persisted.sequence; deadline = Date.now() + (request.timeoutMs ?? this.timeoutMs); }
          const result = persisted?.task;
          if (result?.text && request.onMessage && !forwarded.has(result.text) && (!result.end || result.end === "completed")) {
            await request.onMessage(result.text);
            forwarded.add(result.text);
          }
          if (result?.end) {
            if (result.end !== "completed") throw this.taskFailure(before.sessionId, `DSH 原任务结束状态为 ${result.end}`, result.failure);
            const delivery = request.attachmentOutput && deliveryBefore ? await this.readDeliveryState(before.sessionId) : undefined;
            const presented = delivery?.presented.filter(item => item.sequence > result.sequence && item.sequence <= result.endSequence!) ?? [];
            const attachments = delivery ? await this.readAttachments(delivery.cwd, presented, request.attachments) : [];
            if (!result.text && !attachments.length) throw new Error("DSH 原任务完成但没有可确认的回复内容");
            this.options.onTaskCompleted?.({ sessionId: before.sessionId, turn: result.turn, endSequence: result.endSequence, replyChars: result.text.length });
            return { text: result.text, ...(attachments.length ? { attachments } : {}) };
          }
          if (result || detached) {
            const question = !detached && await this.question(before.sessionId);
            if (question && question.key !== pendingQuestion?.key) return { text: question.text, sessionId: before.sessionId };
            if (Date.now() >= deadline) break;
            continue;
          }
        }
        // 网页实例没有本机日志，切换后仍不能把另一会话当作原任务结果。
        if (detached && state.sessionId !== before.sessionId) {
          if (Date.now() >= deadline) break;
          continue;
        }
        if (state.taskError && (state.turnCount > turnCount || pendingQuestion && state.taskError !== before.taskError)) {
          let failure: DshFailureDiagnostic | undefined;
          try { failure = taskBefore ? (await this.options.readTaskState?.(before.sessionId, taskBefore.sequence, task, inputPaths))?.task?.failure : undefined; }
          catch { lastReadError = "原任务日志读取失败"; }
          throw this.taskFailure(before.sessionId, `DSH 桌面任务失败：${state.taskError}`, failure, lastReadError);
        }
        const question = await this.question(before.sessionId);
        if (question && question.key !== pendingQuestion?.key) return { text: question.text, sessionId: before.sessionId };
        if (state.progressText !== previousProgress) {
          previousProgress = state.progressText;
          deadline = Date.now() + (request.timeoutMs ?? this.timeoutMs);
        }
        if (pendingQuestion || state.conversationText.includes(task)) observed = state.conversationText;
        const signature = `${state.turnCount}:${state.busy}:${state.conversationText}`;
        stable = !state.busy && (pendingQuestion || state.turnCount > turnCount) && signature === previous ? stable + 1 : 0;
        previous = signature;
        if (stable >= 2 && observed) {
          const userIndex = observed.lastIndexOf(task);
          const reply = pendingQuestion ? observed.startsWith(before.conversationText) ? observed.slice(before.conversationText.length).trim() : "" : userIndex >= 0 ? observed.slice(userIndex + task.length).trim() : "";
          const delivery = request.attachmentOutput && deliveryBefore ? await this.readDeliveryState(before.sessionId) : undefined;
          const presented = delivery?.presented.filter(item => item.sequence > deliveryBefore!.sequence) ?? [];
          const attachments = delivery ? await this.readAttachments(delivery.cwd, presented, request.attachments) : [];
          if (!reply && !attachments.length) throw new Error("DSH 本轮历史中没有可确认的回复内容");
          return { text: reply, ...(attachments.length ? { attachments } : {}) };
        }
        if (Date.now() >= deadline) break;
      }
      throw new Error(`DSH 桌面回复超时；连续 ${Math.round((request.timeoutMs ?? this.timeoutMs) / 1000)} 秒未检测到正文、思考或工具进展；任务已提交但未确认完成，未重发（会话 ${before.sessionId}）${lastReadError ? `；${lastReadError}` : ""}`);
    } finally {
      if (workDirectory) await rm(workDirectory, { recursive: true, force: true });
    }
  }

  private async question(sessionId: string, answer?: string, expectedKey?: string): ReturnType<typeof mabDshQuestion> {
    const read = () => this.evaluate(`(${mabDshQuestion.toString()})(${JSON.stringify(sessionId)}, ${JSON.stringify(answer) ?? "undefined"}, ${JSON.stringify(expectedKey) ?? "undefined"})`);
    const value = this.transport && answer === undefined ? await this.transport.read(read, this.connectionTimeoutMs) : await read();
    if (value === null) return null;
    if (!value || typeof value !== "object" || typeof (value as any).key !== "string" || typeof (value as any).text !== "string") throw new Error("DSH_QUESTION_INVALID：原生交互状态无效");
    return value as Awaited<ReturnType<typeof mabDshQuestion>>;
  }

  close(): void {
    if (this.transport) { this.transport.disconnect(); return; }
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.rejectPending(new Error("DSH CDP 已关闭"));
  }

  private async setFiles(files: string[]): Promise<void> {
    const document = await this.cdp("DOM.getDocument", { depth: -1, pierce: true });
    const result = await this.cdp("DOM.querySelector", { nodeId: document.root.nodeId, selector: '[data-composer-seat] input[type="file"]' });
    if (!result.nodeId) throw new Error("DSH 桌面原生附件输入控件未找到");
    await this.cdp("DOM.setFileInputFiles", { nodeId: result.nodeId, files });
  }

  private assertIdle(state: PageState, action: string): void {
    if (state.busy) throw new Error(`DSH 正在生成回复，不能${action}`);
    if (state.editorText || state.pendingAttachments.length) throw new Error(`DSH 输入框有未发送内容或附件，不能${action}`);
  }

  private async waitUntilIdle(initial: PageState, action: string, target?: string): Promise<PageState> {
    if (initial.editorText || initial.pendingAttachments.length) this.assertIdle({ ...initial, busy: false }, action);
    if (!initial.busy) return initial;
    let stable = 0;
    let signature = "";
    let latest = initial;
    try {
      return await this.waitForState(state => {
        latest = state;
        if (state.editorText || state.pendingAttachments.length) this.assertIdle({ ...state, busy: false }, action);
        if (state.busy) { stable = 0; signature = ""; return false; }
        // 轮次可能在生成开始时已计数；结束以停止入口消失且内容连续稳定为准。
        const next = JSON.stringify([state.sessionId, state.turnCount, state.conversationText, state.progressText]);
        stable = next === signature ? stable + 1 : 1;
        signature = next;
        return stable >= 5;
      }, `DSH 当前回复未完成，等待超时，未${action}`, this.timeoutMs);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("等待超时")) throw error;
      // 只输出状态及 ID，不把会话正文或草稿写入错误日志。
      throw new Error(`${error.message}（当前会话 ${latest.sessionId}；目标 ${target ?? "新会话"}；busy=${latest.busy}；turnCount=${latest.turnCount}）`, { cause: error });
    }
  }

  private async state(profile?: LayoutProfile, command?: DesktopCdpConnection["command"]): Promise<PageState> {
    const expression = this.layoutScript(stateExpression, profile);
    const value = command
      ? (await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, this.connectionTimeoutMs)).result?.result?.value
      : await (this.transport ? this.transport.read(() => this.evaluate(expression), this.connectionTimeoutMs) : this.evaluate(expression));
    if (typeof value !== "string") throw new Error("DSH 桌面状态响应无效");
    const state = JSON.parse(value) as PageState;
    if (!state || typeof state.sessionId !== "string" || typeof state.editorText !== "string" || typeof state.conversationText !== "string" || typeof state.progressText !== "string" || typeof state.taskError !== "string" || typeof state.busy !== "boolean" || !Number.isInteger(state.turnCount) || typeof state.blank !== "boolean" || !Array.isArray(state.pendingAttachments) || typeof state.sendEnabled !== "boolean" || typeof state.attachmentError !== "string") throw new Error("DSH 桌面页面结构不符合预期");
    return state;
  }

  private async waitForState(predicate: (state: PageState) => boolean, message: string, timeoutMs = this.timeoutMs, command?: DesktopCdpConnection["command"]): Promise<PageState> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      let state: PageState | undefined;
      try { state = await this.state(undefined, command); }
      catch (error) {
        if (!this.connected()) throw error;
        lastError = error;
      }
      if (state && predicate(state)) return state;
      await sleep(250);
    }
    throw new Error(message, lastError ? { cause: lastError } : undefined);
  }

  private async evaluate(expression: string): Promise<unknown> {
    const result = await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(`DSH CDP 页面执行失败：${result.exceptionDetails.text ?? result.exceptionDetails.exception?.description ?? "未知错误"}`);
    return result.result?.value;
  }

  private async cdp(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (this.transport) {
      const response = await this.transport.command(method, params, this.connectionTimeoutMs);
      if (response.error) throw new Error(response.error.message ?? `DSH CDP ${method} 失败`);
      return response.result ?? {};
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) throw new Error("DSH CDP 未连接");
    const id = ++this.sequence;
    const promise = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    socket.send(JSON.stringify({ id, method, params }));
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => {
        const error = new Error(`DSH CDP ${method} 超时`);
        this.pending.delete(id);
        // 开放中的 WebSocket 也可能失去响应，丢弃它才能在下一次请求恢复。
        if (this.socket === socket) {
          this.socket = undefined;
          this.rejectPending(error);
          socket.close();
        }
        reject(error);
      }, this.connectionTimeoutMs); });
      const response = await Promise.race([promise, timeout]);
      if (response.error) throw new Error(response.error.message ?? `DSH CDP ${method} 失败`);
      return response.result ?? {};
    } finally { if (timer) clearTimeout(timer); }
  }

  private onMessage(raw: string): void {
    let message: any;
    try { message = JSON.parse(raw); } catch { return; }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.resolve(message);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private async readDeliveryState(sessionId: string): Promise<DshDeliveryState> {
    if (!this.options.readDeliveryState) throw new Error("DSH 附件回传需要可读取的持久化会话日志");
    return this.options.readDeliveryState(sessionId);
  }

  private async readAttachments(fallbackCwd: string, presented: DshDeliveryState["presented"], inputs: readonly AgentAttachment[] = []): Promise<AgentAttachment[]> {
    const attachments: AgentAttachment[] = [];
    const seen = new Set<string>();
    for (const delivery of presented) {
      const cwd = delivery.cwd ?? fallbackCwd;
      if (!isAbsolute(cwd)) throw new Error("DSH 工作目录不是绝对路径，无法安全回传文件");
      const root = await realpath(cwd);
      for (const path of delivery.paths) {
        const target = resolve(cwd, path);
        const actual = await realpath(target);
        const rel = relative(root, actual);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("DSH 回传附件路径超出工作目录");
        if (seen.has(actual)) continue;
        seen.add(actual);
        // 只读取本轮 present 明确交付的工作区普通文件，复用大小和文件类型校验。
        attachments.push(...await readPresentedFiles(dirname(target), [target], cwd, inputs));
        validateAttachments(attachments);
      }
    }
    return attachments;
  }
}
