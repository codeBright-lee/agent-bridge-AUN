import type { AgentAttachment, AgentRequest, AgentResponse, AgentUsage, AgentUsageItem } from "../../agent";
import { AgentOperationError, errorDetails } from "../../agent";
import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { attachmentFilename, detectImageContentType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../../attachments";
import type { WorkbuddyHistorySnapshot } from "./session-history";
import type { LayoutIdentity, LayoutOperation, LayoutProfile, LayoutProbe } from "../../desktop-layouts/profile";
import { buildControlProbeExpression, buildControlSelector } from "../../desktop-layouts/controls";
import { WorkbuddyCollaborationTools, type WorkbuddyCollaborationCallbacks } from "./collaboration-tools";
import { isDesktopCdpTransportError, type DesktopCdpConnection, type DesktopCdpOptions } from "../../desktop-cdp";
function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
import { isInteractionResponse, type AgentInteraction, type AgentInteractionResponse } from "../../agent-interaction";
type Target = { type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
type WorkbuddyInteraction = { native?: { id: string; category: string; options: Array<{ optionId: string; kind: string }> }; creditApproval?: { id: string; toolKind: string }; prompt: string; options: string[]; messageId?: string; continuationMessageId?: string; initialText?: string; sessionId?: string; snapshot?: AgentInteraction; taskBound?: boolean };
type PreparationRequest = Pick<AgentRequest, "signal" | "onMessage">;
type PreparationRecovery = { stage: string; attempts: number; request?: PreparationRequest };
const creditApprovalSelector = '.conversation-high-credit-approval';
const interactionRootSelector = `[role="dialog"],.pending-sandbox-panel,${creditApprovalSelector},[class*="_questionFloating_"]`;
const interactionOptionSelector = `.conversation-input-area [role="dialog"] button,.pending-sandbox-panel button[class*="_optionItem_"],${creditApprovalSelector} button.conversation-high-credit-approval__option,button[class*="conversation-"][class*="__option"],[class*="_questionFloating_"] [role="button"]:has([data-opt-key])`;
const interactionNodesScript = `(() => {
  const nodes = [...document.querySelectorAll(${JSON.stringify(interactionOptionSelector)})];
  const root = nodes[0]?.closest(${JSON.stringify(interactionRootSelector)});
  return root ? nodes.filter(node => node.closest(${JSON.stringify(interactionRootSelector)}) === root) : nodes;
})()`;
const interactionSnapshotScript = `(nodes => {
  if (!nodes.length) return null;
  const root = nodes[0].closest(${JSON.stringify(interactionRootSelector)}) || nodes[0].parentElement;
  const rawOptions = nodes.map(node => (node.innerText || node.textContent)?.trim() || '').filter(Boolean);
  const sandbox = root?.matches?.('.pending-sandbox-panel');
  let native;
  let creditApproval;
  if (sandbox) {
    const key = Object.keys(root).find(key => key.startsWith('__reactFiber'));
    for (let fiber = root[key]; fiber; fiber = fiber.return) {
      const pending = fiber.memoizedProps?.pending;
      if (!pending) continue;
      if (pending.category !== 'sandbox' || typeof pending.id !== 'string' || !pending.id || !Array.isArray(pending.options)
        || pending.options.length !== nodes.length || pending.options.some(option => typeof option.optionId !== 'string' || typeof option.kind !== 'string')) throw new Error('WorkBuddy 沙箱原生类型或选项无法核验，未按普通正文完成');
      native = { id: pending.id, category: pending.category, options: pending.options.map(({ optionId, kind }) => ({ optionId, kind })) };
      break;
    }
    if (!native) throw new Error('WorkBuddy 沙箱缺少原生交互标识，未按普通正文完成');
  }
  if (root?.matches?.(${JSON.stringify(creditApprovalSelector)})) {
    const key = Object.keys(root).find(key => key.startsWith('__reactFiber'));
    for (let fiber = root[key]; fiber; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (typeof props?.pendingId !== 'string' || !props.pendingId || typeof props.toolKind !== 'string') continue;
      creditApproval = { id: props.pendingId, toolKind: props.toolKind };
      break;
    }
  }
  let prompt = sandbox ? root.querySelector('[class*="_header_"]')?.innerText?.trim() || ''
    : root?.matches?.('[class*="_questionFloating_"]') ? root.querySelector('[class*="_title_"]')?.innerText?.trim() || '' : root?.innerText?.trim() || '';
  if (!sandbox) for (const option of rawOptions) prompt = prompt.replace(option, '');
  return { prompt: prompt.replace(/\\n{2,}/g, '\\n').trim(), options: rawOptions.map(option => option.replace(/^\\d+\\s*[.、:：)]?\\s*/, '').trim()),
    messageId: nodes[0].closest('.cr-agent[data-message-id]')?.getAttribute('data-message-id') || undefined,
    initialText: nodes[0].closest('.cr-agent[data-message-id]')?.querySelector('[data-assistant-content]')?.innerText?.trim() || '',
    ...(native ? { native } : {}), ...(creditApproval ? { creditApproval } : {}) };
})`;
function interactionIdentity(value: WorkbuddyInteraction): unknown[] {
  return [value.messageId, value.prompt, value.options, value.native, value.creditApproval];
}
export const WORKBUDDY_MAX_WAIT_MS = 20 * 60 * 1000;
const submissionConfirmationMs = 30_000;
class WorkbuddyCdpTransportError extends Error {}
class WorkbuddyConversationStateUnknownError extends Error {}
export class WorkbuddySubmissionNotStartedError extends AgentOperationError {
  constructor(stage: string, cause: unknown) { super("WORKBUDDY_SUBMISSION_NOT_STARTED", stage, cause); }
}

function interactionText(value: string): string { return value.normalize("NFKC").replace(/[\uFEFF\u200B]/g, "").trim(); }
export function formatInteraction(value: WorkbuddyInteraction): string { return [value.prompt, ...value.options.map((option, index) => `${index + 1}. ${option}`)].filter(Boolean).join("\n"); }
export function interactionChoice(value: string, options: readonly string[]): number | undefined {
  const input = interactionText(value).replace(/^[第\s]*(\d+)[、.。:：)]?\s*$/, "$1");
  const number = Number(input);
  if (Number.isInteger(number) && number >= 1 && number <= options.length && String(number) === input) return number - 1;
  const index = options.findIndex((option) => interactionText(option) === input);
  return index >= 0 ? index : undefined;
}
export interface WorkbuddyClient {
  setCollaborationTools?(callbacks?: WorkbuddyCollaborationCallbacks): Promise<void>;
  collaborationAvailable?(): boolean;
  desktopIdentity?(): Promise<LayoutIdentity | undefined>;
  captureLayout?(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined>;
  probeLayout?(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe>;
  setLayoutProfile?(profile?: LayoutProfile): void;
  connect(signal?: AbortSignal, sameTarget?: true): Promise<void>;
  close(): void;
  direct(text: string, timeoutMs?: number, expert?: string, newTask?: boolean): Promise<string>;
  readonly attachmentInput?: boolean;
  complete?(request: AgentRequest, expert?: string, newTask?: boolean, expectedConversationId?: string | null, expectedBlankTaskToken?: string, nativeInput?: boolean, rebind?: (conversationId: string) => Promise<void>): Promise<AgentResponse>;
  aunMessage?(request: AgentRequest): Promise<AgentResponse>;
  pendingInteractionSessionId?(): string | undefined;
  respondInteraction?(response: AgentInteractionResponse, sessionId: string, onMessage?: AgentRequest["onMessage"], signal?: AbortSignal): Promise<AgentResponse>;
  conversationId?(request?: PreparationRequest): Promise<string | undefined>;
  blankTaskToken?(): Promise<string | undefined>;
  activateConversation?(conversationId: string, checkBusy?: boolean, request?: PreparationRequest): Promise<void>;
  listConversations?(): Promise<Array<{ id: string; title: string; updatedAt?: string }>>;
  readHistorySnapshot?(): Promise<WorkbuddyHistorySnapshot>;
  historyAvailability?(request?: PreparationRequest): Promise<{ conversationId?: string; waiting: boolean; generating?: boolean; draft?: boolean }>;
  healthCheck?(): Promise<void>;
  connected(): boolean;
  setPort?(port: number): void;
  createTask?(name?: string, request?: PreparationRequest): Promise<void>;
  createCollaborationTask?(name?: string, request?: PreparationRequest): Promise<string>;
  claimDailyPoints?(): Promise<{ clicked: string[]; skipped: number }>;
}
export interface WorkbuddyCdpOptions { port?: number; timeoutMs?: number; autoApproveAudioTranscription?: boolean; fetchImpl?: typeof fetch; createCdp?: (options: DesktopCdpOptions) => DesktopCdpConnection; windowsExecutable?: DesktopCdpOptions["windowsExecutable"]; }
export const editorSelector = '[data-slate-editor][contenteditable="true"]';
export const assistantSelector = '.cr-agent[data-message-id] [data-assistant-content]';
const taskMessageSelector = '.cr-agent[data-message-id],.cr-self-message[data-user-message-id]';
// 技能和附件属于 Slate void 标签，标签名称不能作为输入正文。
const editorTextFunction = `(editor => {
  const text = editor?.cloneNode(true);
  text?.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width],[data-slate-void="true"]').forEach(item => item.remove());
  return text?.textContent?.replace(/[\\uFEFF\\u200B]/g, '').trim() ?? null;
})`;
// 历史消息视口的 aria-busy 表示加载记录，不能当作模型仍在生成。
const generatingReplyScript = `Boolean(document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]') || [...document.querySelectorAll('[aria-busy="true"]')].some(item => !item.matches?.('.cr-message-list-viewport') && !item.closest?.('.cr-message-list__hydration-skeleton-content')))`;
// 原生当前会话可能尚未渲染在侧栏，旧版没有公开属性时才回退 DOM。
const currentConversationIdScript = `(() => { const conversations = globalThis.wb?.conversations; if (conversations && 'currentId' in conversations) return conversations.currentId || null; return [...document.querySelectorAll('[data-conversation-id]')].find(item => String(item.className).includes('_selected_'))?.getAttribute('data-conversation-id') || null; })()`;
const conversationStateFunction = `((id, waitingForReply) => {
    const selected = ${currentConversationIdScript};
    const editor = document.querySelector(${JSON.stringify(editorSelector)});
    // 待确认时 WorkBuddy 可隐藏输入框，确认卡仍挂在同一个原生会话的输入区。
    const anchor = editor || (waitingForReply && id !== null ? document.querySelector('.conversation-input-area') : null);
    if (!anchor) return 'unknown';
    const key = Object.keys(anchor).find(key => key.startsWith('__reactFiber'));
    // DOM 上保留的 Fiber 可能属于上次渲染；沿当前树核验输入框，避免把旧首页属性当成新任务。
    let root = anchor[key];
    while (root?.return) root = root.return;
    if (root?.stateNode?.current) {
      const stack = [{ fiber: root.stateNode.current, viewId: undefined }];
      let checked = 0;
      while (stack.length && checked++ < 50000) {
        const { fiber, viewId: parentViewId } = stack.pop();
        const props = fiber.memoizedProps;
        const viewId = props && typeof props === 'object' && 'viewConversationId' in props ? props.viewConversationId || null : parentViewId;
        if (fiber.stateNode === anchor) {
          if (viewId === undefined) return !editor ? 'unknown' : selected ? selected === id ? 'match' : 'mismatch' : id === null ? 'match' : 'unknown';
          if (viewId !== selected) return 'unknown';
          return viewId === id ? 'match' : 'mismatch';
        }
        if (fiber.sibling) stack.push({ fiber: fiber.sibling, viewId: parentViewId });
        if (fiber.child) stack.push({ fiber: fiber.child, viewId });
      }
      return 'unknown';
    }
    for (let fiber = anchor[key]; fiber; fiber = fiber.return) {
      if (fiber.memoizedProps && 'viewConversationId' in fiber.memoizedProps) {
        const viewId = fiber.memoizedProps.viewConversationId || null;
        if (viewId !== selected) return 'unknown';
        if (!viewId && id !== null) return 'unknown';
        return viewId === id ? 'match' : 'mismatch';
      }
    }
    // 旧版界面没有输入组件会话属性，沿用侧栏校验。
    if (!editor) return 'unknown';
    if (!selected) return id === null ? 'match' : 'unknown';
    return selected === id ? 'match' : 'mismatch';
  })`;
const conversationMatchesFunction = `(id => ${conversationStateFunction}(id) === 'match')`;
function conversationStateScript(conversationId: string | null): string {
  return `${conversationStateFunction}(${JSON.stringify(conversationId)})`;
}
function conversationMatchesScript(conversationId: string | null): string {
  return `${conversationMatchesFunction}(${JSON.stringify(conversationId)})`;
}
function conversationChangedError(): AgentOperationError {
  return new AgentOperationError("WORKBUDDY_CONVERSATION_CHANGED", "等待 WorkBuddy 回复", new Error("桌面会话已切换或新任务标识未确认，未读取其他任务结果；原桌面任务未被停止，请勿重复提交"));
}
export const chineseLocaleScript = `(() => {
  const key = 'CODEBUDDY_IDE_STORAGE_LANG';
  const legacyKey = 'workbuddy-language';
  const locale = 'zh-CN';
  const changed = localStorage.getItem(key) !== locale || localStorage.getItem(legacyKey) !== locale;
  localStorage.setItem(key, locale);
  localStorage.setItem(legacyKey, locale);
  return changed;
})()`;
export class WorkbuddyCdpClient implements WorkbuddyClient {
  private layoutProfile?: LayoutProfile;
  private get layoutConversationStateFunction(): string { return conversationStateFunction.replaceAll(JSON.stringify(editorSelector), JSON.stringify(this.layoutEditorSelector)); }
  private get layoutConversationFunction(): string { return `((id, waitingForReply) => ${this.layoutConversationStateFunction}(id, waitingForReply) === 'match')`; }
  private layoutConversationMatches(id: string | null, waitingForReply = false): string { return `${this.layoutConversationFunction}(${JSON.stringify(id)}, ${waitingForReply})`; }
  private layoutConversationState(id: string | null, waitingForReply = false): string { return `${this.layoutConversationStateFunction}(${JSON.stringify(id)}, ${waitingForReply})`; }
  setLayoutProfile(profile?: LayoutProfile): void {
    if (profile && profile.identity.pluginId !== "workbuddy") throw new Error("不能将其他插件布局应用到 WorkBuddy");
    this.layoutProfile = profile ? structuredClone(profile) : undefined;
  }
  private layoutSelector(name: string, fallback: string): string { return this.layoutProfile?.controls[name] ? buildControlSelector(this.layoutProfile.controls[name]) : fallback; }
  private get layoutEditorSelector(): string { return this.layoutSelector("input", editorSelector); }
  private get layoutAssistantSelector(): string { return this.layoutSelector("message", assistantSelector); }
  private get layoutSendLiteral(): string { return this.layoutProfile?.controls.send ? JSON.stringify(buildControlSelector(this.layoutProfile.controls.send)) : `'button[aria-label="发送"]'`; }
  async desktopIdentity(): Promise<LayoutIdentity | undefined> {
    if (!this.connected()) return;
    const ua = await this.evaluate("navigator.userAgent");
    if (typeof ua !== "string") return;
    const version = /WorkBuddy\/([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)/.exec(ua)?.[1];
    if (!version) return;
    return { pluginId: "workbuddy", desktopVersion: version, platform: /Windows NT/.test(ua) ? "win32" : /Mac OS X/.test(ua) ? "darwin" : "linux", channel: "stable", language: "zh-CN" };
  }
  async captureLayout(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined> {
    signal?.throwIfAborted();
    if (!this.connected()) return;
    const state = await this.historyAvailability();
    if (state.draft || state.generating || state.waiting) return;
    return { input: { attributes: { "data-slate-editor": "true", contenteditable: "true" } }, send: { tag: "button", attributes: { "aria-label": "发送" } } };
  }
  async probeLayout(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe> {
    // 新连接只在候选布局内等待页面挂载，原生回执不依赖聊天界面。
    for (;;) {
      signal?.throwIfAborted();
      const result = await this.probeCurrentLayout(profile, operation, signal);
      if (result.ok || Date.now() >= this.layoutReadyUntil) {
        if (result.ok) this.layoutReadyUntil = 0;
        return result;
      }
      await sleep(200);
    }
  }
  private async probeCurrentLayout(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe> {
    if (profile.identity.pluginId !== "workbuddy" || !this.connected()) return { ok: false, reason: "WorkBuddy 布局身份或连接不符", controls: {} };
    if (operation !== "chat" && operation !== "attachment") return { ok: false, reason: "该 WorkBuddy 操作尚无独立布局验收", controls: {} };
    const state = await this.historyAvailability();
    if (state.draft || state.generating || state.waiting) return { ok: false, reason: `WorkBuddy 当前${[state.draft && "存在草稿", state.generating && "正在生成", state.waiting && "存在待确认交互"].filter(Boolean).join("、")}`, controls: {} };
    const controls: LayoutProbe["controls"] = {};
    if (!profile.controls.input || !profile.controls.send) return { ok: false, reason: "WorkBuddy 布局缺少输入或发送控件", controls };
    for (const name of ["input", "send"]) { signal?.throwIfAborted(); controls[name] = await this.evaluate(buildControlProbeExpression(profile.controls[name])) as LayoutProbe["controls"][string]; }
    const valid = Object.entries(controls).every(([name, item]) => item.matches === 1 && item.visible && (name === "send" || !item.blocked));
    // 保留输入组件与侧栏原生会话的交叉校验，候选只改变输入定位。
    const candidateIdentity = conversationStateScript(state.conversationId ?? null).replaceAll(JSON.stringify(editorSelector), JSON.stringify(buildControlSelector(profile.controls.input)));
    const identityMatches = await this.evaluate(`(${candidateIdentity}) === 'match'`);
    return { ok: valid && identityMatches === true, reason: !valid ? "WorkBuddy 控件缺失、不可见、歧义或输入被禁用" : identityMatches !== true ? "WorkBuddy 输入组件与当前原生会话不一致" : "WorkBuddy 控件及会话身份通过只读检查", controls };
  }
  readonly attachmentInput = true;
  async aunMessage(request: AgentRequest): Promise<AgentResponse> {
    const message = request.aunMessage;
    if (!message || !["origin", "reply"].includes(message.action) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(message.nativeSessionId)) throw new Error("WorkBuddy 原生会话参数无效");
    request.signal?.throwIfAborted();
    if (message.action === "reply" && (!message.requestId || !request.task.trim())) throw new Error("WorkBuddy 原生会话回执缺少原请求或正文");
    const digest = createHash("sha256").update(JSON.stringify([message.nativeSessionId, message.requestId])).digest("hex");
    // 原生 SDK 只接受去横线的 UUIDv7；同一回执在重载后仍使用同一原生请求号。
    const nativeRequestId = Math.max(0, message.createdAt ?? 0).toString(16).padStart(12, "0").slice(-12) + "7" + digest.slice(13, 16) + "8" + digest.slice(17, 32);
    message.guard?.();
    const state = await this.evaluate(`(async () => {
      const id = ${JSON.stringify(message.nativeSessionId)}, requestId = ${JSON.stringify(nativeRequestId)};
      const snapshot = await globalThis.__wbInvoke('wb:conversations:get', {}, id);
      if (snapshot?.info?.id !== id || snapshot.info.transport !== 'local' || typeof snapshot.sourceInstanceId !== 'string' || !snapshot.sourceInstanceId) throw new Error('WorkBuddy 原生会话不存在或本机实例无法核验');
      if (${JSON.stringify(message.action)} === 'origin') return { state: 'delivered' };
      const conversation = await globalThis.wb?.conversations?.get(id);
      if (conversation?.info?.id !== id || conversation.info.transport !== 'local' || typeof conversation.requests !== 'function' || typeof conversation.sendPrompt !== 'function' || typeof conversation.getDispatchState !== 'function') throw new Error('WorkBuddy 原生会话交付入口不可用');
      const existing = await conversation.requests({ resultScope: 'all' });
      if (!Array.isArray(existing?.items)) throw new Error('WorkBuddy 原生会话历史无法核验');
      if (existing.items.some(item => item.id === requestId)) return { state: 'delivered', nativeRequestId: requestId };
      const dispatch = await conversation.getDispatchState();
      if (dispatch?.decision?.kind !== 'ready') return { state: 'waiting' };
      const current = await globalThis.__wbInvoke('wb:conversations:get', {}, id);
      if (current?.info?.id !== id || current.sourceInstanceId !== snapshot.sourceInstanceId) throw new Error('WorkBuddy 原生会话实例已变化，未交付');
      const result = await conversation.sendPrompt([{ type: 'text', text: ${JSON.stringify(request.task)} }], {
        clientRequestId: requestId, emitUserMessage: true, _admissionSource: 'external', _meta: { 'codebuddy.ai/conversationRequestId': requestId }
      });
      if (result?.errorCode || result?.__wbError) throw new Error('WorkBuddy 原生会话交付失败：' + (result.message || result.errorCode));
      const saved = await conversation.requests({ resultScope: 'all' });
      if (!Array.isArray(saved?.items) || !saved.items.some(item => item.id === requestId)) throw new Error('WorkBuddy 原生会话提交状态未知，未确认交付');
      return { state: 'delivered', nativeRequestId: requestId };
    })()`).catch(error => {
      if (message.action === "reply" && error instanceof WorkbuddyCdpTransportError) return { state: "waiting", error: errorDetails(error) };
      throw error;
    }) as AgentResponse["aunMessage"];
    request.signal?.throwIfAborted();
    if (!state || !["waiting", "delivered"].includes(state.state)) throw new Error("WorkBuddy 原生会话交付状态无效");
    return { text: state.state === "waiting" ? "原始会话忙，回执等待交付" : "已核验原始会话交付", sessionId: message.nativeSessionId, aunMessage: state };
  }
  private layoutReadyUntil = 0;
  private socket?: WebSocket; private sequence = 0; private readonly pending = new Map<number, Pending>();
  private pendingInteraction?: WorkbuddyInteraction;
  private pendingInteractionCleanup?: string[];
  private recentlyCreatedConversationId?: string;
  private replyDeadline?: number;
  private readonly autoApproveAudioTranscription: boolean;
  private collaboration?: WorkbuddyCollaborationTools;
  private collaborationCallbacks?: WorkbuddyCollaborationCallbacks;
  private collaborationConfigured = false;
  private readonly transport?: DesktopCdpConnection;
  private transportReady = false;
  private initialization?: Promise<void>;
  private port: number; private readonly timeoutMs: number; private readonly fetchImpl: typeof fetch;
  constructor(options: WorkbuddyCdpOptions = {}) {
    this.autoApproveAudioTranscription = options.autoApproveAudioTranscription !== false;
    this.port = options.port ?? Number(process.env.WORKBUDDY_CDP_PORT ?? "9229");
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.transport = options.createCdp?.({ label: "WorkBuddy", port: this.port, fetchImpl: options.fetchImpl, windowsExecutable: options.windowsExecutable,
      select: targets => targets.find(target => target.type === "page" && /workbuddy/i.test(`${target.title} ${target.url}`)),
      onEvent: (method, params) => this.cdpEvent(method, params),
      onDisconnect: () => this.clearConnectionState(),
    });
  }
  setPort(port: number): void { this.transport?.setPort(port); this.port = port; }
  connected(): boolean { return this.transport ? this.transportReady && this.transport.connected() : this.socket?.readyState === WebSocket.OPEN; }
  async healthCheck(): Promise<void> {
    if (!this.connected()) throw new WorkbuddyCdpTransportError(`WorkBuddy CDP 未连接（端口 ${this.port}）`);
    const response = await this.cdp("Runtime.evaluate", { expression: "document.readyState !== 'loading'", returnByValue: true });
    if (response.result?.result?.value !== true) throw new Error("WorkBuddy 页面尚未就绪");
  }
  pendingInteractionSessionId(): string | undefined { return this.pendingInteraction?.sessionId; }
  collaborationAvailable(): boolean { return this.collaboration?.available() ?? false; }
  async setCollaborationTools(callbacks?: WorkbuddyCollaborationCallbacks): Promise<void> {
    if (this.collaboration && this.connected()) await this.collaboration.stop();
    if (callbacks) this.collaborationConfigured = true;
    this.collaboration = undefined; this.collaborationCallbacks = callbacks;
    if (this.connected()) await this.initializeCollaboration();
  }
  private async initializeCollaboration(): Promise<void> {
    if (!this.collaborationCallbacks) {
      if (this.collaborationConfigured) await this.evaluate("globalThis.__agentBridgeWorkbuddyCollaboration?.dispose()");
      return;
    }
    const collaboration = this.collaboration = new WorkbuddyCollaborationTools((method, params) => this.cdp(method, params), this.collaborationCallbacks);
    try { await collaboration.start(); }
    catch {
      try { if (this.collaboration === collaboration) await collaboration.stop(); }
      catch { collaboration.disconnected(); }
      if (this.collaboration === collaboration) this.collaboration = undefined;
    }
  }
  async conversationId(request?: PreparationRequest): Promise<string | undefined> {
    return this.preparing("读取 WorkBuddy 会话标识", request, async recovery => {
      const value = await this.evaluate(currentConversationIdScript, recovery, true);
      return typeof value === "string" && value.trim() ? value : undefined;
    });
  }
  async blankTaskToken(): Promise<string | undefined> {
    const token = randomUUID();
    return await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(this.layoutEditorSelector)});
      if (!editor || !(${this.layoutConversationMatches(null)}) || document.querySelectorAll('.cr-agent[data-message-id]').length || document.querySelector(${JSON.stringify(interactionOptionSelector)})) return undefined;
      const previous = globalThis.__agentBridgeWorkbuddyBlankTask;
      if (previous?.editor === editor) return previous.token;
      previous?.clear();
      const reservation = { token: ${JSON.stringify(token)}, editor, clear: () => {
        if (globalThis.__agentBridgeWorkbuddyBlankTask === reservation) delete globalThis.__agentBridgeWorkbuddyBlankTask;
        document.removeEventListener('click', reservation.clear, true);
      } };
      globalThis.__agentBridgeWorkbuddyBlankTask = reservation;
      document.addEventListener('click', reservation.clear, true);
      return reservation.token;
    })()`) as string | undefined;
  }
  async listConversations(): Promise<Array<{ id: string; title: string; updatedAt?: string }>> {
    return await this.evaluate(`(() => {
      const seen = new Set();
      return [...document.querySelectorAll('[data-conversation-id]')].flatMap(element => {
        const id = element.getAttribute('data-conversation-id')?.trim();
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (!id || seen.has(id) || !rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden') return [];
        seen.add(id);
        const title = (element.getAttribute('data-title') || element.getAttribute('aria-label') || element.innerText || element.textContent || '').trim().replace(/\\s+/g, ' ');
        const rawTime = element.getAttribute('data-updated-at') || element.querySelector('time')?.getAttribute('datetime');
        const time = rawTime && Number.isFinite(Date.parse(rawTime)) ? new Date(rawTime).toISOString() : undefined;
        return [{ id, title: title || id, ...(time ? { updatedAt: time } : {}) }];
      });
    })()` ) as Array<{ id: string; title: string; updatedAt?: string }>;
  }
  async activateConversation(conversationId: string, checkBusy = false, request?: PreparationRequest): Promise<void> {
    return this.preparing("恢复 WorkBuddy 原会话", request, async recovery => {
    const id = conversationId.trim();
    if (!id) throw new Error("WorkBuddy 会话标识不能为空");
    const activateOrExpand = `(() => {
      if (${checkBusy} && (${generatingReplyScript} || document.querySelector(${JSON.stringify(interactionOptionSelector)}))) throw new Error('WorkBuddy 当前有待确认操作或正在生成回复，未切换会话');
      const button = [...document.querySelectorAll('[data-conversation-id]')]
        .filter(element => element.getAttribute('data-conversation-id') === ${JSON.stringify(id)})
        .map(item => item.matches('[role="button"],button') ? item : item.querySelector('[role="button"],button') || item.closest('[role="button"],button'))
        .find(item => item && !item.disabled && item.getAttribute('aria-disabled') !== 'true');
      if (button && button.getAttribute('aria-disabled') !== 'true' && !button.disabled) { button.click(); return true; }
      const more = [...document.querySelectorAll('button.conversation-show-more-button')].filter(item => /^查看更多(?:\\s*\\(\\d+\\))?$/.test((item.innerText || item.textContent || '').trim()) && !item.disabled && item.getAttribute('aria-disabled') !== 'true');
      if (more.length) { more.forEach(item => item.click()); return 'expanded'; }
      return false;
    })()`;
    let clicked = await this.evaluate(activateOrExpand, recovery, false);
    if (clicked === "expanded") {
      await this.waitFor(`([...document.querySelectorAll('[data-conversation-id]')].some(item => item.getAttribute('data-conversation-id') === ${JSON.stringify(id)}))`, `WorkBuddy 展开任务列表后未找到会话 ${id}；原会话绑定已保留`, recovery, true);
      clicked = await this.evaluate(activateOrExpand, recovery, false);
    }
    if (clicked !== true) throw new Error(`WorkBuddy 未找到会话 ${id}`);
    await this.waitFor(this.layoutConversationMatches(id), "WorkBuddy 原会话切换未完成", recovery, true);
    });
  }
  async readHistorySnapshot(): Promise<WorkbuddyHistorySnapshot> {
    return await this.evaluate(`(() => {
      const conversationId = ${currentConversationIdScript} || undefined;
      const messages = [...document.querySelectorAll('.cr-agent[data-message-id]')].flatMap(element => {
        const id = element.getAttribute('data-message-id');
        const user = element.querySelector('[data-user-content]');
        const assistant = element.querySelector('[data-assistant-content]');
        if (!id || (!user && !assistant)) return [];
        const content = (user || assistant).cloneNode(true);
        content.querySelectorAll('.cr-reasoning,.cr-process-row,[class*="reasoning"],[data-testid*="reasoning"],[class*="tool"],[data-testid*="tool"],[class*="artifact"],[data-testid*="artifact"],[class*="attachment"],[data-testid*="attachment"],[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(node => node.remove());
        const finished = Boolean(element.querySelector('[data-testid="conversation-finished-footer"]'));
        const text = content.innerText?.trim() || content.textContent?.trim() || '';
        if (!user && !finished) return [];
        return [{ id, role: user ? 'user' : 'assistant', text, complete: true }];
      });
      const first = document.querySelector('.cr-agent[data-message-id]');
      const scroll = first?.parentElement;
      const missingReasons = [];
      const waitingChoice = document.querySelector(${JSON.stringify(interactionOptionSelector)});
      if (waitingChoice) return { conversationId, messages: [], missingReasons, unavailableReason: 'WorkBuddy 正在等待用户选择，暂不读取历史' };
      if (scroll && scroll.scrollHeight > scroll.clientHeight && scroll.scrollTop > 0) missingReasons.push('消息容器当前不在顶部，较早消息可能未加载。');
      else if (scroll && scroll.scrollHeight > scroll.clientHeight && scroll.scrollTop === 0) missingReasons.push('消息容器可能采用虚拟列表，无法证实未渲染消息范围。');
      if (!messages.length) missingReasons.push('当前 DOM 没有带稳定 ID 的用户或助手消息。');
      return { conversationId, messages, missingReasons };
    })()` ) as WorkbuddyHistorySnapshot;
  }
  async historyAvailability(request?: PreparationRequest): Promise<{ conversationId?: string; waiting: boolean; generating?: boolean; draft?: boolean }> {
    const recovery = request && { stage: "检查 WorkBuddy 当前会话忙闲状态", attempts: 0, request };
    const pending = this.pendingInteraction;
    const state = await this.evaluate(`(() => ({
      conversationId: ${currentConversationIdScript} || undefined,
      waiting: Boolean(document.querySelector(${JSON.stringify(interactionOptionSelector)})),
      generating: ${generatingReplyScript},
      draft: Boolean(${editorTextFunction}(document.querySelector(${JSON.stringify(this.layoutEditorSelector)}))),
    }))()`, recovery, true) as { conversationId?: string; waiting: boolean; generating?: boolean; draft?: boolean };
    const messageId = pending?.messageId ?? pending?.continuationMessageId;
    if (pending && messageId && state.conversationId && !state.waiting && !state.generating
      && (!pending.snapshot || pending.snapshot.sessionId === state.conversationId)) {
      const finished = await this.evaluate(`(() => {
        const current = ${currentConversationIdScript};
        if (current !== ${JSON.stringify(state.conversationId)}) return false;
        const message = [...document.querySelectorAll('.cr-agent[data-message-id]')].find(item => item.getAttribute('data-message-id') === ${JSON.stringify(messageId)});
        return Boolean(message?.querySelector('[data-testid="conversation-finished-footer"]'));
      })()`, recovery, true);
      // 用户可直接在桌面完成确认；只凭原会话原消息的完成标记释放旧快照。
      if (finished === true && this.pendingInteraction === pending) this.pendingInteraction = undefined;
    }
    return state;
  }
  async connect(signal?: AbortSignal, sameTarget?: true): Promise<void> {
    signal?.throwIfAborted();
    if (this.connected()) return;
    if (this.transport) {
      await this.transport.connect({ timeoutMs: this.commandTimeout(), signal, sameTarget, attempts: 3,
        retryDelayMs: 250, retry: isDesktopCdpTransportError });
      if (this.transportReady) return;
      if (!this.initialization) {
        const initialization: Promise<void> = Promise.resolve().then(async () => {
          try {
            await this.evaluate(chineseLocaleScript);
            if (this.initialization !== initialization || !this.transport!.connected()) throw new WorkbuddyCdpTransportError("WorkBuddy CDP 初始化期间连接已变更");
            await this.initializeCollaboration();
            if (this.initialization !== initialization || !this.transport!.connected()) throw new WorkbuddyCdpTransportError("WorkBuddy CDP 初始化期间连接已变更");
            this.layoutReadyUntil = Date.now() + this.commandTimeout();
            this.transportReady = true;
          } catch (error) {
            if (this.initialization === initialization) this.close();
            throw error;
          }
        });
        this.initialization = initialization;
      }
      await this.initialization;
      signal?.throwIfAborted();
      return;
    }
    this.close();
    let response: Response;
    try { response = await this.fetchImpl(`http://127.0.0.1:${this.port}/json`, { signal: AbortSignal.timeout(this.commandTimeout()) }); }
    catch (error) { throw new Error(`WorkBuddy CDP 连接失败（端口 ${this.port}）；桌面升级后请在后台使用“重启桌面”恢复连接`, { cause: error }); }
    if (!response.ok) throw new Error(`WorkBuddy CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Target[];
    const page = targets.find((target) => target.type === "page" && /workbuddy/i.test(`${target.title} ${target.url}`));
    if (!page?.webSocketDebuggerUrl) throw new Error(`未找到 WorkBuddy 页面 target（端口 ${this.port}）`);
    this.socket = new WebSocket(page.webSocketDebuggerUrl);
    const socket = this.socket;
    socket.onmessage = event => { if (this.socket === socket) this.onMessage(String(event.data)); };
    socket.onclose = () => { if (this.socket === socket) this.close(); };
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new WorkbuddyCdpTransportError(`WorkBuddy CDP WebSocket 连接超时（端口 ${this.port}）`)), this.commandTimeout());
        socket.onopen = () => { clearTimeout(timer); resolve(); };
        socket.onerror = () => { clearTimeout(timer); reject(new WorkbuddyCdpTransportError(`WorkBuddy CDP WebSocket 连接失败（端口 ${this.port}）`)); };
        socket.onclose = () => { clearTimeout(timer); if (this.socket === socket) this.close(); reject(new WorkbuddyCdpTransportError(`WorkBuddy CDP WebSocket 已关闭（端口 ${this.port}）`)); };
      });
      await this.evaluate(chineseLocaleScript);
      await this.initializeCollaboration();
      this.layoutReadyUntil = Date.now() + this.commandTimeout();
    } catch (error) { this.close(); throw error; }
  }
  private clearConnectionState(): void {
    this.layoutReadyUntil = 0;
    this.transportReady = false;
    this.initialization = undefined;
    this.collaboration?.disconnected(); this.collaboration = undefined;
  }
  close(): void {
    this.clearConnectionState();
    if (this.transport) { this.transport.disconnect(); return; }
    const socket = this.socket;
    this.socket = undefined;
    for (const pending of this.pending.values()) pending.reject(new WorkbuddyCdpTransportError(`WorkBuddy CDP 已关闭（端口 ${this.port}）`));
    this.pending.clear();
    socket?.close();
  }
  async createCollaborationTask(name?: string, request?: PreparationRequest): Promise<string> {
    request?.signal?.throwIfAborted();
    const recovery = { stage: "创建 WorkBuddy 原生协作会话", attempts: 0, request };
    const state = await this.historyAvailability(request ?? {});
    if (state.generating || state.waiting) throw new Error("WorkBuddy 当前有待确认操作或正在生成回复，未创建协作会话");
    const conversationId = randomUUID();
    const created = await this.evaluate(`(async () => {
      // 公开接口接入 renderer，随后精确导航，不依赖空会话是否出现在侧栏。
      const item = await globalThis.wb?.conversations?.create(${JSON.stringify({ conversationId, origin: "desktop", kind: "task", transport: "local" })});
      if (item?.errorCode || item?.info?.id !== ${JSON.stringify(conversationId)}) throw new Error(item?.message || '原生会话创建未返回预期 ID');
      const snapshot = await globalThis.__wbInvoke('wb:conversations:get', {}, ${JSON.stringify(conversationId)});
      return { id: item.info.id, snapshot: { id: snapshot?.info?.id, transport: snapshot?.info?.transport, sourceInstanceId: snapshot?.sourceInstanceId } };
    })()`, recovery, false) as any;
    if (created?.id !== conversationId || created.snapshot?.id !== conversationId || created.snapshot.transport !== "local" || typeof created.snapshot.sourceInstanceId !== "string" || !created.snapshot.sourceInstanceId) throw new Error("WorkBuddy 原生协作会话创建失败，未发送消息");
    request?.signal?.throwIfAborted();
    recovery.stage = "导航到 WorkBuddy 新协作会话";
    await this.evaluate(`(async () => {
      if (${generatingReplyScript} || document.querySelector(${JSON.stringify(interactionOptionSelector)})) throw new Error('WorkBuddy 当前有待确认操作或正在生成回复，未切换会话');
      if (typeof globalThis.wb?.navigation?.goto !== 'function') throw new Error('WorkBuddy 原生会话导航接口不可用，未发送消息');
      await globalThis.wb.navigation.goto(${JSON.stringify(`/conversation/${encodeURIComponent(conversationId)}`)});
    })()`, recovery, false);
    await this.waitFor(`globalThis.wb?.conversations?.currentId === ${JSON.stringify(conversationId)} && ${this.layoutConversationMatches(conversationId)}`, "WorkBuddy 新协作会话与输入框身份尚未同步", recovery, true);
    if (await this.conversationId(request) !== conversationId) throw new Error("WorkBuddy 新协作会话激活身份校验失败");
    return conversationId;
  }
  async createTask(_name?: string, request?: PreparationRequest): Promise<void> {
    return this.preparing("新建并校验 WorkBuddy 会话", request, async recovery => {
    this.recentlyCreatedConversationId = undefined;
    const snapshot = `(() => { const selected = [...document.querySelectorAll('[data-conversation-id]')].find((item) => String(item.className).includes('_selected_')); const editor = document.querySelector(${JSON.stringify(this.layoutEditorSelector)}); const text = ${editorTextFunction}(editor); return { url: location.href, conversationId: selected?.getAttribute('data-conversation-id') ?? null, selected: Boolean(selected), messages: document.querySelectorAll('.cr-agent[data-message-id]').length, editor: text, home: Boolean(editor?.querySelector('[data-slate-placeholder="true"]')) }; })()`;
    const before = await this.evaluate(`(() => { const state = ${snapshot}; const loginRequired = [...document.querySelectorAll('a,button,[role="button"]')].some(item => /^(?:登录|立即登录|sign in)$/i.test(item.textContent?.trim() ?? '')); return { ...state, loginRequired }; })()`, recovery, true) as { url: string; conversationId: string | null; messages: number; editor: string | null; selected: boolean; home: boolean; loginRequired: boolean };
    if (before.loginRequired) throw new Error("WorkBuddy 尚未登录，请先在桌面端登录后重试");
    try {
      await this.waitFor(`(() => { const button = [...document.querySelectorAll('button,[role="button"],[role="tab"]')].find(item => { const label = [item.innerText, item.textContent, item.getAttribute('aria-label'), item.getAttribute('title'), item.getAttribute('data-testid')].filter(Boolean).map(value => String(value).normalize('NFKC').replace(/\\s+/g, ' ').trim().toLowerCase()); return label.some(value => /^(?:新建任务|新建会话|新建对话|开始新任务|new (?:task|chat|conversation))$/.test(value)) && (!item.getClientRects || item.getClientRects().length > 0); }); if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false; button.click(); return true; })()`, "WorkBuddy 新建任务入口未找到或不可用", recovery, false);
      // WorkBuddy 首页不分配任务 ID；此时根据消息和选中任务核验首页，输入正文不影响新建。
      const created = await this.waitFor(`(() => { const state = ${snapshot}; const blank = state.editor !== null && state.messages === 0; const clearedToUnselected = ${before.selected} && !state.selected && state.messages < ${before.messages}; const valid = blank && ((state.conversationId && state.conversationId !== ${JSON.stringify(before.conversationId)}) || state.url !== ${JSON.stringify(before.url)} || (!state.selected && (state.home || ${before.messages} === 0) && ${this.layoutConversationMatches(null)}) || clearedToUnselected); return valid && { conversationId: state.conversationId }; })()`, "WorkBuddy 新任务状态校验失败", recovery, true) as { conversationId?: string | null };
      if (created?.conversationId) {
        await this.waitFor(this.layoutConversationMatches(created.conversationId), "WorkBuddy 新会话输入组件未就绪", recovery, true);
        this.recentlyCreatedConversationId = created.conversationId;
      }
    } catch (error) {
      request?.signal?.throwIfAborted();
      if (error instanceof AgentOperationError) throw error;
      const summarize = (state: typeof before) => {
        let url = "[无效地址]";
        try {
          const parsed = new URL(state.url);
          url = parsed.protocol === "file:" ? "file:///[本地路径已隐藏]" : `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
        } catch { /* 无效地址不输出原文，避免带入凭证。 */ }
        return { url, selected: state.selected, messages: state.messages, editorPresent: state.editor !== null, editorEmpty: state.editor === "", home: state.home };
      };
      let after: ReturnType<typeof summarize> | string = "快照不可用";
      try { after = summarize(await this.evaluate(snapshot) as typeof before); } catch { /* 诊断失败不覆盖原始错误。 */ }
      throw new Error(`${error instanceof Error ? error.message : String(error)}；页面状态：${JSON.stringify({ before: summarize(before), after })}`, { cause: error });
    }
    this.pendingInteraction = undefined;
    const temporaryPaths = this.pendingInteractionCleanup;
    this.pendingInteractionCleanup = undefined;
    if (temporaryPaths?.length) await this.cleanupTemporaryFiles(temporaryPaths);
    });
  }
  async claimDailyPoints(): Promise<{ clicked: string[]; skipped: number }> {
    return await this.evaluate(`(() => {
      const buttons = [...document.querySelectorAll('button,[role="button"]')];
      const clicked = [];
      let skipped = 0;
      for (const button of buttons) {
        const label = [...new Set([button.innerText, button.textContent, button.getAttribute('aria-label'), button.getAttribute('title')].filter(Boolean))].join(' ').normalize('NFKC').replace(/\\s+/g, ' ').trim();
        if (!label || !button.getClientRects().length || button.disabled || button.getAttribute('aria-disabled') === 'true') continue;
        let parent = button.parentElement;
        let context = '';
        for (let depth = 0; parent && depth < 5; depth++, parent = parent.parentElement) {
          const text = (parent.innerText || parent.textContent || '').normalize('NFKC').replace(/\\s+/g, ' ').trim();
          if (/(积分|签到|奖励|任务)/.test(text)) { context = text; break; }
        }
        if (!context) continue;
        if (/购买|加购|充值|升级|开通|兑换|抽奖/.test(label + context)) { skipped++; continue; }
        if (!/(签到|领取(?:积分|奖励)?|收下奖励|去完成)/.test(label)) continue;
        button.click(); clicked.push(label);
      }
      const carousel = document.querySelector('.wb-slot--avatar-top-combo')?.shadowRoot;
      const dots = [...(carousel?.querySelectorAll('.dot') ?? [])];
      const active = dots.find((dot) => dot.getAttribute('data-on') === '1');
      for (const dot of dots) {
        dot.click();
        const card = carousel?.querySelector('#rw')?.innerText ?? '';
        const claim = carousel?.querySelector('#go');
        let props;
        try { props = JSON.parse(claim?.getAttribute('data-track-props') ?? '{}'); } catch { props = {}; }
        if (/Buddy加油站/.test(card) && /每日可领/.test(card) && claim?.innerText?.trim() === '立即领取' && props.index === 0 && props.type === 'checkin' && !claim.disabled && claim.getAttribute('aria-disabled') !== 'true') {
          claim.click(); clicked.push('Buddy加油站：立即领取');
          break;
        }
      }
      if (!clicked.includes('Buddy加油站：立即领取')) active?.click();
      return { clicked, skipped };
    })()`) as { clicked: string[]; skipped: number };
  }
  async direct(text: string, timeoutMs = WORKBUDDY_MAX_WAIT_MS, expert?: string, newTask = false): Promise<string> {
    return (await this.complete({ task: text, timeoutMs }, expert, newTask)).text;
  }
  async complete(request: AgentRequest, expert?: string, newTask = false, expectedConversationId?: string | null, expectedBlankTaskToken?: string, nativeInput = false, rebind?: (conversationId: string) => Promise<void>): Promise<AgentResponse> {
    let stage = "准备 WorkBuddy 桌面任务";
    let mayHaveSubmitted = false;
    try {
      request.signal?.throwIfAborted();
      validateAttachments(request.attachments);
      const text = request.task;
      const timeoutMs = Math.min(request.timeoutMs ?? WORKBUDDY_MAX_WAIT_MS, WORKBUDDY_MAX_WAIT_MS);
      if (expectedConversationId === null && this.recentlyCreatedConversationId) expectedConversationId = this.recentlyCreatedConversationId;
      this.recentlyCreatedConversationId = undefined;
      let conversationMatches = expectedConversationId === undefined ? "true" : this.layoutConversationMatches(expectedConversationId);
      if (expectedBlankTaskToken) conversationMatches = `(${conversationMatches}) && globalThis.__agentBridgeWorkbuddyBlankTask?.token === ${JSON.stringify(expectedBlankTaskToken)} && globalThis.__agentBridgeWorkbuddyBlankTask.editor === document.querySelector(${JSON.stringify(this.layoutEditorSelector)})`;
      if (typeof expectedConversationId === "string") await this.waitForConversation(expectedConversationId, "WorkBuddy 原会话页面未恢复，暂时无法确认会话", true);
      else if (expectedConversationId === null && !await this.evaluate(conversationMatches)) throw new Error("WorkBuddy 桌面任务与预期会话不符，未输入消息或确认选项");
      if (!this.pendingInteraction && request.sessionId && !newTask && !expert) {
        const interaction = await this.readInteraction(expectedConversationId);
        if (interaction) this.pendingInteraction = { ...interaction, sessionId: request.sessionId, ...(request.interactionMode === "task-bound" ? { taskBound: true } : {}) };
      }
      if (this.pendingInteraction) {
        if (this.pendingInteraction.taskBound) throw new Error("WorkBuddy 原任务正在等待结构化确认，普通正文不能代替确认");
        if (this.pendingInteraction.sessionId && this.pendingInteraction.sessionId !== request.sessionId) throw new Error("WorkBuddy 正在等待另一个会话的选择");
        stage = "继续 WorkBuddy 待确认的任务";
        mayHaveSubmitted = true;
        return await this.continueInteraction(text, timeoutMs, request.onMessage, request.signal, expectedConversationId, this.pendingInteraction);
      }
      // 专家选择和新任务会改变桌面状态，连接中断后由原操作分辨状态。
      mayHaveSubmitted = Boolean(expert || newTask);
      if (expert) {
        const assignedId = await this.selectExpert(expert, expectedConversationId);
        if (expectedConversationId !== undefined && assignedId) {
          expectedConversationId = assignedId;
          conversationMatches = this.layoutConversationMatches(assignedId);
        }
      } else if (newTask) await this.createTask(undefined, request);
      if (expectedConversationId === null && this.recentlyCreatedConversationId) {
        expectedConversationId = this.recentlyCreatedConversationId;
        this.recentlyCreatedConversationId = undefined;
        conversationMatches = this.layoutConversationMatches(expectedConversationId);
        await this.waitForConversation(expectedConversationId, "WorkBuddy 新会话页面未恢复，暂时无法确认会话");
      }
      stage = "填写 WorkBuddy 输入框";
      await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(this.layoutEditorSelector)}))`, "WorkBuddy 输入框未就绪");
      const before = JSON.parse(String(await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(taskMessageSelector)})].map(element => ({ id: element.getAttribute('data-message-id') || element.getAttribute('data-user-message-id') })))`))) as Array<{ id: string | null }>;
      const beforeIds = new Set(before.map((item) => item.id).filter((id): id is string => Boolean(id)));
      request.signal?.throwIfAborted();
      if (nativeInput) {
        if (!await this.evaluate(`(() => {
          if (!(${conversationMatches})) return false;
          const element = document.querySelector(${JSON.stringify(this.layoutEditorSelector)});
          if (!element) return false;
          element.focus();
          // execCommand 只改变零宽占位 DOM，必须通过 Slate 更新正文状态。
          let fiber = element[Object.keys(element).find(key => key.startsWith('__reactFiber'))];
          for (let depth = 0; fiber && depth < 32; depth++, fiber = fiber.return) {
            const editor = fiber.memoizedProps?.editor;
            if (!editor || !['string', 'start', 'end', 'select', 'insertText'].every(key => typeof editor[key] === 'function')) continue;
            editor.select({ anchor: editor.start([]), focus: editor.end([]) });
            if (document.querySelector(${JSON.stringify(this.layoutEditorSelector)}) !== element || !(${conversationMatches})) return false;
            editor.insertText(${JSON.stringify(text)});
            return true;
          }
          return false;
        })()`)) throw new Error("WorkBuddy 输入框未就绪或任务变化，未输入消息");
      } else {
        if (!await this.evaluate(`(() => { if (!(${conversationMatches})) return false; const element = document.querySelector(${JSON.stringify(this.layoutEditorSelector)}); if (!element) return false; element.focus(); const selection = window.getSelection(); const range = document.createRange(); range.selectNodeContents(element); selection?.removeAllRanges(); selection?.addRange(range); return true; })()`)) throw new Error("WorkBuddy 输入框未找到或桌面会话已切换，未输入消息");
        request.signal?.throwIfAborted();
        await this.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace" });
        request.signal?.throwIfAborted();
        await this.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace" });
        request.signal?.throwIfAborted();
        await this.cdp("Input.insertText", { text });
      }
      if (!await this.evaluate(`document.querySelector(${JSON.stringify(this.layoutEditorSelector)})?.innerText.trim() === ${JSON.stringify(text.trim())}`)) throw new Error("WorkBuddy 输入内容校验失败，未发送消息");
      const temporaryPaths: string[] = [];
      let failure: unknown;
      try {
      if (rebind && expectedConversationId) {
        stage = "确认 WorkBuddy 原生协作宿主可用";
        const result = await this.collaboration?.prepareSubmission(expectedConversationId);
        if (!result || result.disconnected) throw new WorkbuddyCdpTransportError("WorkBuddy 协作宿主暂不可用，任务尚未提交");
        if (!result.ready) throw new Error(result.message || "WorkBuddy 原生协作会话未通过发送检查");
      }
      if (request.attachments?.length) {
        // 附件挂载回执丢失时，重复填充会留下重复附件。保留原草稿待核查。
        mayHaveSubmitted = true;
        stage = "向 WorkBuddy 提交入站附件";
        await this.injectAttachments(request.attachments, temporaryPaths);
        if (!await this.evaluate(`(() => {
          const editor = document.querySelector(${JSON.stringify(this.layoutEditorSelector)}); if (!editor) return false;
          const clone = editor.cloneNode(true);
          for (const tag of clone.querySelectorAll('[class*="_fileTag"]')) tag.remove();
          clone.style.position = 'absolute'; clone.style.left = '-100000px'; document.body.appendChild(clone);
          try { return clone.innerText.replace(/[\\uFEFF\\u200B]/g, '').trim() === ${JSON.stringify(text.trim())}; }
          finally { clone.remove(); }
        })()`)) throw new Error("WorkBuddy 附件上传后的正文校验失败，未发送消息");
      }
      stage = "向 WorkBuddy 提交任务（尚未确认发送）";
      await this.waitFor(`(() => { const button = document.querySelector(${this.layoutSendLiteral}); return Boolean(button && !button.disabled); })()`, "WorkBuddy 发送按钮未就绪");
      request.signal?.throwIfAborted();
      mayHaveSubmitted = true;
      let submissionError: WorkbuddyCdpTransportError | undefined;
      if (expectedConversationId === null) {
        // 新任务标识可能晚于发送回执；只延长原次点击的观察，不再次提交。
        const assignmentTimeoutMs = Math.max(1, Math.min(timeoutMs, 120_000));
        const assignmentSlot = `__agentBridgeWorkbuddyAssignment_${randomUUID().replaceAll("-", "")}`;
        let assignedId: unknown = { unconfirmed: true };
        try {
          if (!await this.evaluate(`(() => {
            if (!(${conversationMatches})) return false;
            ${nativeInput ? `if (${editorTextFunction}(document.querySelector(${JSON.stringify(this.layoutEditorSelector)})) !== ${JSON.stringify(text.trim())}) return false;` : ""}
            const button = document.querySelector(${this.layoutSendLiteral});
            if (!button || button.disabled) return false;
            const state = { existingIds: [...document.querySelectorAll('[data-conversation-id]')].map(item => item.getAttribute('data-conversation-id')), candidate: undefined, cancelled: false };
            globalThis[${JSON.stringify(assignmentSlot)}] = state;
            button.click();
            state.changed = () => { state.cancelled = true; };
            document.addEventListener('click', state.changed, true);
            document.addEventListener('keydown', state.changed, true);
            return true;
          })()`, undefined, false)) throw new Error("WorkBuddy 发送按钮不可用、正文已变化或桌面会话已切换，未发送消息");
          const deadline = Date.now() + assignmentTimeoutMs;
          // 后台页面计时器会被节流；由宿主续读原次点击，页面只保留身份及人工切换凭证。
          while (Date.now() < deadline) {
            const observed = await this.evaluate(`(() => {
              const state = globalThis[${JSON.stringify(assignmentSlot)}];
              if (!state || state.cancelled) return null;
              const id = [...document.querySelectorAll('[data-conversation-id]')].find(item => String(item.className).includes('_selected_'))?.getAttribute('data-conversation-id');
              if (!id) return state.candidate ? null : false;
              if (state.existingIds.includes(id) || state.candidate && state.candidate !== id) return null;
              state.candidate = id;
              return ${this.layoutConversationFunction}(id, true) ? id : false;
            })()`);
            if (observed !== false) { assignedId = observed; break; }
            await sleep(Math.max(1, Math.min(200, deadline - Date.now())));
          }
        } finally {
          await this.evaluate(`(() => { const state = globalThis[${JSON.stringify(assignmentSlot)}]; if (state?.changed) { document.removeEventListener('click', state.changed, true); document.removeEventListener('keydown', state.changed, true); } delete globalThis[${JSON.stringify(assignmentSlot)}]; })()`).catch(() => undefined);
        }
        if ((assignedId as { unconfirmed?: boolean } | null)?.unconfirmed) throw new AgentOperationError("WORKBUDDY_CONVERSATION_UNCONFIRMED", "确认 WorkBuddy 新任务标识", new Error(`已等待 ${Math.round(assignmentTimeoutMs / 1000)} 秒，侧栏与输入组件未确认同一新任务；任务已提交，未重发`));
        if (typeof assignedId !== "string" || !assignedId) throw conversationChangedError();
        expectedConversationId = assignedId;
        conversationMatches = this.layoutConversationMatches(assignedId);
      } else {
        try {
          if (!await this.evaluate(`(() => {
            if (!(${conversationMatches})) return false;
            ${nativeInput ? `if (${editorTextFunction}(document.querySelector(${JSON.stringify(this.layoutEditorSelector)})) !== ${JSON.stringify(text.trim())}) return false;` : ""}
            const button = document.querySelector(${this.layoutSendLiteral}); if (!button || button.disabled) return false; button.click(); return true;
          })()`)) throw new Error("WorkBuddy 发送按钮不可用、正文已变化或桌面会话已切换，未发送消息");
        } catch (error) { if (!(error instanceof WorkbuddyCdpTransportError)) throw error; submissionError = error; }
      }
      stage = "等待 WorkBuddy 本轮消息与回复（不重复提交，桌面未被停止）";
      const response = await this.waitForReply(beforeIds, timeoutMs, undefined, undefined, request.sessionId, request.onMessage, request.signal, expectedConversationId ?? undefined, submissionError, request.interactionMode === "task-bound", text, request.aunExecution ? { rebind } : undefined);
      if (this.pendingInteraction && temporaryPaths.length) this.pendingInteractionCleanup = temporaryPaths;
      return expectedBlankTaskToken ? { ...response, sessionId: expectedConversationId ?? undefined } : response;
      } catch (error) { failure = error; throw error; }
      finally {
        if (temporaryPaths.length && this.pendingInteractionCleanup !== temporaryPaths) {
          try { await this.cleanupTemporaryFiles(temporaryPaths); }
          catch (error) {
            if (failure !== undefined) throw new AggregateError([failure, error], `${failure instanceof Error ? failure.message : String(failure)}；临时附件清理失败`, { cause: failure });
            throw error;
          }
        }
      }
    } catch (error) {
      if (!mayHaveSubmitted && error instanceof WorkbuddyCdpTransportError) throw new WorkbuddySubmissionNotStartedError(stage, error);
      if (error instanceof AgentOperationError) throw error;
      if (error instanceof AggregateError) throw Object.assign(error, { code: "WORKBUDDY_TASK_FAILED", stage });
      throw new AgentOperationError("WORKBUDDY_TASK_FAILED", stage, error);
    }
  }
  async respondInteraction(response: AgentInteractionResponse, sessionId: string, onMessage?: AgentRequest["onMessage"], signal?: AbortSignal): Promise<AgentResponse> {
    const pending = this.pendingInteraction;
    const snapshot = pending?.snapshot;
    if (!isInteractionResponse(response) || !pending || !snapshot || pending.sessionId !== sessionId
      || response.interactionId !== snapshot.interactionId || response.revision !== snapshot.revision || response.sessionId !== snapshot.sessionId) throw new Error("WorkBuddy 待确认任务不存在、已处理或会话及版本不一致");
    const index = snapshot.options.findIndex(option => option.optionId === response.optionId);
    if (index < 0) throw new Error("WorkBuddy 原生选项不存在，未确认");
    signal?.throwIfAborted();
    if (await this.conversationState(snapshot.sessionId, true) !== "match") throw new Error("WorkBuddy 桌面会话变化，未确认");
    const current = await this.readInteraction(snapshot.sessionId);
    if (!current || JSON.stringify(interactionIdentity(current)) !== JSON.stringify(interactionIdentity(pending))) throw new Error("WorkBuddy 待确认选项已变化或过期，未确认");
    // 点击前消费凭证；传输故障只读取原任务，不能再次消费积分。
    delete pending.snapshot;
    return this.continueInteraction(String(index + 1), WORKBUDDY_MAX_WAIT_MS, onMessage, signal, snapshot.sessionId, pending);
  }
  private async clickInteraction(index: number, expectedConversationId: string | null | undefined, expectedInteraction: WorkbuddyInteraction, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const conversationMatches = expectedConversationId === undefined ? "true" : this.layoutConversationMatches(expectedConversationId, true);
    return await this.evaluate(`(async () => {
      if (!(${conversationMatches})) return false;
      const options = ${interactionNodesScript};
      const current = ${interactionSnapshotScript}(options);
      if (!current || JSON.stringify([current.messageId, current.prompt, current.options, current.native, current.creditApproval]) !== ${JSON.stringify(JSON.stringify(interactionIdentity(expectedInteraction)))}) return false;
      const option = options[${index}]; if (!option || option.disabled || option.getAttribute('aria-disabled') === 'true') return false;
      const floating = option.closest('[class*="_questionFloating_"]');
      const submit = floating?.matches?.('[class*="_questionFloating_"]') ? floating.querySelector('button[aria-label="发送"]') : undefined;
      const title = submit && floating.querySelector('[class*="_title_"]')?.innerText?.trim();
      if (floating?.matches?.('[class*="_questionFloating_"]') && (!submit || submit.disabled || floating.querySelector('[class*="_pageInfo_"]')?.textContent?.trim() !== '1/1')) return false;
      option.click();
      if (submit) {
        // 新版浮层先选择再发送；等 React 更新后核对选中项，不能提交默认答案。
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (!floating.isConnected || !String(option.className).includes('_selected_') || submit.disabled || submit.getAttribute('aria-disabled') === 'true'
          || floating.querySelector('[class*="_title_"]')?.innerText?.trim() !== title) return false;
        submit.click();
      }
      return true;
    })()`, undefined, false) === true;
  }
  private async continueInteraction(answer: string, timeoutMs: number, onMessage?: AgentRequest["onMessage"], signal?: AbortSignal, expectedConversationId?: string | null, expectedInteraction?: WorkbuddyInteraction): Promise<AgentResponse> {
    const interaction = this.pendingInteraction!;
    const index = interactionChoice(answer, interaction.options);
    if (index === undefined) return { text: formatInteraction(interaction) };
    const temporaryPaths = this.pendingInteractionCleanup;
    const before = JSON.parse(String(await this.evaluate(`JSON.stringify([...document.querySelectorAll('.cr-agent[data-message-id]')].map(element => element.getAttribute('data-message-id'))) `))) as unknown;
    const beforeIds = new Set((Array.isArray(before) ? before : []).filter((id): id is string => typeof id === "string"));
    let submissionError: WorkbuddyCdpTransportError | undefined;
    try {
      if (!await this.clickInteraction(index, expectedConversationId, expectedInteraction ?? interaction, signal)) throw new Error("WorkBuddy 选择项不可用或桌面会话已切换，未确认选项");
    } catch (error) { if (!(error instanceof WorkbuddyCdpTransportError)) throw error; submissionError = error; }
    this.pendingInteraction = undefined;
    let failure: unknown;
    try {
      const response = await this.waitForReply(beforeIds, timeoutMs, interaction.continuationMessageId ?? interaction.messageId, interaction.initialText, interaction.sessionId, onMessage, signal, expectedConversationId ?? undefined, submissionError, interaction.taskBound);
      if (!this.pendingInteraction) this.pendingInteractionCleanup = undefined;
      return response;
    } catch (error) { failure = error; throw error; }
    finally {
      if (temporaryPaths && !this.pendingInteraction) {
        this.pendingInteractionCleanup = undefined;
        try { await this.cleanupTemporaryFiles(temporaryPaths); }
        catch (error) {
          if (failure !== undefined) throw new AggregateError([failure, error], `${failure instanceof Error ? failure.message : String(failure)}；临时附件清理失败`, { cause: failure });
          throw error;
        }
      }
    }
  }
  private async waitForReply(beforeIds: Set<string>, timeoutMs: number, changedId?: string, initialText?: string, sessionId?: string, onMessage?: AgentRequest["onMessage"], signal?: AbortSignal, expectedConversationId?: string | null, initialReadError?: WorkbuddyCdpTransportError, taskBound = false, submittedText?: string, aun?: { rebind?: (conversationId: string) => Promise<void> }): Promise<AgentResponse> {
    if (expectedConversationId === null) throw conversationChangedError();
    timeoutMs = Math.min(timeoutMs, WORKBUDDY_MAX_WAIT_MS);
    const started = Date.now();
    let deadline = started + (submittedText === undefined ? timeoutMs : Math.min(timeoutMs, submissionConfirmationMs));
    let originalConversationId = expectedConversationId;
    let needsRebind = false;
    let firstCdpError: unknown;
    let lastCdpError: unknown;
    let conversationStateUnknown = false;
    let submissionConfirmed = submittedText === undefined;
    let submittedUserId: string | undefined;
    const timeoutError = () => new AgentOperationError("WORKBUDDY_REPLY_TIMEOUT", "等待 WorkBuddy 回复", new Error(`已等待 ${Math.round((Date.now() - started) / 1000)} 秒，未读取到可确认完成的回复${!submissionConfirmed ? "；尚未确认本轮用户消息进入会话，未返回历史正文或附件" : ""}${conversationStateUnknown ? `；WorkBuddy 桌面会话状态未知（CDP 端口 ${this.port}），未读取其他会话数据` : ""}${firstCdpError ? `；首次 CDP 故障（端口 ${this.port}）：${errorDetails(firstCdpError)}` : ""}${lastCdpError && lastCdpError !== firstCdpError ? `；最后恢复失败：${errorDetails(lastCdpError)}` : ""}；桌面任务未被停止，请勿重复提交`));
    const read = async <T>(operation: () => Promise<T>): Promise<T> => {
      for (;;) {
        try {
          if (initialReadError) { const error = initialReadError; initialReadError = undefined; throw error; }
          return await operation();
        }
        catch (error) {
          if (!(error instanceof WorkbuddyCdpTransportError)) throw error;
          firstCdpError ??= error;
          lastCdpError = error;
          const recoveryStarted = Date.now();
          const keepPending = Boolean(aun && signal && !signal.aborted && originalConversationId);
          this.replyDeadline = keepPending ? Math.max(deadline, recoveryStarted + WORKBUDDY_MAX_WAIT_MS)
            : signal?.aborted ? started + WORKBUDDY_MAX_WAIT_MS : deadline;
          if (Date.now() >= this.replyDeadline!) throw timeoutError();
          if (onMessage && !aun && !signal?.aborted) await onMessage(`WorkBuddy CDP 读取中断（端口 ${this.port}）：${errorDetails(error)}；正在恢复连接，原任务未重新提交。`);
          let recovered = false;
          let recoveryAttempts = 0;
          let recoveryError: unknown = error;
          while ((keepPending || recoveryAttempts < 3) && Date.now() < this.replyDeadline!) {
            if (keepPending) signal!.throwIfAborted();
            recoveryAttempts++;
            try {
              this.close();
              await this.connect(keepPending ? signal : undefined, this.transport ? true : undefined);
            } catch (failure) {
              recoveryError = failure;
              lastCdpError = failure;
              if ((keepPending || recoveryAttempts < 3) && Date.now() < this.replyDeadline!) {
                await sleep(Math.min(keepPending ? 5000 : 1000, this.replyDeadline! - Date.now()));
              }
              continue;
            }
            try {
              if (!originalConversationId) throw new Error("重连后无法确认原任务（原会话 未知）；未切换任务");
              if (await this.conversationState(originalConversationId, true) === "mismatch") throw new Error("重连后桌面会话与原任务不一致；未切换任务");
            } catch (failure) {
              recoveryError = failure;
              lastCdpError = failure;
              if (keepPending && !(failure instanceof WorkbuddyCdpTransportError)) break;
              if (recoveryAttempts < 3 && Date.now() < this.replyDeadline!) await sleep(Math.min(1000, this.replyDeadline! - Date.now()));
              continue;
            }
            if (keepPending) deadline += Date.now() - recoveryStarted;
            needsRebind = Boolean(aun?.rebind);
            recovered = true;
            break;
          }
          if (!recovered) {
            if (Date.now() >= this.replyDeadline!) throw timeoutError();
            throw new AgentOperationError("WORKBUDDY_CDP_RECOVERY_FAILED", `恢复 WorkBuddy CDP 读取（端口 ${this.port}，共尝试 ${recoveryAttempts} 次）`, new Error(`首次故障：${errorDetails(firstCdpError)}；恢复失败：${errorDetails(recoveryError)}；桌面任务未被停止，未重新提交任务`, { cause: recoveryError }));
          }
          if (onMessage && !aun && !signal?.aborted) await onMessage(`WorkBuddy CDP 已恢复（端口 ${this.port}），继续读取原任务；未重新提交任务。`);
        }
      }
    };
    const previousText = new Map<string, string>();
    const stablePolls = new Map<string, number>();
    let forwarded = "";
    let progressSignature = "";
    const autoAttempts = new Map<string, "manual" | "submitted">();
    const approvalNotices: string[] = [];
    try {
      while (Date.now() < (signal?.aborted ? started + WORKBUDDY_MAX_WAIT_MS : deadline)) {
        this.replyDeadline = signal?.aborted ? started + WORKBUDDY_MAX_WAIT_MS : deadline;
        await sleep(Math.min(1000, this.replyDeadline - Date.now()));
        this.replyDeadline = signal?.aborted ? started + WORKBUDDY_MAX_WAIT_MS : deadline;
        if (conversationStateUnknown) {
          previousText.clear();
          stablePolls.clear();
        }
        if (originalConversationId) {
          const state = await read(() => this.conversationState(originalConversationId!, true));
          if (state === "mismatch") throw conversationChangedError();
          if (state === "unknown") {
            conversationStateUnknown = true;
            continue;
          }
          conversationStateUnknown = false;
          if (needsRebind && !signal?.aborted) {
            await aun!.rebind!(originalConversationId);
            needsRebind = false;
          }
        }
        // 发送框仍保留草稿时，延迟挂载的同文历史无法证明本轮已进入会话。
        if (!submissionConfirmed && !await read(() => this.evaluate(`(() => {
          const editor = document.querySelector(${JSON.stringify(this.layoutEditorSelector)});
          return ${editorTextFunction}(editor) === '' || !editor && Boolean(document.querySelector(${JSON.stringify(interactionOptionSelector)}));
        })()`))) continue;
        let current = JSON.parse(String(await read(() => this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(submittedText === undefined ? '.cr-agent[data-message-id]' : taskMessageSelector)})].map(element => {
          const conversationId = ${currentConversationIdScript};
          const content = element.querySelector('[data-assistant-content]');
          let text = '';
          const hasTable = Boolean(content?.querySelector?.('table'));
          if (hasTable && typeof content.cloneNode === 'function') {
            const copy = content.cloneNode(true);
            copy.style.cssText = 'position:fixed;left:-100000px;top:0;opacity:0;pointer-events:none';
            copy.style.width = content.getBoundingClientRect().width + 'px';
            content.after(copy);
            try {
              for (const thought of copy.querySelectorAll('.cr-reasoning,.cr-process-row')) thought.remove();
              for (const action of copy.querySelectorAll('.cr-message-quote-table-menu')) action.remove();
              for (const table of copy.querySelectorAll('table')) {
                const rows = [...table.querySelectorAll('tr')].map(row => [...row.querySelectorAll('th,td')].map(cell => String(cell.innerText || cell.textContent || '').replace(/[\\r\\n]+/g, ' ').replace(/\\\\/g, '\\\\\\\\').replace(/\\|/g, '\\\\|').trim())).filter(row => row.length);
                if (!rows.length) continue;
                const width = Math.max(...rows.map(row => row.length));
                const line = row => '| ' + Array.from({ length: width }, (_, index) => row[index] || '').join(' | ') + ' |';
                const markdown = [line(rows[0]), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\\n');
                const replacement = document.createElement('pre');
                replacement.textContent = markdown;
                table.replaceWith(replacement);
              }
              text = copy.innerText.trim() || copy.textContent.trim();
            } finally { copy.remove(); }
          } else {
            const textProperty = content?.innerText?.trim() ? 'innerText' : 'textContent';
            text = content?.[textProperty]?.trim() || '';
            for (const thought of content?.querySelectorAll?.('.cr-reasoning,.cr-process-row') || []) text = text.replace(thought[textProperty] || '', '');
            text = text.trim();
          }
          const finished = Boolean(element.querySelector('[data-testid="conversation-finished-footer"]'));
          const generating = ${generatingReplyScript};
          const stopped = Boolean(text) && !generating;
          const reasoningLength = [...(element.querySelectorAll?.('.cr-reasoning') || [])].reduce((size, node) => size + (node.textContent || '').length, 0);
          const user = element.querySelector('[data-user-content]') || element.querySelector('.cr-user-content');
          // 只读历史会在段落间加入展示换行，按 Slate 块恢复发送时的正文。
          const slate = user?.querySelector?.('[data-slate-editor]');
          const userText = user ? (slate ? [...slate.children].map(block => {
            // 附件标签是 Slate void 节点，排除节点后仍保留正文中手写的文件名。
            const voidSelector = '[data-slate-void="true"]';
            if (!block.querySelector(voidSelector)) return block.textContent || '';
            const copy = block.cloneNode(true);
            for (const tag of copy.querySelectorAll(voidSelector)) tag.remove();
            return copy.textContent || '';
          }).join('\\n').replace(/[\\uFEFF\\u200B]/g, '') : user.innerText || user.textContent || '').trim() : undefined;
          return { id: element.getAttribute('data-message-id') || element.getAttribute('data-user-message-id'), text, finished: finished, stopped, generating, conversationId, reasoningLength, userText, userId: element.getAttribute('data-user-message-id') || undefined };
        }))`)))) as Array<{ id: string | null; text?: string; finished: boolean; stopped?: boolean; generating?: boolean; conversationId?: string; reasoningLength?: number; userText?: string; userId?: string }>;
        const currentId = current.find(item => item.conversationId)?.conversationId;
        if (originalConversationId && currentId && currentId !== originalConversationId) {
          conversationStateUnknown = true;
          continue;
        }
        originalConversationId ??= currentId;
        if (submittedText !== undefined) {
          // 历史可能延迟挂载；只接受新用户消息之后的回复，点击回执不能证明提交成功。
          const index = current.map(item => item.userText !== undefined).lastIndexOf(true);
          const user = current[index];
          if (!submittedUserId && user?.id && !beforeIds.has(user.id) && user.userText === submittedText.trim()) {
            submittedUserId = user.id;
            deadline = Date.now() + timeoutMs;
          }
          submissionConfirmed = Boolean(submittedUserId);
          if (!submissionConfirmed || user?.id && !beforeIds.has(user.id) && user.id !== submittedUserId) continue;
          // 虚拟列表可卸载用户节点；新版回复自带所属用户 ID，仍须绑定原轮次。
          current = current.filter((item, position) => item.userText === undefined && (item.userId ? item.userId === submittedUserId : user?.id === submittedUserId && position > index));
          if (user?.id === submittedUserId && user.generating || current.some(item => item.generating)) deadline = Date.now() + timeoutMs;
        }
        let interaction: WorkbuddyInteraction | undefined;
        try { interaction = await read(() => this.readInteraction(originalConversationId)); }
        catch (error) {
          if (!(error instanceof WorkbuddyConversationStateUnknownError)) throw error;
          conversationStateUnknown = true;
          continue;
        }
        const candidates = current.filter((item) => item.id && (!beforeIds.has(item.id) || item.id === changedId && item.text !== initialText));
        for (const item of candidates) {
          const id = item.id!;
          const text = item.text?.trim() ?? "";
          const count = text && text === previousText.get(id) ? (stablePolls.get(id) ?? 0) + 1 : text ? 1 : 0;
          previousText.set(id, text);
          stablePolls.set(id, count);
        }
        // 仅本轮真实正文或内部思考流的变化延长等待；空轮询和等待时长不能续命。
        const currentProgress = JSON.stringify(candidates.map(item => [item.id, item.text?.trim() ?? "", item.reasoningLength ?? 0]));
        if (candidates.length && currentProgress !== progressSignature) {
          progressSignature = currentProgress;
          deadline = Date.now() + timeoutMs;
        }
        const reply = candidates.map((item) => item.text?.trim()).filter((text): text is string => Boolean(text)).join("\n\n");
        if (aun && reply === "WorkBuddy 协作宿主连接已失效") {
          throw new AgentOperationError("WORKBUDDY_COLLABORATION_DISCONNECTED", "读取 WorkBuddy 原任务", new Error("桌面返回协作宿主错误，未取得本轮任务结果"));
        }
        if (onMessage && reply.startsWith(forwarded) && reply.length > forwarded.length) {
          await onMessage(reply.slice(forwarded.length), { delta: true });
          forwarded = reply;
        }
        if (interaction) {
          const approval = interaction.creditApproval;
          if (approval && autoAttempts.get(approval.id) === "submitted") continue;
          if (approval?.toolKind === "audioTranscribe" && originalConversationId && this.autoApproveAudioTranscription && !signal?.aborted
            && !autoAttempts.has(approval.id) && /^(本次会话始终允许|Always allow this session)$/.test(interactionText(interaction.options[1] ?? ""))) {
            let notice: string | undefined;
            try {
              const clicked = await this.clickInteraction(1, originalConversationId, interaction, signal);
              autoAttempts.set(approval.id, clicked ? "submitted" : "manual");
              if (clicked) notice = `WorkBuddy 已按默认策略选择 2「${interaction.options[1]}」。`;
            }
            catch (error) {
              if (!(error instanceof WorkbuddyCdpTransportError)) throw error;
              // 点击回执丢失时只恢复读取，禁止自动重试原选择。
              autoAttempts.set(approval.id, "submitted");
              initialReadError = error;
              notice = "WorkBuddy 自动选择第 2 项时连接中断，尚未取得回执，正在核对原任务。";
            }
            if (notice) {
              const text = `${formatInteraction(interaction)}\n\n${notice}`;
              if (onMessage) await onMessage(text);
              else approvalNotices.push(text);
            }
            // 重新读取会话和弹窗。选项不可用时，下次按当前快照透传手动确认。
            continue;
          }
          const latest = candidates.at(-1) ?? current.at(-1);
          this.pendingInteraction = { ...interaction, continuationMessageId: interaction.messageId ?? latest?.id ?? undefined,
            initialText: interaction.messageId ? interaction.initialText ?? latest?.text ?? "" : latest?.text ?? "", sessionId, ...(taskBound ? { taskBound: true } : {}) };
          const nativeSessionId = originalConversationId;
          let snapshot: AgentInteraction | undefined;
          if (nativeSessionId && interaction.options.length <= 32) {
            const revision = createHash("sha256").update(JSON.stringify([nativeSessionId, ...interactionIdentity(interaction)])).digest("hex");
            snapshot = { interactionId: randomUUID(), revision, sessionId: nativeSessionId, prompt: interaction.prompt, options: interaction.options.map((label, index) => {
              const kind = interaction.native?.options[index]?.kind;
              return { optionId: `${revision}:${index}`, label, ...(kind === "allow_once" || kind === "reject_once" ? { kind } : {}) };
            }) };
            this.pendingInteraction.snapshot = snapshot;
          }
          return { text: [...approvalNotices, reply, formatInteraction(this.pendingInteraction)].filter(Boolean).join("\n\n"), ...(snapshot ? { interaction: snapshot } : {}) };
        }
        const latest = candidates.at(-1);
        const completed = candidates.filter((item) => item.finished || Boolean(item.stopped && (stablePolls.get(item.id!) ?? 0) >= 2));
        const latestComplete = latest && (latest.finished || Boolean(latest.stopped && (stablePolls.get(latest.id!) ?? 0) >= 2));
        if (latestComplete && completed.length) {
          let attachments: AgentAttachment[];
          let usage: AgentUsage | undefined;
          try { attachments = await read(() => this.readArtifacts(new Set(completed.map((item) => item.id!)), originalConversationId, value => { usage = value; })); }
          catch (error) {
            if (error instanceof WorkbuddyConversationStateUnknownError) {
              conversationStateUnknown = true;
              continue;
            }
            if (error instanceof AgentOperationError) throw error;
            throw new AgentOperationError("WORKBUDDY_ARTIFACT_READ_FAILED", "读取 WorkBuddy 已完成任务的产物（尚未上传 AUN FS）", error);
          }
          const text = [...approvalNotices, reply].filter(Boolean).join("\n\n");
          if (attachments.length) return { text, attachments, ...(usage ? { usage } : {}) };
          if (reply || forwarded) return { text, ...(usage ? { usage } : {}) };
          if (signal?.aborted && latest.finished) throw new AgentOperationError("WORKBUDDY_REQUEST_CANCELLED", "等待 WorkBuddy 取消后的任务结束", new Error("请求已取消，已确认本轮桌面生成结束，未返回正文或附件"));
        }
      }
      throw timeoutError();
    } finally {
      this.replyDeadline = undefined;
    }
  }
  private async readInteraction(expectedConversationId?: string | null): Promise<WorkbuddyInteraction | undefined> {
    const conversationState = expectedConversationId === undefined ? "'match'" : this.layoutConversationState(expectedConversationId, true);
    const raw = await this.evaluate(`(() => { const state = ${conversationState}; if (state === 'mismatch') return false; if (state === 'unknown') return '__WORKBUDDY_STATE_UNKNOWN__'; return JSON.stringify(${interactionSnapshotScript}(${interactionNodesScript})); })()`);
    if (raw === false) throw conversationChangedError();
    if (raw === '__WORKBUDDY_STATE_UNKNOWN__') throw new WorkbuddyConversationStateUnknownError('WorkBuddy 会话状态暂时未知，等待页面恢复');
    if (!raw || raw === "null" || raw === "undefined") return undefined;
    const value = JSON.parse(String(raw)) as Partial<WorkbuddyInteraction>;
    if (!Array.isArray(value.options) || value.options.length === 0 || value.options.some((option) => typeof option !== "string" || !option.trim())) return undefined;
    return { prompt: typeof value.prompt === "string" ? value.prompt : "请选择：", options: value.options, ...(value.native ? { native: value.native } : {}), ...(value.creditApproval ? { creditApproval: value.creditApproval } : {}), ...(typeof value.messageId === "string" ? { messageId: value.messageId } : {}), ...(typeof value.initialText === "string" ? { initialText: value.initialText } : {}) };
  }
  private async conversationState(expectedConversationId: string | null, waitingForReply = false): Promise<"match" | "mismatch" | "unknown"> {
    const value = await this.evaluate(this.layoutConversationState(expectedConversationId, waitingForReply));
    return value === "match" || value === "mismatch" ? value : "unknown";
  }
  private async waitForConversation(expectedConversationId: string, message: string, waitingForReply = false): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.conversationState(expectedConversationId, waitingForReply);
      if (state === "match") return;
      if (state === "mismatch") throw conversationChangedError();
      await sleep(200);
    }
    throw new WorkbuddyConversationStateUnknownError(message);
  }
  private async injectAttachments(items: readonly AgentAttachment[], temporaryPaths: string[] = []): Promise<void> {
    const before = await this.evaluate(`JSON.stringify([...document.querySelector(${JSON.stringify(this.layoutEditorSelector)}).querySelectorAll('[class*="_fileTag"]')].map(element => element.textContent?.trim()).filter(Boolean))`);
    if ((JSON.parse(String(before)) as string[]).length) throw new Error("WorkBuddy 输入框已有附件，未发送消息");
    const files = items.map((item) => ({ kind: item.kind, filename: attachmentFilename(item.filename), contentType: item.contentType, data: Buffer.from(item.data).toString("base64") }));
    const uploadSlot = `__agentBridgeUpload_${randomUUID().replaceAll("-", "")}`;
    const expression = `(async () => {
       const paths = []; globalThis[${JSON.stringify(uploadSlot)}] = { paths };
       try {
        const editor = document.querySelector(${JSON.stringify(this.layoutEditorSelector)});
        if (!editor || typeof DataTransfer === 'undefined' || typeof File === 'undefined') throw new Error('WorkBuddy 当前页面不支持附件输入');
        const fiberKey = Object.keys(editor).find(key => key.startsWith('__reactFiber'));
        let adapter;
        for (let fiber = editor[fiberKey]; fiber && !adapter; fiber = fiber.return) {
          const candidate = fiber.memoizedProps?.value?.adapter;
          if (candidate && typeof candidate.downloadFileToLocal === 'function' && typeof candidate.cleanupDownloadedTemporaryFile === 'function') adapter = candidate;
        }
        const transfer = new DataTransfer();
        for (const item of ${JSON.stringify(files)}) {
          const binary = atob(item.data); const bytes = new Uint8Array(binary.length);
          for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
          const file = new File([bytes], item.filename, { type: item.contentType });
          if (item.kind === 'file') {
            if (!adapter) throw new Error('WorkBuddy 当前页面不支持附件文件物化');
            const written = await adapter.downloadFileToLocal({ url: '', fileName: item.filename, contentBase64: item.data });
            if (!written?.success || typeof written.filePath !== 'string' || !written.filePath) throw new Error('WorkBuddy 附件文件物化失败');
            paths.push(written.filePath);
            Object.defineProperty(file, 'path', { value: written.filePath });
          }
          transfer.items.add(file);
        }
        editor.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
        return { paths };
       } catch (error) { return { paths, error: error instanceof Error ? error.message : String(error) }; }
    })()`;
    let result: { paths: string[]; error?: string };
    let pathsRecovered = false;
    try {
      result = await this.evaluate(expression) as typeof result;
      if (!result || !Array.isArray(result.paths)) throw new Error("WorkBuddy 附件投递结果无效，未重复投递");
      temporaryPaths.push(...result.paths);
      pathsRecovered = true;
    } catch (error) {
      try { temporaryPaths.push(...await this.evaluate(`globalThis[${JSON.stringify(uploadSlot)}]?.paths ?? []`) as string[]); pathsRecovered = true; }
      catch { /* 连接中断时保留页面路径记录与原始错误。 */ }
      throw error;
    }
    finally {
      if (pathsRecovered) {
        try { await this.evaluate(`delete globalThis[${JSON.stringify(uploadSlot)}]`); }
        catch { /* 页面重载会释放已恢复的路径记录。 */ }
      }
    }
    if (result.error) throw new Error(result.error);
    const names = files.map((item) => item.filename);
    await this.waitFor(`(() => {
      const names = ${JSON.stringify(names)}; const current = [...document.querySelector(${JSON.stringify(this.layoutEditorSelector)}).querySelectorAll('[class*="_fileTag"]')].map(element => element.textContent?.trim()).filter(Boolean);
      return current.length === names.length && names.every(name => current.filter(value => value === name).length === names.filter(value => value === name).length);
    })()`, "WorkBuddy 附件上传未确认");
  }
  private async cleanupTemporaryFiles(paths: readonly string[]): Promise<void> {
    await this.evaluate(`(async () => {
      const editor = document.querySelector(${JSON.stringify(this.layoutEditorSelector)});
      const key = editor && Object.keys(editor).find(key => key.startsWith('__reactFiber'));
      let adapter;
      for (let fiber = editor?.[key]; fiber && !adapter; fiber = fiber.return) {
        const candidate = fiber.memoizedProps?.value?.adapter;
        if (typeof candidate?.cleanupDownloadedTemporaryFile === 'function') adapter = candidate;
      }
      if (!adapter) throw new Error('WorkBuddy 临时附件清理接口不可用');
      let failed = false;
      for (const path of ${JSON.stringify(paths)}) {
        try { const result = await adapter.cleanupDownloadedTemporaryFile(path); if (!result?.success) failed = true; }
        catch { failed = true; }
      }
      if (failed) throw new Error('WorkBuddy 临时附件清理失败');
    })()`);
  }
  private async readArtifacts(messageIds: Set<string>, expectedConversationId?: string | null, onUsage?: (usage: AgentUsage) => void): Promise<AgentAttachment[]> {
    const conversationState = expectedConversationId === undefined ? "'match'" : this.layoutConversationState(expectedConversationId);
    const result = await this.evaluate(`(async () => {
      const state = ${conversationState};
      if (state === 'mismatch') return null;
      if (state === 'unknown') return '__WORKBUDDY_STATE_UNKNOWN__';
      const ids = new Set(${JSON.stringify([...messageIds])});
      const urls = []; const usage = new Map(); let usageComplete = true;
      for (const message of document.querySelectorAll('.cr-agent[data-message-id]')) {
        const messageId = message.getAttribute('data-message-id');
        if (!ids.has(messageId)) continue;
        if (${Boolean(onUsage)} && !usage.has(messageId)) {
          // shortcut: WorkBuddy 未公开积分接口，footer 或组件改版时需重新核验只读属性。
          try {
            const node = message.querySelector('[data-testid="conversation-finished-footer"] .cb-credit-usage-text');
            const key = node && Object.keys(node).find(key => key.startsWith('__reactFiber'));
            for (let fiber = node?.[key], depth = 0; fiber && depth++ < 50; fiber = fiber.return) {
              const type = fiber.type;
              const name = type?.displayName || type?.name || type?.type?.displayName || type?.type?.name;
              if (name !== 'CreditUsageText' && name !== 'AssistantFeedbackContent') continue;
              const credit = fiber.memoizedProps?.credit;
              if (typeof credit !== 'number' || !Number.isFinite(credit) || credit < 0) continue;
              const originalCredit = fiber.memoizedProps?.originalCredit;
              usage.set(messageId, { messageId, credits: credit, ...(typeof originalCredit === 'number' && Number.isFinite(originalCredit) && originalCredit >= 0 ? { originalCredits: originalCredit } : {}) });
              break;
            }
            if (!usage.has(messageId)) usageComplete = false;
          } catch { /* React 属性不可读时保留未知，不从正文或原价推算。 */ }
        }
        const panel = message.querySelector('.artifact-slot-panel');
        const fiberKey = panel && Object.keys(panel).find(key => key.startsWith('__reactFiber'));
        let artifactProps; let requestId;
        // shortcut: WorkBuddy 未公开产物接口，DOM 改版时应替换这段只读的面板属性适配。
        for (let fiber = panel?.[fiberKey]; fiber; fiber = fiber.return) {
          const props = fiber.memoizedProps;
          if (Array.isArray(props?.allArtifacts) && !artifactProps) artifactProps = props;
          if (typeof props?.artifactRequestId === 'string') { requestId = props.artifactRequestId; break; }
          if (!requestId && typeof props?.requestId === 'string') requestId = props.requestId;
        }
        if (artifactProps && requestId && artifactProps.taskId) {
          const current = artifactProps.allArtifacts.filter(item => item.conversationId === artifactProps.taskId && [item.requestId, item.lastModifiedRequestId, item._meta?.createdByRequestId].includes(requestId));
          // 正式交付文件优先于中间脚本和工作区预览，后者可能已被任务清理。
          const delivered = current.filter(item => item.sourceTool === 'PresentFiles' || item._meta?.sourceTool === 'PresentFiles' || item._meta?.['codebuddy.ai/toolName'] === 'present_files');
          for (const item of delivered.length ? delivered : current) urls.push(item.uri || item.url || '');
        } else {
          for (const card of message.querySelectorAll('.artifact-slot-panel__card[data-dir][data-share]')) urls.push(card.getAttribute('data-share') || '');
        }
      }
      const output = []; const seen = new Set(); let total = 0;
      for (const value of urls) {
        if (typeof value !== 'string' || !value.startsWith('file:///')) continue;
        const url = new URL(value);
        if (url.hostname || url.pathname.startsWith('//') || url.search || url.hash || seen.has(url.href)) continue;
        if (/\\.(?:mp4|webm|mov|m4v|avi|mkv|wmv|flv|mpeg|mpg|3gp)$/i.test(decodeURIComponent(url.pathname))) continue;
        seen.add(url.href); if (seen.size > ${MAX_ATTACHMENTS}) throw new Error('单条消息最多包含 8 个附件');
        let response;
        try { response = await fetch(url.href); }
        catch { output.push({ fileUrl: url.href }); continue; }
        if (!response.ok || !response.body) throw new Error('WorkBuddy 产物读取失败');
        if (response.headers.get('content-type')?.trim().toLowerCase().startsWith('video/')) { await response.body.cancel(); seen.delete(url.href); continue; }
        if (Number(response.headers.get('content-length')) > ${MAX_ATTACHMENT_BYTES}) { await response.body.cancel(); throw new Error('单个附件不能超过 32 MiB'); }
        const reader = response.body.getReader(); let size = 0; let binary = '';
        try {
          while (true) {
            const { done, value: chunk } = await reader.read(); if (done) break;
            size += chunk.byteLength; total += chunk.byteLength;
            if (size > ${MAX_ATTACHMENT_BYTES}) throw new Error('单个附件不能超过 32 MiB');
            if (total > ${MAX_TOTAL_ATTACHMENT_BYTES}) throw new Error('单条消息附件总大小不能超过 64 MiB');
            for (let index = 0; index < chunk.length; index += 0x8000) binary += String.fromCharCode(...chunk.subarray(index, index + 0x8000));
          }
        } finally { await reader.cancel(); }
        output.push({ filename: decodeURIComponent(url.pathname.split('/').pop() || ''), data: btoa(binary), contentType: response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream' });
      }
      return ${onUsage ? "{ attachments: output, usage: [...usage.values()], usageComplete }" : "output"};
    })()`);
    if (result === null) throw conversationChangedError();
    if (result === '__WORKBUDDY_STATE_UNKNOWN__') throw new WorkbuddyConversationStateUnknownError('WorkBuddy 会话状态暂时未知，等待页面恢复');
    const snapshot = result as { attachments: Array<{ filename: string; data: string; contentType: string; fileUrl?: string }>; usage: AgentUsageItem[]; usageComplete?: boolean };
    const attachments: AgentAttachment[] = [];
    for (const item of onUsage ? snapshot.attachments : result as typeof snapshot.attachments) {
      let data: Uint8Array;
      if (item.fileUrl) {
        const url = new URL(item.fileUrl);
        if (url.protocol !== "file:" || url.hostname || url.search || url.hash || /^(?:\/{2})|%5c|%2f/i.test(url.pathname)) throw new Error("WorkBuddy 产物文件 URL 无效");
        const path = fileURLToPath(url);
        const file = await open(path, "r").catch(error => { throw new Error(`WorkBuddy 产物读取失败：${path}（${(error as NodeJS.ErrnoException).code ?? String(error)}）`); });
        try {
          const stat = await file.stat();
          if (!stat.isFile()) throw new Error("WorkBuddy 产物不是普通文件");
          if (stat.size > MAX_ATTACHMENT_BYTES) throw new Error("单个附件不能超过 32 MiB");
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of file.createReadStream({ autoClose: false })) {
            size += chunk.length;
            if (size > MAX_ATTACHMENT_BYTES) throw new Error("单个附件不能超过 32 MiB");
            chunks.push(chunk);
          }
          data = new Uint8Array(Buffer.concat(chunks));
        } finally { await file.close(); }
        item.filename = attachmentFilename(path);
        item.contentType = /\.pdf$/i.test(path) ? "application/pdf" : "application/octet-stream";
      } else data = new Uint8Array(Buffer.from(item.data, "base64"));
      const imageType = detectImageContentType(data);
      const contentType = imageType ?? (item.contentType.startsWith("image/") ? "application/octet-stream" : item.contentType);
      attachments.push({ kind: imageType ? "image" : "file", data, filename: attachmentFilename(item.filename), contentType });
      validateAttachments(attachments);
    }
    if (expectedConversationId !== undefined) {
      const state = await this.conversationState(expectedConversationId);
      if (state === "mismatch") throw conversationChangedError();
      if (state === "unknown") throw new WorkbuddyConversationStateUnknownError("WorkBuddy 会话状态暂时未知，等待页面恢复");
    }
    if (onUsage && snapshot.usageComplete === true && snapshot.usage.length === messageIds.size) {
      const items = Array.from(snapshot.usage, item => ({ messageId: item.messageId, credits: item.credits, ...(item.originalCredits === undefined ? {} : { originalCredits: item.originalCredits }) }));
      onUsage({ source: "workbuddy", ...(expectedConversationId ? { conversationId: expectedConversationId } : {}),
        credits: items.reduce((sum, item) => sum + item.credits, 0),
        ...(items.every(item => item.originalCredits !== undefined) ? { originalCredits: items.reduce((sum, item) => sum + item.originalCredits!, 0) } : {}),
        ...(items.length === 1 ? { messageId: items[0].messageId } : { items }),
      });
    }
    return attachments;
  }
  private async selectExpert(name: string, expectedConversationId?: string | null): Promise<string> {
    if (!await this.evaluate(`(() => { const element = [...document.querySelectorAll('button,[role="button"],a')].find((item) => item.textContent?.trim() === '专家·技能·连接器'); if (!element) return false; element.click(); return true; })()`)) throw new Error("WorkBuddy 专家入口未找到");
    await this.waitFor(`Boolean(document.querySelector('input[placeholder="搜索专家"]'))`, "WorkBuddy 专家搜索框未就绪");
    if (!await this.evaluate(`(() => { const element = document.querySelector('input[placeholder="搜索专家"]'); if (!element) return false; element.focus(); return true; })()`)) throw new Error("WorkBuddy 专家搜索框未找到");
    for (const query of [...new Set([name, name.replace(/专家(?:团)?$/, "")])]) {
      if (!await this.evaluate(`(() => { const element = document.querySelector('input[placeholder="搜索专家"]'); if (!element) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set; setter?.call(element, ''); element.dispatchEvent(new Event('input', { bubbles: true })); element.focus(); return true; })()`)) throw new Error("WorkBuddy 专家搜索框未找到");
      await this.cdp("Input.insertText", { text: query });
      await this.waitFor(`(() => { const input = document.querySelector('input[placeholder="搜索专家"]'); const cards = document.querySelectorAll('article[role="button"] button[data-track-id="expert_summon_click"]'); return input?.value === ${JSON.stringify(query)} && cards.length > 0; })()`, "WorkBuddy 专家搜索超时");
      const result = await this.waitFor(`(async () => {
        const expected = ${JSON.stringify(expectedConversationId)};
        const selected = [...document.querySelectorAll('[data-conversation-id]')].find(item => String(item.className).includes('_selected_'))?.getAttribute('data-conversation-id') || null;
        // 专家目录会卸载输入框；保留侧栏校验，召唤完成后再核对新输入组件。
        if (expected !== undefined && (selected !== expected || document.querySelector(${JSON.stringify(this.layoutEditorSelector)}) && !(${expectedConversationId === undefined ? "true" : this.layoutConversationMatches(expectedConversationId)}))) return { changed: true };
        const cards = [...document.querySelectorAll('article[role="button"]')].filter(card => card.querySelector('button[data-track-id="expert_summon_click"]'));
        const title = card => card.querySelector('[class*="_role_"]')?.textContent?.trim() || card.querySelector('img')?.alt || card.innerText.split('\\n').filter(Boolean)[1];
        const exact = cards.filter(card => title(card) === ${JSON.stringify(name)});
        const alias = cards.filter(card => card.querySelector('img')?.alt === ${JSON.stringify(name)} || card.querySelector('button[data-track-id="expert_summon_click"]')?.getAttribute('aria-label') === ${JSON.stringify(`召唤${name}`)});
        const related = cards.filter(card => title(card)?.includes(${JSON.stringify(name)}) || ${JSON.stringify(name)}.includes(title(card) || ''));
        const matches = exact.length ? exact : related.length === 1 ? related : alias.length === 1 ? alias : related;
        if (!matches.length) return false;
        if (matches.length !== 1) return { names: matches.map(title) };
        const button = matches[0].querySelector('button[data-track-id="expert_summon_click"]');
        const existingIds = new Set([...document.querySelectorAll('[data-conversation-id]')].map(item => item.getAttribute('data-conversation-id')));
        button.click();
        const conversationId = await new Promise(resolve => {
          let candidate; let timer; let timeout;
          const finish = value => { clearInterval(timer); clearTimeout(timeout); document.removeEventListener('click', changed, true); document.removeEventListener('keydown', changed, true); resolve(value); };
          const changed = () => finish(null);
          // 专家会话可能异步创建，只接受本次召唤的新 ID；人工操作使绑定失效。
          document.addEventListener('click', changed, true);
          document.addEventListener('keydown', changed, true);
          const check = () => {
            const id = [...document.querySelectorAll('[data-conversation-id]')].find(item => String(item.className).includes('_selected_'))?.getAttribute('data-conversation-id');
            if (!id || existingIds.has(id)) { if (candidate) finish(null); return; }
            if (candidate && candidate !== id) { finish(null); return; }
            candidate = id;
            if (${this.layoutConversationFunction}(id)) finish(id);
          };
          timer = setInterval(check, 50);
          timeout = setTimeout(() => finish(null), ${Math.max(1, this.timeoutMs * 0.9)});
          check();
        });
        return { selected: true, conversationId };
      })()`, "WorkBuddy 专家匹配超时").catch(error => {
        if (!(error instanceof Error) || error.message !== "WorkBuddy 专家匹配超时") throw error;
        return {};
      }) as { selected?: boolean; changed?: boolean; names?: string[]; conversationId?: string | null };
      if (result.changed || result.selected && !result.conversationId) throw new Error("WorkBuddy 专家新会话未就绪或桌面会话已切换，未输入消息");
      if (result.selected && result.conversationId) return result.conversationId;
      if (result.names?.length) throw new Error(`WorkBuddy 专家匹配不唯一，请指定完整名称：${result.names.join("、")}`);
    }
    throw new Error(`未找到 WorkBuddy 专家：${name}`);
  }
  private async preparing<T>(stage: string, request: PreparationRequest | undefined, operation: (recovery: PreparationRecovery) => Promise<T>): Promise<T> {
    const recovery = { stage, request, attempts: 0 };
    request?.signal?.throwIfAborted();
    const result = await operation(recovery);
    request?.signal?.throwIfAborted();
    if (recovery.attempts) await request?.onMessage?.(`WorkBuddy 会话准备的 CDP 已恢复（端口 ${this.port}），已重新校验页面；未重复发送任务。`);
    return result;
  }
  private async waitFor(expression: string, message: string, recovery?: PreparationRecovery, replaySafe = false): Promise<unknown> {
    const deadline = Date.now() + this.timeoutMs;
    do {
      const value = await this.evaluate(expression, recovery, replaySafe);
      if (value) return value;
      if (Date.now() >= deadline) break;
      await sleep(200);
    } while (Date.now() < deadline);
    throw new Error(message);
  }
  private onMessage(raw: string): void {
    let message: { id?: number; method?: string; params?: unknown };
    try { message = JSON.parse(raw); } catch { return; }
    if (message.id === undefined) {
      if (message.method) this.cdpEvent(message.method, message.params);
      return;
    }
    const pending = this.pending.get(message.id); if (!pending) return;
    this.pending.delete(message.id); pending.resolve(message);
  }
  private cdpEvent(method: string, params: unknown): void {
    const collaboration = this.collaboration;
    if (collaboration) void collaboration.event(method, params).catch(() => collaboration.disconnected());
  }
  private commandTimeout(): number { return Math.max(1, Math.min(this.timeoutMs, (this.replyDeadline ?? Infinity) - Date.now())); }
  private async cdp(method: string, params: Record<string, unknown> = {}, timeoutMs = this.commandTimeout(), signal?: AbortSignal): Promise<any> {
    if (this.transport) {
      try { return await this.transport.command(method, params, timeoutMs, signal); }
      catch (cause) {
        signal?.throwIfAborted();
        throw new WorkbuddyCdpTransportError(errorDetails(cause), { cause });
      }
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new WorkbuddyCdpTransportError(`WorkBuddy CDP 尚未连接（端口 ${this.port}，方法 ${method}）`);
    const id = ++this.sequence;
    return await new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.pending.delete(id); };
      const timer = setTimeout(() => { cleanup(); reject(new WorkbuddyCdpTransportError(`WorkBuddy CDP ${method} 超时（端口 ${this.port}）`)); }, timeoutMs);
      this.pending.set(id, { resolve: value => { cleanup(); resolve(value); }, reject: error => { cleanup(); reject(error); } });
      try { socket.send(JSON.stringify({ id, method, params })); }
      catch (error) { cleanup(); reject(new WorkbuddyCdpTransportError(`WorkBuddy CDP ${method} 发送失败（端口 ${this.port}）：${errorDetails(error)}`, { cause: error })); }
    });
  }
  private async evaluate(expression: string, recovery?: PreparationRecovery, replaySafe = false, timeoutMs?: number): Promise<unknown> {
    const slot = `__agentBridgeEvaluation_${randomUUID().replaceAll("-", "")}`;
    let failure: unknown;
    try {
      const wrapped = `(() => { const state = {}; globalThis[${JSON.stringify(slot)}] = state; state.promise = Promise.resolve().then(() => (${expression})); return state.promise; })()`;
      let pendingExpression = wrapped;
      let firstFailure: unknown;
      let response;
      for (;;) {
        recovery?.request?.signal?.throwIfAborted();
        try {
          response = await this.cdp("Runtime.evaluate", { expression: pendingExpression, returnByValue: true, awaitPromise: true }, timeoutMs, recovery?.request?.signal);
          break;
        } catch (error) {
          if (!recovery || !(error instanceof WorkbuddyCdpTransportError)) throw error;
          firstFailure ??= error;
          let lastFailure = error;
          if (!recovery.attempts) await recovery.request?.onMessage?.(`WorkBuddy 会话准备的 CDP 中断（端口 ${this.port}，阶段：${recovery.stage}）：${errorDetails(error)}；正在恢复连接，未重启桌面或重新发送任务。`);
          let connected = false;
          while (recovery.attempts < 3) {
            recovery.request?.signal?.throwIfAborted();
            recovery.attempts++;
            this.close();
            try {
              await this.connect(recovery.request?.signal, this.transport && !replaySafe ? true : undefined);
              connected = true;
              break;
            }
            catch (failure) { lastFailure = failure as Error; }
          }
          recovery.request?.signal?.throwIfAborted();
          if (!connected) {
            this.close();
            throw new AgentOperationError("WORKBUDDY_CDP_RECOVERY_FAILED", `${recovery.stage}的 CDP 恢复（端口 ${this.port}，共尝试 ${recovery.attempts} 次）`, new Error(`首次故障：${errorDetails(firstFailure)}；最后故障：${errorDetails(lastFailure)}；未重启桌面，未重复点击或发送任务`, { cause: lastFailure }));
          }
          // 点击可能已经执行，重连后只取回原 Promise；读取则重新获取最新页面状态。
          pendingExpression = replaySafe ? wrapped : `(() => { const state = globalThis[${JSON.stringify(slot)}]; if (!state?.promise) throw new Error('WorkBuddy 会话准备执行记录已丢失，执行结果未知；未重复点击或发送任务'); return state.promise; })()`;
        }
      }
      recovery?.request?.signal?.throwIfAborted();
      if (response.error) throw new Error(`WorkBuddy CDP Runtime.evaluate 失败：${response.error.message ?? response.error.code}`);
      if (response.result?.exceptionDetails) {
        const details = response.result.exceptionDetails;
        throw new Error(`WorkBuddy 页面 JS 异常：${details.exception?.description ?? details.text ?? JSON.stringify(details)}`);
      }
      return response.result?.result?.value;
    } catch (error) { failure = error; throw error;
    } finally {
      try { if (!(failure instanceof WorkbuddyCdpTransportError)) await this.cdp("Runtime.evaluate", { expression: `delete globalThis[${JSON.stringify(slot)}]`, returnByValue: true }); }
      catch { /* 连接中断时保留原始错误，页面重载会释放槽位。 */ }
    }
  }
}
