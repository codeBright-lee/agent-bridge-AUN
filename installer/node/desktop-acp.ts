import { isInteraction, isInteractionResponse, matchesInteractionResponse, type AgentInteraction, type AgentInteractionResponse } from "./agent-interaction";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { aidPattern, BridgeApi, BridgeApiError, Paths, paths, readJson, saveJson } from "./common";
import { DesktopChat, validateChatInput } from "./desktop-chat";

const maxFrameBytes = 1024 * 1024;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const models = { currentModelId: "default", availableModels: [{ modelId: "default", name: "已绑定桌面 Agent" }] };
const cancelMessage = "已取消回复查询；后台 Agent 仍可能运行，请查询原会话核对，不会自动重发。";

interface Session {
  schemaVersion: 1 | 2;
  sessionId: string;
  selfAid: string;
  peerAid?: string;
  threadId?: string;
  binding?: string;
  bindingTime?: string;
  managerTime?: string;
  peers?: PeerSession[];
  targets?: PeerSession[];
  pending?: { batchId: string; textHash: string; peerAids?: string[]; outcomes?: Record<string, string>; delivered?: Record<string, string[]>; interactionMode?: "task-bound"; interactions?: Record<string, { requestId: string; revision: string; sessionId: string; response?: AgentInteractionResponse; dismissed?: boolean }> };
}
interface PeerSession { nativeSessionId?: string; peerAid: string; threadId: string; binding: string; bindingTime?: string; managerTime?: string; }
type ServerRequest = (method: string, params: unknown, signal: AbortSignal) => Promise<unknown>;
type Notify = (message: { method: string; params: unknown }) => void;
class AcpError extends Error {
  constructor(message: string, readonly code = -32000) { super(message); }
}

/** 只取消适配器等待；DesktopChat 的管理员消息已发送后，不伪造 Agent 停止。 */
async function waiting<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void work.catch(() => {}); throw signal.reason; }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

export class DesktopAcp {
  readonly root: string;
  readonly peerAid: string | string[];
  readonly peerAids: string[];
  private formElicitation = false;
  private readonly active = new Map<string, AbortController>();
  private readonly cancellations = new Map<string, Promise<void>>();
  private readonly pollMs: number;
  private readonly maxWaitMs: number;
  private readonly stderr: (text: string) => void;
  constructor(readonly chat: Pick<DesktopChat, "run">, readonly context: Paths, peerAid: string | string[],
    options: { pollMs?: number; maxWaitMs?: number; stderr?: (text: string) => void } = {}) {
    this.peerAid = Array.isArray(peerAid) ? [...peerAid] : peerAid;
    this.peerAids = (Array.isArray(peerAid) ? peerAid : [peerAid]).slice();
    if (!this.peerAids.length || this.peerAids.length > 32 || this.peerAids.some(aid => typeof aid !== "string" || aid.length > 254 || !aidPattern.test(aid))) throw new Error("ACP 聊天目标 AID 无效，需为 1–32 个有效 Agent。");
    if (new Set(this.peerAids).size !== this.peerAids.length) throw new Error("ACP 聊天目标 AID 重复。");
    this.root = join(context.user, "desktop-acp", digest(context.state).slice(0, 24));
    this.pollMs = options.pollMs ?? 1000;
    if (!Number.isFinite(this.pollMs) || this.pollMs < 1) throw new Error("ACP 查询间隔无效。");
    this.maxWaitMs = Math.min(options.maxWaitMs ?? 600_000, 600_000);
    if (!Number.isFinite(this.maxWaitMs) || this.maxWaitMs < 1) throw new Error("ACP 等待时限无效。");
    this.stderr = options.stderr ?? (text => { process.stderr.write(text + "\n"); });
  }
  private id(value: unknown): string {
    if (typeof value !== "string" || !uuidPattern.test(value)) throw new AcpError("ACP 会话编号无效。", -32602);
    return value;
  }
  private file(sessionId: string) { return join(this.root, this.id(sessionId) + ".json"); }
  private sessionPeers(session: Session): PeerSession[] { return session.targets ?? []; }
  private async saveSession(session: Session): Promise<void> {
    const targets = this.sessionPeers(session);
    if (targets.length === 1) {
      const target = targets[0];
      const saved = { schemaVersion: 1, sessionId: session.sessionId, selfAid: session.selfAid, ...target,
        ...(session.pending ? { pending: session.pending } : {}) };
      await saveJson(this.file(session.sessionId), saved); return;
    }
    await saveJson(this.file(session.sessionId), { schemaVersion: 2, sessionId: session.sessionId, selfAid: session.selfAid,
      peers: targets, ...(session.pending ? { pending: session.pending } : {}) });
  }
  private async session(sessionId: string): Promise<Session> {
    const file = this.file(sessionId);
    let saved: any;
    try {
      if ((await stat(file)).size > maxFrameBytes) throw new Error("会话映射超过 1 MiB。");
      saved = JSON.parse(await readFile(file, "utf8"));
    } catch (error) { throw new AcpError("无法读取 ACP 会话映射，请核对原会话：" + String(error)); }
    if (!object(saved) || ![1, 2].includes(saved.schemaVersion) || saved.sessionId !== sessionId
      || typeof saved.selfAid !== "string" || !aidPattern.test(saved.selfAid)) {
      throw new AcpError("ACP 会话映射与当前 Agent 关联不一致，未恢复。");
    }
    const targets: PeerSession[] = saved.schemaVersion === 1
      ? [{ peerAid: saved.peerAid, threadId: saved.threadId, binding: saved.binding, bindingTime: saved.bindingTime, managerTime: saved.managerTime, ...(saved.nativeSessionId ? { nativeSessionId: saved.nativeSessionId } : {}) }]
      : Array.isArray(saved.peers) ? saved.peers : [];
    if (!targets.length || targets.length > 32 || targets.some(target => !object(target)
      || typeof target.peerAid !== "string" || !aidPattern.test(target.peerAid) || target.peerAid === saved.selfAid
      || typeof target.binding !== "string" || !target.binding || target.binding === "manager"
      || [target.bindingTime, target.managerTime].some(value => value !== undefined && typeof value !== "string"))) {
      throw new AcpError("ACP 会话目标或绑定快照无效，未恢复。");
    }
    for (const target of targets) if (target.nativeSessionId !== undefined) validateChatInput("chat-import", {
      peerAid: target.peerAid, threadId: target.threadId, nativeSessionId: target.nativeSessionId,
    });
    const targetAids = targets.map(target => target.peerAid);
    if (new Set(targetAids).size !== targetAids.length || targetAids.slice().sort().join("\n") !== this.peerAids.slice().sort().join("\n"))
      throw new AcpError("ACP 会话映射与当前 Agent 目标组关联不一致，未恢复。");
    for (const target of targets) validateChatInput("chat-read", { peerAid: target.peerAid, threadId: target.threadId });
    if (saved.pending !== undefined) {
      const pending = saved.pending, selected = pending?.peerAids ?? (targets.length === 1 ? [targets[0].peerAid] : undefined);
      if (!object(pending) || !uuidPattern.test(pending.batchId) || !/^[a-f0-9]{64}$/.test(pending.textHash)
        || !Array.isArray(selected) || !selected.length || selected.some(aid => !targetAids.includes(aid))
        || new Set(selected).size !== selected.length || pending.outcomes !== undefined && (!object(pending.outcomes)
          || Object.entries(pending.outcomes).some(([aid, outcome]) => !selected.includes(aid) || !["pending", "unknown", "completed", "failed"].includes(String(outcome))))
        || pending.delivered !== undefined && (!object(pending.delivered)
          || Object.entries(pending.delivered).some(([aid, ids]) => !selected.includes(aid) || !Array.isArray(ids) || ids.some(id => typeof id !== "string")))) {
        throw new AcpError("ACP 原批次核对凭证无效，未恢复。");
      }
      if (pending.interactionMode !== undefined && (pending.interactionMode !== "task-bound" || targets.length !== 1)
        || pending.interactions !== undefined && (!object(pending.interactions) || Object.entries(pending.interactions).some(([id, receipt]: [string, any]) => !object(receipt)
          || typeof receipt.requestId !== "string" || typeof receipt.revision !== "string" || typeof receipt.sessionId !== "string"
          || receipt.response !== undefined && (!isInteractionResponse(receipt.response) || receipt.response.interactionId !== id
            || receipt.response.requestId !== receipt.requestId || receipt.response.revision !== receipt.revision || receipt.response.sessionId !== receipt.sessionId)))) throw new AcpError("ACP 确认凭证无效，未恢复。");
      pending.peerAids = selected;
    }
    const session: Session = { schemaVersion: targets.length === 1 ? 1 : 2, sessionId, selfAid: saved.selfAid, targets, ...(saved.pending ? { pending: saved.pending } : {}) };
    return session;
  }
  private async read(session: Session, target: PeerSession): Promise<any> {
    const result = await this.chat.run("chat-read", { peerAid: target.peerAid, threadId: target.threadId, ...(session.pending ? { batchId: session.pending.batchId } : {}) });
    if (!object(result) || !object(result.thread) || !Array.isArray(result.messages)
      || result.thread.selfAid !== session.selfAid || result.thread.peerAid !== target.peerAid || result.thread.threadId !== target.threadId
      || result.thread.binding !== target.binding || result.thread.bindingTime !== target.bindingTime || result.thread.managerTime !== target.managerTime) {
      throw new AcpError("ACP 会话身份或 Agent 关联已改变，未采用聊天结果。");
    }
    return result;
  }
  private async readWithRecovery(session: Session, target: PeerSession, signal: AbortSignal): Promise<any> {
    let attempts = 0;
    while (true) {
      signal.throwIfAborted();
      try { return await waiting(this.read(session, target), signal); }
      catch (error) {
        if (signal.aborted || !(error instanceof BridgeApiError) || !error.retryable) throw error;
        // 仅重试原批次的只读核对；连接恢复不续期，也不绕过身份与绑定校验。
        if (attempts++ === 0) this.stderr("ACP 临时读取故障，继续查询原批次 " + JSON.stringify({ sessionId: session.sessionId, peerAid: target.peerAid, batchId: session.pending?.batchId, error: error.message }));
        await waiting(delay(this.pollMs, undefined, { signal }), signal);
      }
    }
  }
  private messages(read: any, batchId: string): any[] {
    return read.messages.filter((message: any) => object(message) && message.role === "assistant"
      && typeof message.id === "string" && message.id.startsWith(batchId + ":") && typeof message.text === "string" && message.text.length > 0);
  }
  private emit(sessionId: string, peerAid: string, text: string, notify: Notify): void {
    const tagged = this.peerAids.length > 1 ? `[${peerAid}] ${text}` : text;
    notify({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: tagged } } } });
  }
  private async load(sessionId: string, notify: Notify) {
    if (this.active.has(sessionId)) throw new AcpError("该 ACP 会话正在等待回复，不能同时恢复。");
    const session = await this.session(sessionId);
    if (!session.pending) for (const target of this.sessionPeers(session)) if (target.nativeSessionId !== undefined) {
      const imported = await this.chat.run("chat-import", { peerAid: target.peerAid, threadId: target.threadId, nativeSessionId: target.nativeSessionId });
      const thread = imported?.thread;
      if (!thread || imported.bridgeAid !== session.selfAid || thread.selfAid !== session.selfAid || thread.peerAid !== target.peerAid
        || thread.threadId !== target.threadId || thread.binding !== target.binding || thread.bindingTime !== target.bindingTime || thread.managerTime !== target.managerTime)
        throw new AcpError("原生历史身份或 Agent 关联已改变，未恢复。");
    }
    if (!session.pending) for (const target of this.sessionPeers(session)) {
      const history = await this.read(session, target);
      for (const message of history.messages) if (typeof message.text === "string" && message.text) {
        const text = this.peerAids.length > 1 ? `[${target.peerAid}] ${message.text}` : message.text;
        notify({ method: "session/update", params: { sessionId, update: { sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text } } } });
      }
    }
    const controller = new AbortController(), timeout = new AcpError(`回复查询超时，连续 ${Math.ceil(this.maxWaitMs / 1000)} 秒未收到新增回复或流式状态；原批次保留，不会自动重发。`, -32002);
    const timer = setTimeout(() => controller.abort(timeout), this.maxWaitMs);
    try { await this.reconcile(session, notify, controller.signal, () => timer.refresh()); }
    finally { clearTimeout(timer); }
    return { models };
  }
  private async reconcile(session: Session, notify: Notify, signal: AbortSignal, refresh?: () => void): Promise<void> {
    if (session.pending) {
      let settled = true;
      const pending = session.pending, selected = pending.peerAids ?? [this.sessionPeers(session)[0].peerAid];
      for (const peerAid of selected) {
        const target = this.sessionPeers(session).find(item => item.peerAid === peerAid)!;
        const started = Date.now();
        try {
          let read: any, turn: any, replies: any[], previous = "", lastReplyAt = Date.now();
          do {
            read = await this.readWithRecovery(session, target, signal); signal.throwIfAborted();
            turn = read.messages.find((message: any) => message.id === pending.batchId && message.role === "user");
            replies = this.messages(read, pending.batchId);
            const current = replies.map(reply => reply.id).join("\n");
            if (current !== previous) { previous = current; lastReplyAt = Date.now(); refresh?.(); }
            for (const reply of replies) { signal.throwIfAborted(); await this.emitOnce(session, target, reply.id, reply.text, notify); }
            if (turn?.streaming && turn.status === "pending" && !turn.interaction) refresh?.();
            if (pending.interactionMode === "task-bound" && turn?.interaction) break;
            // 流式原批次等待明确终态；旧版普通文字沿用两秒静默收集规则。
            if (!(turn?.streaming && turn.status === "pending")
              && (turn?.status !== "completed" || !turn.collecting || !replies.length || Date.now() - lastReplyAt >= 2000)) break;
            await waiting(delay(this.pollMs, undefined, { signal }), signal);
          } while (true);
          const outcome = turn?.status ?? pending.outcomes?.[peerAid] ?? "unknown";
          if (outcome === "failed") await this.emitOnce(session, target, "status:failed", "发送失败：" + (turn?.error ?? "请核对此会话。"), notify);
          else if (outcome === "unknown") { settled = false; await this.emitOnce(session, target, "status:unknown", "原批次状态未知，不会重发；请继续查询原会话。", notify); }
          else if (outcome !== "completed" || !replies.length) settled = false;
          pending.outcomes ??= {}; pending.outcomes[peerAid] = outcome;
          this.stderr("ACP 原批次核对 " + JSON.stringify({ sessionId: session.sessionId, batchId: pending.batchId, peerAid,
            status: outcome, replyCount: replies.length, collecting: Boolean(turn?.collecting), elapsedMs: Date.now() - started }));
        } catch (error) {
          if (signal.aborted || this.peerAids.length === 1) throw error;
          settled = false;
          await this.emitOnce(session, target, "status:unknown", "原批次无法核对，不会重发：" + String(error), notify);
        }
      }
      if (settled) delete session.pending;
      await this.saveSession(session);
    }
  }
  private async emitOnce(session: Session, target: PeerSession, id: string, text: string, notify: Notify): Promise<void> {
    const pending = session.pending;
    if (!pending) return;
    pending.delivered ??= {};
    const delivered = pending.delivered[target.peerAid] ??= [];
    if (delivered.includes(id)) return;
    this.emit(session.sessionId, target.peerAid, text, notify);
    delivered.push(id); await this.saveSession(session);
  }
  private selection(text: string): { text: string; peerAids: string[] } {
    if (this.peerAids.length < 2 || !/^\/to(?:[ \t]|$)/.test(text)) return { text, peerAids: this.peerAids.slice() };
    const newline = text.indexOf("\n");
    if (newline < 0) throw new AcpError("/to 需在首行列出组内 Agent，下一行填写正文。", -32602);
    const selected = text.slice(3, newline).trim().split(",").map(aid => aid.trim());
    if (!selected.length || selected.some(aid => !this.peerAids.includes(aid)) || new Set(selected).size !== selected.length)
      throw new AcpError("/to 只能选择本组内不重复的 Agent 目标。", -32602);
    return { text: text.slice(newline + 1), peerAids: this.peerAids.filter(aid => selected.includes(aid)) };
  }
  private async prompt(sessionId: string, blocks: unknown, notify: Notify, serverRequest?: ServerRequest): Promise<{ stopReason: "end_turn" }> {
    if (!Array.isArray(blocks) || !blocks.length || blocks.some(block => !object(block) || block.type !== "text" || typeof block.text !== "string")) {
      throw new AcpError("ACP 仅支持文本正文，不支持图片、附件或资源块。", -32602);
    }
    const selection = this.selection(blocks.map(block => block.text).join("\n")), text = selection.text;
    if (!text.trim() || text.includes("\0") || Buffer.byteLength(text) > 16384) throw new AcpError("ACP 文本正文需为 1–16384 字节。", -32602);
    if (this.active.has(sessionId)) throw new AcpError("该 ACP 会话正在等待回复，不接受并发消息。");
    const controller = new AbortController(), signal = controller.signal;
    this.active.set(sessionId, controller);
    let session: Session | undefined, createdPending = false, submitted = false;
    const waitingPeers = new Set(selection.peerAids);
    const startedAt = Date.now(); let lastProgressAt = startedAt;
    const timeout = new AcpError(`回复查询超时，连续 ${Math.ceil(this.maxWaitMs / 1000)} 秒未收到新增回复或活跃流状态；原批次保留，不会自动重发。`, -32002);
    let timer = setTimeout(() => controller.abort(timeout), this.maxWaitMs);
    try {
      session = await waiting(this.session(sessionId), signal);
      const targets = this.sessionPeers(session).filter(target => selection.peerAids.includes(target.peerAid));
      if (session.pending && (session.pending.textHash !== digest(text)
        || (session.pending.peerAids ?? [targets[0].peerAid]).slice().sort().join("\n") !== selection.peerAids.slice().sort().join("\n"))) {
        await this.reconcile(session, notify, signal, () => timer.refresh());
        signal.throwIfAborted();
        if (session.pending) {
          const canResumeInput = this.peerAids.length === 1 && this.formElicitation && serverRequest && session.pending.interactionMode === "task-bound"
            && Object.keys(session.pending.interactions ?? {}).length > 0;
          if (!canResumeInput) throw new AcpError("原批次未完成核对，状态可能未知；已查询原会话，不能覆盖原正文或选择，不会发送新消息。");
          this.emit(sessionId, targets[0].peerAid, "继续原任务的待确认操作；本次正文尚未发送。", notify);
        }
      }
      if (!session.pending) {
        const ready: PeerSession[] = [], initialOutcomes: Record<string, string> = {};
        for (const target of targets) {
          try { await waiting(this.read(session, target), signal); ready.push(target); }
          catch (error) {
            if (signal.aborted || this.peerAids.length === 1) throw error;
            initialOutcomes[target.peerAid] = "failed";
          }
        }
        session.pending = { batchId: randomUUID(), textHash: digest(text), peerAids: selection.peerAids, outcomes: initialOutcomes, delivered: {},
          ...(this.peerAids.length === 1 && this.formElicitation && serverRequest ? { interactionMode: "task-bound" as const } : {}) };
        createdPending = true; await this.saveSession(session); signal.throwIfAborted(); submitted = true;
        try {
          const sent = ready.length ? await waiting(this.chat.run("chat-send", { batchId: session.pending.batchId, text, ...(session.pending.interactionMode ? { interactionMode: session.pending.interactionMode } : {}),
            targets: ready.map(target => ({ peerAid: target.peerAid, threadId: target.threadId })) }), signal) : { results: [] };
          for (const target of ready) {
            const result = sent?.results?.find((item: any) => item.peerAid === target.peerAid && item.threadId === target.threadId);
            const status = result && ["pending", "completed", "failed", "unknown"].includes(result.status) ? result.status : "unknown";
            session.pending.outcomes![target.peerAid] = status;
          }
        } catch (error) {
          if (signal.aborted) throw error;
          for (const target of ready) session.pending.outcomes![target.peerAid] = "unknown";
        }
        await this.saveSession(session);
      }
      const pending = session.pending, batchId = pending.batchId;
      this.stderr("ACP 等待回复 " + JSON.stringify({ sessionId, batchId, idleTimeoutMs: this.maxWaitMs, peerAids: selection.peerAids }));
      pending.outcomes ??= {}; pending.delivered ??= {};
      const done = new Set<string>(), lastReplyAt = new Map<string, number>(), attemptedInteractionResponses = new Set<string>();
      let unsettled = false, failure: AcpError | undefined;
      while (done.size < targets.length) {
        signal.throwIfAborted();
        for (const target of targets) {
          if (done.has(target.peerAid)) continue;
          signal.throwIfAborted();
          let read: any;
          try { read = await this.readWithRecovery(session, target, signal); }
          catch (error) {
            if (signal.aborted) throw error;
            pending.outcomes[target.peerAid] = "unknown"; unsettled = true;
            await this.emitOnce(session, target, "status:unknown", "读取结果失败，原批次保留且不会重发：" + String(error), notify);
            done.add(target.peerAid); waitingPeers.delete(target.peerAid); failure = new AcpError("原批次状态未知，未确认结果，不会自动重发。"); continue;
          }
          const turn = read.messages.find((message: any) => message.id === batchId && message.role === "user");
          const replies = this.messages(read, batchId);
          if (turn?.streaming && turn.status === "pending" && !turn.interaction) { lastProgressAt = Date.now(); timer.refresh(); }
          if (replies.length && !lastReplyAt.has(target.peerAid)) lastReplyAt.set(target.peerAid, Date.now());
          for (const reply of replies) {
            signal.throwIfAborted();
            if (!pending.delivered[target.peerAid]?.includes(reply.id)) {
              await this.emitOnce(session, target, reply.id, reply.text, notify); signal.throwIfAborted();
              lastProgressAt = Date.now(); lastReplyAt.set(target.peerAid, lastProgressAt);
              // 只由本批次新增的已认证回包续期，重复轮询不能延长等待。
              timer.refresh();
              this.stderr("ACP 收到新增回复 " + JSON.stringify({ sessionId, batchId, peerAid: target.peerAid, elapsedMs: lastProgressAt - startedAt }));
            }
          }
          if (turn?.interaction !== undefined) {
            if (this.peerAids.length !== 1 || pending.interactionMode !== "task-bound" || !serverRequest || !this.formElicitation
              || !isInteraction(turn.interaction) || typeof turn.requestId !== "string") throw new AcpError("收到未协商或无效的原任务交互，未执行确认。");
            const interaction: AgentInteraction = turn.interaction;
            pending.interactions ??= {};
            const previous = Object.hasOwn(pending.interactions, interaction.interactionId) ? pending.interactions[interaction.interactionId] : undefined;
            if (previous && (previous.requestId !== turn.requestId || previous.revision !== interaction.revision || previous.sessionId !== interaction.sessionId)) throw new AcpError("原任务交互快照变化，未重复确认。");
            if (!previous?.response) {
              pending.interactions[interaction.interactionId] = { requestId: turn.requestId, revision: interaction.revision, sessionId: interaction.sessionId };
              await this.saveSession(session);
              clearTimeout(timer);
              let result: unknown;
              try {
                result = await waiting(serverRequest("elicitation/create", { sessionId, mode: "form", message: interaction.prompt || "请选择原任务的处理方式。",
                  requestedSchema: { type: "object", properties: { option: { type: "string", title: "请选择", oneOf: interaction.options.map(option => ({ const: option.optionId, title: option.label })) } }, required: ["option"] } }, signal), signal);
              } finally { if (!signal.aborted) timer = setTimeout(() => controller.abort(timeout), this.maxWaitMs); }
              signal.throwIfAborted();
              // 选择返回后重新读取同一已认证请求，不能把旧表单用于新的确认。
              const latestRead = await this.readWithRecovery(session, target, signal);
              const latest = latestRead.messages.find((item: any) => item.id === batchId && item.role === "user");
              if (!latest || latest.requestId !== turn.requestId || !isInteraction(latest.interaction)
                || JSON.stringify(latest.interaction) !== JSON.stringify(interaction)) throw new AcpError("交互已经变化或过期，未执行确认。");
              if (!object(result) || result.action !== "accept") {
                pending.interactions[interaction.interactionId].dismissed = true;
                await this.saveSession(session);
                throw new AcpError("已取消确认；原任务仍待处理，未点击桌面选项。", -32001);
              }
              if (!object(result.content) || Object.keys(result.content).length !== 1 || typeof result.content.option !== "string") throw new AcpError("确认返回了未知选项，未点击桌面选项。");
              const option = interaction.options.find(item => item.optionId === result.content.option);
              if (!option) throw new AcpError("确认返回了未知选项，未点击桌面选项。");
              let input: string | undefined;
              if (option.input) {
                clearTimeout(timer);
                let answer: unknown;
                try {
                  answer = await waiting(serverRequest("elicitation/create", { sessionId, mode: "form", message: "请输入你的补充内容。",
                    requestedSchema: { type: "object", properties: { input: { type: "string", title: "请输入", minLength: 1, maxLength: 6000 } }, required: ["input"] } }, signal), signal);
                } finally { if (!signal.aborted) timer = setTimeout(() => controller.abort(timeout), this.maxWaitMs); }
                signal.throwIfAborted();
                if (!object(answer) || answer.action !== "accept") {
                  pending.interactions[interaction.interactionId].dismissed = true;
                  await this.saveSession(session);
                  throw new AcpError("已取消输入；原任务仍待处理，未提交自定义回答。", -32001);
                }
                if (!object(answer.content) || Object.keys(answer.content).length !== 1 || typeof answer.content.input !== "string"
                  || !answer.content.input.trim() || answer.content.input.length > 6000 || answer.content.input.includes("\0")) throw new AcpError("自定义回答为空或超出长度限制，未提交原任务。");
                input = answer.content.input;
                const afterInput = await this.readWithRecovery(session, target, signal);
                const current = afterInput.messages.find((item: any) => item.id === batchId && item.role === "user");
                if (!current || current.requestId !== turn.requestId || !isInteraction(current.interaction)
                  || JSON.stringify(current.interaction) !== JSON.stringify(interaction)) throw new AcpError("输入期间问题已经变化或过期，未提交原任务。");
              }
              const response: AgentInteractionResponse = { requestId: turn.requestId, interactionId: interaction.interactionId, revision: interaction.revision,
                sessionId: interaction.sessionId, optionId: option.optionId, responseId: randomUUID(), ...(input === undefined ? {} : { input }) };
              if (!matchesInteractionResponse(interaction, response)) throw new AcpError("确认内容与原任务选项不一致，未提交回答。");
              pending.interactions[interaction.interactionId].response = response;
              await this.saveSession(session);
            }
            const response = pending.interactions[interaction.interactionId].response;
            if (response && !matchesInteractionResponse(interaction, response)) throw new AcpError("保存的回答与当前问题不一致，未恢复投递。");
            const responseKey = response && `${interaction.interactionId}\0${response.responseId}`;
            if (response && responseKey && !attemptedInteractionResponses.has(responseKey)) {
              // 每个 prompt 对同一凭证最多恢复一次；重启后会用已保存的 responseId 再试。
              attemptedInteractionResponses.add(responseKey);
              const delivered = await waiting(this.chat.run("chat-interaction-respond", { peerAid: target.peerAid, threadId: target.threadId, batchId, response }), signal);
              if (!object(delivered) || !["pending", "completed"].includes(delivered.status) || delivered.requestId !== response.responseId)
                throw new AcpError("确认投递状态未知，已保留原响应凭证；继续查询时不会生成新响应。", -32002);
              lastProgressAt = Date.now(); timer.refresh();
            }
          }
          const status = turn?.status ?? pending.outcomes[target.peerAid] ?? "unknown";
          pending.outcomes[target.peerAid] = ["pending", "completed", "failed", "unknown"].includes(status) ? status : "unknown";
          if (status === "failed") {
            await this.emitOnce(session, target, "status:failed", "发送失败：" + (turn?.error ?? "请核对此会话。"), notify);
            failure = new AcpError("后台聊天失败，请核对原会话。"); done.add(target.peerAid); waitingPeers.delete(target.peerAid);
          } else if (status === "unknown" || !turn || !["pending", "completed"].includes(status)) {
            await this.emitOnce(session, target, "status:unknown", "原批次状态未知，未确认结果，不会自动重发；请查询原会话。", notify);
            unsettled = true; failure = new AcpError("原批次状态未知，未确认结果，不会自动重发。"); done.add(target.peerAid); waitingPeers.delete(target.peerAid);
          } else if (status === "completed" && !turn.collecting && replies.length
            || !turn?.streaming && replies.length > 0 && lastReplyAt.has(target.peerAid) && Date.now() - lastReplyAt.get(target.peerAid)! >= 2000) {
            pending.outcomes[target.peerAid] = "completed"; done.add(target.peerAid); waitingPeers.delete(target.peerAid);
          } else if (status === "completed" && !turn.collecting && !replies.length) {
            await this.emitOnce(session, target, "status:unknown", "后台标记完成，但未读取到本批次文字回复，请核对原会话。", notify);
            unsettled = true; failure = new AcpError("后台标记完成，但未读取到本批次文字回复，请核对原会话。"); done.add(target.peerAid); waitingPeers.delete(target.peerAid);
          }
          await this.saveSession(session);
        }
        if (done.size === targets.length) break;
        await waiting(delay(this.pollMs, undefined, { signal }), signal);
      }
      if (!unsettled) delete session.pending;
      await this.saveSession(session);
      if (this.peerAids.length === 1 && failure) throw failure;
      return { stopReason: "end_turn" };
    } catch (error) {
      if (session && createdPending && !submitted) { delete session.pending; await this.saveSession(session); }
      if (signal.aborted && signal.reason === timeout && session?.pending) {
        this.stderr("ACP 无新增回复超时 " + JSON.stringify({ sessionId, batchId: session.pending.batchId,
          peerAids: [...waitingPeers], elapsedMs: Date.now() - startedAt, idleMs: Date.now() - lastProgressAt }));
        for (const peerAid of waitingPeers) {
          const target = this.sessionPeers(session).find(target => target.peerAid === peerAid)!;
          await this.emitOnce(session, target, "status:timeout", "等待回复超时；原批次保留，只查询，不会自动重发。", notify);
        }
        await this.saveSession(session);
        if (this.peerAids.length > 1) return { stopReason: "end_turn" };
      }
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally { clearTimeout(timer); this.active.delete(sessionId); }
  }
  async request(method: string, raw: unknown = {}, notify: Notify = () => {}, serverRequest?: ServerRequest): Promise<any> {
    if (!object(raw)) throw new AcpError("ACP 参数必须是对象。", -32602);
    if (method === "initialize") {
      // 新版客户端可协商降级，响应明确选择本适配器支持的协议 1。
      if (!Number.isSafeInteger(raw.protocolVersion) || raw.protocolVersion < 1) throw new AcpError("ACP 协议编号无效。", -32602);
      this.formElicitation = object(raw.clientCapabilities?.elicitation?.form);
      return { protocolVersion: 1, agentCapabilities: { loadSession: true, ...(this.peerAids.length === 1 ? { sessionCapabilities: { list: {} } } : {}), promptCapabilities: { image: false, audio: false, embeddedContext: false } },
        authMethods: [], agentInfo: { name: "agent-bridge-desktop", version: "1", title: "Agent Bridge 桌面聊天" } };
    }
    if (method === "session/list") {
      if (this.peerAids.length !== 1) throw new AcpError("请展开独立 Agent 的历史目录。", -32601);
      if (typeof raw.cwd !== "string" || !raw.cwd || raw.cwd.length > 4096 || /[\u0000-\u001f]/.test(raw.cwd)
        || raw.cursor !== undefined && (typeof raw.cursor !== "string" || !/^[a-f0-9]{64}:[0-9]+$/.test(raw.cursor))) throw new AcpError("历史目录参数无效。", -32602);
      const listed = await this.chat.run("chat-list", { peerAid: this.peerAids[0], nativeHistory: true });
      const agent = listed?.agents?.find((item: any) => item.aid === this.peerAids[0]);
      if (!aidPattern.test(listed?.bridgeAid) || !agent || !Array.isArray(agent.threads) || typeof agent.binding !== "string"
        || agent.error) throw new AcpError(agent?.error ?? "历史目录尚未就绪。");
      const entries = agent.threads.slice().sort((a: any, b: any) => a.threadId.localeCompare(b.threadId));
      const revision = digest(JSON.stringify([listed.bridgeAid, agent.aid, agent.binding, agent.bindingTime, agent.managerTime, entries]));
      const [previous, offset] = typeof raw.cursor === "string" ? raw.cursor.split(":") : [revision, "0"];
      const start = Number(offset);
      if (previous !== revision || !Number.isSafeInteger(start) || start < 0 || start > entries.length) throw new AcpError("历史目录已变化，请刷新后重试。");
      const existing = new Map<string, string>();
      for (const filename of await readdir(this.root).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; })) {
        if (!filename.endsWith(".json") || !uuidPattern.test(filename.slice(0, -5))) continue;
        const file = join(this.root, filename);
        if ((await stat(file)).size > maxFrameBytes) continue;
        const saved = await readJson<any>(file);
        const target = saved?.schemaVersion === 1 ? saved : undefined;
        if (target && saved.sessionId === filename.slice(0, -5) && saved.selfAid === listed.bridgeAid && target.peerAid === agent.aid
          && target.binding === agent.binding && target.bindingTime === agent.bindingTime && target.managerTime === agent.managerTime
          && !existing.has(target.threadId)) existing.set(target.threadId, saved.sessionId);
      }
      const sessions = [];
      for (const entry of entries.slice(start, start + 100)) {
        validateChatInput("chat-read", { peerAid: agent.aid, threadId: entry.threadId });
        const hash = digest(JSON.stringify([listed.bridgeAid, agent.aid, agent.binding, agent.bindingTime, agent.managerTime, entry.threadId]));
        const sessionId = existing.get(entry.threadId) ?? `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
        try { await stat(this.file(sessionId)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          await mkdir(this.root, { recursive: true });
          const temporary = join(this.root, sessionId + "." + randomUUID() + ".tmp");
          try {
            await saveJson(temporary, { schemaVersion: 1, sessionId, selfAid: listed.bridgeAid, peerAid: agent.aid, threadId: entry.threadId,
              binding: agent.binding, bindingTime: agent.bindingTime, managerTime: agent.managerTime,
              ...(entry.nativeSessionId ? { nativeSessionId: entry.nativeSessionId } : {}) });
            try { await link(temporary, this.file(sessionId)); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
          } finally { await rm(temporary, { force: true }); }
        }
        const updatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0 ? new Date(entry.updatedAt).toISOString() : undefined;
        sessions.push({ sessionId, cwd: raw.cwd, title: String(entry.name ?? "会话").slice(0, 1000), ...(updatedAt ? { updatedAt } : {}) });
      }
      return { sessions, ...(start + sessions.length < entries.length ? { nextCursor: `${revision}:${start + sessions.length}` } : {}) };
    }
    if (method === "session/new") {
      const listed = await this.chat.run("chat-list", this.peerAids.length === 1 ? { peerAid: this.peerAids[0] } : {});
      if (!object(listed) || !aidPattern.test(listed.bridgeAid) || !Array.isArray(listed.agents)
        || this.peerAids.some(aid => aid === listed.bridgeAid || !listed.agents.some((agent: any) => agent?.aid === aid)))
        throw new AcpError("ACP 目标必须是当前已绑定 Agent，不能选择管理员。");
      const targets: PeerSession[] = [];
      for (const peerAid of this.peerAids) {
        const created = await this.chat.run("chat-create", { peerAid, name: "T3 手机聊天 " + randomUUID().slice(0, 8) }), thread = created?.thread;
        validateChatInput("chat-read", { peerAid: thread?.peerAid, threadId: thread?.threadId });
        if (!object(thread) || created.bridgeAid !== thread.selfAid || thread.selfAid !== listed.bridgeAid || thread.peerAid !== peerAid
          || typeof thread.binding !== "string" || !thread.binding || thread.binding === "manager"
          || [thread.bindingTime, thread.managerTime].some(value => value !== undefined && typeof value !== "string"))
          throw new AcpError("后台返回的聊天身份或关联无效。");
        targets.push({ peerAid, threadId: thread.threadId, binding: thread.binding,
          ...(thread.bindingTime === undefined ? {} : { bindingTime: thread.bindingTime }),
          ...(thread.managerTime === undefined ? {} : { managerTime: thread.managerTime }) });
      }
      const session: Session = { schemaVersion: targets.length === 1 ? 1 : 2, sessionId: randomUUID(), selfAid: listed.bridgeAid, targets };
      await this.saveSession(session); return { sessionId: session.sessionId, models };
    }
    if (method === "session/load") return this.load(this.id(raw.sessionId), notify);
    if (method === "session/prompt") return this.prompt(this.id(raw.sessionId), raw.prompt, notify, serverRequest);
    if (method === "session/cancel") {
      const sessionId = this.id(raw.sessionId), active = this.active.get(sessionId);
      if (active && !this.cancellations.has(sessionId)) {
        const cancel = (async () => {
          let message = "原请求已中断，可在原会话继续补充。";
          try {
            const session = await this.session(sessionId), pending = session.pending;
            let failure: unknown;
            if (pending) for (const target of this.sessionPeers(session).filter(target => pending.peerAids?.includes(target.peerAid))) {
              if (this.active.get(sessionId) !== active) return;
              try { await this.chat.run("chat-interrupt", { peerAid: target.peerAid, threadId: target.threadId, batchId: pending.batchId }); }
              catch (error) { failure ??= error; }
            }
            if (failure) throw failure;
          } catch (error) { message = "原请求中断未确认：" + String(error) + "；" + cancelMessage; }
          this.stderr(message);
          active.abort(new AcpError(message, -32001));
        })();
        this.cancellations.set(sessionId, cancel);
        try { await cancel; } finally { this.cancellations.delete(sessionId); }
      } else await this.cancellations.get(sessionId);
      return {};
    }
    if (method === "session/set_model") {
      const sessionId = this.id(raw.sessionId);
      if (raw.modelId !== "default") throw new AcpError("该桌面 Agent 仅支持默认模型。", -32602);
      const session = await this.session(sessionId);
      for (const target of this.sessionPeers(session)) await this.read(session, target);
      return {};
    }
    throw new AcpError("不支持的 ACP 方法：" + method, -32601);
  }
  close(): void {
    for (const [sessionId, active] of this.active) {
      this.stderr("ACP 输入已关闭，会话 " + sessionId + "：" + cancelMessage);
      active.abort(new AcpError(cancelMessage, -32001));
    }
  }
}

/** 保留并发读取以处理 session/cancel；每条输入独立限长，不累计整个长连接。 */
export async function runDesktopAcp(service: DesktopAcp, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  const tasks = new Set<Promise<void>>();
  const outgoing = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; close(): void }>();
  let nextRequest = 0;
  const send = (message: unknown) => { output.write(JSON.stringify({ jsonrpc: "2.0", ...message as object }) + "\n"); };
  const error = (id: unknown, code: number, message: string) => send({ id, error: { code, message } });
  const serverRequest: ServerRequest = (method, params, signal) => new Promise((resolve, reject) => {
    const id = "bridge-input-" + (++nextRequest);
    const abort = () => { outgoing.delete(id); reject(signal.reason instanceof Error ? signal.reason : new AcpError(cancelMessage, -32001)); };
    const close = () => signal.removeEventListener("abort", abort);
    if (signal.aborted) { abort(); return; }
    outgoing.set(id, { resolve, reject, close }); signal.addEventListener("abort", abort, { once: true });
    send({ id, method, params });
  });
  const dispatch = (line: string) => {
    if (!line.trim()) return;
    let request: any;
    try { request = JSON.parse(line); } catch { error(null, -32700, "ACP 输入不是有效 JSON。"); return; }
    if (object(request) && request.jsonrpc === "2.0" && typeof request.id === "string" && request.method === undefined
      && (Object.hasOwn(request, "result") !== Object.hasOwn(request, "error"))) {
      const pending = outgoing.get(request.id);
      if (!pending) return;
      outgoing.delete(request.id); pending.close();
      if (Object.hasOwn(request, "error")) pending.reject(new AcpError("客户端确认请求失败，未点击桌面选项。"));
      else pending.resolve(request.result);
      return;
    }
    const hasId = object(request) && Object.hasOwn(request, "id");
    if (!object(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string"
      || hasId && !(request.id === null || typeof request.id === "string" || typeof request.id === "number" && Number.isFinite(request.id))) {
      error(null, -32600, "ACP 请求信封无效。"); return;
    }
    const task = (async () => {
      try {
        const result = await service.request(request.method, Object.hasOwn(request, "params") ? request.params : {}, message => send(message), serverRequest);
        if (hasId) send({ id: request.id, result });
      } catch (failure) {
        if (hasId) error(request.id, failure instanceof AcpError ? failure.code : -32000, failure instanceof Error ? failure.message : String(failure));
      }
    })();
    tasks.add(task); void task.finally(() => tasks.delete(task));
  };
  let parts: Buffer[] = [], length = 0, dropping = false;
  try {
    for await (const chunk of input) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      while (start < buffer.length) {
        const newline = buffer.indexOf(10, start), end = newline === -1 ? buffer.length : newline;
        const part = buffer.subarray(start, end);
        if (!dropping) {
          length += part.length;
          if (length > maxFrameBytes) { error(null, -32700, "ACP 单条输入不得超过 1 MiB。"); dropping = true; parts = []; }
          else parts.push(part);
        }
        if (newline === -1) break;
        if (!dropping) dispatch(Buffer.concat(parts, length).toString("utf8"));
        parts = []; length = 0; dropping = false; start = newline + 1;
      }
    }
    if (!dropping && length) dispatch(Buffer.concat(parts, length).toString("utf8"));
  } finally { service.close();
    for (const pending of outgoing.values()) { pending.close(); pending.reject(new AcpError(cancelMessage, -32001)); }
    outgoing.clear(); await Promise.all(tasks); }
}

export async function desktopAcpMain(context: Paths = paths(), argv = process.argv.slice(2)): Promise<void> {
  if (argv.length !== 2 || !["--peer", "--peers"].includes(argv[0]) || typeof argv[1] !== "string") throw new Error("用法：node desktop-acp.js --peer <Agent AID> 或 --peers <逗号分隔的 Agent AID>");
  const selected = argv[0] === "--peers" ? argv[1].split(",").map(aid => aid.trim()) : [argv[1]];
  if (!selected.length || selected.length > 32 || selected.some(aid => !aidPattern.test(aid) || aid.length > 254) || new Set(selected).size !== selected.length) throw new Error("ACP 需指定 1–32 个不重复的有效 Agent AID。");
  const address = await readJson<any>(join(context.state, "daemon-address.json"));
  if (!object(address) || address.host !== undefined && !["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"].includes(address.host)) throw new Error("后台状态文件未指向本机服务。");
  const api = new BridgeApi(address.port);
  const health = await api.request<any>("/api/health", "GET", undefined, 3000);
  if (health.status !== "ok") throw new Error("本机后台健康检查未通过。");
  await runDesktopAcp(new DesktopAcp(new DesktopChat(api, context), context, selected.length === 1 ? selected[0] : selected));
}
if (require.main === module) void desktopAcpMain().catch(error => { process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n"); process.exitCode = 1; });
