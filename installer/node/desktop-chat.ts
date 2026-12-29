import { isInteraction, isInteractionResponse, type AgentInteraction } from "./agent-interaction";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { aidPattern, Api, BridgeApiError, Paths, readJson, saveJson } from "./common";

const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const threadPattern = /^thread-(?:[0-9]+-[a-f0-9]{4}-[a-f0-9]{4}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const requestPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const labels: Record<string, string> = { doubao: "豆包", dsh: "DSH", workbuddy: "WorkBuddy", qwenwork: "千问", chatgpt: "ChatGPT", zcode: "ZCode", hermes: "Hermes", "feishu-desktop": "飞书桌面" };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
interface Identity { selfAid: string; managerTime?: string; bindings: Record<string, string>; bindingTimes: Record<string, string>; }
interface ChatThread { selfAid: string; peerAid: string; threadId: string; name: string; createdAt: number; binding: string; bindingTime?: string; managerTime?: string; nativeSessionId?: string; }
interface Turn { batchId: string; selfAid: string; peerAid: string; threadId: string; text: string; createdAt: number; interactionMode?: "task-bound"; }
interface Outcome { status: string; requestId?: string; record?: any; error?: string; }
export interface ChatMessage { id: string; role: "user" | "assistant" | "status"; text: string; timestamp: number; status?: string; error?: string; collecting?: boolean; streaming?: boolean; streamed?: boolean; requestId?: string; interaction?: AgentInteraction; }

export function validateChatInput(operation: string, input: unknown): Record<string, any> {
  const allowed: Record<string, string[]> = { "chat-list": ["peerAid", "nativeHistory"], "chat-import": ["peerAid", "threadId", "nativeSessionId"], "chat-create": ["peerAid", "name"], "chat-read": ["peerAid", "threadId", "batchId"], "chat-send": ["batchId", "text", "targets", "interactionMode"], "chat-interrupt": ["peerAid", "threadId", "batchId"], "chat-interaction-respond": ["peerAid", "threadId", "batchId", "response"] };
  if (!allowed[operation] || !object(input) || Object.keys(input).some(key => !allowed[operation].includes(key))) throw new Error("聊天操作包含不支持的参数。");
  const peer = (value: unknown) => { if (typeof value !== "string" || !aidPattern.test(value) || value.length > 254) throw new Error("聊天目标 AID 无效。"); };
  const thread = (value: unknown) => { if (typeof value !== "string" || !threadPattern.test(value)) throw new Error("聊天话题编号无效。"); };
  if (["chat-create", "chat-read", "chat-import", "chat-interrupt", "chat-interaction-respond"].includes(operation)) peer(input.peerAid);
  if (["chat-read", "chat-import", "chat-interrupt", "chat-interaction-respond"].includes(operation)) thread(input.threadId);
  if (operation === "chat-list") {
    if (input.peerAid !== undefined) peer(input.peerAid);
    if (input.nativeHistory !== undefined && input.nativeHistory !== true) throw new Error("历史目录选项无效。");
  }
  if (operation === "chat-import" && (typeof input.nativeSessionId !== "string" || !input.nativeSessionId || input.nativeSessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(input.nativeSessionId))) throw new Error("原生会话编号无效。");
  if (operation === "chat-interrupt" && (typeof input.batchId !== "string" || !uuidPattern.test(input.batchId))) throw new Error("聊天批次编号无效。");
  if (operation === "chat-read" && input.batchId !== undefined && (typeof input.batchId !== "string" || !uuidPattern.test(input.batchId))) throw new Error("聊天批次编号无效。");
  if (operation === "chat-interaction-respond" && (!uuidPattern.test(input.batchId) || !isInteractionResponse(input.response))) throw new Error("聊天确认响应或原批次无效。");
  if (operation === "chat-create" && input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || [...input.name].length > 32 || /[\u0000-\u001f]/.test(input.name))) throw new Error("会话名称需为 1–32 个字符。");
  if (operation === "chat-send") {
    if (input.interactionMode !== undefined && (input.interactionMode !== "task-bound" || input.targets?.length !== 1)) throw new Error("结构化确认仅支持独立成员会话。");
    if (typeof input.batchId !== "string" || !uuidPattern.test(input.batchId)) throw new Error("聊天批次编号无效。");
    if (typeof input.text !== "string" || !input.text.trim() || Buffer.byteLength(input.text) > 16 * 1024 || input.text.includes("\0")) throw new Error("聊天正文需为 1–16384 字节。");
    if (!Array.isArray(input.targets) || !input.targets.length || input.targets.length > 32) throw new Error("需选择 1–32 个聊天目标。");
    const seen = new Set<string>();
    for (const target of input.targets) {
      if (!object(target) || Object.keys(target).some(key => !["peerAid", "threadId"].includes(key))) throw new Error("聊天目标包含未知参数。");
      peer(target.peerAid); thread(target.threadId);
      if (seen.has(target.peerAid)) throw new Error("每个 Agent 只能选择一个会话。");
      seen.add(target.peerAid);
    }
  }
  return input;
}

/** 桌面与手机共用管理员路由；本地仅保存发送意图和账本凭证，不另建 Agent 通道。 */
export class DesktopChat {
  readonly root: string;
  constructor(readonly api: Api, readonly context: Paths) {
    this.root = join(context.user, "desktop-chat", digest(context.state).slice(0, 24));
  }
  private async identity(): Promise<Identity> {
    const data = await this.api.request<any>("/api/plugins/aun/identities");
    if (!object(data.bindings)) throw new Error("无法读取当前 Agent 关联。");
    const managers = Object.keys(data.bindings).filter(aid => aidPattern.test(aid) && data.bindings[aid] === "manager");
    if (managers.length !== 1) throw new Error("需要唯一的桥接管理员身份，请先核对桥接身份。");
    const times = object(data.bindingTimes) ? data.bindingTimes : {};
    return { selfAid: managers[0], managerTime: times[managers[0]], bindings: data.bindings, bindingTimes: times };
  }
  private bound(identity: Identity, peerAid: string): string {
    const binding = identity.bindings[peerAid];
    if (peerAid === identity.selfAid || typeof binding !== "string" || binding === "manager" || !binding) throw new Error("目标 Agent 当前未绑定，不能访问聊天。");
    return binding;
  }
  private directory(self: string, peer: string, threadId: string): string { return join(this.root, digest(self), digest(peer), threadId); }
  private async read<T>(file: string, fallback: T): Promise<T> {
    try { if ((await stat(file)).size > 16 * 1024 * 1024) throw new Error("聊天记录过大，已保留原文件。"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw error; }
    return readJson<T>(file);
  }
  private async thread(identity: Identity, peerAid: string, threadId: string): Promise<ChatThread> {
    const binding = this.bound(identity, peerAid), file = join(this.directory(identity.selfAid, peerAid, threadId), "thread.json");
    let thread = await this.read<ChatThread | undefined>(file, undefined);
    if (!thread) {
      const shown = (await this.api.command<any>(["thread", "show", threadId, "--self", identity.selfAid])).data;
      if (shown?.threadId !== threadId || shown.peer !== peerAid) throw new Error("话题不属于当前 Agent，会话未打开。");
      thread = { selfAid: identity.selfAid, peerAid, threadId, name: shown.name ?? "会话", createdAt: shown.createdAt ?? Date.now(), binding,
        bindingTime: identity.bindingTimes[peerAid], managerTime: identity.managerTime };
      await saveJson(file, thread);
    }
    if (thread.selfAid !== identity.selfAid || thread.peerAid !== peerAid || thread.threadId !== threadId || thread.binding !== binding
      || thread.bindingTime !== identity.bindingTimes[peerAid] || thread.managerTime !== identity.managerTime) throw new Error("会话关联已改变，原记录保留，请创建新会话。");
    return thread;
  }
  private verifyRecord(record: any, turn: Turn): void {
    if (!object(record) || record.selfAid !== turn.selfAid || record.peerAid !== turn.peerAid || record.payload?.thread_id !== turn.threadId
      || typeof record.requestId !== "string" || !requestPattern.test(record.requestId) || !["pending", "unknown", "completed", "failed"].includes(record.status)) throw new Error("消息身份、话题或请求凭证不一致，未采纳结果。");
  }
  private replies(record: any, turn: Turn): any[] {
    const replies = [...(Array.isArray(record?.replies) ? record.replies : []), ...(record?.response ? [{ payload: record.response, receivedAt: turn.createdAt + 1 }] : [])];
    const seen = new Set<string>();
    return replies.flatMap(reply => {
      const payload = reply?.payload;
      if (!payload || payload.thread_id !== turn.threadId || payload.request_id !== record.requestId) return [];
      const text = payload.type === "text" ? payload.text : ["image", "video", "file"].includes(payload.type) && payload.role === "reply" && Array.isArray(payload.attachments)
        ? payload.attachments.map((item: any) => {
          if (item?.owner_aid !== turn.peerAid || typeof item.object_key !== "string" || !item.object_key.startsWith("shared/")
            || item.object_key.split("/").some((part: string) => !part || part === "." || part === "..") || typeof item.filename !== "string") return "";
          const url = new URL(typeof item.url === "string" ? item.url : `https://${turn.peerAid}/${item.object_key.split("/").map(encodeURIComponent).join("/")}`);
          if (url.protocol !== "https:" || url.hostname !== turn.peerAid || url.username || url.password || url.port || url.hash) return "";
          const label = item.filename.replace(/[\\[\]\r\n]/g, "_");
          return `${payload.type === "image" ? "!" : ""}[${label}](<${url.href.replace(/>/g, "%3E")}>)`;
        }).filter(Boolean).join("\n\n") : "";
      const id = typeof payload.chunk_id === "string" ? payload.chunk_id : text;
      if (typeof text !== "string" || !text || seen.has(id)) return [];
      seen.add(id); return [{ ...reply, payload: { ...payload, text } }];
    });
  }
  private outcome(record: any, turn: Turn): Outcome {
    // 明确声明流式的回包等待终态；旧版无状态文字继续采用静默收集规则。
    const streaming = record.status === "pending" && record.replies?.some((reply: any) => reply.payload?.reply_state === "streaming" || ["image", "video", "file"].includes(reply.payload?.type));
    return { status: record.status === "pending" && !streaming && this.replies(record, turn).length ? "completed" : record.status, requestId: record.requestId, record };
  }
  private async current(thread: ChatThread): Promise<void> {
    const identity = await this.identity();
    if (identity.selfAid !== thread.selfAid || this.bound(identity, thread.peerAid) !== thread.binding
      || identity.bindingTimes[thread.peerAid] !== thread.bindingTime || identity.managerTime !== thread.managerTime) throw new Error("发送期间身份或 Agent 关联已改变。");
  }
  private async send(identity: Identity, input: any, target: any): Promise<any> {
    const thread = await this.thread(identity, target.peerAid, target.threadId);
    const directory = this.directory(identity.selfAid, target.peerAid, target.threadId);
    const intentFile = join(directory, input.batchId + ".intent.json"), resultFile = join(directory, input.batchId + ".result.json");
    const turn: Turn = { batchId: input.batchId, selfAid: identity.selfAid, ...target, text: input.text, createdAt: Date.now(), ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}) };
    await mkdir(directory, { recursive: true });
    let handle;
    try { handle = await open(intentFile, "wx"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let previous: Turn | undefined;
      try { previous = await this.read<Turn | undefined>(intentFile, undefined); }
      catch { return { ...target, status: "unknown", error: "原发送意图尚未写完或不可读取，不会重复发送。" }; }
      if (!previous || previous.text !== turn.text || previous.selfAid !== turn.selfAid || previous.peerAid !== turn.peerAid || previous.threadId !== turn.threadId || previous.interactionMode !== turn.interactionMode) throw new Error("批次发送意图不一致，请刷新原会话核对。");
      const outcome = await this.read<Outcome>(resultFile, { status: "unknown", error: "原发送正在处理或结果未知，不会重复发送。" })
        .catch(() => ({ status: "unknown", error: "原发送结果不可读取，不会重复发送。" }));
      return { ...target, ...outcome, record: undefined };
    }
    try { await handle.writeFile(JSON.stringify(turn), "utf8"); }
    catch { return { ...target, status: "unknown", error: "发送意图保存未完成，请核对原会话；不会重复发送。" }; }
    finally { await handle.close(); }
    let outcome: Outcome, received: any;
    try {
      await this.current(thread);
      const record = (await this.api.command<any>(["message", "send", "--self", turn.selfAid, "--to", turn.peerAid, "--thread", turn.threadId, "--text", turn.text, "--encrypt", "yes", "--wait", "0", "--ttl", "3600", ...(input.interactionMode ? ["--interaction-mode", input.interactionMode] : [])])).data?.record;
      received = record;
      this.verifyRecord(record, turn); await this.current(thread);
      outcome = this.outcome(record, turn);
    } catch (error) {
      const details = received ?? (error instanceof BridgeApiError ? error.data : undefined);
      const requestId = details?.selfAid === turn.selfAid && details.peerAid === turn.peerAid && typeof details.requestId === "string" && requestPattern.test(details.requestId) ? details.requestId : undefined;
      outcome = { status: "unknown", ...(requestId ? { requestId } : {}), error: String(error) + "；不会自动重发，请查询原会话。" };
    }
    try { await saveJson(resultFile, outcome); }
    catch { outcome = { ...outcome, status: "unknown", error: "消息可能已经投递，但发送结果保存失败；不会自动重发，请核对原会话。" }; }
    return { ...target, ...outcome, record: undefined };
  }
  private async history(identity: Identity, input: any): Promise<any> {
    const thread = await this.thread(identity, input.peerAid, input.threadId), directory = this.directory(identity.selfAid, input.peerAid, input.threadId);
    const messages: ChatMessage[] = []; let pending = false; const errors: string[] = [];
    const files = input.batchId === undefined ? (await readdir(directory)).filter(name => /^[a-f0-9-]{36}\.intent\.json$/i.test(name)) : [input.batchId + ".intent.json"];
    for (const file of files) {
      const turn = await this.read<Turn>(join(directory, file), undefined as any);
      if (!turn || turn.selfAid !== identity.selfAid || turn.peerAid !== input.peerAid || turn.threadId !== input.threadId || !uuidPattern.test(turn.batchId) || typeof turn.text !== "string"
        || input.batchId !== undefined && turn.batchId !== input.batchId) throw new Error("聊天发送意图无效，已保留原文件。");
      const resultFile = join(directory, turn.batchId + ".result.json");
      let outcome = await this.read<Outcome>(resultFile, { status: "unknown", error: "原发送状态未知，未自动重发。" });
      if (outcome.requestId && (["pending", "unknown"].includes(outcome.status) || outcome.record?.status === "pending")) {
        try {
          const record = (await this.api.command<any>(["message", "query", outcome.requestId, "--self", identity.selfAid, "--to", input.peerAid])).data?.record;
          this.verifyRecord(record, turn);
          if (record.requestId !== outcome.requestId) throw new Error("原请求编号不一致，未采纳查询。");
          await this.current(thread);
          outcome = this.outcome(record, turn);
          await saveJson(resultFile, outcome);
        } catch (error) { errors.push(String(error)); }
      }
      if (outcome.record) { this.verifyRecord(outcome.record, turn); outcome = this.outcome(outcome.record, turn); }
      pending ||= ["pending", "unknown"].includes(outcome.status);
      const interactionReply = outcome.record?.status === "pending" && turn.interactionMode === "task-bound"
        ? [...(outcome.record.replies ?? [])].reverse().find((reply: any) => reply.payload?.type === "text" && reply.payload.thread_id === turn.threadId
          && reply.payload.request_id === outcome.requestId && reply.payload.role === "reply" && reply.payload.reply_state === "streaming" && isInteraction(reply.payload.interaction)) : undefined;
      const streamed = outcome.record?.replies?.some((reply: any) => reply.payload?.reply_state === "streaming") === true;
      messages.push({ id: turn.batchId, role: "user", text: turn.text, timestamp: turn.createdAt, status: outcome.status, collecting: outcome.record?.status === "pending" && outcome.status === "completed",
        streaming: outcome.record?.status === "pending" && outcome.record?.replies?.some((reply: any) => reply.payload?.reply_state === "streaming" || ["image", "video", "file"].includes(reply.payload?.type)),
        streamed,
        ...(outcome.requestId ? { requestId: outcome.requestId } : {}), ...(interactionReply ? { interaction: interactionReply.payload.interaction } : {}), ...(outcome.error ? { error: outcome.error } : {}) });
      for (const reply of this.replies(outcome.record, turn)) {
        messages.push({ id: turn.batchId + ":" + (typeof reply.payload.chunk_id === "string" && requestPattern.test(reply.payload.chunk_id) ? reply.payload.chunk_id : digest(reply.payload.text).slice(0, 12)), role: "assistant", text: reply.payload.text, timestamp: Number.isFinite(reply.receivedAt) ? reply.receivedAt : turn.createdAt + 1 });
      }
    }
    if (input.batchId === undefined && thread.nativeSessionId) {
      const native = await this.read<ChatMessage[]>(join(directory, "native-history.json"), []);
      messages.push(...native);
    }
    // ACP 原批次已有完整凭证；远端话题历史不能阻塞本地流式账本。
    if (input.batchId === undefined) try {
      const history = (await this.api.command<any>(["thread", "history", input.threadId, "--self", identity.selfAid, "--limit", "100"])).data;
      if (history?.threadId !== input.threadId || history.peer !== input.peerAid || !Array.isArray(history.messages)) throw new Error("话题历史与当前会话不一致。");
      for (const item of history.messages) {
        const role = item.from === identity.selfAid && item.to === input.peerAid ? "user" : item.from === input.peerAid && item.to === identity.selfAid ? "assistant" : undefined;
        if (!role || typeof item.content !== "string" || !Number.isFinite(item.timestamp) || messages.some(m => m.role === role && m.text === item.content && Math.abs(m.timestamp - item.timestamp) < 60_000)) continue;
        messages.push({ id: item.msgId, role, text: item.content, timestamp: item.timestamp });
      }
    } catch (error) { errors.push(String(error)); }
    await this.current(thread);
    const ordered = messages.sort((a, b) => a.timestamp - b.timestamp), visible: ChatMessage[] = [];
    let bytes = 0;
    for (const message of ordered.slice(-200).reverse()) {
      const size = Buffer.byteLength(JSON.stringify(message));
      if (bytes + size > 768 * 1024) break;
      visible.unshift(message); bytes += size;
    }
    const lastUser = [...ordered].reverse().find(message => message.role === "user");
    if (lastUser && !visible.includes(lastUser)) {
      while (visible.length && bytes + Buffer.byteLength(JSON.stringify(lastUser)) > 800 * 1024) bytes -= Buffer.byteLength(JSON.stringify(visible.shift()));
      visible.unshift(lastUser);
    }
    return { thread, messages: visible, pending, truncated: visible.length < messages.length, ...(errors.length ? { error: errors.join("；") } : {}) };
  }
  async run(operation: string, raw: unknown): Promise<any> {
    const input = validateChatInput(operation, raw), identity = await this.identity();
    if (operation === "chat-list") {
      const agents = [];
      for (const [aid, id] of Object.entries(identity.bindings).filter(([aid, id]) => aid !== identity.selfAid && aidPattern.test(aid) && id !== "manager" && (input.peerAid === undefined || input.peerAid === aid))) {
        const agent: any = { id, aid, label: labels[id] ?? id, binding: id, bindingTime: identity.bindingTimes[aid], managerTime: identity.managerTime, threads: [] };
        try {
          for (let page = 1; page <= 50; page++) {
            const result = (await this.api.command<any>(["thread", "list", aid, "--self", identity.selfAid, "--page", String(page), "--limit", "100", "--sort", "recent"])).data;
            if (!Array.isArray(result?.threads)) throw new Error("会话目录无效。");
            for (const thread of result.threads.filter((t: any) => threadPattern.test(t.threadId))) {
              if (input.nativeHistory && thread.msgTotal === 0) {
                const files = await readdir(this.directory(identity.selfAid, aid, thread.threadId)).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
                if (!files.some(file => /^[a-f0-9-]{36}\.intent\.json$/i.test(file))) continue;
              }
              agent.threads.push({ threadId: thread.threadId, name: thread.name ?? "会话", updatedAt: thread.lastActiveAt ?? thread.updatedAt ?? thread.createdAt });
            }
            if (!result.hasMore) break;
            if (page === 50 || Buffer.byteLength(JSON.stringify([...agents, agent])) > 750 * 1024) { agent.error = "会话较多，当前显示最近目录；其余记录仍保留在后台。"; break; }
          }
        } catch (error) { agent.error = String(error); }
        if (input.nativeHistory && ["doubao", "workbuddy", "dsh"].includes(id)) {
          const page = (await this.api.command<any>(["desktop-history", "list", identity.selfAid, aid])).data;
          if (!Array.isArray(page?.sessions)) throw new Error("原生历史目录无效，请升级本机 Agent Bridge。");
          for (const item of page.sessions) {
            if (!threadPattern.test(item.threadId) || typeof item.id !== "string" || typeof item.title !== "string") throw new Error("原生目录包含无效会话。");
            const updatedAt = Date.parse(item.updatedAt);
            const entry = { threadId: item.threadId, nativeSessionId: item.id, name: item.title, ...(Number.isFinite(updatedAt) ? { updatedAt } : {}) };
            const index = agent.threads.findIndex((thread: any) => thread.threadId === item.threadId);
            if (index >= 0) agent.threads[index] = entry; else agent.threads.push(entry);
          }
        }
        agents.push(agent);
      }
      return { bridgeAid: identity.selfAid, agents };
    }
    if (operation === "chat-import") {
      const binding = this.bound(identity, input.peerAid);
      const directory = this.directory(identity.selfAid, input.peerAid, input.threadId);
      const saved = await this.read<ChatThread | undefined>(join(directory, "thread.json"), undefined);
      if (saved?.nativeSessionId === input.nativeSessionId) {
        const thread = await this.thread(identity, input.peerAid, input.threadId);
        await this.current(thread);
        return { bridgeAid: identity.selfAid, thread };
      }
      const history = (await this.api.command<any>(["desktop-history", "read", identity.selfAid, input.peerAid, input.threadId])).data;
      if (history?.threadId !== input.threadId || history.peer !== input.peerAid || history.sessionId !== input.nativeSessionId
        || !Array.isArray(history.turns)) throw new Error("原生历史与当前选择不一致，未导入。");
      const thread: ChatThread = { selfAid: identity.selfAid, peerAid: input.peerAid, threadId: input.threadId,
        name: history.session.title, createdAt: Date.parse(history.session.updatedAt) || Date.now(), binding,
        bindingTime: identity.bindingTimes[input.peerAid], managerTime: identity.managerTime, nativeSessionId: history.sessionId };
      await this.current(thread);
      const messages: ChatMessage[] = history.turns.map((turn: any, index: number) => ({ id: "native:" + index, role: turn.role, text: turn.text,
        timestamp: Date.parse(turn.time) || index }));
      if (!history.complete || history.nextCursor) messages.push({ id: "native:scope", role: "status", text: "桌面历史仅包含当前可读取内容。" + (history.missingReasons ?? []).join("；"), timestamp: (messages.at(-1)?.timestamp ?? 0) + 1 });
      await saveJson(join(directory, "native-history.json"), messages);
      await saveJson(join(directory, "thread.json"), thread);
      return { bridgeAid: identity.selfAid, thread };
    }
    if (operation === "chat-create") {
      const binding = this.bound(identity, input.peerAid), name = input.name?.trim() || "桌面聊天 " + new Date().toLocaleString("zh-CN", { hour12: false });
      const created = (await this.api.command<any>(["thread", "create", input.peerAid, "--self", identity.selfAid, "--name", name])).data;
      if (!threadPattern.test(created?.threadId)) throw new Error("后台未返回有效话题编号，请刷新会话目录核对。");
      const thread: ChatThread = { selfAid: identity.selfAid, peerAid: input.peerAid, threadId: created.threadId, name: created.name ?? name,
        createdAt: created.createdAt ?? Date.now(), binding, bindingTime: identity.bindingTimes[input.peerAid], managerTime: identity.managerTime };
      await this.current(thread); await saveJson(join(this.directory(identity.selfAid, input.peerAid, thread.threadId), "thread.json"), thread);
      return { bridgeAid: identity.selfAid, thread };
    }
    if (operation === "chat-read") return this.history(identity, input);
    if (operation === "chat-interrupt") {
      const thread = await this.thread(identity, input.peerAid, input.threadId);
      const directory = this.directory(identity.selfAid, input.peerAid, input.threadId);
      const turn = await this.read<Turn | undefined>(join(directory, input.batchId + ".intent.json"), undefined);
      if (!turn || turn.batchId !== input.batchId || turn.selfAid !== identity.selfAid || turn.peerAid !== input.peerAid || turn.threadId !== input.threadId) throw new Error("中断不属于原始聊天批次。");
      const original = async () => {
        await this.history(identity, input);
        const outcome = await this.read<Outcome | undefined>(join(directory, input.batchId + ".result.json"), undefined);
        if (!outcome?.requestId || !outcome.record) throw new Error("原请求凭证未知，未中断其他任务。");
        this.verifyRecord(outcome.record, turn);
        if (outcome.record.requestId !== outcome.requestId) throw new Error("原请求编号不一致。");
        return outcome;
      };
      const outcome = await original();
      if (["completed", "failed"].includes(outcome.record.status)) return { interrupted: false };
      try {
        await this.current(thread);
        const record = (await this.api.command<any>(["message", "interrupt", outcome.requestId!, "--self", identity.selfAid, "--to", input.peerAid, "--thread", input.threadId])).data?.record;
        this.verifyRecord(record, turn);
        await this.current(thread);
        if (record.status !== "completed" || record.payload?.task_interrupt?.requestId !== outcome.requestId) throw new Error("原请求中断未确认。");
        const reply = this.replies(record, turn).at(-1);
        const result = reply && JSON.parse(reply.payload.text);
        if (!object(result) || result.requestId !== outcome.requestId || typeof result.sessionId !== "string" || !result.sessionId || typeof result.interrupted !== "boolean") throw new Error("中断回执与原请求不一致。");
        const deadline = Date.now() + 15_000;
        while (!["completed", "failed"].includes((await original()).record.status)) {
          if (Date.now() >= deadline) throw new Error("中断已确认，但原批次终态尚未返回；请查询原会话，未发送补充。");
          await delay(100);
        }
        return result;
      } catch (error) {
        if (["completed", "failed"].includes((await original()).record.status)) return { interrupted: false };
        throw error;
      }
    }
    if (operation === "chat-interaction-respond") {
      const thread = await this.thread(identity, input.peerAid, input.threadId);
      const directory = this.directory(identity.selfAid, input.peerAid, input.threadId);
      const turn = await this.read<Turn | undefined>(join(directory, input.batchId + ".intent.json"), undefined);
      const outcome = await this.read<Outcome | undefined>(join(directory, input.batchId + ".result.json"), undefined);
      if (!turn || turn.interactionMode !== "task-bound" || turn.selfAid !== identity.selfAid || turn.peerAid !== input.peerAid || turn.threadId !== input.threadId
        || !outcome || outcome.requestId !== input.response.requestId) throw new Error("确认不属于原始聊天请求。");
      const receiptFile = join(directory, "interaction-" + digest(input.response.interactionId) + ".json");
      await mkdir(directory, { recursive: true });
      const temporary = receiptFile + "." + randomUUID() + ".new";
      try {
        const handle = await open(temporary, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify({ response: input.response })); await handle.sync(); } finally { await handle.close(); }
        try { await link(temporary, receiptFile); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const saved = await this.read<any>(receiptFile, undefined);
          if (JSON.stringify(saved?.response) !== JSON.stringify(input.response)) throw new Error("该交互已处理或确认内容不一致。");
        }
      } finally { await rm(temporary, { force: true }); }
      await this.current(thread);
      const wireResponse = input.response.text === undefined ? input.response : (({ text, ...response }) => ({ ...response, input: text }))(input.response);
      const record = (await this.api.command<any>(["message", "interaction-respond", "--self", identity.selfAid, "--to", input.peerAid,
        "--thread", input.threadId, "--response", JSON.stringify(wireResponse)])).data?.record;
      if (!record || record.requestId !== input.response.responseId || record.selfAid !== identity.selfAid || record.peerAid !== input.peerAid) throw new Error("确认发送状态未知，未重发。");
      if (!["pending", "completed"].includes(record.status)) throw new Error("确认发送状态未知，已保留原响应凭证；未生成新响应。");
      return { status: record.status, requestId: record.requestId };
    }
    const results = [];
    for (const target of input.targets) {
      try { results.push(await this.send(identity, input, target)); }
      catch (error) { results.push({ ...target, status: "failed", error: String(error) }); }
    }
    return { results };
  }
}
