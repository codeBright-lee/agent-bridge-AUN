import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { errorDetails } from "../../agent";
import type { AgentAttachment } from "../../agent";
import { MAX_ATTACHMENTS } from "../../attachments";
import { parseAunAttachment } from "./attachments";
import { isInteractionResponse } from "../../agent-interaction";

type JsonObject = Record<string, unknown>;
export interface AunMessageOrigin { agentPlugin: "workbuddy"; nativeSessionId: string; bindingTime: string; }
type ReplyDeliveryStatus = "pending" | "delivering" | "delivered" | "failed";
export interface AunPeerMessageRequest {
  selfAid: string;
  peerAid: string;
  payload: JsonObject;
  requestId?: string;
  ttlSeconds?: number;
  targetDeviceId?: string;
  waitMs?: number;
  originSessionId?: string;
  origin?: AunMessageOrigin;
}
export interface AunPeerMessageReply { payload: JsonObject; senderDeviceId?: string; receivedAt: number; }
export interface AunPeerMessageRecord {
  requestId: string;
  selfAid: string;
  peerAid: string;
  payload: JsonObject;
  targetDeviceId?: string;
  status: "pending" | "unknown" | "completed" | "failed";
  /** SDK 接受仅说明进入投递；delivered 或认证回包才能证明到达。 */
  deliveryStatus?: "accepted" | "sent" | "delivered" | "duplicate";
  createdAt: number;
  expiresAt: number;
  response?: JsonObject;
  replies?: AunPeerMessageReply[];
  /** 本机原生发起会话与交付状态不进入远端消息负载。 */
  origin?: AunMessageOrigin;
  replyDelivery?: { status: ReplyDeliveryStatus; updatedAt: number; error?: string };
  /** 仅按需查询返回实际附件，不写入消息账本。 */
  attachments?: AgentAttachment[];
}
export interface AunPeerMessagingPort {
  send(request: AunPeerMessageRequest): Promise<AunPeerMessageRecord>;
  /** attachmentOutput 只读取该已认证完成请求的附件，不接受任意文件引用。 */
  query(request: { selfAid: string; peerAid: string; requestId: string; attachmentOutput?: boolean }): Promise<AunPeerMessageRecord>;
}
const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const isAid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{2,255}$/.test(value);
const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
const validOrigin = (value: unknown): value is AunMessageOrigin => isObject(value) && value.agentPlugin === "workbuddy" && validId(value.nativeSessionId)
  && typeof value.bindingTime === "string" && value.bindingTime.length <= 512;
const key = (selfAid: string, requestId: string) => `${selfAid}\n${requestId}`;
/** 这两类请求都按 AID 级窗口收集各认证设备的回包，不能被首个结果结束。 */
export const isAunCollectionRequest = (payload: JsonObject): boolean => payload.type === "ability"
  && (payload.ability_path === "protocol/discover" || payload.ability_path === "device/status"
    && isObject(payload.params) && payload.params.action === "read");
const successfulDeliveryStatuses = new Set(["accepted", "sent", "delivered", "duplicate"]);
function errorCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  for (let current = error; current && !seen.has(current) && seen.size < 5;) {
    seen.add(current);
    const value = current as { code?: unknown; error_code?: unknown; cause?: unknown };
    const code = value.code ?? value.error_code;
    if ((typeof code === "string" || typeof code === "number") && String(code).length <= 128) return String(code);
    current = value.cause;
  }
  return undefined;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).filter(name => value[name] !== undefined).sort().map(name => `${JSON.stringify(name)}:${canonical(value[name])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** SDK 没有请求查询接口，宿主只查询本地已落账请求与认证回包。 */
export class AunPeerMessagingStore {
  private entries = new Map<string, AunPeerMessageRecord>();
  private writes: Promise<unknown> = Promise.resolve();
  private listeners = new Set<() => void>();
  private static readonly maxMessageBytes = 128 * 1024;
  private constructor(private readonly file: string, private readonly now: () => number, private readonly maxBytes: number, private readonly onRecord?: (record: AunPeerMessageRecord) => Promise<void>) {}

  static async open(file: string, options: { now?: () => number; maxBytes?: number; onRecord?: (record: AunPeerMessageRecord) => Promise<void> } = {}): Promise<AunPeerMessagingStore> {
    const maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 32 * 1024 * 1024) throw new Error("AUN 消息账本预算无效");
    const store = new AunPeerMessagingStore(file, options.now ?? Date.now, maxBytes, options.onRecord);
    let text: string;
    try {
      if ((await stat(file)).size > maxBytes) throw new Error("AUN 消息账本超过总字节预算，已停止发送");
      text = await readFile(file, "utf8");
      if (Buffer.byteLength(text) > maxBytes) throw new Error("AUN 消息账本超过总字节预算，已停止发送");
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return store; throw error; }
    let snapshot: { version?: unknown; entries?: unknown };
    try { snapshot = JSON.parse(text); } catch { throw new Error("AUN 消息账本损坏，已停止发送"); }
    if (snapshot?.version !== 1 || !Array.isArray(snapshot.entries)) throw new Error("AUN 消息账本格式无效，已停止发送");
    let recoveredPending = false;
    for (let value of snapshot.entries) {
      if (!isObject(value) || !validId(value.requestId) || !isAid(value.selfAid) || !isAid(value.peerAid) || !isObject(value.payload)
        || !["pending", "unknown", "completed", "failed"].includes(String(value.status)) || !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt)) throw new Error("AUN 消息账本记录无效，已停止发送");
      const entry = value as unknown as AunPeerMessageRecord;
      if (entry.origin !== undefined && !validOrigin(entry.origin) || entry.replyDelivery !== undefined && (!entry.origin || !isObject(entry.replyDelivery)
        || !["pending", "delivering", "delivered", "failed"].includes(entry.replyDelivery.status) || !Number.isSafeInteger(entry.replyDelivery.updatedAt)
        || entry.replyDelivery.error !== undefined && typeof entry.replyDelivery.error !== "string")) throw new Error("AUN 原生会话交付记录无效，已停止发送");
      if (entry.status === "pending" && entry.expiresAt <= store.now()) {
        value = { ...entry, status: isAunCollectionRequest(entry.payload) && entry.replies?.length ? "completed" : "unknown" };
        recoveredPending = true;
      }
      const recovered = value as unknown as AunPeerMessageRecord;
      if (store.entries.has(key(recovered.selfAid, recovered.requestId))) throw new Error("AUN 消息账本含重复请求");
      store.entries.set(key(recovered.selfAid, recovered.requestId), recovered);
    }
    if (recoveredPending) await store.persist(store.entries);
    return store;
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.writes.catch(() => undefined).then(run); this.writes = next; return next;
  }
  private async persist(next: Map<string, AunPeerMessageRecord>): Promise<void> {
    const data = `${JSON.stringify({ version: 1, entries: [...next.values()] })}\n`;
    if (Buffer.byteLength(data) > this.maxBytes) throw new Error("AUN 消息账本超过总字节预算，请管理员归档后继续");
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(data); await handle.sync(); }
      finally { await handle.close(); }
      const changed = [...next.values()].filter(entry => this.entries.get(key(entry.selfAid, entry.requestId)) !== entry);
      await rename(temporary, this.file); this.entries = next;
      for (const entry of changed) await this.onRecord?.(structuredClone(entry));
      for (const notify of this.listeners) notify();
    } finally { await rm(temporary, { force: true }); }
  }

  async send(input: AunPeerMessageRequest, send: (params: JsonObject) => Promise<unknown>): Promise<AunPeerMessageRecord> {
    if (!isAid(input.selfAid) || !isAid(input.peerAid) || !isObject(input.payload)) throw new Error("AUN 消息身份或正文无效");
    if (input.origin !== undefined && (!validOrigin(input.origin) || input.payload.type !== "text")) throw new Error("AUN 原始会话无效");
    const origin = input.origin && structuredClone(input.origin);
    const payload = JSON.parse(JSON.stringify(input.payload)) as JsonObject;
    const requestId = input.requestId ?? (typeof payload.request_id === "string" ? payload.request_id : typeof payload.call_id === "string" ? payload.call_id : `task-${randomUUID()}`);
    // 遵循通用消息关联约定；已有显式 requestId 的旧调用保持原 payload，避免改变既有派活契约。
    if (input.requestId === undefined && payload.type === "text" && payload.request_id === undefined) payload.request_id = requestId;
    if (Buffer.byteLength(JSON.stringify(payload)) > AunPeerMessagingStore.maxMessageBytes) throw new Error("AUN 消息正文超过 128 KiB");
    const ttl = input.ttlSeconds ?? (typeof payload.ttl === "number" ? payload.ttl : 300);
    if (!validId(requestId) || payload.type === "text" && payload.request_id !== undefined && payload.request_id !== requestId
      || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > (payload.type === "ability" ? 3600 : 86400) || (input.targetDeviceId !== undefined && !validId(input.targetDeviceId)) || isAunCollectionRequest(payload) && input.targetDeviceId !== undefined) throw new Error("AUN 请求标识、TTL 或设备无效");
    const prepared = await this.serial(async () => {
      const existing = this.entries.get(key(input.selfAid, requestId)) ?? [...this.entries.values()].find(item => item.selfAid === input.selfAid && item.peerAid === input.peerAid && payload.operation_id && item.payload.operation_id === payload.operation_id);
      if (existing) {
        if (existing.peerAid !== input.peerAid || existing.targetDeviceId !== input.targetDeviceId || canonical(existing.payload) !== canonical(payload)
          || canonical(existing.origin) !== canonical(origin)) throw new Error("AUN 请求幂等内容冲突");
        const retryInteraction = ["pending", "unknown"].includes(existing.status) && this.now() < existing.expiresAt
          && payload.type === "text" && payload.text === "" && payload.request_id === requestId && isInteractionResponse(payload.interaction_response)
          && payload.interaction_response.responseId === requestId;
        if (!retryInteraction) return { entry: structuredClone(existing), created: false };
        const next = new Map(this.entries); next.set(key(input.selfAid, requestId), { ...existing, status: "pending" }); await this.persist(next);
        return { entry: structuredClone(existing), created: true };
      }
      if (this.entries.size >= 4096) throw new Error("AUN 消息账本已满，请管理员归档后继续");
      const now = this.now();
      const sentAt = typeof payload.sent_at === "number" ? Math.min(now, payload.sent_at) : now;
      const expiresAt = sentAt + ttl * 1000;
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error("AUN 请求已超过 TTL");
      const entry: AunPeerMessageRecord = { requestId, selfAid: input.selfAid, peerAid: input.peerAid, payload, targetDeviceId: input.targetDeviceId, status: "pending", createdAt: now, expiresAt,
        ...(origin ? { origin } : {}) };
      const next = new Map(this.entries); next.set(key(input.selfAid, requestId), entry); await this.persist(next);
      return { entry: structuredClone(entry), created: true };
    });
    if (prepared.created) {
      try {
        const receipt = await send({ to: input.peerAid, payload, encrypt: true, ...(input.targetDeviceId ? { device_id: input.targetDeviceId } : {}) });
        const status = isObject(receipt) && typeof receipt.status === "string" ? receipt.status : undefined;
        if (!status || !successfulDeliveryStatuses.has(status)) {
          const code = isObject(receipt) ? errorCode(receipt) : undefined;
          const message = isObject(receipt) && typeof receipt.error_msg === "string" ? `：${receipt.error_msg}` : "";
          const error = new Error(`AUN message.send 未确认成功${status ? `，状态 ${status}` : "，缺少投递状态"}${message}`) as Error & { code?: string };
          error.code = code ?? (status ? `AUN_SEND_${status.toUpperCase()}` : "AUN_SEND_STATUS_MISSING");
          throw error;
        }
        await this.serial(async () => {
          const current = this.entries.get(key(input.selfAid, requestId))!;
          const next = new Map(this.entries);
          next.set(key(input.selfAid, requestId), { ...current, deliveryStatus: status as AunPeerMessageRecord["deliveryStatus"] });
          await this.persist(next);
        });
      } catch (error) {
        await this.serial(async () => {
          const current = this.entries.get(key(input.selfAid, requestId))!;
          if (current.status !== "pending") return;
          const next = new Map(this.entries); next.set(key(input.selfAid, requestId), { ...current, status: "unknown" }); await this.persist(next);
        });
        const failure = new Error(`AUN 消息发送失败，状态未知：${errorDetails(error)}`, { cause: error }) as Error & {
          code?: string; requestId?: string; selfAid?: string; peerAid?: string; status?: "unknown";
        };
        failure.code = errorCode(error);
        failure.requestId = requestId;
        failure.selfAid = input.selfAid;
        failure.peerAid = input.peerAid;
        failure.status = "unknown";
        throw failure;
      }
    }
    const query = () => this.query({ selfAid: input.selfAid, peerAid: input.peerAid, requestId });
    const waitMs = Math.max(0, Math.min(input.waitMs ?? 0, 30_000));
    const deadline = Date.now() + waitMs;
    let value = await query();
    while (waitMs && value.status === "pending" && Date.now() < deadline) {
      if (value.response?.role === "ack") break;
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); this.listeners.delete(done); resolve(); };
        const timer = setTimeout(done, Math.max(1, Math.min(deadline - Date.now(), value.expiresAt - this.now())));
        this.listeners.add(done);
      });
      value = await query();
    }
    return value;
  }

  query(input: { selfAid: string; peerAid: string; requestId: string }): Promise<AunPeerMessageRecord> {
    return this.serial(async () => {
      const current = this.entries.get(key(input.selfAid, input.requestId));
      if (!current || current.peerAid !== input.peerAid) throw new Error("本地 AUN 请求不存在或不属于该对端");
      if (current.status === "pending" && this.now() >= current.expiresAt) {
        const next = new Map(this.entries);
        const entry = { ...current, status: isAunCollectionRequest(current.payload) && current.replies?.length ? "completed" as const : "unknown" as const };
        next.set(key(input.selfAid, input.requestId), entry); await this.persist(next); return structuredClone(entry);
      }
      return structuredClone(current);
    });
  }

  async queryOrigin(selfAid: string, requestId: string, origin: AunMessageOrigin): Promise<AunPeerMessageRecord | undefined> {
    const peerAid = await this.serial(async () => {
      const entry = this.entries.get(key(selfAid, requestId));
      return entry?.origin && canonical(entry.origin) === canonical(origin) ? entry.peerAid : undefined;
    });
    return peerAid ? this.query({ selfAid, peerAid, requestId }) : undefined;
  }

  pendingReplyDeliveries(): Promise<AunPeerMessageRecord[]> {
    return this.serial(async () => structuredClone([...this.entries.values()].filter(entry => entry.origin && ["completed", "failed"].includes(entry.status)
      && (!entry.replyDelivery || ["pending", "delivering"].includes(entry.replyDelivery.status)))));
  }

  setReplyDelivery(input: { selfAid: string; peerAid: string; requestId: string }, status: ReplyDeliveryStatus, error?: string): Promise<void> {
    return this.serial(async () => {
      const current = this.entries.get(key(input.selfAid, input.requestId));
      if (!current?.origin || current.peerAid !== input.peerAid || !["completed", "failed"].includes(current.status)) throw new Error("原生会话交付的原请求无效");
      const next = new Map(this.entries);
      next.set(key(input.selfAid, input.requestId), { ...current, replyDelivery: { status, updatedAt: this.now(), ...(error ? { error: error.slice(0, 1024) } : {}) } });
      await this.persist(next);
    });
  }

  accept(selfAid: string, value: unknown): Promise<boolean> {
    return this.serial(async () => {
      if (!isObject(value) || value.encrypted !== true || !isObject(value.payload) || value.group_id !== undefined || value.group_aid !== undefined || value.chat_type === "group" || value.to !== undefined && value.to !== selfAid) return false;
      const envelope = isObject(value.envelope) ? value.envelope : undefined;
      const peerAid = typeof value.from === "string" ? value.from : envelope?.from;
      if (!isAid(peerAid) || (envelope?.from !== undefined && envelope.from !== peerAid) || envelope?.to !== undefined && envelope.to !== selfAid || envelope?.group_id !== undefined || envelope?.group_aid !== undefined || envelope?.chat_type === "group") return false;
      const payload = value.payload;
      const senderDeviceId = typeof value.sender_device_id === "string" ? value.sender_device_id : undefined;
      const hintedRequestId = payload.type === "ability" && ["result", "ack"].includes(String(payload.role)) ? payload.call_id : payload.request_id ?? payload.thread_id;
      if (typeof hintedRequestId !== "string") return false;
      const current = this.entries.get(key(selfAid, hintedRequestId));
      if (!current || current.peerAid !== peerAid || current.status === "completed" || current.status === "failed" || isAunCollectionRequest(current.payload) && this.now() >= current.expiresAt || (current.targetDeviceId && current.targetDeviceId !== senderDeviceId)) return false;
      const requestId = current.requestId;
      const expected = current.payload;
      if (expected.type === "ability") {
        if (payload.type !== "ability" || !["result", "ack"].includes(String(payload.role)) || ["call_id", "operation_id", "ability_path", "definition_id"].some(field => expected[field] !== payload[field])) return false;
        if (typeof payload.execution_state !== "string" || isAunCollectionRequest(expected) && (!senderDeviceId || payload.role !== "result")) return false;
        if (payload.role === "ack" ? !["pending", "pending_confirmation", "executing", "accepted"].includes(payload.execution_state) || payload.result !== undefined || payload.ok === false : typeof payload.ok !== "boolean") return false;
      } else {
        if (expected.type !== "text" || expected.thread_id !== payload.thread_id) return false;
        if (payload.type === "text") { if (typeof payload.text !== "string") return false; }
        else if (!["file", "image", "video"].includes(String(payload.type)) || payload.role !== "reply"
          || !Array.isArray(payload.attachments) || !payload.attachments.length) return false;
        if (payload.attachments !== undefined) {
          try {
            if (payload.role !== "reply" || !Array.isArray(payload.attachments) || payload.attachments.length > MAX_ATTACHMENTS
              || payload.attachments.map(parseAunAttachment).some(ref => ref.ownerAid !== peerAid)) return false;
          } catch { return false; }
        }
      }
      if (Buffer.byteLength(JSON.stringify(payload)) > AunPeerMessagingStore.maxMessageBytes) return false;
      const replies = current.replies ?? [];
      if (replies.some(reply => reply.senderDeviceId === senderDeviceId && canonical(reply.payload) === canonical(payload))) return true;
      if (replies.length >= (expected.type === "text" ? 1024 : 64)) return false;
      const textTerminal = expected.type === "text" && payload.type === "text" && payload.role === "reply" && ["completed", "failed"].includes(String(payload.reply_state));
      const terminal = expected.type === "ability" && !isAunCollectionRequest(expected) && !["pending", "pending_confirmation", "executing", "accepted"].includes(String(payload.execution_state));
      const entry: AunPeerMessageRecord = { ...current, response: payload, replies: [...replies, { payload, senderDeviceId, receivedAt: this.now() }],
        ...(textTerminal && current.origin ? { replyDelivery: { status: "pending" as const, updatedAt: this.now() } } : {}),
        status: textTerminal ? payload.reply_state === "completed" ? "completed" : "failed"
          : terminal ? payload.ok === true && ["completed", "succeeded"].includes(String(payload.execution_state)) ? "completed" : payload.ok === false ? "failed" : "unknown" : current.status };
      const next = new Map(this.entries); next.set(key(selfAid, requestId), entry); await this.persist(next); return true;
    });
  }
}
