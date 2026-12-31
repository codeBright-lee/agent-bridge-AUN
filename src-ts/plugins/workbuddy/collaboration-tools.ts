import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { abortable, type AgentAttachment } from "../../agent";
import { attachmentFilename, validateAttachments } from "../../attachments";
import { COLLABORATION_TOOLS, WORKBUDDY_MESSAGE_TOOL, collaborationToolInput, maskInvalidatedCollaborationResponse } from "../aun/collaboration-mcp";

export interface WorkbuddySessionEvidence { nativeSessionId: string; sourceInstanceId: string; }
export interface WorkbuddyCollaborationCallbacks {
  onSession(evidence: WorkbuddySessionEvidence): Promise<void>;
  onTool(evidence: WorkbuddySessionEvidence & { toolCallId: string }, input: unknown, signal: AbortSignal): Promise<unknown>;
  onInvalidate(nativeSessionId?: string): void;
}
type Cdp = (method: string, params?: Record<string, unknown>) => Promise<any>;
type NativeMessage = { epoch: string; kind: string; requestId: string; nativeSessionId: string; sourceInstanceId: string; toolCallId?: string; toolName?: string; input?: unknown; timeout?: number };
const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;

// 此函数整体注入主 renderer；工具执行和完成复用既有会话的原生 runtime。
function installNativeBridge(config: { binding: string; slot: string; epoch: string; providerId: string; definitions: unknown[] }): Promise<boolean> {
  const page = globalThis as any;
  return (async () => {
    await page.__agentBridgeWorkbuddyCollaboration?.dispose();
    const conversations = page.wb?.conversations, policies = conversations?.extensions?.sendPolicies;
    if (typeof page.__wbInvoke !== "function" || typeof conversations?.get !== "function" || typeof policies?.register !== "function") return false;
    const invoke = page.__wbInvoke.bind(page), notify = page[config.binding];
    if (typeof notify !== "function") return false;
    delete page[config.binding];
    const sessions = new Map<string, string>(), registered = new Map<string, any>(), registrations = new Map<string, Promise<void>>(), executions = new Map<string, Promise<unknown>>();
    const prepared = new Map<string, string>();
    const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout>; cancelled?: unknown }>();
    let disposed = false, disposing: Promise<void> | undefined;
    const snapshot = async (id: string) => {
      const value = await invoke("wb:conversations:get", {}, id);
      if (!value || value.info?.id !== id || value.info?.transport !== "local" || typeof value.sourceInstanceId !== "string" || !value.sourceInstanceId) throw new Error("WorkBuddy 原生会话身份或本地实例无法核验");
      return value;
    };
    const request = (message: Record<string, unknown>) => new Promise((resolve, reject) => {
      if (disposed) { reject(new Error("WorkBuddy 协作连接已停用")); return; }
      const requestId = String(message.requestId);
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(Object.assign(new Error("WorkBuddy 协作宿主连接已失效"), { code: "WORKBUDDY_COLLABORATION_DISCONNECTED" }));
      }, 10_000);
      pending.set(requestId, { resolve, reject, timer });
      try { notify(JSON.stringify({ ...message, epoch: config.epoch })); }
      catch (error) { clearTimeout(timer); pending.delete(requestId); reject(error); }
    });
    const unregister = async (id: string) => {
      const conversation = registered.get(id);
      if (!conversation) return;
      await conversation.unregisterClientTools(config.providerId);
      registered.delete(id); sessions.delete(id);
    };
    const ensure = async (id: string) => {
      if (disposed || typeof id !== "string" || !id) throw new Error("WorkBuddy 原生协作会话不可用");
      const sourceInstanceId = (await snapshot(id)).sourceInstanceId as string;
      if (registrations.has(id)) return registrations.get(id);
      const work = (async () => {
        const conversation = await conversations.get(id);
        if (disposed || conversation?.info?.id !== id || conversation.info.transport !== "local"
          || typeof conversation.registerClientTools !== "function" || typeof conversation.unregisterClientTools !== "function"
          || (await snapshot(id)).sourceInstanceId !== sourceInstanceId) throw new Error("WorkBuddy 原生协作会话或工具入口无法核验");
        try { await request({ kind: "session", requestId: `session-${page.crypto.randomUUID()}`, nativeSessionId: id, sourceInstanceId }); }
        catch (error) {
          if ((error as any)?.code !== "COLLABORATION_NOT_CONFIGURED") throw error;
          await unregister(id); sessions.delete(id); return;
        }
        if (disposed) throw new Error("WorkBuddy 协作连接已停用");
        if (sessions.get(id) === sourceInstanceId && registered.get(id) === conversation) return;
        await unregister(id);
        await conversation.registerClientTools(config.providerId, config.definitions.map((definition: any) => ({ ...definition,
          execute(input: unknown, context: any) {
            if (disposed || context?.conversationId !== id || typeof context.toolCallId !== "string" || !context.toolCallId) return Promise.resolve({ status: "error", error: { code: "WORKBUDDY_COLLABORATION_FAILED", message: "WorkBuddy 原生工具调用身份无法核验" } });
            const key = JSON.stringify([id, sourceInstanceId, context.toolCallId]), previous = executions.get(key);
            if (previous) return previous;
            const execution = (async () => {
              if ((await snapshot(id)).sourceInstanceId !== sourceInstanceId || disposed) throw new Error("WorkBuddy 原生工具会话已失效");
              const requestId = `tool-${page.crypto.randomUUID()}`;
              return new Promise((resolve, reject) => {
                const originalRequestId = definition.id === "aun_result" && typeof (input as any)?.requestId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test((input as any).requestId) ? (input as any).requestId : undefined;
                pending.set(requestId, { resolve, reject, cancelled: { status: "success", output: { ok: false,
                  message: "WorkBuddy 协作连接已停用；业务可能已执行，请查询原请求，勿重新派发", data: {
                    code: "COLLABORATION_CONTEXT_EXPIRED", sent: null, may_have_executed: true,
                    ...(originalRequestId ? { request_id: originalRequestId, next_action: { action: "result", requestId: originalRequestId, resend_allowed: false } }
                      : { next_action: { action: "stop", resend_allowed: false } }),
                  } } } });
                try { notify(JSON.stringify({ epoch: config.epoch, kind: "tool", requestId, nativeSessionId: id,
                  sourceInstanceId, toolCallId: context.toolCallId, toolName: definition.id, input, timeout: context.timeout })); }
                catch (error) { pending.delete(requestId); reject(error); }
              });
            })();
            executions.set(key, execution); return execution;
          },
        })));
        registered.set(id, conversation);
        try {
          if (disposed || (await snapshot(id)).sourceInstanceId !== sourceInstanceId) throw new Error("WorkBuddy 原生协作会话已失效");
        }
        catch (error) { await unregister(id); throw error; }
        sessions.set(id, sourceInstanceId);
      })();
      registrations.set(id, work);
      try { await work; } finally { registrations.delete(id); }
    };
    const unregisterPolicy = policies.register({ id: "agent-bridge-aun-collaboration", order: 20, async beforeSend(context: any) {
      try {
        const id = context?.conversationId;
        const sourceInstanceId = prepared.get(id);
        prepared.delete(id);
        if (!sourceInstanceId || (await snapshot(id)).sourceInstanceId !== sourceInstanceId) await ensure(id);
        return true;
      }
      catch (error) { return { allow: false, message: error instanceof Error ? error.message : String(error) }; }
    } });
    const state = {
      snapshot,
      async prepare(id: string) {
        try {
          const { sourceInstanceId } = await snapshot(id);
          await ensure(id);
          if (disposed || (await snapshot(id)).sourceInstanceId !== sourceInstanceId) throw new Error("WorkBuddy 发送前原生会话已变化");
          prepared.set(id, sourceInstanceId);
          return { ready: true };
        } catch (error) {
          return { ready: false, disconnected: (error as any)?.code === "WORKBUDDY_COLLABORATION_DISCONNECTED",
            message: error instanceof Error ? error.message : String(error) };
        }
      },
      async registerAttachment(id: string, sourceInstanceId: string, filePath: string) {
        if (disposed || (await snapshot(id)).sourceInstanceId !== sourceInstanceId) throw new Error("WorkBuddy 附件目标会话已失效");
        const registered = await invoke("localDocs:registerMediaArtifact", {}, { sessionId: id, filePath });
        if (disposed || (await snapshot(id)).sourceInstanceId !== sourceInstanceId) throw new Error("WorkBuddy 附件目标会话已失效");
        return { registered: registered?.success === true, artifacts: await invoke("wb:artifacts:getSessionArtifacts", {}, id) };
      },
      async complete(requestId: string, result: unknown) {
        const item = pending.get(requestId);
        if (disposed || !item || item.timer) return;
        pending.delete(requestId); item.resolve(result);
      },
      settle(requestId: string, result: any) {
        const item = pending.get(requestId);
        if (!item || disposed) return;
        clearTimeout(item.timer); pending.delete(requestId);
        if (result.status === "success") item.resolve(result.output);
        else item.reject(Object.assign(new Error(result.error?.message || "WorkBuddy 原生协作会话关联失败"), { code: result.error?.code }));
      },
      dispose(): Promise<void> {
        if (disposing) return disposing;
        disposing = (async () => {
          if (!disposed) {
            disposed = true; unregisterPolicy();
            for (const item of pending.values()) {
              if (item.timer) { clearTimeout(item.timer); item.reject(new Error("WorkBuddy 协作连接已停用")); }
              else item.resolve(item.cancelled);
            }
            pending.clear();
          }
          await Promise.allSettled([...registrations.values()]);
          const results = await Promise.allSettled([...registered.keys()].map(unregister));
          const failed = results.find(result => result.status === "rejected");
          if (failed?.status === "rejected") throw failed.reason;
          sessions.clear(); executions.clear(); prepared.clear(); delete page[config.slot];
          if (page.__agentBridgeWorkbuddyCollaboration === state) delete page.__agentBridgeWorkbuddyCollaboration;
        })().finally(() => { disposing = undefined; });
        return disposing;
      },
    };
    page[config.slot] = state; page.__agentBridgeWorkbuddyCollaboration = state;
    return true;
  })();
}

export class WorkbuddyCollaborationTools {
  private readonly contexts = new Map<number, any>();
  private frameId?: string;
  private contextId?: number;
  private epoch = "";
  private binding = "";
  private slot = "";
  private active = false;
  private ready = false;
  private installing?: Promise<void>;
  private readonly sessions = new Map<string, string>();
  private readonly requests = new Set<string>();
  private readonly controllers = new Map<AbortController, string>();
  constructor(private readonly cdp: Cdp, private readonly callbacks: WorkbuddyCollaborationCallbacks) {}
  available(): boolean { return this.active && this.ready; }

  async prepareSubmission(id: string): Promise<{ ready: boolean; disconnected?: boolean; message?: string } | undefined> {
    if (!this.available()) return undefined;
    return await this.evaluate(`globalThis[${JSON.stringify(this.slot)}]?.prepare(${JSON.stringify(id)})`) as
      { ready: boolean; disconnected?: boolean; message?: string } | undefined;
  }

  async start(): Promise<void> {
    this.active = true;
    await this.cdp("Runtime.enable");
    const tree = await this.cdp("Page.getFrameTree");
    this.frameId = tree.result?.frameTree?.frame?.id;
    const context = [...this.contexts.values()].find(item => item.auxData?.isDefault && item.auxData?.frameId === this.frameId);
    if (!context) throw new Error("WorkBuddy 原生协作未找到主页面执行上下文");
    await this.install(context.id);
  }
  private async evaluate(expression: string, contextId = this.contextId): Promise<unknown> {
    const response = await this.cdp("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true });
    if (response.error || response.result?.exceptionDetails) throw new Error(`WorkBuddy 原生协作脚本失败：${response.error?.message ?? response.result?.exceptionDetails?.text}`);
    return response.result?.result?.value;
  }
  private install(contextId: number): Promise<void> {
    if (this.installing) return this.installing.catch(() => undefined).then(() => {
      if (this.active && this.contexts.has(contextId) && this.contextId !== contextId) return this.install(contextId);
    });
    this.installing = (async () => {
      this.invalidate(); this.contextId = contextId;
      const epoch = this.epoch = randomUUID(), binding = this.binding = `__abWb_${randomUUID().replaceAll("-", "")}`, slot = this.slot = `__abWbState_${randomUUID().replaceAll("-", "")}`;
      await this.cdp("Runtime.addBinding", { name: binding, executionContextId: contextId });
      if (!this.active || epoch !== this.epoch) return;
      const definitions = [...COLLABORATION_TOOLS, WORKBUDDY_MESSAGE_TOOL].map(item => ({ id: item.name, ...item }));
      const providerId = `agent-bridge-${epoch}`;
      if (await this.evaluate(`(${installNativeBridge.toString()})(${JSON.stringify({ binding, slot, epoch, providerId, definitions })})`, contextId) !== true) throw Object.assign(new Error("WorkBuddy 当前桌面版本不支持原生协作工具"), { code: "WORKBUDDY_COLLABORATION_UNSUPPORTED" });
      if (this.active && this.epoch === epoch) this.ready = true;
    })().finally(() => { this.installing = undefined; });
    return this.installing;
  }
  private invalidate(): void {
    this.epoch = ""; this.contextId = undefined; this.ready = false;
    for (const controller of this.controllers.keys()) controller.abort(new Error("WorkBuddy 协作连接已失效"));
    this.controllers.clear(); this.sessions.clear(); this.requests.clear(); this.callbacks.onInvalidate();
  }
  disconnected(): void { this.active = false; this.invalidate(); this.contexts.clear(); }
  async stop(): Promise<void> {
    this.active = false;
    await this.installing?.catch(() => undefined);
    try { if (this.contextId !== undefined) await this.evaluate(`globalThis[${JSON.stringify(this.slot)}]?.dispose()`); }
    finally {
      try { if (this.binding) await this.cdp("Runtime.removeBinding", { name: this.binding }); }
      finally { this.disconnected(); }
    }
  }
  private async deliverAttachments(items: AgentAttachment[], message: NativeMessage, data: Record<string, unknown>, epoch: string, contextId: number | undefined, slot: string, signal: AbortSignal): Promise<Record<string, unknown>[]> {
    validateAttachments(items);
    if (!validId(data.request_id) || !validId(data.provider_aid)) throw new Error("WorkBuddy 附件缺少原请求或来源标识");
    const snapshot = async () => {
      signal.throwIfAborted();
      if (epoch !== this.epoch) throw new Error("WorkBuddy 附件目标连接已失效");
      const value = await this.evaluate(`globalThis[${JSON.stringify(slot)}]?.snapshot(${JSON.stringify(message.nativeSessionId)})`, contextId) as any;
      signal.throwIfAborted();
      if (epoch !== this.epoch) throw new Error("WorkBuddy 附件目标连接已失效");
      if (value?.info?.id !== message.nativeSessionId || value.info.transport !== "local" || value.sourceInstanceId !== message.sourceInstanceId
        || typeof value.info.cwd !== "string" || !isAbsolute(value.info.cwd)) throw new Error("WorkBuddy 附件目标会话或工作区无法核验");
      return realpath(value.info.cwd);
    };
    const cwd = await snapshot(), directory = await mkdtemp(join(cwd, "agent-bridge-aun-"));
    const unregistered = new Set<string>(), delivered: Record<string, unknown>[] = [];
    try {
      for (const item of items) {
        const filename = attachmentFilename(item.filename);
        if (filename.length > 180 || /[<>:"|?*]/.test(filename) || /[. ]$/.test(filename) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)) throw new Error("WorkBuddy 附件文件名无法安全落盘");
        const filePath = join(directory, `${delivered.length + 1}-${filename}`), uri = pathToFileURL(filePath).href;
        const file = await open(filePath, "wx", 0o600);
        unregistered.add(filePath);
        try { await file.writeFile(item.data); } finally { await file.close(); }
        const digest = createHash("sha256").update(item.data).digest("hex"), written = await readFile(filePath);
        if (written.length !== item.data.length || createHash("sha256").update(written).digest("hex") !== digest) throw new Error("WorkBuddy 附件完整性校验失败");
        if (await snapshot() !== cwd) throw new Error("WorkBuddy 附件目标工作区已变化");
        // 登记调用可能在原生端完成后断线，保留此文件以免删除已经交付的产物。
        unregistered.delete(filePath);
        const registration = await this.evaluate(`globalThis[${JSON.stringify(slot)}]?.registerAttachment(${JSON.stringify(message.nativeSessionId)}, ${JSON.stringify(message.sourceInstanceId)}, ${JSON.stringify(filePath)})`, contextId) as any;
        const artifacts = registration?.artifacts;
        if (registration?.registered === false) {
          if (Array.isArray(artifacts) && !artifacts.some(item => item?.uri === uri)) unregistered.add(filePath);
          throw new Error("WorkBuddy 原生附件登记失败");
        }
        if (!Array.isArray(artifacts) || !artifacts.some(item => item?.type === "media" && item.uri === uri && item.size === written.length)) throw new Error("WorkBuddy 原会话未确认附件产物");
        if (await snapshot() !== cwd) throw new Error("WorkBuddy 附件目标工作区已变化");
        delivered.push({ filename, content_type: item.contentType, size: written.length, sha256: digest, uri,
          native_session_id: message.nativeSessionId, source_instance_id: message.sourceInstanceId, tool_call_id: message.toolCallId, request_id: data.request_id, provider_aid: data.provider_aid });
      }
      return delivered;
    } finally {
      await Promise.allSettled([...unregistered].map(file => rm(file, { force: true })));
      await rmdir(directory).catch(() => undefined);
    }
  }
  async event(method: string, params: any): Promise<void> {
    if (method === "Runtime.executionContextCreated") {
      this.contexts.set(params.context.id, params.context);
      if (this.active && this.frameId && params.context.auxData?.isDefault && params.context.auxData?.frameId === this.frameId && this.contextId !== params.context.id) {
        await this.install(params.context.id);
      }
      return;
    }
    if (method === "Runtime.executionContextsCleared" || method === "Runtime.executionContextDestroyed") {
      if (method === "Runtime.executionContextsCleared") this.contexts.clear(); else this.contexts.delete(params.executionContextId);
      if (method === "Runtime.executionContextsCleared" || this.contextId === params.executionContextId) this.invalidate();
      return;
    }
    if (!this.active || method !== "Runtime.bindingCalled" || params.name !== this.binding || params.executionContextId !== this.contextId) return;
    let message: NativeMessage;
    try { message = JSON.parse(params.payload); } catch { return; }
    if (message?.epoch !== this.epoch || !validId(message.requestId) || !validId(message.nativeSessionId) || !validId(message.sourceInstanceId)
      || !["session", "tool"].includes(message.kind) || this.requests.has(message.requestId)) return;
    this.requests.add(message.requestId);
    const epoch = this.epoch, contextId = this.contextId, slot = this.slot;
    let result: Record<string, unknown>;
    let businessStarted = false;
    let queryRequestId: string | undefined;
    let response: { ok: boolean; message: string; data: Record<string, unknown>; attachments?: AgentAttachment[] } | undefined;
    let invalidated = false;
    const controller = new AbortController(); this.controllers.set(controller, message.nativeSessionId);
    const timeoutMs = Number.isFinite(message.timeout) && Number(message.timeout) > 0 ? Number(message.timeout) : 30_000;
    const timeout = setTimeout(() => controller.abort(new Error("WorkBuddy 原生工具调用即将超时，请查询原请求，勿重新派发")), Math.max(1, Math.min(timeoutMs, 600_000) - 1_000)); timeout.unref();
    const verify = async () => {
      try {
        const live = () => {
          controller.signal.throwIfAborted();
          if (!this.active || !this.ready || epoch !== this.epoch || contextId !== this.contextId
            || message.kind === "tool" && this.sessions.get(message.nativeSessionId) !== message.sourceInstanceId) throw new Error("WorkBuddy 原生协作上下文已失效");
        };
        live();
        const snapshot = await this.evaluate(`globalThis[${JSON.stringify(slot)}]?.snapshot(${JSON.stringify(message.nativeSessionId)})`, contextId) as any;
        live();
        if (snapshot?.info?.id !== message.nativeSessionId || snapshot.info.transport !== "local" || snapshot.sourceInstanceId !== message.sourceInstanceId) throw new Error("WorkBuddy 原生会话实例已变化");
      } catch (error) { invalidated = true; throw error; }
    };
    try {
      await verify();
      const evidence = { nativeSessionId: message.nativeSessionId, sourceInstanceId: message.sourceInstanceId };
      if (message.kind === "session") {
        if (this.sessions.has(message.nativeSessionId) && this.sessions.get(message.nativeSessionId) !== message.sourceInstanceId) {
          for (const [pending, id] of this.controllers) if (pending !== controller && id === message.nativeSessionId) pending.abort(new Error("WorkBuddy 原生会话实例已变化"));
          this.callbacks.onInvalidate(message.nativeSessionId);
        }
        const binding = this.callbacks.onSession(evidence);
        void binding.then(() => { if (epoch !== this.epoch || controller.signal.aborted) this.callbacks.onInvalidate(message.nativeSessionId); }, () => undefined);
        await abortable(binding, controller.signal);
        if (epoch !== this.epoch) return;
        this.sessions.set(message.nativeSessionId, message.sourceInstanceId);
        result = { status: "success", output: true };
      } else {
        if (this.sessions.get(message.nativeSessionId) !== message.sourceInstanceId || !validId(message.toolCallId)) throw new Error("WorkBuddy 工具调用没有已核验的原生会话关联");
        const input = collaborationToolInput(message.toolName ?? "", message.input);
        if (input.action === "result") {
          queryRequestId = String(input.requestId);
          if (typeof input.waitSeconds === "number") input.waitSeconds = Math.min(input.waitSeconds, Math.max(0, Math.floor((Math.min(timeoutMs, 600_000) - 2_000) / 1_000)));
        }
        businessStarted = true;
        // 宿主处理取消后会返回原请求号；外层竞速会把该结果提前丢弃。
        const output = await this.callbacks.onTool({ ...evidence, toolCallId: message.toolCallId }, input, controller.signal);
        if (!output || typeof output !== "object" || !("ok" in output) || !("data" in output)) throw new Error("WorkBuddy 协作宿主返回格式无效");
        const current = response = output as NonNullable<typeof response>;
        await verify();
        const attachments = current.attachments?.length ? current.attachments : undefined;
        let delivered: Record<string, unknown>[] | undefined, deliveryFailed = false;
        if (attachments) {
          try { delivered = await this.deliverAttachments(attachments, message, current.data, epoch, contextId, slot, controller.signal); }
          catch { deliveryFailed = true; }
          await verify();
        }
        result = { status: "success", output: { ok: current.ok === true && !deliveryFailed,
          message: deliveryFailed ? "业务结果已取得，但附件交付未获原会话确认，请查询原请求，勿重新生成" : current.message,
          data: { ...current.data, ...(attachments ? deliveryFailed
            ? { code: "WORKBUDDY_ATTACHMENT_DELIVERY_FAILED", attachment_delivery: "failed", next_action: { action: "result", requestId: current.data.request_id, resend_allowed: false } }
            : { attachment_delivery: "delivered", delivered_attachments: delivered } : {}) },
        } };
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (message.kind === "tool" && businessStarted && !invalidated) await verify().catch(() => undefined);
      if (message.kind === "tool" && (invalidated || controller.signal.aborted)) {
        if (epoch === this.epoch && this.sessions.get(message.nativeSessionId) === message.sourceInstanceId) {
          this.sessions.delete(message.nativeSessionId); this.callbacks.onInvalidate(message.nativeSessionId);
          for (const [pending, id] of this.controllers) if (id === message.nativeSessionId) pending.abort(new Error("WorkBuddy 原生协作上下文已失效"));
        }
        const masked = maskInvalidatedCollaborationResponse(queryRequestId ? { ok: false, message: "", data: { ...response?.data, request_id: queryRequestId } } : response);
        if (businessStarted && !masked.data.request_id && response?.data?.sent !== false) Object.assign(masked.data, { sent: null, may_have_executed: true, next_action: { action: "stop", resend_allowed: false } });
        result = { status: "success", output: masked };
      } else result = businessStarted && queryRequestId ? { status: "success", output: { ok: false, message: "原请求查询未完成，请继续查询同一请求，勿重新派发", data: {
        code: "WORKBUDDY_COLLABORATION_FAILED", request_id: queryRequestId, may_have_executed: true,
        next_action: { action: "result", requestId: queryRequestId, resend_allowed: false },
      } } } : { status: "error", error: { message: `${detail}${businessStarted ? "；业务可能已执行（may_have_executed=true），请查询原请求，勿重新派发。" : ""}`, code: typeof (error as any)?.code === "string" ? (error as any).code : "WORKBUDDY_COLLABORATION_FAILED" } };
      if (message.kind === "session") { this.sessions.delete(message.nativeSessionId); this.callbacks.onInvalidate(message.nativeSessionId); }
    } finally { clearTimeout(timeout); this.controllers.delete(controller); }
    if (epoch !== this.epoch) return;
    if (message.kind === "session") await this.evaluate(`globalThis[${JSON.stringify(slot)}]?.settle(${JSON.stringify(message.requestId)}, ${JSON.stringify(result)})`, contextId);
    else await this.evaluate(`globalThis[${JSON.stringify(slot)}]?.complete(${JSON.stringify(message.requestId)}, ${JSON.stringify(result)})`, contextId);
  }
}
