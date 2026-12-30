import type { DesktopCdpConnection, DesktopCdpOptions } from "../../desktop-cdp";
import { errorHasCode } from "../desktop-launch";
import { randomUUID, createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, isAbsolute, normalize, join } from "node:path";
import { AgentOperationError, type AgentRequest, type AgentResponse, type AgentAttachment } from "../../agent";
import { attachmentFilename, detectImageContentType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../../attachments";
import { formatInteraction, interactionChoice, type WorkbuddyClient } from "../workbuddy/cdp-client";
import type { WorkbuddyHistorySnapshot } from "../workbuddy/session-history";
import { buildControlProbeExpression, buildControlSelector } from "../../desktop-layouts/controls";
import type { LayoutIdentity, LayoutOperation, LayoutProbe, LayoutProfile } from "../../desktop-layouts/profile";

const editorSelector = '[data-testid="v4-composer-input"]';
const paneSelector = '[data-testid="v4-pane-shell-workspace-main"]';
const sessionSelector = '[data-testid="v4-session-pane-workspace-main"]';
const sendSelector = '[data-testid="v4-composer-send"]';
const busySelector = 'button[aria-label="停止生成"],button[aria-label="停止"],button[aria-label="Stop generating"],[data-testid="chat-loading"],[data-query-row-id][data-running="true"]';
const permissionSelector = 'button[data-permission-option-kind]';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Snapshot = {
  unavailable?: boolean;
  sessionId?: string; draftSession?: boolean; editor: boolean; draft: string; running: boolean; send: boolean; error: string; errorId?: string;
  attachments: Array<{ id: string | null; filename: string | null; status: string | null }>;
  completed: boolean;
  interaction?: Interaction;
  rows: Array<{ id: string; role: "user" | "assistant"; text: string; finished?: boolean }>;
};
type Interaction = { id: string; prompt: string; options: string[]; labels: string[] };
type Turn = { beforeIds: string[]; task: string; conversationId?: string; submittedUserId?: string; sessionId?: string; previousError?: { id?: string; text: string } };
type ReplyImage = { src: string; title?: string };
type ReplyArtifacts = { images: ReplyImage[]; files: string[] };

// shortcut: 依据 ZCode v4 的可测试 DOM 适配，桌面改版时需重新完成真机验收。
export const zcodeSnapshotScript = `(() => {
  const pane = document.querySelector(${JSON.stringify(paneSelector)});
  // 设置页面保留了不可交互的旧工作区，不能读取其模型提示或操作输入框。
  const unavailable = Boolean(pane?.closest('[inert],[aria-hidden="true"]'));
  const root = unavailable ? null : pane;
  const editor = root?.querySelector(${JSON.stringify(editorSelector)});
  const running = root?.closest('[data-testid="side-pane-full-view-host"]')?.getAttribute('data-running');
  const id = root?.querySelector(${JSON.stringify(sessionSelector)})?.getAttribute('data-session-id');
  const error = root?.querySelector('[role="alert"],[data-testid="chat-error"],[data-testid="chat-error-banner"],[data-testid="v4-session-quota-banner"]');
  const list = root?.querySelector(${JSON.stringify(permissionSelector)})?.closest('[role="listbox"]');
  const interaction = list ? {
    // React 以权限请求 ID 为 key 重建面板，节点标识可拒绝文案相同的新请求。
    id: list.__agentBridgePermissionId ??= crypto.randomUUID(),
    prompt: list.parentElement?.previousElementSibling?.innerText.trim() || 'ZCode 需要权限',
    options: [...list.querySelectorAll(${JSON.stringify(permissionSelector)})].map(node => node.innerText.replace(/^\\s*\\d+[.、]\\s*/, '').trim()),
    labels: [...list.querySelectorAll(${JSON.stringify(permissionSelector)})].map(node => node.getAttribute('aria-label') || ''),
  } : undefined;
  const rows = [...(root?.querySelectorAll('[data-row-id]') || [])].flatMap(row => {
    const user = row.querySelector('[data-v4-user-input-collapsible-content]');
    const assistant = row.classList.contains('group/assistant-row') && row.querySelector('[data-conversation-selectable="true"]');
    const content = user || assistant;
    const id = row.getAttribute('data-row-id');
    let text = content ? content.innerText.trim() : '';
    if (content && id) {
      for (let fiber = content[Object.keys(content).find(key => key.startsWith('__reactFiber'))]; fiber; fiber = fiber.return) {
        if (user && String(fiber.memoizedProps?.rowId) === id && typeof fiber.memoizedProps?.contentText === 'string') { text = fiber.memoizedProps.contentText.trim(); break; }
        const source = fiber.memoizedProps?.row;
        // 代码块可能只渲染语言标签，从同一助手行取 Markdown 原文，避免遗漏正文。
        if (assistant && String(source?.rowId) === id && source.kind === 'assistantText' && typeof source.text === 'string') { text = source.text.trim(); break; }
      }
    }
    return content && id ? [{ id, role: user ? 'user' : 'assistant', text,
      ...(assistant ? { finished: Boolean(root.querySelector('[data-testid="v4-feedback-like-' + id + '"]')) } : {}) }] : [];
  });
  return {
    unavailable, sessionId: id && id !== 'draft' ? id : undefined, draftSession: id === 'draft',
    editor: editor?.getAttribute('contenteditable') === 'true', draft: editor?.innerText.replace(/[\\uFEFF\\u200B]/g, '').trim() || '',
    attachments: [...(root?.querySelectorAll('[data-composer-attachment-kind]') || [])].map(node => ({
      id: node.getAttribute('data-testid'), filename: node.querySelector('[title]')?.getAttribute('title') || node.querySelector('img[alt]')?.getAttribute('alt') || null, status: node.getAttribute('data-upload-status'),
    })),
    running: running === 'true' || Boolean(root?.querySelector(${JSON.stringify(busySelector)})),
    send: Boolean(root?.querySelector(${JSON.stringify(sendSelector)})),
    error: error?.innerText.trim() || '', errorId: error ? (error.__agentBridgeErrorId ??= crypto.randomUUID()) : undefined, rows,
    completed: running === 'false', interaction,
  };
})()`;

export const zcodeReplyArtifactsScript = `(expected, rowId) => {
  const state = ${zcodeSnapshotScript};
  if (state.error || state.sessionId !== expected.sessionId || JSON.stringify(state.rows.filter(row => row.role === 'user')) !== JSON.stringify(expected.rows.filter(row => row.role === 'user'))) throw new Error('ZCode 任务或回复轮次已变化，未读取附件');
  // 完成标记出现后正文仍可能重绘，同一轮先等下一次稳定快照。
  if (state.running || state.interaction || !state.completed || JSON.stringify(state.rows) !== JSON.stringify(expected.rows)) return null;
  const root = document.querySelector(${JSON.stringify(paneSelector)});
  const row = [...(root?.querySelectorAll('[data-row-id]') || [])].find(item => item.getAttribute('data-row-id') === rowId);
  const content = row?.querySelector('[data-conversation-selectable="true"]');
  const nodes = content?.querySelectorAll('img[data-markdown-image][data-streamdown="image"]') || [];
  if (nodes.length > ${MAX_ATTACHMENTS}) throw new Error('ZCode 回复图片数量超过 8 个');
  let total = 0;
  const images = [...nodes].map(image => {
    const src = image.getAttribute('src') || '';
    const size = (src.length - src.indexOf(',') - 1) / 4 * 3 - (src.endsWith('==') ? 2 : src.endsWith('=') ? 1 : 0);
    if (size > ${MAX_ATTACHMENT_BYTES}) throw new Error('ZCode 单张图片超过 32 MiB');
    total += size;
    if (total > ${MAX_TOTAL_ATTACHMENT_BYTES}) throw new Error('ZCode 图片总大小超过 64 MiB');
    return { src, title: image.closest('[data-image-thumbnail-trigger]')?.getAttribute('title') || undefined };
  });
  const files = new Set();
  for (const node of content?.querySelectorAll('button[title]') || []) {
    const key = Object.keys(node).find(key => key.startsWith('__reactFiber'));
    // 只读取正式 Markdown 文件按钮的已解析路径，不扫描回复或工具输出中的任意路径。
    for (let fiber = node[key]; fiber; fiber = fiber.return) {
      const link = fiber.memoizedProps?.fileLink;
      if (!link) continue;
      if (link.workspaceRemoteSessionId) throw new Error('ZCode 远程工作区文件无法在本机读取');
      if (typeof link.path !== 'string' || link.path !== node.getAttribute('title')) throw new Error('ZCode 文件链接路径已变化');
      files.add(link.path);
      if (files.size > ${MAX_ATTACHMENTS}) throw new Error('单条消息最多包含 8 个附件');
      break;
    }
  }
  return { images, files: [...files] };
}`;

type Pending = { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout };
export interface ZcodeCdpOptions { port?: number; timeoutMs?: number; fetchImpl?: typeof fetch; attachmentDirectory?: string; createCdp?: (options: DesktopCdpOptions) => DesktopCdpConnection; windowsExecutable?: DesktopCdpOptions["windowsExecutable"] }

export class ZcodeCdpClient implements WorkbuddyClient {
  private layoutReadyUntil = 0;
  private layoutProfile?: LayoutProfile;
  setLayoutProfile(profile?: LayoutProfile): void {
    if (profile && profile.identity.pluginId !== "zcode") throw new Error("不能将其他插件布局应用到 ZCode");
    this.layoutProfile = profile ? structuredClone(profile) : undefined;
  }
  private layoutSelector(name: string, fallback: string): string { return this.layoutProfile?.controls[name] ? buildControlSelector(this.layoutProfile.controls[name]) : fallback; }
  private snapshotExpression(profile = this.layoutProfile): string {
    let expression = zcodeSnapshotScript;
    for (const [name, fallback] of [["input", editorSelector], ["send", sendSelector], ["session", sessionSelector], ["zcode-workspace", paneSelector]]) {
      if (profile?.controls[name]) expression = expression.replaceAll(JSON.stringify(fallback), JSON.stringify(buildControlSelector(profile.controls[name])));
    }
    return expression;
  }
  private replyArtifactsExpression(): string {
    return zcodeReplyArtifactsScript.replace(zcodeSnapshotScript, this.snapshotExpression())
      .replaceAll(JSON.stringify(paneSelector), JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector)));
  }
  async desktopIdentity(): Promise<LayoutIdentity | undefined> {
    if (!this.connected()) return;
    const ua = await this.evaluate("navigator.userAgent");
    const version = typeof ua === "string" ? /ZCode\/([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)/.exec(ua)?.[1] : undefined;
    if (!version) return;
    return { pluginId: "zcode", desktopVersion: version, platform: /Windows NT/.test(String(ua)) ? "win32" : /Mac OS X/.test(String(ua)) ? "darwin" : "linux", channel: "stable", language: "zh-CN" };
  }
  async captureLayout(signal?: AbortSignal): Promise<LayoutProfile["controls"] | undefined> {
    const identity = await this.desktopIdentity(); if (!identity) return;
    const controls: LayoutProfile["controls"] = { "zcode-workspace": { attributes: { "data-testid": "v4-pane-shell-workspace-main" } }, session: { attributes: { "data-testid": "v4-session-pane-workspace-main" } }, input: { attributes: { "data-testid": "v4-composer-input" } }, send: { attributes: { "data-testid": "v4-composer-send" } } };
    const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: "local.agentid.cn", identity, revision: 1, min_plugin_version: "0.0.0", controls };
    return (await this.probeLayout(profile, "chat", signal)).ok ? controls : undefined;
  }
  async probeLayout(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe> {
    // 新连接仅在候选布局内等待冷启动挂载，连接本身不依赖聊天界面。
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
    signal?.throwIfAborted(); const controls: LayoutProbe["controls"] = {};
    if (profile.identity.pluginId !== "zcode" || !this.connected() || !["chat", "attachment", "interaction"].includes(operation)) return { ok: false, reason: "ZCode 布局身份、连接或操作不符", controls };
    for (const name of ["zcode-workspace", "session", "input", "send"]) {
      if (!profile.controls[name]) return { ok: false, reason: `ZCode 布局缺少控件：${name}`, controls };
      controls[name] = await this.evaluate(buildControlProbeExpression(profile.controls[name])) as LayoutProbe["controls"][string];
      signal?.throwIfAborted();
    }
    const snapshot = await this.evaluate(this.snapshotExpression(profile)) as Snapshot;
    const sessionConfirmed = Boolean(snapshot.sessionId) || snapshot.draftSession === true && snapshot.rows.length === 0;
    // 空白输入会禁用发送按钮；只读采集允许该状态，提交前仍检查按钮已启用。
    const ok = !snapshot.unavailable && sessionConfirmed && snapshot.editor && !snapshot.draft && !snapshot.attachments.length && !snapshot.running && !snapshot.interaction && !snapshot.error && Object.entries(controls).every(([name, item]) => item.matches === 1 && item.visible && (name === "send" || !item.blocked));
    return { ok, reason: ok ? "ZCode 工作区、会话及空闲状态通过只读检查" : "ZCode 设置页、账号、草稿、附件、任务或控件检查未通过", controls };
  }
  readonly attachmentInput = true;
  private socket?: WebSocket;
  private readonly transport?: DesktopCdpConnection;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private port: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly attachmentDirectory: string;
  private pendingInteraction?: { interaction: Interaction; turn: Turn };

  constructor(options: ZcodeCdpOptions = {}) {
    this.port = options.port ?? 9231;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.attachmentDirectory = options.attachmentDirectory ?? tmpdir();
    this.transport = options.createCdp?.({
      label: "ZCode", port: this.port, fetchImpl: this.fetchImpl, windowsExecutable: options.windowsExecutable,
      select: targets => targets.find(target => target.type === "page" && /zcode/i.test(`${target.title} ${target.url}`)),
      onTarget: () => { this.layoutReadyUntil = Date.now() + Math.min(this.timeoutMs, 30_000); },
      onDisconnect: () => { this.layoutReadyUntil = 0; },
    });
  }
  setPort(port: number): void { this.transport?.setPort(port); this.port = port; }
  connected(): boolean { return this.transport?.connected() ?? this.socket?.readyState === WebSocket.OPEN; }
  pendingInteractionSessionId(): string | undefined { return this.pendingInteraction?.turn.sessionId; }

  async healthCheck(): Promise<void> {
    if (await this.evaluate("document.readyState !== 'loading'") !== true) throw new Error("ZCode 页面尚未就绪");
  }

  async connect(signal?: AbortSignal, sameTarget?: true): Promise<void> {
    signal?.throwIfAborted();
    if (this.transport) return this.transport.connect({ timeoutMs: this.timeoutMs, signal, sameTarget, attempts: 2,
      retry: error => errorHasCode(error, "ECONNRESET"),
    });
    if (this.connected()) return;
    this.close();
    const url = `http://127.0.0.1:${this.port}/json`;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const discoverySignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.fetchImpl(url, { signal: discoverySignal }).catch(error => {
      // 重载桌面后连接池可能残留旧连接，仅重试只读发现请求。
      if ((error as { cause?: { code?: string } }).cause?.code !== "ECONNRESET") throw error;
      return this.fetchImpl(url, { signal: discoverySignal });
    });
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
      this.layoutReadyUntil = Date.now() + Math.min(this.timeoutMs, 30_000);
    } catch (error) { this.close(); throw error; }
  }

  close(): void {
    this.layoutReadyUntil = 0;
    if (this.transport) { this.transport.disconnect(); return; }
    const socket = this.socket;
    this.socket = undefined;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("ZCode CDP 已关闭")); }
    this.pending.clear();
    socket?.close();
  }

  async conversationId(): Promise<string | undefined> { return (await this.snapshot()).sessionId; }

  async listConversations(): Promise<Array<{ id: string; title: string }>> {
    return await this.evaluate(`(() => {
      const seen = new Set();
      return [...document.querySelectorAll('[data-testid^="task-item-"]')].flatMap(element => {
        const id = element.getAttribute('data-testid')?.slice('task-item-'.length);
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (!id || id === 'draft' || seen.has(id) || !rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden') return [];
        seen.add(id);
        return [{ id, title: element.innerText.trim() || id }];
      });
    })()`) as Array<{ id: string; title: string }>;
  }

  async historyAvailability(): Promise<{ conversationId?: string; waiting: boolean; generating: boolean; draft: boolean }> {
    const state = await this.snapshot();
    return { ...(state.sessionId ? { conversationId: state.sessionId } : {}), waiting: Boolean(state.interaction), generating: state.running, draft: !state.editor || Boolean(state.draft || state.attachments.length) };
  }

  async readHistorySnapshot(): Promise<WorkbuddyHistorySnapshot> {
    const state = await this.snapshot();
    return {
      ...(state.sessionId ? { conversationId: state.sessionId } : {}),
      messages: state.rows.filter(row => row.role === "user" || row.finished).map(row => ({ id: row.id, role: row.role, text: row.text, complete: true })),
      missingReasons: ["仅包含 ZCode 当前已加载且已完成的用户和助理文字，无法证明完整历史。"],
      ...(!state.editor || state.running || state.interaction ? { unavailableReason: "ZCode 页面未就绪、正在生成或等待权限确认，暂不读取正文" } : {}),
    };
  }

  async blankTaskToken(): Promise<string | undefined> {
    return await this.evaluate(`(() => {
      const state = ${this.snapshotExpression()};
      if (!state.editor || state.sessionId || state.rows.length || state.draft || state.attachments.length || state.running || state.interaction) { globalThis.__agentBridgeZcodeBlankTask?.clear(); return undefined; }
      const editor = document.querySelector(${JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector))})?.querySelector(${JSON.stringify(this.layoutSelector("input", editorSelector))});
      const previous = globalThis.__agentBridgeZcodeBlankTask;
      if (previous?.editor === editor) return previous.token;
      previous?.clear();
      const events = ['pointerdown', 'keydown', 'click'];
      const reservation = { token: crypto.randomUUID(), editor, clear: () => {
        if (globalThis.__agentBridgeZcodeBlankTask === reservation) delete globalThis.__agentBridgeZcodeBlankTask;
        for (const event of events) document.removeEventListener(event, reservation.clear, true);
      } };
      globalThis.__agentBridgeZcodeBlankTask = reservation;
      for (const event of events) document.addEventListener(event, reservation.clear, true);
      return reservation.token;
    })()`) as string | undefined;
  }

  async createTask(): Promise<void> {
    await this.waitFor(async () => (await this.snapshot()).editor, "ZCode 输入框未就绪，请等待任务加载或先登录");
    if (!await this.clickIdle('[data-testid="task-new-button"]')) throw new Error("ZCode 新建任务入口未找到");
    await this.waitFor(async () => { const state = await this.snapshot(); return state.editor && !state.sessionId && !state.rows.length && !state.draft && !state.running; }, "ZCode 新任务状态校验失败");
    this.pendingInteraction = undefined;
  }

  async activateConversation(conversationId: string): Promise<void> {
    if (!conversationId.trim()) throw new Error("ZCode 会话标识不能为空");
    if ((await this.snapshot()).sessionId === conversationId) return;
    await this.waitFor(async () => (await this.snapshot()).editor, "ZCode 输入框未就绪，请等待任务加载或先登录");
    const selector = `[data-testid=${JSON.stringify(`task-item-${conversationId}`)}]`;
    await this.waitFor(async () => {
      if (await this.clickIdle(selector)) return true;
      if (!await this.clickIdle('[data-testid="conversation-section"] [data-task-list-show-more="true"]')) throw new Error("ZCode 未找到原任务，请先在桌面任务列表中加载该任务");
      return false;
    }, "ZCode 原任务列表展开超时");
    await this.waitFor(async () => (await this.snapshot()).sessionId === conversationId, "ZCode 原任务切换未完成");
  }

  async direct(text: string, timeoutMs?: number, expert?: string, newTask?: boolean): Promise<string> {
    return (await this.complete({ task: text, timeoutMs }, expert, newTask)).text;
  }

  async complete(request: AgentRequest, expert?: string, newTask = false, expectedConversationId?: string | null, expectedBlankTaskToken?: string, preserveDraft = false): Promise<AgentResponse> {
    let stage = "准备 ZCode 桌面任务";
    try {
      if (typeof request.task !== "string" || !request.task.trim()) throw new Error("ZCode 消息不能为空");
      validateAttachments(request.attachments);
      if (expert) throw new Error("ZCode 当前不支持 WorkBuddy 专家选择");
      request.signal?.throwIfAborted();
      if (this.pendingInteraction) {
        stage = "确认 ZCode 权限选择";
        if (request.attachments?.length) throw new Error("ZCode 正在等待权限选择，请先处理原任务，再发送新附件");
        if (this.pendingInteraction.turn.sessionId !== request.sessionId) throw new Error("ZCode 正在等待另一个会话的选择");
        return await this.continueInteraction(request, expectedConversationId);
      }
      let before = await this.snapshot();
      if (before.unavailable) throw new Error("ZCode 当前处于设置或隐藏工作区，请先返回工作区再发送消息");
      if (!before.editor) await this.waitFor(async () => { before = await this.snapshot(); return before.editor; }, "ZCode 输入框未就绪，请等待任务加载或先登录", request.signal);
      if (newTask) { await this.createTask(); before = await this.snapshot(); }
      this.assertIdle(before);
      if (expectedConversationId !== undefined && (before.sessionId ?? null) !== expectedConversationId) throw new Error("ZCode 桌面任务已切换，与逻辑会话预期任务不符，未输入消息");
      if (expectedBlankTaskToken && await this.blankTaskToken() !== expectedBlankTaskToken) throw new Error("ZCode 空白任务绑定已失效，未输入消息");
      const beforeIds = before.rows.map(row => row.id);
      stage = "准备 ZCode 附件";
      const attachments = request.attachments?.length ? await this.injectAttachments(request.attachments, before, request.signal) : [];
      stage = "填写 ZCode 输入框";
      if (preserveDraft) {
        const inserted = await this.evaluate(`(() => {
          const root = document.querySelector(${JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector))});
          const editor = root?.querySelector(${JSON.stringify(this.layoutSelector("input", editorSelector))});
          const id = root?.querySelector(${JSON.stringify(this.layoutSelector("session", sessionSelector))})?.getAttribute('data-session-id');
          const text = editor?.innerText.replace(/[\\uFEFF\\u200B]/g, '').trim() || '';
          if (!root || root.closest('[inert],[aria-hidden="true"]') || !editor || text || (id && id !== 'draft' ? id : undefined) !== ${JSON.stringify(before.sessionId)} || ${JSON.stringify(expectedBlankTaskToken ?? "")} && (globalThis.__agentBridgeZcodeBlankTask?.token !== ${JSON.stringify(expectedBlankTaskToken)} || globalThis.__agentBridgeZcodeBlankTask?.editor !== editor)) return false;
          editor.focus();
          const selection = window.getSelection(); const range = document.createRange(); range.selectNodeContents(editor); range.collapse(false);
          selection?.removeAllRanges(); selection?.addRange(range);
          const beforeText = editor.innerText.replace(/[\\uFEFF\\u200B]/g, '').trim();
          const currentId = root.querySelector(${JSON.stringify(this.layoutSelector("session", sessionSelector))})?.getAttribute('data-session-id');
          if (beforeText || document.querySelector(${JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector))}) !== root || root.querySelector(${JSON.stringify(this.layoutSelector("input", editorSelector))}) !== editor || (currentId && currentId !== 'draft' ? currentId : undefined) !== ${JSON.stringify(before.sessionId)} || ${JSON.stringify(expectedBlankTaskToken ?? "")} && globalThis.__agentBridgeZcodeBlankTask?.token !== ${JSON.stringify(expectedBlankTaskToken)}) return false;
          return document.execCommand('insertText', false, ${JSON.stringify(request.task)});
        })()`);
        if (!inserted) throw new Error("ZCode 输入框未就绪、任务变化或出现用户草稿，未输入消息");
      } else {
        await this.evaluate(`(() => { if (${JSON.stringify(expectedBlankTaskToken ?? "")} && globalThis.__agentBridgeZcodeBlankTask?.token !== ${JSON.stringify(expectedBlankTaskToken)}) throw Error('ZCode 空白任务绑定失效，未输入消息'); const root = document.querySelector(${JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector))}); if (!root || root.closest('[inert],[aria-hidden="true"]')) throw Error('ZCode 工作区已隐藏，未输入消息'); root.querySelector(${JSON.stringify(this.layoutSelector("input", editorSelector))}).focus(); })()`);
        await this.cdp("Input.insertText", { text: request.task });
      }
      const filled = await this.snapshot();
      if (filled.draft !== request.task.trim() || filled.sessionId !== before.sessionId || JSON.stringify(filled.attachments) !== JSON.stringify(attachments)) throw new Error("ZCode 输入内容、附件或任务校验失败，未发送消息");
      request.signal?.throwIfAborted();
      stage = "向 ZCode 提交任务（尚未确认发送，请勿重复提交）";
      await this.waitFor(async () => Boolean(await this.evaluate(`(() => { const root = document.querySelector(${JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector))}); const button = root?.querySelector(${JSON.stringify(this.layoutSelector("send", sendSelector))}); return button && !button.disabled; })()`)), "ZCode 发送按钮未就绪", request.signal);
      request.signal?.throwIfAborted();
      const sent = await this.evaluate(`(async () => {
        const state = ${this.snapshotExpression()};
        if (!state.editor) return false;
        if (JSON.stringify(state.attachments) !== ${JSON.stringify(JSON.stringify(attachments))}) return false;
        const root = document.querySelector(${JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector))});
        const editor = root?.querySelector(${JSON.stringify(this.layoutSelector("input", editorSelector))});
        const button = root?.querySelector(${JSON.stringify(this.layoutSelector("send", sendSelector))});
        const id = root?.querySelector(${JSON.stringify(this.layoutSelector("session", sessionSelector))})?.getAttribute('data-session-id');
        if (${JSON.stringify(expectedBlankTaskToken ?? "")} && (globalThis.__agentBridgeZcodeBlankTask?.token !== ${JSON.stringify(expectedBlankTaskToken)} || globalThis.__agentBridgeZcodeBlankTask?.editor !== editor)) return false;
        if (!button || button.disabled || root.closest('[data-testid="side-pane-full-view-host"]')?.getAttribute('data-running') === 'true' || root.querySelector(${JSON.stringify(busySelector)}) || root.querySelector(${JSON.stringify(permissionSelector)}) || editor?.innerText.trim() !== ${JSON.stringify(request.task.trim())} || (id && id !== 'draft' ? id : undefined) !== ${JSON.stringify(before.sessionId)}) return false;
        if (${JSON.stringify(before.sessionId)}) { button.click(); return { conversationId: ${JSON.stringify(before.sessionId)} }; }
        // 在提交闭包内保留原节点和导航守卫，允许 React 异步提交首轮身份。
        const existingIds = new Set([...document.querySelectorAll('[data-testid^="task-item-"]')].map(node => node.getAttribute('data-testid')?.slice('task-item-'.length)));
        const href = location.href;
        return await new Promise(resolve => {
          let timer; let timeout; let candidate; let submitting = true; let settled = false;
          const finish = value => {
            if (settled) return; settled = true;
            clearInterval(timer); clearTimeout(timeout); observer.disconnect();
            for (const event of ['pointerdown', 'keydown', 'click']) document.removeEventListener(event, changed, true);
            for (const event of ['popstate', 'hashchange', 'pagehide']) window.removeEventListener(event, changed, true);
            resolve(value);
          };
          const changed = () => { if (!submitting) finish(null); };
          const check = () => {
            if (settled) return;
            if (location.href !== href || root !== document.querySelector(${JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector))}) || editor !== root.querySelector(${JSON.stringify(this.layoutSelector("input", editorSelector))})) { finish(null); return; }
            const state = ${this.snapshotExpression()};
            if (candidate && state.sessionId !== candidate || state.sessionId && existingIds.has(state.sessionId)) { finish(null); return; }
            if (state.sessionId) candidate = state.sessionId;
            const users = state.rows.filter(row => row.role === 'user' && !${JSON.stringify(beforeIds)}.includes(row.id));
            if (users.length > 1 || users.some(row => row.text !== ${JSON.stringify(request.task.trim())})) { finish(null); return; }
            if (candidate && users.length === 1) finish({ conversationId: candidate, userId: users[0].id });
          };
          const observer = new MutationObserver(check);
          observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
          for (const event of ['pointerdown', 'keydown', 'click']) document.addEventListener(event, changed, true);
          for (const event of ['popstate', 'hashchange', 'pagehide']) window.addEventListener(event, changed, true);
          timer = setInterval(check, 25);
          timeout = setTimeout(() => finish(null), ${Math.max(1, Math.min(this.timeoutMs * 0.8, request.timeoutMs ?? this.timeoutMs))});
          button.click(); submitting = false; check();
        });
      })()`).catch(error => {
        if (!(error instanceof Error) || error.name !== "DesktopCdpTransportError") throw error;
        if (!before.sessionId) throw new AgentOperationError("DESKTOP_CDP_RESULT_UNKNOWN", stage, new Error("ZCode 首轮提交结果未知，未重复提交，请查询原请求", { cause: error }));
        return { conversationId: before.sessionId };
      }) as false | null | { conversationId: string; userId?: string };
      if (sent === false) throw new Error("ZCode 页面或输入发生变化，未发送消息");
      if (!sent) throw new Error("ZCode 提交后任务身份无法证明、页面已切换或确认超时，未交付回复；桌面任务未停止，请勿重复提交");
      stage = "等待 ZCode 回复（任务已提交，桌面未被停止，请勿重复提交）";
      return await this.waitForReply(request, { beforeIds, task: request.task.trim(), conversationId: sent.conversationId, submittedUserId: sent.userId, sessionId: request.sessionId,
        previousError: before.error ? { id: before.errorId, text: before.error } : undefined });
    } catch (error) { throw new AgentOperationError("ZCODE_TASK_FAILED", stage, error); }
  }

  private async continueInteraction(request: AgentRequest, expectedConversationId?: string | null): Promise<AgentResponse> {
    const { interaction, turn } = this.pendingInteraction!;
    const state = await this.snapshot();
    if (state.sessionId !== turn.conversationId || expectedConversationId !== undefined && (state.sessionId ?? null) !== expectedConversationId) throw new Error("ZCode 桌面任务已切换，未确认权限");
    if (!state.interaction) {
      this.pendingInteraction = undefined;
      return this.waitForReply(request, turn);
    }
    if (JSON.stringify(state.interaction) !== JSON.stringify(interaction)) throw new Error("ZCode 权限面板已变化，请在桌面核对，未确认权限");
    const index = interactionChoice(request.task, interaction.options) ?? interactionChoice(request.task, interaction.labels);
    if (index === undefined) return { text: formatInteraction(interaction), sessionId: turn.conversationId };
    // 聚焦只改变选中项；下一次 CDP 调用等 React 更新后才确认，避免误触默认选项。
    const action = (click: boolean) => `(() => {
      const state = ${this.snapshotExpression()};
      if (state.error || state.draft || state.sessionId !== ${JSON.stringify(turn.conversationId)} || JSON.stringify(state.interaction) !== ${JSON.stringify(JSON.stringify(interaction))}) throw new Error('ZCode 任务、草稿或权限面板已变化，未确认权限');
      const user = state.rows.findIndex(row => row.role === 'user' && (${JSON.stringify(turn.submittedUserId)} ? row.id === ${JSON.stringify(turn.submittedUserId)} : !${JSON.stringify(turn.beforeIds)}.includes(row.id)) && row.text === ${JSON.stringify(turn.task)});
      if (user < 0 || state.rows.slice(user + 1).some(row => row.role === 'user')) throw new Error('ZCode 出现人工追加的用户消息，未确认权限');
      const option = document.querySelector(${JSON.stringify(this.layoutSelector("zcode-workspace", paneSelector))}).querySelectorAll(${JSON.stringify(permissionSelector)})[${index}];
      if (!option || option.disabled || option.getAttribute('aria-disabled') === 'true') throw new Error('ZCode 权限选项不可用');
      ${click ? "if (option.getAttribute('aria-selected') !== 'true') throw new Error('ZCode 权限选项尚未选中'); option.click();" : "option.focus();"}
      return true;
    })()`;
    request.signal?.throwIfAborted();
    await this.evaluate(action(false));
    request.signal?.throwIfAborted();
    await this.evaluate(action(true));
    this.pendingInteraction = undefined;
    return this.waitForReply(request, turn, interaction.id);
  }

  private async waitForReply(request: AgentRequest, turn: Turn, confirmedId?: string): Promise<AgentResponse> {
    const beforeIds = new Set(turn.beforeIds);
    const timeoutMs = request.timeoutMs ?? 3_600_000;
    let deadline = Date.now() + timeoutMs;
    let previous = "";
    let progressText = "";
    let previousSince = 0;
    while (Date.now() < deadline) {
      request.signal?.throwIfAborted();
      await sleep(200);
      const current = await this.snapshot();
      request.signal?.throwIfAborted();
      if (!turn.conversationId || current.sessionId !== turn.conversationId) throw new Error("ZCode 桌面任务已切换或本轮提交身份无法证明，未返回其他任务的消息");
      if (turn.previousError && current.errorId === turn.previousError.id && current.error === turn.previousError.text) continue;
      turn.previousError = undefined;
      if (current.error) throw new Error(current.error);
      const userIndex = current.rows.findIndex(row => row.role === "user" && (turn.submittedUserId ? row.id === turn.submittedUserId : !beforeIds.has(row.id)) && row.text === turn.task);
      const following = userIndex < 0 ? [] : current.rows.slice(userIndex + 1);
      if (following.some(row => row.role === "user")) throw new Error("ZCode 桌面追加了新的用户消息，未混入其他轮次回复");
      const reply = following.filter(row => row.role === "assistant" && !beforeIds.has(row.id)).at(-1);
      if (reply?.text && reply.text !== progressText) {
        progressText = reply.text;
        deadline = Date.now() + timeoutMs;
      }
      if (current.interaction) {
        if (current.interaction.id !== confirmedId && userIndex >= 0 && turn.conversationId) {
          this.pendingInteraction = { interaction: current.interaction, turn };
          return { text: formatInteraction(current.interaction), sessionId: turn.conversationId };
        }
        continue;
      }
      const completed = current.completed && reply?.finished;
      if (!current.running && current.send && completed && reply) {
        const artifacts = await this.evaluate(`(${this.replyArtifactsExpression()})(${JSON.stringify(current)}, ${JSON.stringify(reply.id)})`) as ReplyArtifacts | null;
        request.signal?.throwIfAborted();
        if (!artifacts) { previous = ""; previousSince = 0; continue; }
        if (reply.text || artifacts.images.length || artifacts.files.length) {
          const signature = JSON.stringify({ text: reply.text, artifacts });
          if (signature !== previous) deadline = Date.now() + timeoutMs;
          if (signature === previous) {
            if (Date.now() - previousSince < 1_000) continue;
            const attachments = await this.replyFileAttachments(artifacts.files, this.replyAttachments(artifacts.images));
            const verified = await this.evaluate(`(${this.replyArtifactsExpression()})(${JSON.stringify(current)}, ${JSON.stringify(reply.id)})`);
            if (!verified) { previous = ""; previousSince = 0; continue; }
            if (JSON.stringify(verified) !== JSON.stringify(artifacts)) throw new Error("ZCode 回复附件已变化，未回传其他文件");
            request.signal?.throwIfAborted();
            return { text: reply.text || "附件已生成。", sessionId: turn.conversationId, ...(attachments.length ? { attachments } : {}) };
          }
          previous = signature;
          previousSince = Date.now();
          continue;
        }
      }
      previous = "";
      previousSince = 0;
    }
    throw new Error("ZCode 回复超时，未确认本轮任务完成；桌面任务未被停止，请勿重复提交");
  }

  private assertIdle(state: Snapshot): void {
    // 旧轮次的错误横幅不阻止用户重试，本轮错误在提交后回传。
    if (!state.editor) throw new Error("ZCode 输入框未就绪，请先登录并打开主任务页面");
    if (state.draft) throw new Error("ZCode 有未发送的用户草稿，请先在桌面处理");
    if (state.attachments.length) throw new Error("ZCode 有未发送的附件草稿，请先在桌面处理");
    if (state.interaction) throw new Error("ZCode 正在等待权限确认，请先处理原任务的选择");
    if (state.running) throw new Error("ZCode 正在生成回复，请等待当前任务结束");
  }
  private async injectAttachments(items: readonly AgentAttachment[], before: Snapshot, signal?: AbortSignal): Promise<Snapshot["attachments"]> {
    await mkdir(this.attachmentDirectory, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(this.attachmentDirectory, "agent-bridge-zcode-"));
    let handedOff = false;
    try {
      const files: string[] = [];
      for (const [index, item] of items.entries()) {
        signal?.throwIfAborted();
        const folder = join(directory, String(index));
        await mkdir(folder, { mode: 0o700 });
        const path = join(folder, attachmentFilename(item.filename));
        await writeFile(path, item.data, { mode: 0o600, flag: "wx" });
        files.push(path);
      }
      const { root } = await this.cdp("DOM.getDocument");
      const { nodeId } = await this.cdp("DOM.querySelector", { nodeId: root.nodeId, selector: `${this.layoutSelector("zcode-workspace", paneSelector)} [data-testid="v4-composer"] input[type="file"]` });
      if (!nodeId) throw new Error("ZCode 原生附件控件未找到");
      const current = await this.snapshot();
      this.assertIdle(current);
      if (current.sessionId !== before.sessionId) throw new Error("ZCode 附件上传前任务已变化，未输入附件");
      signal?.throwIfAborted();
      // 本地 ZCode 会持久引用原文件，交给控件后保留文件，供权限续聊和历史任务读取。
      handedOff = true;
      await this.cdp("DOM.setFileInputFiles", { nodeId, files });
      let attachments: Snapshot["attachments"] = [];
      await this.waitFor(async () => {
        const state = await this.snapshot();
        if (state.sessionId !== before.sessionId || state.draft || state.running || state.interaction) throw new Error("ZCode 附件上传时任务或草稿已变化，未发送消息");
        attachments = state.attachments;
        if (attachments.some(item => item.status === "failed")) throw new Error("ZCode 附件上传失败，未发送消息");
        return attachments.length === items.length && attachments.every((item, index) => item.status === "ready" && item.filename === attachmentFilename(items[index].filename));
      }, "ZCode 附件上传未就绪，未发送消息", signal);
      return attachments;
    } finally { if (!handedOff) await rm(directory, { recursive: true, force: true }); }
  }
  private replyAttachments(images: ReplyImage[] | undefined) {
    if (!images?.length) return [];
    if (images.length > MAX_ATTACHMENTS) throw new Error("ZCode 回复图片数量超过 8 个");
    let total = 0;
    const attachments = images.map((image) => {
      if (image.src.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 64) throw new Error("ZCode 单张图片超过 32 MiB");
      const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(image.src);
      if (!match) throw new Error("ZCode 图片地址不支持");
      const contentType = match[1].toLowerCase();
      const size = match[2].length / 4 * 3 - (match[2].endsWith("==") ? 2 : match[2].endsWith("=") ? 1 : 0);
      if (size > MAX_ATTACHMENT_BYTES) throw new Error("ZCode 单张图片超过 32 MiB");
      total += size;
      if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("ZCode 图片总大小超过 64 MiB");
      const data = Buffer.from(match[2], "base64");
      if (data.toString("base64") !== match[2]) throw new Error("ZCode 图片编码无效");
      const basename = image.title?.split(/[\\/]/).pop() || `zcode-${randomUUID()}.${contentType.slice(6)}`;
      return { kind: "image" as const, data, filename: attachmentFilename(basename), contentType };
    });
    validateAttachments(attachments);
    return attachments;
  }
  private async replyFileAttachments(paths: string[], attachments: AgentAttachment[]): Promise<AgentAttachment[]> {
    const mimeTypes: Record<string, string> = {
      ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".html": "text/html", ".pdf": "application/pdf",
      ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".zip": "application/zip",
      ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
    };
    const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
    const seen = new Set<string>();
    for (const path of paths) {
      if (!isAbsolute(path) || path.startsWith("\\") || path.startsWith("//") || process.platform === "win32" && path.startsWith("/") || /[\u0000-\u001f\u007f]/.test(path)) throw new Error("ZCode 文件链接路径无效");
      const key = normalize(path);
      if (seen.has(key)) continue;
      seen.add(key);
      const filename = attachmentFilename(path);
      let data: Buffer;
      try {
        const before = await lstat(path);
        if (!before.isFile()) throw new Error("ZCode 附件不是普通文件");
        const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const info = await handle.stat();
          if (!info.isFile()) throw new Error("ZCode 附件不是普通文件");
          if (before.dev !== info.dev || before.ino > 0 && before.ino !== info.ino) throw new Error("ZCode 附件路径在读取前已变化");
          if (info.size < 1 || info.size > MAX_ATTACHMENT_BYTES) throw new Error("ZCode 附件大小无效，单个附件不能超过 32 MiB");
          const buffer = Buffer.alloc(info.size + 1); let offset = 0;
          while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          const after = await handle.stat();
          if (offset !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error("ZCode 附件在读取时发生变化");
          data = buffer.subarray(0, offset);
        } finally { await handle.close(); }
      } catch (error) { throw new Error(`ZCode 文件读取失败：${filename}（${error instanceof Error ? error.message : String(error)}）`); }
      const imageType = detectImageContentType(data);
      const contentType = imageType ?? mimeTypes[extname(path).toLowerCase()] ?? "application/octet-stream";
      if (contentType === "video/mp4" && (data.length < 12 || data.subarray(4, 8).toString() !== "ftyp")) throw new Error("ZCode 视频内容与类型不符");
      const duplicate = imageType && attachments.find(item => item.kind === "image" && digest(item.data) === digest(data));
      if (duplicate) { duplicate.filename = filename; continue; }
      attachments.push({ kind: imageType ? "image" : "file", data, filename, contentType });
      validateAttachments(attachments);
    }
    return attachments;
  }
  private async snapshot(): Promise<Snapshot> {
    const read = () => this.evaluate(this.snapshotExpression()) as Promise<Snapshot>;
    return this.transport ? this.transport.read(read, this.timeoutMs) : read();
  }
  private async clickIdle(selector: string): Promise<boolean> {
    return await this.evaluate(`(() => {
      const state = ${this.snapshotExpression()};
      if (!state.editor) throw new Error('ZCode 页面输入框未就绪，未切换任务');
      if (state.running) throw new Error('ZCode 正在生成回复，未切换任务');
      if (state.interaction) throw new Error('ZCode 正在等待权限确认，未切换任务');
      // 原任务的草稿和附件由桌面原生切换处理，插件不因它们阻止切换，也不清理原内容。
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
    if (this.transport) {
      const response = await this.transport.command(method, params, this.timeoutMs);
      if (response.error) throw new Error(`ZCode CDP 调用失败：${response.error.message ?? response.error.code}`);
      return response.result;
    }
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
