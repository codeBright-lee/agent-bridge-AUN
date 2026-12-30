import { createHash, randomUUID } from "node:crypto";
import { recoverCdpDraft } from "../cdp-draft";
import type { AgentAttachment, AgentRequest, AgentResponse, AunExecutionContext } from "../../agent";
import { AgentOperationError } from "../../agent";
import { matchesInteractionResponse, type AgentInteraction, type AgentInteractionResponse } from "../../agent-interaction";
import { attachmentFilename, detectImageContentType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../../attachments";
import { buildControlProbeExpression, buildControlSelector } from "../../desktop-layouts/controls";
import type { LayoutIdentity, LayoutOperation, LayoutProbe, LayoutProfile } from "../../desktop-layouts/profile";
import { openQwenSkillRoute } from "./skill-navigation";
import type { QwenSkillRoute, QwenSkillOpenResult } from "./skill-routes";
import type { DesktopCollaborationPort } from "../../plugin";
import { QwenCollaborationTools } from "./collaboration-tools";
import type { DesktopCdpConnection, DesktopCdpOptions } from "../../desktop-cdp";
import { isDesktopCdpUnavailable } from "../desktop-runtime";

export const assistantMessageSelector = '[data-message-id][data-part-type="text"]:not([data-conversation-user-text="true"])';
export const inputSelector = '.chat-input-editor-text[contenteditable="true"],[data-voice-input-target="chat-input"][role="textbox"][contenteditable="true"]';

/** 运行页面的安装目录保留构建号；仅在它与 UA 核心版本一致时合并。 */
export function qwenRunningVersion(userAgent: string, address: string): string | undefined {
  const reported = /(?:QwenWorkCN|QwenWork)\/([A-Za-z0-9][A-Za-z0-9._+-]*)/i.exec(userAgent)?.[1];
  if (!reported) return undefined;
  let path = "";
  try { const url = new URL(address); if (url.protocol === "file:") path = decodeURIComponent(url.pathname).replaceAll("\\", "/"); } catch { return reported; }
  const installed = /\/QwenWorkCN\/(\d+\.\d+\.\d+-\d+)\/resources\/app\.asar\//i.exec(path)?.[1];
  if (!installed) return reported;
  if (reported !== installed && reported !== installed.split("-")[0]) throw new Error("千问运行页面目录与 UA 版本不一致，不能确认完整构建版本");
  return installed;
}

export function visibleEditorExpressionFor(selector: string): string {
  return `(() => {
  const editors = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[inert]') && !node.closest('[hidden],[aria-hidden="true"]'));
  if (editors.length !== 1) throw new Error('千问可见编辑器不唯一，不能确认任务身份');
  return editors[0];
})()`;
}

const visibleEditorExpression = visibleEditorExpressionFor(inputSelector);

// 新版千问的 URL 不代表任务身份；提问时普通编辑器会隐藏，但仍须核验唯一原生上下文。
export function taskStateExpressionFor(input: string, stop: string, composer: string, allowHiddenQuestionEditor = false): string {
  return `(() => {
  const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[inert]') && !node.closest('[hidden],[aria-hidden="true"]');
  const allEditors = [...document.querySelectorAll(${JSON.stringify(input)})];
  const editors = allEditors.filter(visible);
  let editor;
  if (editors.length === 1) editor = editors[0];
  else if (editors.length === 0 && ${allowHiddenQuestionEditor ? "true" : "false"} && allEditors.length === 1
    && [...document.querySelectorAll('[data-slot="session-question"]')].filter(visible).length === 1) editor = allEditors[0];
  else throw new Error('千问可见编辑器不唯一，不能确认任务身份');
  const registry = globalThis.__agentBridgeQwenEditors ??= { editors: new WeakMap(), sequence: 0 };
  if (!registry.editors.has(editor)) registry.editors.set(editor, ++registry.sequence);
  const chats = new Set(), subs = new Set();
  let homepage = false, newTask = false;
  const key = Object.keys(editor).find(key => key.startsWith('__reactFiber'));
  let fiber = key ? editor[key] : null;
  // shortcut: 超过 256 层的 React 上下文拒绝使用，客户端结构更深时再提高上限。
  for (let depth = 0; fiber && depth < 256; depth++, fiber = fiber.return) {
    const props = fiber.memoizedProps ?? {};
    homepage ||= props.homepage === true;
    newTask ||= props.artifactNewTask === true;
    for (const [name, values] of [['chatId', chats], ['subChatId', subs]]) {
      const value = props[name];
      if (value == null || value === '') continue;
      if (typeof value !== 'string' || value.trim() !== value || value.length > 512 || /[\\u0000-\\u001f]/.test(value)) throw new Error('千问任务上下文标识无效');
      values.add(value);
    }
  }
  if (fiber || chats.size > 1 || subs.size > 1 || Boolean(chats.size) !== Boolean(subs.size)) throw new Error('千问任务上下文存在歧义，不能确认任务身份');
  const messages = document.querySelectorAll('[data-message-id]').length;
  // 新首页预分配的 ID 尚未落库，必须同时确认原生首页属性、当前编辑器布局及无消息。
  if (homepage && newTask && !messages && editor.closest(${JSON.stringify(composer)})) { chats.clear(); subs.clear(); }
  return { url: location.href, editor: registry.editors.get(editor), chatId: [...chats][0] ?? null, subChatId: [...subs][0] ?? null,
    messages, input: editor.innerText,
    generating: Boolean(document.querySelector(${JSON.stringify(stop)})) || [...document.querySelectorAll('[data-slot="session-question"]')].some(visible) };
})()`;
}

const taskStateExpression = taskStateExpressionFor(inputSelector, 'button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]', '[data-slot="composer"][data-appearance="hero"]');

export interface AssistantMessage {
  id: string | null;
  text: string;
}

/** 千问可能把同一条回复渲染成多个 text part，按消息 ID 合并后再判断回复是否完整。 */
export function mergeAssistantMessages(messages: AssistantMessage[]): AssistantMessage[] {
  const merged: AssistantMessage[] = [];
  const indexes = new Map<string, number>();
  for (const message of messages) {
    if (!message.id) {
      merged.push(message);
      continue;
    }
    const index = indexes.get(message.id);
    if (index === undefined) {
      indexes.set(message.id, merged.length);
      merged.push({ ...message });
    } else {
      merged[index] = { ...merged[index], text: merged[index].text + message.text };
    }
  }
  return merged;
}

export function freshAssistantMessages(beforeIds: ReadonlySet<string>, messages: AssistantMessage[]): AssistantMessage[] {
  return mergeAssistantMessages(messages).filter((message) => Boolean(message.id) && !beforeIds.has(message.id!) && Boolean(message.text?.trim()));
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

/** 千问返回的 file://D:%5C... 链接不是标准 URL，统一转换为本地文件 URL。 */
export function normalizeQwenImageUrl(address: string): string | undefined {
  if (typeof address !== "string" || !address.toLowerCase().startsWith("file://")) return undefined;
  const raw = address.slice(7);
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return undefined; }
  if (/^\/\//.test(decoded) || /^[\\/]{2}/.test(decoded)) return undefined;
  const path = decoded.replaceAll("\\", "/").replace(/\/{2,}/g, "/").replace(/^\/+/, "");
  if (!/^[A-Za-z]:\//.test(path)) return undefined;
  const url = new URL(`file:///${path}`);
  if (url.hostname || url.search || url.hash) return undefined;
  return url.href;
}

export function decodeQwenDataImage(address: string): { data: Uint8Array; contentType: "image/png" | "image/jpeg" | "image/webp" } | undefined {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(address);
  if (!match) return undefined;
  const data = new Uint8Array(Buffer.from(match[2], "base64"));
  const contentType = detectImageContentType(data);
  return contentType && contentType === match[1].toLowerCase() ? { data, contentType } : undefined;
}

/** 只解析“已展示最终文件”工具自己的 JSON 参数，不读取消息正文中的路径。 */
export function parseQwenFinalFileDetails(value: string): Array<{ address: string; filename: string }> {
  try {
    const parsed = JSON.parse(value) as { files?: Array<{ file_path?: unknown }> };
    if (!Array.isArray(parsed.files)) return [];
    return parsed.files.flatMap((item) => {
      if (typeof item?.file_path !== "string") return [];
      const path = item.file_path.trim();
      if (!/^[A-Za-z]:[\\/][^\0]*$/.test(path)) return [];
      const filename = path.replaceAll("\\", "/").split("/").pop() ?? "";
      const address = normalizeQwenImageUrl(`file://${path}`);
      return address && filename ? [{ address, filename }] : [];
    });
  } catch { return []; }
}

type Target = { type?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
type LocalIdentityScope = { identityKey: string; identityVersion: number; activationId: string };
type QwenIdentityMode = "shared" | "isolated";
type TaskState = { url: string; editor: number; chatId: string | null; subChatId: string | null; messages: number; input: string; generating: boolean };
type CollaborationReservation = { execution: AunExecutionContext; submitted: boolean; nativeSessionId?: string };
type QwenQuestionData = { header: string; title: string; options: Array<{ label: string; description: string }>; customPlaceholder?: string };
type QwenPendingInteraction = { token: string; beforeIds: Set<string>; previous?: { id: string; text: string }; snapshot: AgentInteraction; data: QwenQuestionData; options: Array<{ optionId: string; label: string }>; responding?: true };

export interface QwenCdpClientOptions {
  port?: number;
  subChatId?: string;
  chatId?: string;
  workspace?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  dataDir?: string;
  createCdp?: (options: DesktopCdpOptions) => DesktopCdpConnection;
  windowsExecutable?(): string | undefined | Promise<string | undefined>;
}

export interface QwenClient {
  readonly attachmentInput?: boolean;
  connect(signal?: AbortSignal, sameTarget?: true): Promise<void>;
  close(): void;
  direct(text: string, timeoutMs?: number, signal?: AbortSignal, expectedReply?: string): Promise<string>;
  complete?(text: string, timeoutMs?: number, signal?: AbortSignal, expectedReply?: string, attachments?: readonly AgentAttachment[], onMessage?: AgentRequest["onMessage"], preserveDraft?: boolean, expectedBlankTaskToken?: string, expectedSessionId?: string, aunExecution?: AunExecutionContext, interactionMode?: "task-bound"): Promise<AgentResponse>;
  pendingInteractionSessionId?(): string | undefined;
  respondInteraction?(response: AgentInteractionResponse, sessionId: string, onMessage?: AgentRequest["onMessage"], signal?: AbortSignal, timeoutMs?: number): Promise<AgentResponse>;
  configureCollaboration?(host: DesktopCollaborationPort): Promise<void>;
  stopCollaboration?(): Promise<void>;
  send(text: string): Promise<unknown>;
  connected(): boolean;
  setPort?(port: number): void;
  healthCheck?(): Promise<void>;
  chatHeartbeat?(): Promise<void>;
  createSession?(name?: string, forceNew?: boolean, preserveDraft?: boolean): Promise<void | string>;
  createCollaborationSession?(execution: AunExecutionContext, signal?: AbortSignal): Promise<string>;
  activateSession?(sessionId: string): Promise<void>;
  currentSessionId?(): Promise<string | undefined>;
  blankTaskToken?(): Promise<string | undefined>;
  queryHistory?(path: "chats.list" | "chats.listArchived" | "chats.listDeleted" | "chats.get" | "chats.listBySubChat", input: Record<string, unknown>): Promise<unknown>;
  desktopIdentity?(channel?: string, language?: string): Promise<LayoutIdentity | undefined>;
  captureLayout?(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined>;
  probeLayout?(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe>;
  setLayoutProfile?(profile: LayoutProfile | undefined): void;
  openSkillRoute?(route: QwenSkillRoute, signal?: AbortSignal): Promise<QwenSkillOpenResult>;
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
  readonly attachmentInput = true;
  private layoutReadyUntil = 0;
  private socket?: WebSocket;
  private layoutProfile?: LayoutProfile;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly transport?: DesktopCdpConnection;
  private historyIdentityScope?: Promise<LocalIdentityScope>;
  private historyIdentityMode?: Promise<QwenIdentityMode>;
  private collaboration?: QwenCollaborationTools;
  private collaborationHost?: DesktopCollaborationPort;
  private readonly collaborationReservations = new Set<CollaborationReservation>();
  private readonly collaborationVerifiedSessions = new Set<string>();
  private pendingInteraction?: QwenPendingInteraction;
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
    this.transport = options.createCdp?.({ label: "千问办公", port: this.options.port, fetchImpl: this.options.fetchImpl,
      windowsExecutable: options.windowsExecutable,
      select: targets => targets.find(target => target.type === "page" && (target.url ?? "").includes("index.html#windowId=main"))
        ?? targets.find(target => target.type === "page" && (target.url ?? "").includes("index.html")),
      initialize: async (signal, command) => {
        const reply = await command("Runtime.evaluate", { expression: `(() => {
          if (!window.__ts_bridge_resps) {
            window.__ts_bridge_resps = [];
            window.electronTRPC.onMessage(message => window.__ts_bridge_resps.push(message));
          }
          return 'ok';
        })()`, returnByValue: true, awaitPromise: true }, this.options.timeoutMs, signal);
        if (reply.error || reply.result?.result?.value !== "ok") throw new Error("千问主窗口 tRPC 尚未就绪");
        if (this.collaborationHost) await command("Runtime.enable", {}, this.options.timeoutMs, signal);
      },
      onEvent: method => { if (method === "Runtime.executionContextsCleared") this.close(); },
      onDisconnect: () => this.clearConnectionState(),
    });
  }

  setPort(port: number): void { this.transport?.setPort(port); this.options.port = port; }

  async configureCollaboration(host: DesktopCollaborationPort): Promise<void> {
    await this.stopCollaboration();
    this.collaborationHost = host;
    if (this.connected()) await this.startCollaboration();
  }

  private async startCollaboration(): Promise<void> {
    if (!this.collaborationHost) return;
    if (this.collaboration) { await this.collaboration.stop().catch(() => undefined); this.collaboration = undefined; }
    const host = this.collaborationHost;
    const bridge = new QwenCollaborationTools((path, type, input) => this.collaborationRequest(path, type, input), {
      bind: id => this.bindCollaborationToolSession(id),
      execute: (evidence, input, signal) => host.execute(evidence, input, signal), invalidate: id => host.invalidate(id),
    });
    try { await bridge.start(); this.collaboration = bridge; }
    catch { /* 原生连接器授权失败只关闭协作，普通聊天仍可继续。 */ }
  }

  async stopCollaboration(): Promise<void> {
    const bridge = this.collaboration; this.collaboration = undefined;
    try { await bridge?.stop(); } finally { this.collaborationHost?.invalidate(); this.collaborationHost = undefined; this.collaborationReservations.clear(); this.collaborationVerifiedSessions.clear(); }
  }

  private async collaborationRequest(path: string, type: "query" | "mutation", input: Record<string, unknown>): Promise<{ value: unknown; identityScope: unknown }> {
    const allowed = type === "query" ? ["agent.getAllStreamingStates", "agent.getStreamingState", "mcp.getAllMcpConfig", "mcp.getMcpStatusSnapshot", "mcp.getCustomMcpEditConfig", "mcp.getToolMeta", "files.taskBrowserContext", "files.taskBrowserResolve", "files.inspectFile", "files.getArtifactNavigation", "files.resolveLocalArtifactOpen", "chats.listBySubChat"]
      : ["mcp.createCustomMcpServer", "mcp.removeServer", "projects.getOrCreateDefaultWorkspace", "chats.create"];
    if (!allowed.includes(path)) throw new Error("千问协作不支持此原生接口");
    try {
      const scope = await this.taskIdentityScope();
      if (!scope) throw new Error("千问隔离身份 scope 不可用，未启用原生协作");
      await this.checkTaskIdentityScope(scope);
      const value = this.historyResult(await this.trpc(path, type, { ...input, ...(scope ? { expectedScope: scope } : {}) }), path);
      await this.checkTaskIdentityScope(scope);
      return { value, identityScope: scope };
    } catch {
      this.collaboration?.disconnected();
      throw new Error("千问协作原生身份或接口校验失败，请确认桌面身份后重载插件");
    }
  }

  private checkCollaborationReservation(id: string, newChain = false): void {
    for (const reservation of this.collaborationReservations) {
      if (reservation.nativeSessionId === id || (!reservation.nativeSessionId && !newChain && !this.collaborationVerifiedSessions.has(id))) {
        throw new Error("千问入站首轮原生会话尚未确认，协作请求未发送；请查询原请求");
      }
    }
  }

  private async bindCollaborationToolSession(id: string): Promise<void> {
    this.checkCollaborationReservation(id);
    await this.collaborationHost?.bind(id);
    this.collaborationVerifiedSessions.add(id);
  }

  private async prepareCollaborationSession(task: TaskState, execution?: AunExecutionContext, reservation?: CollaborationReservation): Promise<CollaborationReservation | undefined> {
    const host = this.collaborationHost;
    if (!host) { if (execution?.chain) throw new Error("千问当前客户端未配置可信协作入口，未发送入站任务"); return; }
    const reserve = () => {
      if (!execution) return;
      const pending = { execution, submitted: false, ...(task.subChatId ? { nativeSessionId: task.subChatId } : {}) };
      this.collaborationReservations.add(pending);
      return pending;
    };
    if (!task.chatId || !task.subChatId) {
      if (execution?.chain) throw new Error("千问空白任务尚无已核验的原生会话 ID，未发送入站任务");
      return reserve();
    }
    // 未知首轮不能通过随后打开原生任务被重绑为根任务；此前核验过的其他会话仍可使用。
    if (!reservation) this.checkCollaborationReservation(task.subChatId, !!execution?.chain);
    try {
      await host.bind(task.subChatId, execution);
      if (await this.evaluate(this.taskGuard(task)) !== true) { host.invalidate(task.subChatId); throw new Error("千问协作绑定期间原生任务已变化，未发送消息"); }
      this.collaborationVerifiedSessions.add(task.subChatId);
      if (reservation && reservation.execution === execution) this.collaborationReservations.delete(reservation);
    } catch (error) {
      if (!execution?.chain && (error as { code?: unknown })?.code === "COLLABORATION_NOT_CONFIGURED") return reservation ?? reserve();
      throw error;
    }
  }

  async createCollaborationSession(execution: AunExecutionContext, signal?: AbortSignal): Promise<string> {
    if (!execution?.chain || !this.collaborationHost) throw new Error("千问协作新会话缺少可信入站上下文");
    signal?.throwIfAborted();
    const connection = this.connectionToken();
    const before = await this.readTaskState();
    if (before.input.trim() || before.generating) throw new Error("千问当前有未发送内容或正在生成，未创建协作会话");
    const project = (await this.collaborationRequest("projects.getOrCreateDefaultWorkspace", "mutation", {})).value as { id?: unknown };
    if (typeof project?.id !== "string" || !project.id) throw new Error("千问原生默认工作区返回无效，未创建协作会话");
    signal?.throwIfAborted();
    const creation = await this.collaborationRequest("chats.create", "mutation", { projectId: project.id, name: "AUN 协作任务", useWorktree: false, mode: "agent", chatType: "task" });
    const created = creation.value as { id?: unknown; subChats?: Array<{ id?: unknown; chatId?: unknown }> };
    if (typeof created?.id !== "string" || !created.id || !Array.isArray(created.subChats) || created.subChats.length !== 1 || typeof created.subChats[0]?.id !== "string" || created.subChats[0].chatId !== created.id) {
      throw new Error("千问协作原生会话创建结果无法核验，请检查桌面记录，不要重复创建");
    }
    try {
      signal?.throwIfAborted();
      const checked = await this.queryHistory("chats.get", { id: created.id }) as typeof created;
      if (checked?.id !== created.id || !Array.isArray(checked.subChats) || checked.subChats.length !== 1 || checked.subChats[0]?.id !== created.subChats[0].id || checked.subChats[0].chatId !== created.id) throw new Error("原生会话读回不一致");
      await this.activateCreatedCollaborationSession(created.id, created.subChats[0].id, before, creation.identityScope as LocalIdentityScope, connection, signal);
      signal?.throwIfAborted();
      const task = await this.readTaskState();
      if (this.connectionToken() !== connection || task.url !== before.url || task.chatId !== created.id || task.subChatId !== created.subChats[0].id || task.input.trim() || task.generating) throw new Error("切换后的原生会话、窗口或空闲状态不一致");
      await this.prepareCollaborationSession(task, execution);
      return created.id;
    } catch (error) {
      throw new Error(`千问协作会话已创建（${created.id}），后续校验失败，未发送消息；请保留此 ID，不要重复创建`, { cause: error });
    }
  }

  private async activateCreatedCollaborationSession(chatId: string, subChatId: string, before: TaskState, scope: LocalIdentityScope, connection: object | undefined, signal?: AbortSignal): Promise<void> {
    if (!connection || this.connectionToken() !== connection) throw new Error("千问协作创建期间连接实例已变化");
    await this.checkTaskIdentityScope(scope);
    signal?.throwIfAborted();
    const page = await this.evaluate("({ userAgent: navigator.userAgent, address: location.href })") as { userAgent: string; address: string };
    // 此构建的官方 navigateToChat 已核实为当前窗口导航；其它构建须先核对接口。
    const pageUrl = new URL(page.address);
    if (page.address !== before.url || qwenRunningVersion(page.userAgent, page.address) !== "2.4.3-26120204"
      || pageUrl.protocol !== "file:" || pageUrl.hostname
      || !/\/QwenWorkCN\/2\.4\.3-26120204\/resources\/app\.asar\/out\/renderer\/index\.html$/.test(decodeURIComponent(pageUrl.pathname))) throw new Error("千问当前构建尚未核验协作会话导航接口");
    const key = `__agentBridgeQwenNavigation_${randomUUID().replaceAll("-", "")}`;
    const state = `globalThis[${JSON.stringify(key)}]`;
    const timeoutMs = Math.min(this.options.timeoutMs, 10_000);
    const cancel = () => { void this.evaluate(`(() => { ${state}?.controller.abort(); })()`).catch(() => undefined); };
    try {
      if (await this.evaluate(`(() => {
        if (document.hidden || !${this.taskGuard(before)}) throw new Error('千问协作导航前窗口或任务已变化');
        const task = ${this.layoutTaskStateExpression};
        if (task.input.trim() || task.generating) throw new Error('千问协作导航前有草稿或正在生成');
        const navigation = { controller: new AbortController() };
        navigation.timer = setTimeout(() => navigation.controller.abort(), ${timeoutMs});
        ${state} = navigation; return true;
      })()`) !== true) throw new Error("千问协作导航未取得当前窗口凭据");
      signal?.addEventListener("abort", cancel, { once: true });
      signal?.throwIfAborted();
      await this.evaluate(`(async () => {
        const navigation = ${state};
        navigation.controller.signal.throwIfAborted();
        const moduleName = 'http-feedback-adapter-2pnxPZkj.js';
        // 已核实 index.html → 入口 → App 静态导入此模块，资源计时历史可能为空。
        const moduleUrl = new URL('./assets/' + moduleName, location.href);
        if (location.href !== ${JSON.stringify(before.url)} || moduleUrl.protocol !== 'file:') throw new Error('千问导航模块不属于当前安装目录');
        let rejectImport;
        const cancelled = new Promise((_, reject) => { rejectImport = () => reject(new Error('千问导航模块加载已取消或超时')); navigation.controller.signal.addEventListener('abort', rejectImport, { once: true }); });
        let native;
        try { native = await Promise.race([import(moduleUrl.href), cancelled]); }
        finally { navigation.controller.signal.removeEventListener('abort', rejectImport); }
        if (typeof native.iR !== 'function' || native.iR.name !== 'navigateToChat' || typeof native.hE !== 'function' || native.hE.name !== 'getCurrentView') throw new Error('千问导航模块接口与已核验构建不符');
        if (${state} !== navigation || navigation.controller.signal.aborted) throw new Error('千问导航模块加载已取消');
        navigation.native = native; return true;
      })()`);
      // 导入也会让出执行权，必须在实际导航前再次复核创建时的原身份。
      await this.checkTaskIdentityScope(scope);
      signal?.throwIfAborted();
      if (this.connectionToken() !== connection) throw new Error("千问加载导航模块期间连接实例已变化");
      const result = await this.evaluate(`(async () => {
        const navigation = ${state}, native = navigation?.native;
        if (!native) throw new Error('千问本次导航模块凭据已失效');
        if (${state} !== navigation || navigation.controller.signal.aborted || document.hidden || !${this.taskGuard(before)}) throw new Error('千问加载导航模块期间窗口或任务已变化');
        const task = ${this.layoutTaskStateExpression};
        if (task.input.trim() || task.generating) throw new Error('千问加载导航模块期间有草稿或正在生成');
        return await native.iR(${JSON.stringify(chatId)}, { subChatId: ${JSON.stringify(subChatId)}, waitForPresentation: true,
            timeoutMs: ${timeoutMs}, signal: navigation.controller.signal, isCurrent: () => {
              if (${state} !== navigation || navigation.controller.signal.aborted || location.href !== ${JSON.stringify(before.url)}) return false;
              const view = native.hE();
              if (view.type === 'chat' && view.chatId === ${JSON.stringify(chatId)} && view.subChatId === ${JSON.stringify(subChatId)}) return true;
              const current = ${this.layoutTaskStateExpression};
              return !current.input.trim() && !current.generating && current.editor === ${before.editor} &&
                current.chatId === ${JSON.stringify(before.chatId)} && current.subChatId === ${JSON.stringify(before.subChatId)};
            } });
      })()`) as { status?: unknown; chatId?: unknown; subChatId?: unknown } | undefined;
      signal?.throwIfAborted();
      if (this.connectionToken() !== connection) throw new Error("千问协作导航期间连接实例已变化");
      await this.checkTaskIdentityScope(scope);
      if (result?.status !== "applied" || (result.chatId !== undefined && result.chatId !== chatId) || (result.subChatId !== undefined && result.subChatId !== subChatId)) throw new Error("千问原生导航未确认准确协作任务已呈现");
    } finally {
      signal?.removeEventListener("abort", cancel);
      await this.evaluate(`(() => { clearTimeout(${state}?.timer); ${state}?.controller.abort(); delete ${state}; })()`).catch(() => undefined);
    }
  }

  setLayoutProfile(profile: LayoutProfile | undefined): void {
    if (profile && profile.identity.pluginId !== "qwenwork") throw new Error("千问不能使用其他桌面插件的布局");
    this.layoutProfile = profile ? structuredClone(profile) : undefined;
  }

  private layoutSelector(name: string, fallback: string): string {
    const control = this.layoutProfile?.controls[name];
    return control ? buildControlSelector(control) : fallback;
  }

  private get layoutInputSelector(): string {
    return this.layoutSelector("input", inputSelector);
  }

  private get layoutStopSelector(): string {
    return this.layoutSelector("stop", 'button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]');
  }

  private get layoutSendSelector(): string {
    return this.layoutSelector("send", 'button[aria-label="发送消息"]');
  }

  private get layoutComposerSelector(): string {
    return this.layoutSelector("composer", '[data-slot="composer"][data-appearance="hero"]');
  }

  private get layoutMessageSelector(): string {
    return `${this.layoutSelector("message", assistantMessageSelector)}:not([data-conversation-user-text="true"])`;
  }

  private get layoutSessionSelector(): string {
    return this.layoutSelector("session", "[data-chat-id]");
  }

  private get layoutSessionActionSelector(): string {
    return this.layoutSelector("resume-session", 'button[data-slot="list-action"]');
  }

  private get layoutVisibleEditorExpression(): string {
    return visibleEditorExpressionFor(this.layoutInputSelector);
  }

  private get layoutTaskStateExpression(): string {
    return taskStateExpressionFor(this.layoutInputSelector, this.layoutStopSelector, this.layoutComposerSelector, true);
  }

  private connectionToken(): object | undefined { return this.transport?.connectionToken() ?? this.socket; }
  connected(): boolean { return this.transport?.connected() ?? this.socket?.readyState === WebSocket.OPEN; }

  async desktopIdentity(channel = "stable", language = "zh-CN"): Promise<LayoutIdentity | undefined> {
    if (!this.connected()) return undefined;
    const page = await this.evaluate("({ userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '', address: location.href })") as { userAgent?: unknown; address?: unknown };
    if (typeof page?.userAgent !== "string" || typeof page.address !== "string") return undefined;
    const userAgent = page.userAgent;
    const version = qwenRunningVersion(userAgent, page.address);
    if (!version) return undefined;
    const platform = /Windows NT/i.test(userAgent) ? "win32" : /Mac OS X/i.test(userAgent) ? "darwin" : "linux";
    return { pluginId: "qwenwork", desktopVersion: version, platform, channel, language };
  }

  /** 只从插件内置的稳定定位描述中选择，不采集页面正文或任意属性值。 */
  async captureLayout(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined> {
    signal?.throwIfAborted();
    if (!this.connected()) return;
    const state = await this.readTaskStateFor(taskStateExpression);
    if (!state || state.input.trim() || state.generating) return;
    const inputs: LayoutProfile["controls"][string][] = [
      { attributes: { "data-voice-input-target": "chat-input", role: "textbox", contenteditable: "true" } },
      { attributes: { contenteditable: "true" }, classTokens: ["chat-input-editor-text"] },
    ];
    let input: LayoutProfile["controls"][string] | undefined;
    for (const descriptor of inputs) {
      const result = await this.evaluate(buildControlProbeExpression(descriptor)) as LayoutProbe["controls"][string];
      signal?.throwIfAborted();
      if (result.matches === 1 && result.visible && !result.blocked) { input = descriptor; break; }
    }
    if (!input) return;
    return {
      input,
      send: { tag: "button", attributes: { "aria-label": "发送消息" } },
      stop: { tag: "button", attributes: { "aria-label": "停止生成" } },
      composer: { attributes: { "data-slot": "composer", "data-appearance": "hero" } },
      message: { attributes: { "data-part-type": "text" } },
      "new-session": { tag: "button", attributes: { "aria-label": "新任务" } },
    };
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
      await wait(200);
    }
  }
  private async probeCurrentLayout(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe> {
    signal?.throwIfAborted();
    if (!this.connected()) return { ok: false, reason: "千问 CDP 未连接", controls: {} };
    if (profile.identity.pluginId !== "qwenwork") return { ok: false, reason: "布局插件身份与千问不符", controls: {} };
    const controls: LayoutProbe["controls"] = {};
    const selector = (name: string, fallback: string): string => {
      const control = profile.controls[name];
      return control ? buildControlSelector(control) : fallback;
    };
    const input = selector("input", inputSelector);
    const stop = selector("stop", 'button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]');
    const composer = selector("composer", '[data-slot="composer"][data-appearance="hero"]');
    const required = new Set(["input", "send", "stop", "message", "composer"]);
    if (operation === "new-session") required.add("new-session");
    // 会话列表的动态 ID 由本地 activateSession 精确校验，不要求远端描述符携带任务 ID。
    for (const name of required) {
      if (!profile.controls[name]) return { ok: false, reason: `千问布局缺少必要控件描述：${name}`, controls };
    }
    let state: TaskState;
    try {
      // 候选布局尚未绑定到客户端，身份检查必须使用候选自己的定位描述。
      state = await this.readTaskStateFor(taskStateExpressionFor(input, stop, composer));
      if (!state || typeof state.editor !== "number") return { ok: false, reason: "千问原生任务身份上下文不可读", controls };
      if (state.input.trim() || state.generating) return { ok: false, reason: "千问当前存在草稿或正在生成，暂不验证候选布局", controls };
      for (const [name, control] of Object.entries(profile.controls)) {
        signal?.throwIfAborted();
        controls[name] = await this.evaluate(buildControlProbeExpression(control)) as LayoutProbe["controls"][string];
      }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error), controls };
    }
    for (const name of required) {
      const result = controls[name];
      const optionalNow = name === "stop" || name === "composer" || name === "message" && state.messages === 0;
      const collection = ["message", "session", "resume-session"].includes(name);
      // 空白页的发送按钮可因没有输入而禁用，真实提交仍复查按钮状态。
      const invalid = !result || !Number.isSafeInteger(result.matches) || result.matches < 0
        || (optionalNow && result.matches === 0 ? false : (collection ? result.matches < 1 : result.matches !== 1) || !result.visible || name !== "send" && result.blocked);
      if (invalid) return { ok: false, reason: `千问布局控件不可用：${name}`, controls };
    }
    return { ok: true, reason: "布局控件和任务身份只读检查通过", controls };
  }

  async healthCheck(): Promise<void> {
    if (!this.connected()) throw new Error("千问 CDP 尚未连接");
    const result = await this.evaluate(`(() => Boolean(window.electronTRPC && ${this.layoutVisibleEditorExpression}))()`);
    if (result !== true) throw new Error("千问主页面或输入框无响应");
  }

  async chatHeartbeat(): Promise<void> {
    await this.healthCheck();
    const token = `MAB_QWEN_${randomUUID().slice(0, 8).toUpperCase()}`;
    const reply = await this.direct(`这是后台健康检测。请只回复 ${token}，不要添加任何其它文字。`, 45_000, undefined, token);
    verifyQwenHeartbeatReply(token, reply);
  }

  private taskGuard(state: TaskState): string {
    return `(() => { const current = ${this.layoutTaskStateExpression}; return current.url === ${JSON.stringify(state.url)} && current.editor === ${state.editor} && current.chatId === ${JSON.stringify(state.chatId)} && current.subChatId === ${JSON.stringify(state.subChatId)}; })()`;
  }

  private collaborationInputExpression(task: TaskState): string {
    return `(() => {
      if (!${this.taskGuard(task)}) throw new Error('千问读取协作提交值前任务身份已变化');
      const input = ${this.layoutVisibleEditorExpression};
      const controllerForInput = () => {
        const forwarded = new Set(), composers = new Set();
        const collect = (ref, target, required = false) => {
          const controller = ref && typeof ref === 'object' ? Object.getOwnPropertyDescriptor(ref, 'current')?.value : undefined;
          if (!controller || typeof controller !== 'object' || !Object.hasOwn(controller, 'getValue')) {
            if (required) throw new Error('千问协作编辑器控制器关联已失效');
            return;
          }
          if (!['getValue', 'getParts', 'setValue', 'clear'].every(name => typeof Object.getOwnPropertyDescriptor(controller, name)?.value === 'function')) throw new Error('千问协作编辑器接口与已核验接口不符');
          target.add(controller);
        };
        const keys = Object.keys(input).filter(key => key.startsWith('__reactFiber'));
        if (keys.length !== 1) throw new Error('千问协作编辑器关联不唯一');
        let fiber = input[keys[0]];
        for (let depth = 0; fiber && depth < 256; depth++, fiber = fiber.return) {
          collect(fiber.ref, forwarded); collect(fiber.memoizedProps?.ref, forwarded);
          collect(fiber.memoizedProps?.editorRef, composers, Object.hasOwn(fiber.memoizedProps ?? {}, 'editorRef'));
        }
        if (fiber || forwarded.size !== 1 || composers.size !== 1 || [...forwarded][0] !== [...composers][0]) throw new Error('千问协作编辑器控制器缺失或关联不唯一');
        return [...forwarded][0];
      };
      // 官方发送捕获使用同一 editorRef.getValue，保留富文本列表标记及原始空白。
      const controller = controllerForInput(), value = controller.getValue();
      if (typeof value !== 'string' || !${this.taskGuard(task)} || controllerForInput() !== controller) throw new Error('千问读取协作提交值期间编辑器或任务已变化');
      return value;
    })()`;
  }

  private async readTaskState(): Promise<TaskState> {
    return this.readTaskStateFor(this.layoutTaskStateExpression);
  }

  private async readTaskStateFor(expression: string): Promise<TaskState> {
    const state = await this.evaluate(expression) as TaskState;
    if (!state.chatId) {
      if (state.messages) throw new Error("千问已有消息但原生任务上下文缺失，不能确认任务身份");
      const scope = await this.taskIdentityScope();
      await this.checkTaskIdentityScope(scope);
    } else {
      const chat = await this.queryHistory("chats.get", { id: state.chatId }) as { id?: unknown; subChats?: Array<{ id?: unknown; chatId?: unknown }> } | undefined;
      if (chat?.id !== state.chatId || !Array.isArray(chat.subChats)
        || chat.subChats.filter(sub => sub.id === state.subChatId && sub.chatId === state.chatId).length !== 1) {
        throw new Error("千问编辑器与原生任务或子会话关联不符，不能确认任务身份");
      }
    }
    const guard = `(() => { const current = ${expression}; return current.url === ${JSON.stringify(state.url)} && current.editor === ${state.editor} && current.chatId === ${JSON.stringify(state.chatId)} && current.subChatId === ${JSON.stringify(state.subChatId)}; })()`;
    if (await this.evaluate(guard) !== true) throw new Error("千问原生任务查询期间编辑器或任务身份已切换");
    return state;
  }

  private async waitForAssignedTask(previous: TaskState, reservationToken: string, submittedText: string): Promise<TaskState> {
    const deadline = Date.now() + Math.min(this.options.timeoutMs, 10_000);
    let assigned: Pick<TaskState, "chatId" | "subChatId"> | undefined;
    while (Date.now() < deadline) {
      const candidate = await this.evaluate(`(() => {
        const state = ${this.layoutTaskStateExpression};
        const reservation = globalThis.__agentBridgeQwenBlankTask;
        const reservedEditor = reservation?.editor;
        const editorReplaced = state.editor !== ${previous.editor};
        const oldEditorVisible = reservedEditor?.getClientRects?.().length > 0 && getComputedStyle(reservedEditor).visibility !== 'hidden'
          && !reservedEditor.closest('[inert],[hidden],[aria-hidden="true"]');
        const userMessages = [...document.querySelectorAll('[data-message-id][data-conversation-user-text="true"],[data-message-id] [data-role="user"] [data-slot="session-user-text"]')]
          .map(message => message.innerText.trim()).filter(Boolean);
        const submittedMessage = userMessages.includes(${JSON.stringify(submittedText.trim())});
        const currentEditor = [...document.querySelectorAll(${JSON.stringify(this.layoutInputSelector)})].find(editor => globalThis.__agentBridgeQwenEditors?.editors.get(editor) === state.editor);
        const sameUrl = state.url === ${JSON.stringify(previous.url)};
        const assignedUrl = sameUrl || (() => {
          try {
            const before = new URL(${JSON.stringify(previous.url)}), after = new URL(state.url);
            if (before.protocol !== 'file:' || after.protocol !== 'file:' || before.host || after.host
              || before.pathname !== after.pathname || after.hash) return false;
            const original = before.hash && !before.search ? new URLSearchParams(before.hash.slice(1))
              : !before.hash ? before.searchParams : undefined;
            const windows = ['windowId', 'windowStorageId'];
            return original && [...original.keys()].length === 2 && [...after.searchParams.keys()].length === 3
              && windows.every(key => original.getAll(key).length === 1 && original.get(key)
                && after.searchParams.getAll(key).length === 1 && after.searchParams.get(key) === original.get(key))
              && after.searchParams.getAll('chat').length === 1 && Boolean(after.searchParams.get('chat'))
              && (!state.chatId || after.searchParams.get('chat') === state.chatId);
          } catch { return false; }
        })();
        if (!assignedUrl
          || reservation?.token !== ${JSON.stringify(reservationToken)}
          || (!sameUrl && userMessages.length > 0 && !submittedMessage)
          || (editorReplaced ? oldEditorVisible || (userMessages.length > 0 && !submittedMessage) : reservedEditor !== currentEditor)) {
          const reason = !assignedUrl ? '页面地址已变化'
            : reservation?.token !== ${JSON.stringify(reservationToken)} ? '空白绑定已撤销'
            : !sameUrl && !submittedMessage ? '用户消息与本次原文不符'
            : editorReplaced && oldEditorVisible ? '原编辑器仍可见'
            : editorReplaced ? '用户消息与本次原文不符' : '编辑器绑定不符';
          throw new Error('千问首轮原生任务页面、编辑器或空白绑定已失效（' + reason + '），任务可能已提交，请勿重复发送');
        }
        // 首页编辑器和用户消息分批挂载；消息未出现时继续等待，不能提前判为失败或确认绑定。
        return { state, ready: (sameUrl && !editorReplaced) || submittedMessage };
      })()`) as { state: TaskState; ready: boolean };
      const state = candidate.state;
      if (assigned && (state.chatId !== assigned.chatId || state.subChatId !== assigned.subChatId)) {
        throw new Error("千问首轮等待绑定期间原生任务身份已切换，任务可能已提交，请勿重复发送");
      }
      if (state.chatId && state.subChatId) assigned ??= state;
      if (candidate.ready && state.chatId && state.subChatId) {
        const verified = await this.readTaskState();
        if (verified.chatId !== state.chatId || verified.subChatId !== state.subChatId) throw new Error("千问首轮任务身份已切换，任务可能已提交，请勿重复发送");
        return verified;
      }
      await wait(100);
    }
    throw new Error("千问首轮原生任务身份尚未确认，任务可能已提交，请勿重复发送");
  }

  async createSession(_name?: string, forceNew = false, preserveDraft = false): Promise<string | undefined> {
    await this.ensureVisible();
    let before = await this.readTaskState();
    if (!preserveDraft) {
      await this.recoverDraft(undefined, this.taskGuard(before));
      if (await this.evaluate(this.taskGuard(before)) !== true) throw new Error("千问恢复草稿后任务身份已变化，不能新建会话");
      before = await this.readTaskState();
    }
    if (before.input.trim()) throw new Error("千问输入框含有未发送内容，不能新建会话");
    if (!forceNew && !before.chatId && before.messages === 0) return undefined;
    const clicked = await this.evaluate(`(() => {
      if (!${this.taskGuard(before)}) throw new Error('千问任务已切换，不能新建会话');
      const state = ${this.layoutTaskStateExpression};
      if (state.input.trim() || state.generating) throw new Error('千问当前有未发送内容或正在生成回复，不能新建会话');
      const button = document.querySelector(${JSON.stringify(this.layoutSelector("new-session", 'button[aria-label="新任务"]'))});
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
      button.click(); return true;
    })()`);
    if (clicked !== true) throw new Error("千问新任务入口未找到或不可用");
    await this.waitFor(`(() => { const state = ${this.layoutTaskStateExpression}; return !state.chatId && !state.subChatId && !state.input.trim() && state.messages === 0 && !state.generating; })()`, "千问新会话状态校验失败");
    return this.currentSessionId();
  }

  async currentSessionId(): Promise<string | undefined> {
    return (await this.readTaskState()).chatId ?? undefined;
  }

  async openSkillRoute(route: QwenSkillRoute, signal?: AbortSignal): Promise<QwenSkillOpenResult> {
    signal?.throwIfAborted();
    await this.ensureVisible();
    if ((await this.desktopIdentity())?.desktopVersion !== route.desktopVersion) throw new Error("当前千问版本尚未验证该技能链路");
    if ((await this.readTaskState()).generating) throw new Error("千问正在生成，未执行技能导航");
    return openQwenSkillRoute({ evaluate: expression => this.evaluate(expression), editorSelector: this.layoutInputSelector,
      editorExpression: this.layoutVisibleEditorExpression, taskStateExpression: this.layoutTaskStateExpression, timeoutMs: this.options.timeoutMs }, route, signal);
  }

  async blankTaskToken(): Promise<string | undefined> {
    const token = randomUUID();
    return await this.evaluate(`(() => {
      const state = ${this.layoutTaskStateExpression};
      const editor = globalThis.__agentBridgeQwenEditors && [...document.querySelectorAll(${JSON.stringify(this.layoutInputSelector)})].find(node => globalThis.__agentBridgeQwenEditors.editors.get(node) === state.editor);
      const previous = globalThis.__agentBridgeQwenBlankTask;
      if (!editor || state.input.trim() || state.chatId || state.subChatId || state.messages || state.generating) { previous?.clear(); return undefined; }
      if (previous?.editor === editor && previous.url === location.href) return previous.token;
      previous?.clear();
      const reservation = { editor, url: location.href, token: ${JSON.stringify(token)}, submitting: false, invalidate: () => { if (!reservation.submitting) reservation.clear(); }, clear: () => {
        if (globalThis.__agentBridgeQwenBlankTask === reservation) delete globalThis.__agentBridgeQwenBlankTask;
        document.removeEventListener('click', reservation.invalidate, true);
        document.removeEventListener('keydown', reservation.invalidate, true);
      } };
      globalThis.__agentBridgeQwenBlankTask = reservation;
      document.addEventListener('click', reservation.invalidate, true);
      document.addEventListener('keydown', reservation.invalidate, true);
      return reservation.token;
    })()`) as string | undefined;
  }

  async activateSession(sessionId: string): Promise<void> {
    if (!sessionId.trim() || sessionId.length > 512 || /[\u0000-\u001f]/.test(sessionId)) throw new Error("千问模型会话标识无效");
    await this.ensureVisible();
    const before = await this.readTaskState();
    if (before.input.trim() || before.generating) throw new Error("千问当前有未发送内容或正在生成回复，不能切换会话");
    if (before.chatId === sessionId) return;
    const target = await this.queryHistory("chats.get", { id: sessionId }) as { id?: unknown } | undefined;
    if (target?.id !== sessionId) throw new Error("千问切换目标与原生任务不符");
    // 原生任务行的 list-action 调用自身导航，避免改写新版已不使用的 chat URL 参数。
    const clicked = await this.evaluate(`(() => {
      if (!${this.taskGuard(before)}) throw new Error('千问切换前任务身份已变化');
      const state = ${this.layoutTaskStateExpression};
      if (state.input.trim() || state.generating) throw new Error('千问当前有未发送内容或正在生成回复，不能切换会话');
      const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[hidden],[aria-hidden="true"]');
      const rows = [...document.querySelectorAll(${JSON.stringify(this.layoutSessionSelector)})].filter(row => row.getAttribute('data-chat-id') === ${JSON.stringify(sessionId)} && visible(row));
      if (rows.length !== 1) return false;
      const buttons = [...rows[0].querySelectorAll(${JSON.stringify(this.layoutSessionActionSelector)})].filter(visible);
      if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute('aria-disabled') === 'true') return false;
      buttons[0].click(); return true;
    })()`);
    if (clicked !== true) throw new Error("千问精确任务切换入口未找到或不唯一，未切换会话");
    await this.waitFor(`(() => { const state = ${this.layoutTaskStateExpression}; return state.chatId === ${JSON.stringify(sessionId)}; })()`, "千问原生任务切换状态校验失败");
    if (await this.currentSessionId() !== sessionId) throw new Error("千问原生任务切换身份校验失败");
  }

  async connect(signal?: AbortSignal, sameTarget?: true): Promise<void> {
    signal?.throwIfAborted();
    if (this.transport) {
      const previous = this.connectionToken();
      await this.transport.connect({ timeoutMs: this.options.timeoutMs, signal, sameTarget, attempts: 3, retryDelayMs: 1000,
        retry: error => isDesktopCdpUnavailable(error) });
      if (sameTarget) await this.collaboration?.reconnect();
      else if (this.connectionToken() !== previous && this.collaborationHost) await this.startCollaboration();
      this.layoutReadyUntil = Date.now() + this.options.timeoutMs;
      return;
    }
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
      if (this.collaborationHost) await this.cdp("Runtime.enable");
      await this.startCollaboration();
      this.layoutReadyUntil = Date.now() + this.options.timeoutMs;
    } catch (error) { this.close(); throw error; }
  }

  private clearConnectionState(): void {
    this.layoutReadyUntil = 0;
    this.collaboration?.disconnected();
    this.historyIdentityScope = undefined;
    this.historyIdentityMode = undefined;
  }

  close(): void {
    if (this.transport) { this.transport.disconnect(); return; }
    this.clearConnectionState();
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
    return (await this.complete(text, timeoutMs, signal, expectedReply)).text;
  }

  async complete(text: string, timeoutMs = 240_000, signal?: AbortSignal, expectedReply?: string, attachments?: readonly AgentAttachment[], onMessage?: AgentRequest["onMessage"], preserveDraft = false, expectedBlankTaskToken?: string, expectedSessionId?: string, aunExecution?: AunExecutionContext, interactionMode?: "task-bound"): Promise<AgentResponse> {
    let stage = "准备千问办公桌面任务";
    let code = "QWEN_TASK_FAILED";
    let collaborationReservation: CollaborationReservation | undefined;
    try {
      validateAttachments(attachments);
      if (expectedReply) {
        const draft = await this.evaluate(`${this.layoutVisibleEditorExpression}?.innerText ?? ''`);
        if (typeof draft === "string" && draft.trim() && !isQwenBridgeHealthPrompt(draft)) throw new Error("千问输入框有用户草稿，跳过后台健康检测");
      }
      await this.ensureVisible();
      // 冷启动的 CDP 可早于输入框就绪，只在真实请求中等待页面挂载。
      await this.waitForInputReady();
      signal?.throwIfAborted();
      if (expectedBlankTaskToken && await this.blankTaskToken() !== expectedBlankTaskToken) throw new Error("千问空白任务绑定已失效，未发送消息");
      if (expectedSessionId && await this.currentSessionId() !== expectedSessionId) throw new Error("千问发送前任务身份不一致，未发送消息");
      let task = await this.readTaskState();
      if (!preserveDraft) {
        await this.recoverDraft(undefined, this.taskGuard(task));
        if (await this.evaluate(this.taskGuard(task)) !== true) throw new Error("千问恢复草稿后任务身份已变化，未发送消息");
        task = await this.readTaskState();
      }
      if (expectedSessionId && task.chatId !== expectedSessionId) throw new Error("千问发送前任务身份不一致，未发送消息");
      if (!task.chatId && !expectedBlankTaskToken) expectedBlankTaskToken = await this.blankTaskToken();
      if (!task.chatId && !expectedBlankTaskToken) throw new Error("千问空白任务身份未确认，未发送消息");
      collaborationReservation = await this.prepareCollaborationSession(task, aunExecution);
      const officialInput = this.collaborationInputExpression(task);
      const collaborationInput = aunExecution?.chain ? officialInput : undefined;
      const ready = await this.evaluate(`(() => { const input = ${this.layoutVisibleEditorExpression}; return Boolean(input && !input.innerText.trim() && ${collaborationInput ? `${collaborationInput} === ''` : "true"} && !document.querySelector(${JSON.stringify(this.layoutStopSelector)})); })()`);
      if (!ready) throw new Error("千问输入框含有未发送内容或正在生成回复，未发送新消息");
      const snapshot = await this.evaluate(`(() => {
        if (!${this.taskGuard(task)}) throw new Error('千问读取消息前任务身份已变化');
        return JSON.stringify([...document.querySelectorAll(${JSON.stringify(this.layoutMessageSelector)})].map(element => ({ id: element.getAttribute('data-message-id'), text: element.innerText })));
      })()`) as string;
      const before = JSON.parse(snapshot || "[]") as AssistantMessage[];
      const beforeIds = new Set(before.map((message) => message.id).filter((id): id is string => Boolean(id)));
      const focused = await this.evaluate(`(() => {
        const element = ${this.layoutVisibleEditorExpression};
        if (!element) return false;
        element.focus();
        return true;
      })()`);
      if (!focused) throw new Error("千问输入框未找到");
      stage = "向千问办公上传入站附件（任务尚未提交）";
      const addedIds = attachments?.length ? await this.injectAttachments(attachments, this.taskGuard(task)) : [];
      stage = "向千问办公提交任务（尚未确认发送）";
      code = "QWEN_SUBMIT_FAILED";
      let submitUrl = "";
      let inserted = false;
      let submitAttempted = false;
      let submitConnection = this.connectionToken();
      try {
        signal?.throwIfAborted();
        submitUrl = String(await this.evaluate("location.href"));
        await this.readTaskState();
        if (await this.evaluate(this.taskGuard(task)) !== true) throw new Error("千问提交前任务身份不一致，未发送消息");
        if (expectedBlankTaskToken && await this.blankTaskToken() !== expectedBlankTaskToken) throw new Error("千问空白任务绑定已失效，未发送消息");
        // 多行富文本的 innerText 会增加换行，差异时按同一编辑器的官方发送值逐字复查。
        const inputMatches = collaborationInput ? `${collaborationInput} === ${JSON.stringify(text)}` : `(input.innerText.trim() === ${JSON.stringify(text.trim())} || ${officialInput} === ${JSON.stringify(text)})`;
        const readyToSubmit = `(() => {
          const input = ${this.layoutVisibleEditorExpression};
          const composer = input.closest(${JSON.stringify(`${this.layoutComposerSelector},[data-slot="composer"]`)});
          const button = composer?.querySelector(${JSON.stringify(this.layoutSendSelector)});
          const generating = document.querySelector(${JSON.stringify(this.layoutStopSelector)});
          return Boolean(!document.hidden && location.href === ${JSON.stringify(submitUrl)} && input && composer && button && getComputedStyle(button).visibility !== 'hidden' && ${inputMatches}
            && ${this.taskGuard(task)}
            && ${expectedBlankTaskToken ? `globalThis.__agentBridgeQwenBlankTask?.token === ${JSON.stringify(expectedBlankTaskToken)} && globalThis.__agentBridgeQwenBlankTask?.editor === input && document.querySelectorAll('[data-message-id]').length === 0` : "true"}
            && button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && !generating);
        })()`;
        signal?.throwIfAborted();
        const refocused = await this.evaluate(`(() => {
          if (!${this.taskGuard(task)}) return false;
          const input = ${this.layoutVisibleEditorExpression};
          if (input.innerText.trim() || ${collaborationInput ? `${collaborationInput} !== ''` : "false"}) return false;
          input.focus();
          return ${this.taskGuard(task)} && !input.innerText.trim() && ${collaborationInput ? `${collaborationInput} === ''` : "true"};
        })()`);
        if (refocused !== true) throw new Error("千问插入前编辑器或任务身份已变化，未发送消息");
        signal?.throwIfAborted();
        try {
          await this.cdp("Input.insertText", { text });
        } catch (error) {
          // 输入成功不代表 CDP 回执一定送达。只恢复连接和核对原生任务，不能重放输入。
          if (!(error instanceof Error) || !/CDP Input\.insertText 超时/.test(error.message)) throw error;
          signal?.throwIfAborted();
          await this.connect(signal, true);
          const recovered = await this.readTaskState();
          if (await this.evaluate(this.taskGuard(task)) !== true || recovered.messages !== task.messages || recovered.generating) {
            throw new Error("千问输入回执丢失且原任务状态已变化，未发送消息", { cause: error });
          }
          let recoveredMatches: boolean;
          try { recoveredMatches = collaborationInput ? await this.evaluate(collaborationInput) === text : recovered.input.trim() === text.trim() || await this.evaluate(officialInput) === text; }
          catch (cause) { throw new Error("千问输入回执丢失且草稿内容未确认，未重试输入或发送消息", { cause }); }
          if (!recoveredMatches) throw new Error("千问输入回执丢失且草稿内容未确认，未重试输入或发送消息", { cause: error });
          submitConnection = this.connectionToken();
        }
        inserted = true;
        // 只有复查确认尚未点击时才再试一次，不能重发提交结果未知的任务。
        for (let attempt = 0; attempt < 2; attempt++) {
          if (collaborationInput) {
            signal?.throwIfAborted();
            if (!submitConnection || this.connectionToken() !== submitConnection) throw new Error("千问协作输入期间连接实例已变化，未发送消息");
          }
          await this.waitFor(readyToSubmit, "千问发送按钮未就绪或输入校验失败，未发送消息");
          await this.readTaskState();
          if (await this.evaluate(this.taskGuard(task)) !== true) throw new Error("千问提交瞬间任务身份已变化，未发送消息");
          signal?.throwIfAborted();
          if (collaborationInput && (!submitConnection || this.connectionToken() !== submitConnection)) throw new Error("千问协作提交前连接实例已变化，未发送消息");
          submitAttempted = true;
          if (collaborationReservation) collaborationReservation.submitted = true;
          const sent = await this.evaluate(`(() => {
            if (!${readyToSubmit}) return false;
            const reservation = ${expectedBlankTaskToken ? "globalThis.__agentBridgeQwenBlankTask" : "undefined"};
            if (reservation) reservation.submitting = true;
            try { ${this.layoutVisibleEditorExpression}.closest(${JSON.stringify(`${this.layoutComposerSelector},[data-slot="composer"]`)})?.querySelector(${JSON.stringify(this.layoutSendSelector)})?.click(); }
            finally { if (reservation) reservation.submitting = false; }
            return true;
          })()`);
          if (sent === true) {
            stage = "确认千问办公任务绑定（已点击发送，不会重复提交）";
            code = "QWEN_SESSION_BIND_FAILED";
            break;
          }
          if (sent !== false) throw new Error("千问发送结果尚未确认，任务可能已提交，请查询原请求，不要重复发送");
          submitAttempted = false;
          if (collaborationReservation) collaborationReservation.submitted = false;
          if (attempt === 1) throw new Error("千问发送按钮未就绪或输入校验失败，未发送消息");
        }
        await this.waitFor(`(() => { const input = ${this.layoutVisibleEditorExpression}; return Boolean(input && !input.innerText.trim()); })()`, "千问未确认消息已提交");
      } catch (error) {
        // CDP 断开时清理也可能失败，保留最初的发送错误。
        // 协作官方值可能与 DOM 不同，提交失败时保留草稿，避免按 DOM 误清原生内容。
        if (inserted && !submitAttempted && !aunExecution?.chain) {
          try {
            if (await this.evaluate(this.taskGuard(task)) === true) {
              const current = await this.readTaskState();
              if (current.input === text || await this.evaluate(officialInput) === text) await this.recoverDraft({ text: current.input, url: submitUrl }, this.taskGuard(task));
            }
          } catch { /* 清理失败不能覆盖原错。 */ }
        }
        try { await this.cleanupAttachments(addedIds, this.taskGuard(task)); } catch { /* 清理失败不能覆盖原错。 */ }
        if (submitAttempted && error instanceof Error && error.name === "DesktopCdpTransportError") {
          throw new AgentOperationError("DESKTOP_CDP_RESULT_UNKNOWN", stage, new Error("千问提交结果未知，未重复点击或发送，请查询原请求", { cause: error }));
        }
        throw error;
      }
      const readSession = () => expectedBlankTaskToken ? this.waitForAssignedTask(task, expectedBlankTaskToken, text) : this.readTaskState();
      const session = this.transport ? await this.transport.read(readSession, this.options.timeoutMs) : await readSession();
      const sessionUrl = session.url;
      if (expectedBlankTaskToken) {
        const bound = await this.evaluate(`(() => {
          const reservation = globalThis.__agentBridgeQwenBlankTask;
          if (reservation?.token !== ${JSON.stringify(expectedBlankTaskToken)} || !${this.taskGuard(session)}) throw new Error('千问首轮空白页绑定已失效，任务可能已提交，请勿重复发送');
          reservation.clear();
          return ${JSON.stringify(session.chatId)};
        })()`);
        if (!bound || bound !== session.chatId) throw new Error("千问首轮原生任务身份尚未确认，任务可能已提交，请勿重复发送");
      } else if (session.chatId !== task.chatId || session.subChatId !== task.subChatId || session.editor !== task.editor || session.url !== task.url) {
        throw new Error("千问提交后任务身份变化，任务可能已提交，请勿重复发送");
      }
      if (!session.chatId) throw new Error("千问首轮原生任务身份尚未确认，任务可能已提交，请勿重复发送");
      if (!task.chatId && aunExecution) {
        if (collaborationReservation) collaborationReservation.nativeSessionId = session.subChatId ?? undefined;
        await this.prepareCollaborationSession(session, aunExecution, collaborationReservation);
      }
      return await this.waitForReply(session, beforeIds, timeoutMs, signal, expectedReply, onMessage, interactionMode);
    } catch (error) {
      if (collaborationReservation && !collaborationReservation.submitted) this.collaborationReservations.delete(collaborationReservation);
      if (error instanceof AgentOperationError) throw error;
      throw new AgentOperationError(code, stage, error);
    }
  }

  private async waitForReply(session: TaskState, beforeIds: ReadonlySet<string>, timeoutMs: number, signal?: AbortSignal,
    expectedReply?: string, onMessage?: AgentRequest["onMessage"], interactionMode?: "task-bound", previous?: { id: string; text: string }): Promise<AgentResponse> {
    let stage = "等待千问办公回复（任务已提交，桌面未被停止）";
    let code = "QWEN_REPLY_FAILED";
    const sessionUrl = session.url;
    try {
      let previousReply = "";
      let stablePolls = 0;
      let seenGenerating = false;
      let stoppedPolls = 0;
      let forwarded = "";
      let forwardFailure: unknown;
      const sessionGuard = this.taskGuard(session);
      const read = async <T>(operation: () => Promise<T>): Promise<T> => {
        const value = this.transport ? await this.transport.read(operation, this.options.timeoutMs) : await operation();
        await this.collaboration?.reconnect();
        return value;
      };
      const evaluate = (expression: string) => read(() => this.evaluate(expression));
      const verifySession = async () => {
        await read(() => this.readTaskState());
        if (await evaluate(sessionGuard) !== true) throw new Error("千问会话已切换，停止读取其他任务正文；原任务未被停止");
      };
      let deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline || signal?.aborted || forwardFailure) {
        // 上游取消不停止桌面生成；确认结束前保留插件队列。
        await wait(2_000);
        await verifySession();
        await this.restoreVisible();
        const messagesJson = await evaluate(`(() => {
          if (!${sessionGuard}) throw new Error('千问会话已切换，停止读取其他任务正文');
          return JSON.stringify([...document.querySelectorAll(${JSON.stringify(this.layoutMessageSelector)})].map(element => ({ id: element.getAttribute('data-message-id'), text: element.innerText })));
        })()`) as string;
        const messages = JSON.parse(messagesJson || "[]") as AssistantMessage[];
        const fresh = freshAssistantMessages(beforeIds, messages);
        const latest = fresh.at(-1);
        const fullReply = latest?.text.trim() ?? "";
        if (previous && latest?.id === previous.id && !fullReply.startsWith(previous.text)) throw new Error("千问续跑正文与已回传前缀不一致，未重复回传");
        const reply = previous && latest?.id === previous.id ? fullReply.slice(previous.text.length) : fullReply;
        if (reply && reply !== previousReply) deadline = Date.now() + timeoutMs;
        stablePolls = reply && reply === previousReply ? stablePolls + 1 : 0;
        previousReply = reply;
        if (reply && stablePolls >= 3 && isQwenApiUnavailableReply(reply)) throw new Error("QWEN_REMOTE_ERROR：千问生成接口不可用；桌面仅返回通用错误，未提供服务端错误码；CDP 仍连接，未重启或重新提交任务");
        const generating = await evaluate(`Boolean(document.querySelector(${JSON.stringify(this.layoutStopSelector)}))`);
        await verifySession();
        seenGenerating ||= generating === true;
        stoppedPolls = seenGenerating && generating === false ? stoppedPolls + 1 : 0;
        if (onMessage && !signal?.aborted && reply && !forwardFailure && !isQwenApiUnavailableReply(reply)) {
          if (!reply.startsWith(forwarded)) forwardFailure = new Error("千问已回传的流式正文发生改写，保留原任务，未重复提交");
          else if (reply.length > forwarded.length) {
            try { await onMessage(reply.slice(forwarded.length), { delta: true }); forwarded = reply; }
            catch (error) { forwardFailure = error; }
          }
        }
        if (interactionMode === "task-bound" && !forwardFailure && !signal?.aborted) {
          const interaction = await this.readPendingInteraction(session);
          if (interaction) {
            this.pendingInteraction!.beforeIds = new Set(beforeIds);
            this.pendingInteraction!.previous = latest?.id ? { id: latest.id, text: fullReply } : undefined;
            return { text: reply, sessionId: session.chatId!, interaction };
          }
        }
        if (signal?.aborted && !reply && stoppedPolls >= 2 && messages.some(message => message.id && !beforeIds.has(message.id))) {
          const attachments = expectedReply ? [] : await this.readArtifacts(beforeIds, sessionUrl, sessionGuard);
          await verifySession();
          if (attachments.length) return { text: "", sessionId: session.chatId ?? undefined, attachments };
          code = "QWEN_REQUEST_CANCELLED";
          throw new Error("请求已取消，已确认本轮桌面生成结束，未返回正文或附件");
        }
        if (!generating && (expectedReply ? isQwenHeartbeatReplyComplete(reply, expectedReply) && stablePolls >= 1 : reply && stablePolls >= 3)) {
          if (forwardFailure) throw forwardFailure;
          stage = "读取千问办公已完成任务的产物（尚未上传 AUN FS）";
          code = "QWEN_ARTIFACT_READ_FAILED";
          const attachments = expectedReply ? [] : await this.readArtifacts(beforeIds, sessionUrl, sessionGuard);
          await verifySession();
          const sessionId = session.chatId;
          return { text: reply, ...(sessionId ? { sessionId } : {}), ...(attachments.length ? { attachments } : {}) };
        }
      }
      const permission = await this.permissionStatus(sessionUrl, session.chatId);
      throw new Error(permission ?? `QWEN_REPLY_TIMEOUT：千问办公 UI 超时未返回回复（已等待 ${Math.round(timeoutMs / 1000)} 秒）；桌面任务未被停止`);
    } catch (error) {
      if (error instanceof AgentOperationError) throw error;
      throw new AgentOperationError(code, stage, error);
    }
  }

  pendingInteractionSessionId(): string | undefined { return this.pendingInteraction?.snapshot.sessionId; }

  private questionExpression(session: TaskState): string {
    return `(() => {
      if (!${this.taskGuard(session)}) throw new Error('千问问题卡所属任务已变化');
      const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[inert]') && !node.closest('[hidden],[aria-hidden="true"]');
      const cards = [...document.querySelectorAll('[data-slot="session-question"]')].filter(visible);
      if (cards.length > 1) throw new Error('千问可见问题卡不唯一，不能确认原任务交互');
      if (!cards.length) return null;
      const card = cards[0];
      const buttons = [...card.querySelectorAll('button[data-slot="session-question-option"]')];
      const custom = card.querySelector('input[data-slot="session-question-custom"]');
      const node = buttons[0] ?? custom;
      const key = node && Object.keys(node).find(key => key.startsWith('__reactFiber'));
      let fiber = key ? node[key] : null, question, source;
      const chats = new Set(), subs = new Set();
      for (let depth = 0; fiber && depth < 256; depth++, fiber = fiber.return) {
        const props = fiber.memoizedProps ?? {};
        for (const name of ['chatId', 'parentChatId']) if (props[name]) chats.add(props[name]);
        if (props.subChatId) subs.add(props.subChatId);
        if (!source && props.item && typeof props.item === 'object') source = props.item;
        if (props.question && !question) {
          try { question = typeof props.question === 'string' ? JSON.parse(props.question) : props.question; }
          catch { throw new Error('千问原生问题结构无效'); }
        }
      }
      if (fiber || !source || !question || question.multiSelect === true || typeof source.requestId !== 'string' || !source.requestId
        || !Array.isArray(source.questions) || !source.questions.includes(question)) throw new Error('千问问题卡原生题型及来源尚未确认，未提交回答');
      if (chats.size !== 1 || !chats.has(${JSON.stringify(session.chatId)}) || subs.size !== 1 || !subs.has(${JSON.stringify(session.subChatId)})) throw new Error('千问问题卡会话身份已变化，未提交回答');
      const data = { header: card.closest('[data-slot="session-interaction-dock-panel"]')?.querySelector('[data-slot="session-interaction-dock-header"]')?.innerText?.trim() ?? '',
        title: card.querySelector('[data-slot="session-question-title"]')?.innerText?.trim() ?? '',
        options: buttons.map(button => ({ label: button.querySelector('[data-slot="session-question-option-label"]')?.innerText?.trim() ?? '',
          description: button.querySelector('[data-slot="session-question-option-description"]')?.innerText?.trim() ?? '' })),
        ...(custom ? { customPlaceholder: custom.getAttribute('placeholder') ?? '' } : {}) };
      if (question.question !== data.title || !Array.isArray(question.options) || question.options.length !== data.options.length
        || question.options.some((option, index) => option.label !== data.options[index].label || (option.description ?? '') !== data.options[index].description)
        || Boolean(custom) !== (question.allowCustomInput !== false)) throw new Error('千问可见问题内容与原生问题不一致，未提交回答');
      const registry = globalThis.__agentBridgeQwenQuestions ??= { sources: new WeakMap(), sequence: 0 };
      if (!registry.sources.has(source)) registry.sources.set(source, ++registry.sequence);
      return { card, data, buttons, custom, token: JSON.stringify([registry.sources.get(source), source.requestId]) };
    })()`;
  }

  private async readPendingInteraction(session: TaskState): Promise<AgentInteraction | undefined> {
    if (!session.chatId || !session.subChatId) return;
    const raw = await this.evaluate(`(() => {
      const value = ${this.questionExpression(session)};
      if (!value) return null;
      return JSON.stringify({ data: value.data, token: value.token });
    })()`) as string | null;
    if (!raw) return;
    const { data, token } = JSON.parse(raw) as { data: QwenQuestionData; token: string };
    const prompt = [data.header, data.title].filter(Boolean).join("\n");
    if (!prompt || prompt.length > 6000 || !Array.isArray(data.options) || data.options.length > 31
      || data.options.some(option => !option.label || [option.label, option.description].filter(Boolean).join("\n").length > 1000)
      || !data.options.length && data.customPlaceholder === undefined) throw new Error("千问原任务问题内容无效或超出限制，未提交回答");
    const revision = createHash("sha256").update(JSON.stringify([session.chatId, session.subChatId, token, data])).digest("hex");
    if (this.pendingInteraction?.snapshot.sessionId === session.chatId && this.pendingInteraction.snapshot.revision === revision) return this.pendingInteraction.responding ? undefined : this.pendingInteraction.snapshot;
    const options = data.options.map((option, index) => ({ optionId: `${revision}:${index}`, label: [option.label, option.description].filter(Boolean).join("\n") }));
    const inputOptionId = data.customPlaceholder === undefined ? undefined : `${revision}:input`;
    const snapshot: AgentInteraction = { interactionId: randomUUID(), revision, sessionId: session.chatId, prompt,
      options: [...options.map(({ optionId, label }) => ({ optionId, label })),
        ...(inputOptionId ? [{ optionId: inputOptionId, label: "让用户可以输入", input: true as const }] : [])] };
    this.pendingInteraction = { beforeIds: new Set(), token, snapshot, data, options };
    return snapshot;
  }

  async respondInteraction(response: AgentInteractionResponse, sessionId: string, onMessage?: AgentRequest["onMessage"], signal?: AbortSignal, timeoutMs = 240_000): Promise<AgentResponse> {
    const pending = this.pendingInteraction;
    if (!pending || pending.responding || !matchesInteractionResponse(pending.snapshot, response) || response.sessionId !== sessionId) throw new Error("千问待确认问题不存在、已处理或会话及版本不一致");
    signal?.throwIfAborted();
    const task = await this.readTaskState();
    if (task.chatId !== sessionId) throw new Error("千问桌面会话变化，未提交原问题回答");
    const latest = await this.readPendingInteraction(task);
    if (!latest || latest.interactionId !== pending.snapshot.interactionId || latest.revision !== pending.snapshot.revision) throw new Error("千问问题已变化或过期，未提交原问题回答");
    const option = pending.snapshot.options.find(item => item.optionId === response.optionId)!;
    const nativeOptionIndex = pending.options.findIndex(item => item.optionId === response.optionId);
    const custom = option.input === true;
    if (custom ? !response.input?.trim() : response.input !== undefined) throw new Error("千问问题回答与选项类型不一致，未提交");
    const guard = this.taskGuard(task);
    // 先消耗响应资格；点击结果未知时保留占用，禁止重试或让其他任务抢占。
    pending.responding = true;
    const submitted = await this.evaluate(`(() => {
      const value = ${this.questionExpression(task)};
      if (!value) return false;
      const { card, data } = value;
      if (value.token !== ${JSON.stringify(pending.token)}
        || JSON.stringify(data) !== ${JSON.stringify(JSON.stringify(pending.data))}) return false;
      if (value.custom?.value || value.buttons.some(button => button.getAttribute('aria-pressed') === 'true')) throw new Error('千问问题已有人工编辑内容，未覆盖原回答');
      if (${custom}) {
        const input = card.querySelector('input[data-slot="session-question-custom"]');
        if (!input || input.value !== '') return false;
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
        if (!setter) return false;
        input.focus(); setter.call(input, ${JSON.stringify(response.input)}); input.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        const button = value.buttons[${nativeOptionIndex}];
        if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
        // 已核实千问单选会自动提交；这里只触发一次原生选项，不再点击提交按钮。
        button.click(); return true;
      }
      return new Promise((resolve, reject) => requestAnimationFrame(() => { try {
        if (!card.isConnected || !${guard}) return resolve(false);
        const current = ${this.questionExpression(task)};
        if (!current || current.token !== value.token || JSON.stringify(current.data) !== JSON.stringify(data)) return resolve(false);
        if (${custom}) { const input = card.querySelector('input[data-slot="session-question-custom"]'); if (!input || input.value !== ${JSON.stringify(response.input)}) return resolve(false); }
        const submit = [...card.querySelectorAll('[data-slot="session-question-actions"] button')].find(button => button.innerText?.trim() === '提交');
        if (!submit || submit.disabled || submit.getAttribute('aria-disabled') === 'true') return resolve(false);
        submit.click(); resolve(true);
      } catch (error) { reject(error); } }));
    })()`) as boolean;
    if (submitted !== true) throw new Error("千问原问题选项或提交按钮已变化，未重复点击");
    const result = await this.waitForReply(task, pending.beforeIds, timeoutMs, signal, undefined, onMessage, "task-bound", pending.previous);
    if (!result.interaction) this.pendingInteraction = undefined;
    return result;
  }

  private async permissionStatus(sessionUrl: string, verifiedSessionId?: string | null): Promise<string | undefined> {
    try {
      if (await this.evaluate("typeof window !== 'undefined' && Boolean(window.electronTRPC)") !== true) return;
      const chatId = verifiedSessionId || new URL(sessionUrl).searchParams.get("chat");
      if (!chatId) return;
      const response = await this.trpc("agent.getAllStreamingStates", "query", {}) as { result?: { data?: { json?: unknown } } };
      const states = response.result?.data?.json;
      if (!Array.isArray(states)) return;
      for (const state of states) {
        if (typeof state?.chatId !== "string" || !chatId.endsWith(state.chatId) || !state.chatId || !Array.isArray(state.pendingInteractions)) continue;
        for (const interaction of state.pendingInteractions) {
          if (interaction?.kind !== "permission") continue;
          const input = interaction.toolInput;
          const details = [interaction.toolName, input?.operation, input?.path].filter(value => typeof value === "string").join(" · ");
          return `QWEN_PERMISSION_REQUIRED：千问办公正在等待权限确认（${details}）；请在千问桌面中确认或拒绝，当前任务未被停止`;
        }
      }
    } catch { /* 旧版客户端不支持该只读接口时，保留原始超时信息。 */ }
    return;
  }

  private async injectAttachments(items: readonly AgentAttachment[], taskGuard = "true"): Promise<string[]> {
    const files = items.map(item => {
      const original = attachmentFilename(item.filename);
      const dot = original.lastIndexOf(".");
      const suffix = `-mab-${randomUUID()}`;
      const filename = dot > 0 ? `${original.slice(0, dot)}${suffix}${original.slice(dot)}` : `${original}${suffix}`;
      return { filename, contentType: item.contentType, data: Buffer.from(item.data).toString("base64") };
    });
    const result = await this.evaluate(`(async () => {
      if (!${taskGuard}) throw new Error('千问附件上传前任务身份已变化');
      const editor = ${this.layoutVisibleEditorExpression};
      if (!editor) throw new Error('千问附件输入框未找到');
      const key = Object.keys(editor).find(key => key.startsWith('__reactFiber'));
      let props;
      for (let fiber = editor[key]; fiber; fiber = fiber.return) {
        if (typeof fiber.memoizedProps?.onAddAttachments === 'function') { props = fiber.memoizedProps; break; }
      }
      if (!props) throw new Error('千问当前页面不支持附件输入');
      const existing = [...(props.files ?? []), ...(props.images ?? []), ...(props.slashAddedFiles ?? [])];
      if (existing.length) throw new Error('千问输入框已有附件，未发送消息');
      const cleanupAdded = (ids, names = []) => {
        if (!${taskGuard}) return;
        const currentEditor = ${this.layoutVisibleEditorExpression};
        const currentKey = Object.keys(currentEditor ?? {}).find(key => key.startsWith('__reactFiber'));
        let current;
        for (let fiber = currentKey && currentEditor ? currentEditor[currentKey] : null; fiber; fiber = fiber.return) {
          if (typeof fiber.memoizedProps?.onAddAttachments === 'function') { current = fiber.memoizedProps; break; }
        }
        if (!current) return;
        for (const item of current.images ?? []) if (ids.includes(item.id) || names.includes(item.filename)) current.onRemoveImage?.(item.id);
        for (const item of current.files ?? []) if (ids.includes(item.id) || names.includes(item.filename)) current.onRemoveFile?.(item.id);
      };
      const files = ${JSON.stringify(files)}.map(item => {
        const binary = atob(item.data); const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        return new File([bytes], item.filename, { type: item.contentType });
      });
      let uploaded;
      try { uploaded = await props.onAddAttachments(files); }
      catch (error) {
        try { cleanupAdded([], files.map(file => file.name)); } catch { /* 保留原生上传错误。 */ }
        throw error;
      }
      if (!${taskGuard}) throw new Error('千问附件上传期间任务身份已变化');
      const added = [...(uploaded?.images ?? []), ...(uploaded?.files ?? [])];
      const ids = added.map(item => item.id).filter(id => typeof id === 'string');
      if (added.length !== files.length || ids.length !== files.length || added.some(item => item.isLoading)) {
        try { cleanupAdded(ids, files.map(file => file.name)); } catch { /* 保留附件确认错误。 */ }
        throw new Error('千问附件上传未确认，未发送消息');
      }
      return ids;
    })()`);
    if (!Array.isArray(result)) throw new Error("千问附件上传未确认，未发送消息");
    return result as string[];
  }

  private async cleanupAttachments(ids: readonly string[], taskGuard = "true"): Promise<void> {
    if (!ids.length) return;
    await this.evaluate(`(() => {
      if (!${taskGuard}) return;
      const editor = ${this.layoutVisibleEditorExpression}; if (!editor) return;
      const key = Object.keys(editor).find(key => key.startsWith('__reactFiber')); const ids = ${JSON.stringify(ids)};
      for (let fiber = editor[key]; fiber; fiber = fiber.return) {
        const props = fiber.memoizedProps; if (typeof props?.onAddAttachments !== 'function') continue;
        for (const item of props.images ?? []) if (ids.includes(item.id)) props.onRemoveImage?.(item.id);
        for (const item of props.files ?? []) if (ids.includes(item.id)) props.onRemoveFile?.(item.id);
        break;
      }
    })()`);
  }

  private async readArtifacts(beforeIds: ReadonlySet<string>, sessionUrl: string, taskGuard = "true"): Promise<AgentAttachment[]> {
    // 绘图预览与正文分属不同容器，只关联同一助手消息 ID 的产物。
    const containers = `[...new Set([part.closest?.('[data-assistant-message-id]') || part, ...[...document.querySelectorAll('[data-assistant-message-id]')].filter(message => message.getAttribute('data-assistant-message-id') === part.getAttribute('data-message-id'))])]`;
    const collectArtifacts = `(() => {
      if (location.href !== ${JSON.stringify(sessionUrl)} || !${taskGuard}) throw new Error('千问会话已切换，停止采集附件');
      const before = new Set(${JSON.stringify([...beforeIds])}); const files = [];
      for (const part of document.querySelectorAll(${JSON.stringify(this.layoutMessageSelector)})) {
        if (before.has(part.getAttribute('data-message-id'))) continue;
        for (const message of ${containers}) {
          for (const image of (message.querySelectorAll?.('img[src^="data:image/"]') ?? [])) files.push({ address: image.getAttribute('src'), filename: image.getAttribute('alt') || '' });
          for (const button of (message.querySelectorAll?.('button') ?? [])) {
            if (!button.innerText.includes('已展示最终文件')) continue;
            for (const detail of (button.parentElement?.parentElement?.querySelectorAll?.('pre[data-slot="tool-input-details"]') ?? [])) {
              files.push({ details: detail.textContent || '' });
            }
          }
        }
      }
      return JSON.stringify(files);
    })()`;
    // 工具区域由 React 异步展开，点击和读取必须分开执行。
    await this.evaluate(`(() => {
      if (location.href !== ${JSON.stringify(sessionUrl)} || !${taskGuard}) throw new Error('千问会话已切换，停止采集附件');
      const before = new Set(${JSON.stringify([...beforeIds])});
      for (const part of document.querySelectorAll(${JSON.stringify(this.layoutMessageSelector)})) {
        if (before.has(part.getAttribute('data-message-id'))) continue;
        for (const message of ${containers}) {
          for (const button of (message.querySelectorAll?.('button') ?? [])) {
            if (button.innerText.includes('已展示最终文件') && button.getAttribute('aria-expanded') !== 'true') button.click();
          }
        }
      }
      return true;
    })()`);
    let encoded = "[]";
    for (let attempt = 0; attempt < 12; attempt++) {
      encoded = String(await this.evaluateArtifactResult(collectArtifacts, sessionUrl, taskGuard) ?? "[]");
      if (encoded !== "[]") break;
      await wait(250);
    }
    const files = [...new Map((JSON.parse(encoded || "[]") as Array<{ address?: string; filename?: string; details?: string }>)
      .flatMap<{ address?: string; filename?: string }>((item) => item.details ? parseQwenFinalFileDetails(item.details) : [item])
      .map((item) => [item.address, item] as const).filter(([address]) => typeof address === "string")).values()];
    const dataImages = files.map((item) => ({ ...item, image: decodeQwenDataImage(item.address!) })).filter((item) => Boolean(item.image));
    const addresses = files.map((item) => normalizeQwenImageUrl(item.address!)).filter((value): value is string => Boolean(value)).slice(0, Math.max(0, MAX_ATTACHMENTS - dataImages.length));
    const attachments: AgentAttachment[] = dataImages.map((item) => ({ kind: "image", data: item.image!.data, filename: attachmentFilename(item.filename || `qwen-${randomUUID()}.jpg`), contentType: item.image!.contentType }));
    if (!addresses.length) { validateAttachments(attachments); return attachments; }
    const downloaded = await this.evaluateArtifactResult(`(async () => {
      if (location.href !== ${JSON.stringify(sessionUrl)} || !${taskGuard}) throw new Error('千问会话已切换，停止采集附件');
      const urls = ${JSON.stringify(addresses)}; const result = []; let total = 0;
      for (const url of urls) {
        const response = await fetch(url); if (!response.ok || !response.body) continue;
        const reader = response.body.getReader(); const chunks = []; let size = 0;
        try { for (;;) { const item = await reader.read(); if (item.done) break; size += item.value.byteLength; total += item.value.byteLength; if (size > ${MAX_ATTACHMENT_BYTES} || total > ${MAX_TOTAL_ATTACHMENT_BYTES}) throw new Error('千问附件过大'); chunks.push(item.value); } }
        finally { reader.releaseLock(); }
        const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        let binary = ''; for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
        result.push({ url, data: btoa(binary), contentType: response.headers.get('content-type')?.split(';')[0] || '' });
      }
      return result;
    })()`, sessionUrl, taskGuard) as Array<{ url: string; data: string; contentType: string }>;
    for (const item of downloaded) {
      const data = new Uint8Array(Buffer.from(item.data, "base64"));
      const contentType = detectImageContentType(data);
      const filename = attachmentFilename(decodeURIComponent(new URL(item.url).pathname.split("/").pop() || `qwen-${randomUUID()}.jpg`));
      const mime = contentType ?? (item.contentType.startsWith("image/") ? "application/octet-stream" : item.contentType || "application/octet-stream");
      attachments.push({ kind: contentType ? "image" : "file", data, filename, contentType: mime });
    }
    const unique = new Map<string, AgentAttachment>();
    for (const item of attachments) {
      const hash = createHash("sha256").update(item.data).digest("hex");
      unique.set(`${item.kind}:${hash}`, item);
    }
    attachments.splice(0, attachments.length, ...unique.values());
    validateAttachments(attachments);
    return attachments;
  }

  /** 将页面结果留在本轮临时缓存，避免图片或视频超过 CDP 单条响应上限。 */
  private async evaluateArtifactResult(expression: string, sessionUrl: string, taskGuard = "true"): Promise<unknown> {
    const cacheKey = `__mab_qwen_artifacts_${randomUUID()}`;
    const maxLength = Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES / 3) * 4 + 1_048_576;
    try {
      const length = await this.evaluate(`(async () => {
        if (location.href !== ${JSON.stringify(sessionUrl)} || !${taskGuard}) throw new Error('千问会话已切换，停止采集附件');
        const encoded = JSON.stringify(await (${expression}));
        if (typeof encoded !== 'string' || encoded.length > ${maxLength}) throw new Error('千问附件结果过大或无效');
        window[${JSON.stringify(cacheKey)}] = encoded;
        return encoded.length;
      })()`);
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > maxLength) throw new Error("千问附件编码长度无效");
      const parts: string[] = [];
      for (let offset = 0; offset < length; offset += 262_144) {
        const end = Math.min(offset + 262_144, length);
        const part = await this.evaluate(`(() => {
          if (location.href !== ${JSON.stringify(sessionUrl)} || !${taskGuard}) throw new Error('千问会话已切换，停止采集附件');
          return window[${JSON.stringify(cacheKey)}]?.slice(${offset}, ${end});
        })()`);
        if (typeof part !== "string" || part.length !== end - offset) throw new Error("千问附件分块读取不完整");
        parts.push(part);
      }
      return JSON.parse(parts.join(""));
    } finally {
      try { await this.evaluate(`delete window[${JSON.stringify(cacheKey)}]`); } catch { /* 断连时保留原始错误。 */ }
    }
  }

  private onMessage(raw: string): void {
    let message: { id?: number; method?: string };
    try { message = JSON.parse(raw) as typeof message; } catch { return; }
    if (message.method === "Runtime.executionContextsCleared") { this.close(); return; }
    if (message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.resolve(message);
  }

  private async ensureVisible(): Promise<void> {
    try { await this.evaluate(`(async () => {
      if (document.querySelector(${JSON.stringify(this.layoutStopSelector)})) throw new Error('千问桌面端正在生成回复');
    })()`);
      await this.restoreVisible();
    } catch (error) {
      let permission: string | undefined;
      try { permission = await this.permissionStatus(String(await this.evaluate("location.href"))); } catch { /* 断线时保留原始错误。 */ }
      if (permission) throw new Error(permission);
      throw error;
    }
  }

  private async restoreVisible(): Promise<void> {
    await this.evaluate(`(async () => {
      if (document.hidden && typeof window.desktopApi?.focusMainWindow === 'function') await window.desktopApi.focusMainWindow();
    })()`);
  }

  private recoverDraft(expected?: { text: string; url: string }, taskGuard = "true"): Promise<void> {
    return recoverCdpDraft(expression => this.evaluate(`(() => { if (!${taskGuard}) throw new Error('千问草稿恢复期间任务身份已变化'); return (${expression}); })()`.replaceAll(`document.querySelector(${JSON.stringify(this.layoutInputSelector)})`, this.layoutVisibleEditorExpression)), this.layoutInputSelector, this.layoutStopSelector, this.options.dataDir, expected);
  }

  private async cdp(method: string, params: Record<string, unknown> = {}, timeoutMs = this.options.timeoutMs): Promise<any> {
    if (this.transport) return this.transport.command(method, params, timeoutMs);
    const socket = this.socket;
    if (!socket) throw new Error("CDP 尚未连接");
    const id = ++this.sequence;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`CDP ${method} 超时`);
        // Runtime.evaluate 超时后旧 WebSocket 可能仍保持 OPEN，但已不能可靠地
        // 接收响应。丢弃它，令下一条请求走插件的正常重连流程，避免继续复用失效连接。
        if (this.socket === socket) {
          this.socket = undefined;
          socket.close();
          for (const pending of this.pending.values()) pending.reject(error);
          this.pending.clear();
        }
        reject(error);
      }, timeoutMs);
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
    if (response.error) throw new Error(`千问 CDP Runtime.evaluate 失败：${response.error.message ?? response.error.code}`);
    if (response.result?.exceptionDetails) {
      const details = response.result.exceptionDetails;
      throw new Error(`千问页面 JS 异常：${details.exception?.description ?? details.text ?? JSON.stringify(details)}`);
    }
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

  /** 仅开放已核实的会话历史只读查询，不允许从历史 provider 调用 mutation。 */
  async queryHistory(path: "chats.list" | "chats.listArchived" | "chats.listDeleted" | "chats.get" | "chats.listBySubChat", input: Record<string, unknown>): Promise<unknown> {
    const scope = await this.taskIdentityScope();
    const result = this.historyResult(await this.trpc(path, "query", { ...input, ...(scope ? { expectedScope: scope } : {}) }), path);
    await this.checkTaskIdentityScope(scope);
    return result;
  }

  private async taskIdentityScope(): Promise<LocalIdentityScope | undefined> {
    const modeQuery = this.historyIdentityMode ??= this.readHistoryIdentityMode();
    const mode = await modeQuery.catch(error => {
      if (this.historyIdentityMode === modeQuery) this.historyIdentityMode = undefined;
      throw error;
    });
    if (await this.readHistoryIdentityMode() !== mode) throw new Error("千问原生身份启动模式已变化，未读取任务内容");
    if (mode !== "isolated") return undefined;
    const scopeQuery = this.historyIdentityScope ??= this.readHistoryIdentityScope();
    return scopeQuery.catch(error => {
      // 首次读取失败不能永久缓存；成功绑定后仍由原 scope 拒绝身份切换。
      if (this.historyIdentityScope === scopeQuery) this.historyIdentityScope = undefined;
      throw error;
    });
  }

  private async checkTaskIdentityScope(scope: LocalIdentityScope | undefined): Promise<void> {
    if (await this.readHistoryIdentityMode() !== (scope ? "isolated" : "shared")) throw new Error("千问原生身份启动模式已变化，未返回任务内容");
    if (scope) {
      const checked = this.historyResult(await this.trpc("auth.checkLocalIdentityScope", "query", { scope }), "auth.checkLocalIdentityScope") as { valid?: unknown } | undefined;
      if (checked?.valid !== true) throw new Error("千问任务身份上下文已变化，未返回任务内容或发送消息");
    }
  }

  /**
   * 新版千问在 shared 模式下明确关闭本地身份隔离，插件不向原生接口附加 expectedScope。
   * 未明确暴露 shared 标记时按隔离模式处理，避免把身份状态误降级为共享模式。
   */
  private async readHistoryIdentityMode(): Promise<QwenIdentityMode> {
    const mode = await this.evaluate(`(() => {
      const startup = globalThis.__localIdentityStartup;
      return startup && startup.version === 2 && startup.mode === "shared" ? "shared" : "isolated";
    })()`);
    if (mode !== "shared" && mode !== "isolated") throw new Error("千问原生身份启动模式无效，未读取任务内容");
    return mode;
  }

  private async readHistoryIdentityScope(): Promise<LocalIdentityScope> {
    const status = this.historyResult(await this.trpc("auth.getLocalIdentityStatus", "query", {}), "auth.getLocalIdentityStatus") as { state?: unknown; scope?: Partial<LocalIdentityScope>; validUntil?: unknown } | undefined;
    const scope = status?.scope;
    if (status?.state !== "active" || typeof status.validUntil !== "number" || !Number.isFinite(status.validUntil) || status.validUntil <= Date.now()
      || !scope || typeof scope.identityKey !== "string" || !scope.identityKey || scope.identityKey.length > 4096
      || !Number.isSafeInteger(scope.identityVersion) || scope.identityVersion! < 0
      || typeof scope.activationId !== "string" || !scope.activationId || scope.activationId.length > 256) {
      throw new Error("千问本地身份不可用或已过期，请在千问桌面确认登录和身份后重载插件重试");
    }
    // 与原生渲染器一致，绑定当前身份；身份切换后由主进程拒绝，不改用新身份重试。
    return { identityKey: scope.identityKey, identityVersion: scope.identityVersion!, activationId: scope.activationId };
  }

  private historyResult(value: unknown, path: string): unknown {
    const envelope = value as { error?: { json?: { message?: unknown } }; result?: { type?: string; data?: { json?: unknown }; error?: { json?: { message?: unknown } } } } | undefined;
    const error = envelope?.error ?? envelope?.result?.error;
    if (error) {
      const reason = typeof error.json?.message === "string" ? error.json.message : "原生接口未提供具体原因";
      if (reason === "IDENTITY_SCOPE_STALE") throw new Error("千问本地身份上下文已变化，请在千问桌面确认当前身份并重载插件后重试（IDENTITY_SCOPE_STALE）");
      if (reason.startsWith("IDENTITY_")) throw new Error(`千问本地身份不可用，请在千问桌面确认登录和访问权限后重试（${reason}）`);
      throw new Error(`千问历史只读查询 ${path} 失败：${reason}`);
    }
    if (envelope?.result?.type === "data" && envelope.result.data && Object.hasOwn(envelope.result.data, "json")) return envelope.result.data.json;
    throw new Error(`千问历史只读查询 ${path} 未返回有效数据`);
  }

  private async waitFor(expression: string, message: string): Promise<void> {
    const deadline = Date.now() + this.options.timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this.restoreVisible();
        if (await this.evaluate(expression)) return;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("千问可见编辑器不唯一")) throw error;
      }
      await wait(200);
    }
    throw new Error(message);
  }

  private async waitForInputReady(): Promise<void> {
    const deadline = Date.now() + this.options.timeoutMs;
    while (Date.now() < deadline) {
      await this.restoreVisible();
      if (await this.evaluate(`(() => { try { return Boolean(${this.layoutVisibleEditorExpression}); } catch { return false; } })()`)) return;
      await wait(200);
    }
    throw new Error("千问办公等待输入框就绪超时（任务尚未提交）");
  }
}
