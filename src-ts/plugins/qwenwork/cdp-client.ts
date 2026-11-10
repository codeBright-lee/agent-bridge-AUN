import { createHash, randomUUID } from "node:crypto";
import { recoverCdpDraft } from "../cdp-draft";
import type { AgentAttachment, AgentRequest, AgentResponse } from "../../agent";
import { AgentOperationError } from "../../agent";
import { attachmentFilename, detectImageContentType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../../attachments";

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
  readonly attachmentInput?: boolean;
  connect(): Promise<void>;
  close(): void;
  direct(text: string, timeoutMs?: number, signal?: AbortSignal, expectedReply?: string): Promise<string>;
  complete?(text: string, timeoutMs?: number, signal?: AbortSignal, expectedReply?: string, attachments?: readonly AgentAttachment[], onMessage?: AgentRequest["onMessage"], preserveDraft?: boolean, expectedBlankTaskToken?: string, expectedSessionId?: string): Promise<AgentResponse>;
  send(text: string): Promise<unknown>;
  connected(): boolean;
  setPort?(port: number): void;
  healthCheck?(): Promise<void>;
  chatHeartbeat?(): Promise<void>;
  createSession?(name?: string, forceNew?: boolean, preserveDraft?: boolean): Promise<void | string>;
  activateSession?(sessionId: string): Promise<void>;
  currentSessionId?(): Promise<string | undefined>;
  blankTaskToken?(): Promise<string | undefined>;
  queryHistory?(path: "chats.list" | "chats.listArchived" | "chats.listDeleted" | "chats.get" | "chats.listBySubChat", input: Record<string, unknown>): Promise<unknown>;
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
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private historyIdentityScope?: Promise<LocalIdentityScope>;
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

  setPort(port: number): void { this.options.port = port; }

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

  async createSession(_name?: string, forceNew = false, preserveDraft = false): Promise<string | undefined> {
    await this.ensureVisible();
    if (!preserveDraft) await this.recoverDraft();
    const snapshot = `(() => ({ url: location.href, messages: document.querySelectorAll('[data-message-id]').length, input: document.querySelector(${JSON.stringify(inputSelector)})?.innerText ?? null, blank: Boolean(document.querySelector('.new-task-model-selector')) }))()`;
    const before = await this.evaluate(snapshot) as { url: string; messages: number; input: string | null; blank: boolean };
    if (before.input?.trim()) throw new Error("千问输入框含有未发送内容，不能新建会话");
    if (!forceNew && before.input !== null && before.messages === 0 && before.blank) return this.currentSessionId();
    const clicked = await this.evaluate(`(() => { if (document.querySelector(${JSON.stringify(inputSelector)})?.innerText.trim() || document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]')) throw new Error('千问当前有未发送内容或正在生成回复，不能新建会话'); const button = document.querySelector('button[aria-label="新任务"]'); if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false; button.click(); return true; })()`);
    if (clicked !== true) throw new Error("千问新任务入口未找到或不可用");
    // 千问通过内部状态切换新任务页，URL 不一定变化。
    await this.waitFor(`(() => { const state = ${snapshot}; return state.input !== null && state.input.trim() === '' && state.messages === 0 && state.blank; })()`, "千问新会话状态校验失败");
    return this.currentSessionId();
  }

  async currentSessionId(): Promise<string | undefined> {
    if (await this.evaluate("Boolean(document.querySelector('.new-task-model-selector'))") === true) return undefined;
    const href = String(await this.evaluate("location.href"));
    try { return new URL(href).searchParams.get("chat") ?? undefined; } catch { return undefined; }
  }

  async blankTaskToken(): Promise<string | undefined> {
    const token = randomUUID();
    return await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(inputSelector)});
      const previous = globalThis.__agentBridgeQwenBlankTask;
      if (!editor || editor.innerText.trim() || !document.querySelector('.new-task-model-selector') || document.querySelectorAll('[data-message-id]').length || document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]')) { previous?.clear(); return undefined; }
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
    const target = new URL(String(await this.evaluate("location.href")));
    target.searchParams.set("chat", sessionId);
    if (target.href !== String(await this.evaluate("location.href"))) await this.evaluate(`(() => { if (document.querySelector(${JSON.stringify(inputSelector)})?.innerText.trim() || document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]')) throw new Error('千问当前有未发送内容或正在生成回复，不能切换会话'); location.href = ${JSON.stringify(target.href)}; })()`);
    await this.waitFor(`location.href === ${JSON.stringify(target.href)} && Boolean(document.querySelector(${JSON.stringify(inputSelector)}))`, "千问个人助理模型会话恢复失败");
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
    this.historyIdentityScope = undefined;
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

  async complete(text: string, timeoutMs = 240_000, signal?: AbortSignal, expectedReply?: string, attachments?: readonly AgentAttachment[], onMessage?: AgentRequest["onMessage"], preserveDraft = false, expectedBlankTaskToken?: string, expectedSessionId?: string): Promise<AgentResponse> {
    let stage = "准备千问办公桌面任务";
    let code = "QWEN_TASK_FAILED";
    try {
      validateAttachments(attachments);
      if (expectedReply) {
        const draft = await this.evaluate(`document.querySelector(${JSON.stringify(inputSelector)})?.innerText ?? ''`);
        if (typeof draft === "string" && draft.trim() && !isQwenBridgeHealthPrompt(draft)) throw new Error("千问输入框有用户草稿，跳过后台健康检测");
      }
      await this.ensureVisible();
      // 冷启动的 CDP 可早于输入框就绪，只在真实请求中等待页面挂载。
      await this.waitForInputReady();
      signal?.throwIfAborted();
      if (expectedBlankTaskToken && await this.blankTaskToken() !== expectedBlankTaskToken) throw new Error("千问空白任务绑定已失效，未发送消息");
      if (expectedSessionId && await this.currentSessionId() !== expectedSessionId) throw new Error("千问发送前任务身份不一致，未发送消息");
      if (!preserveDraft) await this.recoverDraft();
      const ready = await this.evaluate(`(() => { const input = document.querySelector(${JSON.stringify(inputSelector)}); return Boolean(input && !input.innerText.trim() && !document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]')); })()`);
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
      stage = "向千问办公上传入站附件（任务尚未提交）";
      const addedIds = attachments?.length ? await this.injectAttachments(attachments) : [];
      stage = "向千问办公提交任务（尚未确认发送）";
      code = "QWEN_SUBMIT_FAILED";
      let submitUrl = "";
      let inserted = false;
      let submitAttempted = false;
      try {
        signal?.throwIfAborted();
        submitUrl = String(await this.evaluate("location.href"));
        if (expectedSessionId && new URL(submitUrl).searchParams.get("chat") !== expectedSessionId) throw new Error("千问提交前任务身份不一致，未发送消息");
        if (expectedBlankTaskToken && await this.blankTaskToken() !== expectedBlankTaskToken) throw new Error("千问空白任务绑定已失效，未发送消息");
        const readyToSubmit = `(() => {
          const input = document.querySelector(${JSON.stringify(inputSelector)});
          const button = document.querySelector('button[aria-label="发送消息"]');
          const generating = document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]');
          return Boolean(!document.hidden && location.href === ${JSON.stringify(submitUrl)} && input && input.innerText.trim() === ${JSON.stringify(text.trim())}
            && ${expectedBlankTaskToken ? `globalThis.__agentBridgeQwenBlankTask?.token === ${JSON.stringify(expectedBlankTaskToken)} && globalThis.__agentBridgeQwenBlankTask?.editor === input && Boolean(document.querySelector('.new-task-model-selector')) && document.querySelectorAll('[data-message-id]').length === 0` : "true"}
            && ${expectedSessionId ? `!document.querySelector('.new-task-model-selector') && new URL(location.href).searchParams.get('chat') === ${JSON.stringify(expectedSessionId)}` : "true"}
            && button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && !generating);
        })()`;
        signal?.throwIfAborted();
        await this.cdp("Input.insertText", { text });
        inserted = true;
        // 只有复查确认尚未点击时才再试一次，不能重发提交结果未知的任务。
        for (let attempt = 0; attempt < 2; attempt++) {
          await this.waitFor(readyToSubmit, "千问发送按钮未就绪或输入校验失败，未发送消息");
          signal?.throwIfAborted();
          submitAttempted = true;
          const sent = await this.evaluate(`(() => {
            if (!${readyToSubmit}) return false;
            const reservation = ${expectedBlankTaskToken ? "globalThis.__agentBridgeQwenBlankTask" : "undefined"};
            if (reservation) reservation.submitting = true;
            try { document.querySelector('button[aria-label="发送消息"]').click(); }
            finally { if (reservation) reservation.submitting = false; }
            return true;
          })()`);
          if (sent === true) break;
          submitAttempted = false;
          if (attempt === 1) throw new Error("千问发送按钮未就绪或输入校验失败，未发送消息");
        }
        await this.waitFor(`(() => { const input = document.querySelector(${JSON.stringify(inputSelector)}); return Boolean(input && !input.innerText.trim()); })()`, "千问未确认消息已提交");
      } catch (error) {
        // CDP 断开时清理也可能失败，保留最初的发送错误。
        if (inserted && !submitAttempted) {
          try { await this.recoverDraft({ text, url: submitUrl }); } catch { /* 清理失败不能覆盖原错。 */ }
        }
        try { await this.cleanupAttachments(addedIds); } catch { /* 清理失败不能覆盖原错。 */ }
        throw error;
      }
      const sessionUrl = String(await this.evaluate("location.href"));
      if (expectedBlankTaskToken) {
        const identity = await this.evaluate(`(() => {
          const reservation = globalThis.__agentBridgeQwenBlankTask;
          const sessionId = new URL(location.href).searchParams.get('chat');
          if (reservation?.token !== ${JSON.stringify(expectedBlankTaskToken)} || reservation.editor !== document.querySelector(${JSON.stringify(inputSelector)})) throw new Error('千问首轮空白页绑定已失效，任务可能已提交，请勿重复发送');
          reservation.clear();
          if (location.href !== ${JSON.stringify(sessionUrl)} || document.querySelector('.new-task-model-selector') || !sessionId || sessionId === new URL(reservation.url).searchParams.get('chat')) throw new Error('千问首轮原生任务身份尚未确认，任务可能已提交，请勿重复发送');
          return sessionId;
        })()`);
        if (!identity || identity !== await this.currentSessionId()) throw new Error("千问首轮原生任务身份尚未确认，任务可能已提交，请勿重复发送");
      }
      if (expectedSessionId && new URL(sessionUrl).searchParams.get("chat") !== expectedSessionId) throw new Error("千问提交后任务身份变化，任务可能已提交，请勿重复发送");
      stage = "等待千问办公回复（任务已提交，桌面未被停止）";
      code = "QWEN_REPLY_FAILED";
      let previousReply = "";
      let stablePolls = 0;
      let seenGenerating = false;
      let stoppedPolls = 0;
      const forwarded = new Set<string>();
      const sessionGuard = `location.href === ${JSON.stringify(sessionUrl)} && !document.querySelector('.new-task-model-selector')`;
      let deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline || signal?.aborted) {
        // 上游取消不停止桌面生成；确认结束前保留插件队列。
        await wait(2_000);
        await this.restoreVisible();
        if ((expectedBlankTaskToken || expectedSessionId) && await this.evaluate(sessionGuard) !== true) throw new Error("千问会话已切换，停止读取其他任务正文；原任务未被停止");
        const messagesJson = await this.evaluate(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(assistantMessageSelector)})].map(element => ({ id: element.getAttribute('data-message-id'), text: element.innerText })))`) as string;
        const messages = JSON.parse(messagesJson || "[]") as AssistantMessage[];
        const fresh = freshAssistantMessages(beforeIds, messages);
        const reply = fresh.at(-1)?.text.trim() ?? "";
        if (reply && reply !== previousReply) deadline = Date.now() + timeoutMs;
        stablePolls = reply && reply === previousReply ? stablePolls + 1 : 0;
        previousReply = reply;
        if (reply && stablePolls >= 3 && isQwenApiUnavailableReply(reply)) throw new Error("QWEN_REMOTE_ERROR：千问生成接口不可用；桌面仅返回通用错误，未提供服务端错误码；CDP 仍连接，未重启或重新提交任务");
        const generating = await this.evaluate(`Boolean(document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]'))`);
        if ((expectedBlankTaskToken || expectedSessionId) && await this.evaluate(sessionGuard) !== true) throw new Error("千问会话已切换，停止读取其他任务正文；原任务未被停止");
        seenGenerating ||= generating === true;
        stoppedPolls = seenGenerating && generating === false ? stoppedPolls + 1 : 0;
        if (signal?.aborted && !reply && stoppedPolls >= 2 && messages.some(message => message.id && !beforeIds.has(message.id))) {
          const attachments = expectedReply ? [] : await this.readArtifacts(beforeIds, sessionUrl);
          if (attachments.length) return { text: "", sessionId: new URL(sessionUrl).searchParams.get("chat") ?? undefined, attachments };
          code = "QWEN_REQUEST_CANCELLED";
          throw new Error("请求已取消，已确认本轮桌面生成结束，未返回正文或附件");
        }
        if (!generating && (expectedReply ? isQwenHeartbeatReplyComplete(reply, expectedReply) && stablePolls >= 1 : reply && stablePolls >= 3)) {
          stage = "读取千问办公已完成任务的产物（尚未上传 AUN FS）";
          code = "QWEN_ARTIFACT_READ_FAILED";
          const attachments = expectedReply ? [] : await this.readArtifacts(beforeIds, sessionUrl);
          const sessionId = new URL(sessionUrl).searchParams.get("chat") ?? undefined;
          return { text: reply, ...(sessionId ? { sessionId } : {}), ...(attachments.length ? { attachments } : {}) };
        }
        if (onMessage && generating && reply && stablePolls >= 1 && !forwarded.has(reply) && !isQwenApiUnavailableReply(reply)) {
          await onMessage(reply);
          forwarded.add(reply);
        }
      }
      const permission = await this.permissionStatus(sessionUrl);
      throw new Error(permission ?? `QWEN_REPLY_TIMEOUT：千问办公 UI 超时未返回回复（已等待 ${Math.round(timeoutMs / 1000)} 秒）；桌面任务未被停止`);
    } catch (error) {
      if (error instanceof AgentOperationError) throw error;
      throw new AgentOperationError(code, stage, error);
    }
  }

  private async permissionStatus(sessionUrl: string): Promise<string | undefined> {
    try {
      if (await this.evaluate("typeof window !== 'undefined' && Boolean(window.electronTRPC)") !== true) return;
      const chatId = new URL(sessionUrl).searchParams.get("chat");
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

  private async injectAttachments(items: readonly AgentAttachment[]): Promise<string[]> {
    const files = items.map(item => {
      const original = attachmentFilename(item.filename);
      const dot = original.lastIndexOf(".");
      const suffix = `-mab-${randomUUID()}`;
      const filename = dot > 0 ? `${original.slice(0, dot)}${suffix}${original.slice(dot)}` : `${original}${suffix}`;
      return { filename, contentType: item.contentType, data: Buffer.from(item.data).toString("base64") };
    });
    const result = await this.evaluate(`(async () => {
      const editor = document.querySelector(${JSON.stringify(inputSelector)});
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
        const currentEditor = document.querySelector(${JSON.stringify(inputSelector)});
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

  private async cleanupAttachments(ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    await this.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(inputSelector)}); if (!editor) return;
      const key = Object.keys(editor).find(key => key.startsWith('__reactFiber')); const ids = ${JSON.stringify(ids)};
      for (let fiber = editor[key]; fiber; fiber = fiber.return) {
        const props = fiber.memoizedProps; if (typeof props?.onAddAttachments !== 'function') continue;
        for (const item of props.images ?? []) if (ids.includes(item.id)) props.onRemoveImage?.(item.id);
        for (const item of props.files ?? []) if (ids.includes(item.id)) props.onRemoveFile?.(item.id);
        break;
      }
    })()`);
  }

  private async readArtifacts(beforeIds: ReadonlySet<string>, sessionUrl: string): Promise<AgentAttachment[]> {
    const collectArtifacts = `(() => {
      if (location.href !== ${JSON.stringify(sessionUrl)}) throw new Error('千问会话已切换，停止采集附件');
      const before = new Set(${JSON.stringify([...beforeIds])}); const files = [];
      for (const part of document.querySelectorAll(${JSON.stringify(assistantMessageSelector)})) {
        if (before.has(part.getAttribute('data-message-id'))) continue;
        const message = part.closest?.('[data-assistant-message-id]') || part;
        for (const image of (message.querySelectorAll?.('img[src^="data:image/"]') ?? [])) files.push({ address: image.getAttribute('src'), filename: image.getAttribute('alt') || '' });
        for (const button of (message.querySelectorAll?.('button') ?? [])) {
          if (!button.innerText.includes('已展示最终文件')) continue;
          for (const detail of (button.parentElement?.parentElement?.querySelectorAll?.('pre[data-slot="tool-input-details"]') ?? [])) {
            files.push({ details: detail.textContent || '' });
          }
        }
      }
      return JSON.stringify(files);
    })()`;
    // 工具区域由 React 异步展开，点击和读取必须分开执行。
    await this.evaluate(`(() => {
      if (location.href !== ${JSON.stringify(sessionUrl)}) throw new Error('千问会话已切换，停止采集附件');
      const before = new Set(${JSON.stringify([...beforeIds])});
      for (const part of document.querySelectorAll(${JSON.stringify(assistantMessageSelector)})) {
        if (before.has(part.getAttribute('data-message-id'))) continue;
        const message = part.closest?.('[data-assistant-message-id]') || part;
        for (const button of (message.querySelectorAll?.('button') ?? [])) {
          if (button.innerText.includes('已展示最终文件') && button.getAttribute('aria-expanded') !== 'true') button.click();
        }
      }
      return true;
    })()`);
    let encoded = "[]";
    for (let attempt = 0; attempt < 12; attempt++) {
      encoded = String(await this.evaluateArtifactResult(collectArtifacts, sessionUrl) ?? "[]");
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
      if (location.href !== ${JSON.stringify(sessionUrl)}) throw new Error('千问会话已切换，停止采集附件');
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
    })()`, sessionUrl) as Array<{ url: string; data: string; contentType: string }>;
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
  private async evaluateArtifactResult(expression: string, sessionUrl: string): Promise<unknown> {
    const cacheKey = `__mab_qwen_artifacts_${randomUUID()}`;
    const maxLength = Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES / 3) * 4 + 1_048_576;
    try {
      const length = await this.evaluate(`(async () => {
        if (location.href !== ${JSON.stringify(sessionUrl)}) throw new Error('千问会话已切换，停止采集附件');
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
          if (location.href !== ${JSON.stringify(sessionUrl)}) throw new Error('千问会话已切换，停止采集附件');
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
    let message: { id?: number };
    try { message = JSON.parse(raw) as { id?: number }; } catch { return; }
    if (message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.resolve(message);
  }

  private async ensureVisible(): Promise<void> {
    try { await this.evaluate(`(async () => {
      if (document.querySelector('button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]')) throw new Error('千问桌面端正在生成回复');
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

  private recoverDraft(expected?: { text: string; url: string }): Promise<void> {
    return recoverCdpDraft(this.evaluate.bind(this), inputSelector, 'button[aria-label="停止"],button[aria-label="停止生成"],button[aria-label="Stop generating"]', this.options.dataDir, expected);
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
    const scope = await (this.historyIdentityScope ??= this.readHistoryIdentityScope());
    const result = this.historyResult(await this.trpc(path, "query", { ...input, expectedScope: scope }), path);
    const checked = this.historyResult(await this.trpc("auth.checkLocalIdentityScope", "query", { scope }), "auth.checkLocalIdentityScope") as { valid?: unknown } | undefined;
    if (checked?.valid !== true) throw new Error("千问历史查询后身份校验失败，未返回任务内容");
    return result;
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
      await this.restoreVisible();
      if (await this.evaluate(expression)) return;
      await wait(200);
    }
    throw new Error(message);
  }

  private async waitForInputReady(): Promise<void> {
    const deadline = Date.now() + this.options.timeoutMs;
    while (Date.now() < deadline) {
      await this.restoreVisible();
      if (await this.evaluate(`Boolean(document.querySelector(${JSON.stringify(inputSelector)}))`)) return;
      await wait(200);
    }
    throw new Error("千问办公等待输入框就绪超时（任务尚未提交）");
  }
}
