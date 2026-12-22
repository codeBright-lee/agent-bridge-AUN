import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentAttachment, AgentResponse } from "./agent";
import type { AunPeerMessageRecord } from "./plugins/aun/peer-messaging";

type Usage = { credits: number; originalCredits?: number; source: string; conversationId?: string; messageId?: string; items?: Array<{ messageId: string; credits: number; originalCredits?: number }> };
export interface CallRecord {
  id: string; startedAt: string; endedAt?: string; durationMs?: number;
  direction: "inbound" | "outbound" | "local"; channel: string; pluginId: string;
  executionPluginId?: string; peerAid?: string; agentAid?: string; requestId?: string; threadId?: string; sessionId?: string; abilityPath?: string;
  status: "running" | "completed" | "failed" | "unknown" | "waiting";
  request: string; response?: string; error?: string; requestTruncated?: boolean; responseTruncated?: boolean;
  usage?: Usage;
  attachments?: Array<{ filename: string; contentType: string; sizeBytes: number }>;
}
export type CallInput = Pick<CallRecord, "direction" | "channel" | "pluginId" | "request"> & Partial<Pick<CallRecord, "peerAid" | "agentAid" | "requestId" | "threadId" | "sessionId" | "abilityPath">>;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_CALLS = 4096;
const BODY_LIMIT = 60_000;
const validNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const bounded = (text: string) => text.slice(0, BODY_LIMIT);
const metadata = (items: readonly AgentAttachment[]) => items.slice(0, 16).map(item => {
  const value = item as AgentAttachment & { content_type?: unknown; size_bytes?: unknown };
  const filename = typeof value.filename === "string" ? value.filename : "未命名附件";
  const contentType = typeof value.contentType === "string" ? value.contentType : typeof value.content_type === "string" ? value.content_type : "未知类型";
  const sizeBytes = typeof value.data?.byteLength === "number" ? value.data.byteLength : typeof value.size_bytes === "number" && Number.isSafeInteger(value.size_bytes) ? value.size_bytes : 0;
  return { filename: filename.slice(0, 512), contentType: contentType.slice(0, 256), sizeBytes };
});

/** 一次执行一条记录；正文只存本机，不进入远端消息和普通运行日志。 */
export class CallHistory {
  private readonly active = new AsyncLocalStorage<CallRecord>();
  private entries: CallRecord[] = [];
  private loading?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  constructor(private readonly file: string, private readonly reportError: (error: unknown) => void = () => {}) {}

  private report(error: unknown): void {
    try { this.reportError(error); } catch { /* 记录诊断不能再次影响业务调用。 */ }
  }

  private async saveSafely(record: CallRecord): Promise<void> {
    try { await this.save(record); }
    catch (error) { this.report(error); }
  }

  private ready(): Promise<void> {
    return this.loading ??= (async () => {
      let raw: string;
      try {
        if ((await stat(this.file)).size > MAX_BYTES) throw new Error("通话记录超过存储上限，原文件已保留");
        raw = await readFile(this.file, "utf8");
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      const saved = JSON.parse(raw);
      if (saved?.version !== 1 || !Array.isArray(saved.calls) || saved.calls.length > MAX_CALLS || saved.calls.some((item: CallRecord) => !item || typeof item.id !== "string" || typeof item.startedAt !== "string" || !Number.isFinite(Date.parse(item.startedAt)) || typeof item.request !== "string" || !["inbound", "outbound", "local"].includes(item.direction) || !["running", "completed", "failed", "unknown", "waiting"].includes(item.status))) throw new Error("通话记录格式无效，原文件已保留");
      this.entries = saved.calls.map((item: CallRecord) => item.status === "running" ? { ...item, status: "unknown", error: "后台在执行结束前停止，结果未知" } : item);
    })();
  }

  private save(record: CallRecord): Promise<void> {
    const copy = structuredClone(record);
    const pending = this.writes.catch(() => undefined).then(async () => {
      await this.ready();
      const next = this.entries.filter(item => item.id !== copy.id).concat(copy).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      // shortcut: 原子快照保留最近 4096 条、最多 32 MiB；需要长期审计时再提供归档存储。
      let encoded = JSON.stringify({ version: 1, calls: next });
      while (next.length > MAX_CALLS || Buffer.byteLength(encoded) > MAX_BYTES) {
        const oldest = next.findIndex(item => item.id !== copy.id && item.status !== "running");
        if (oldest < 0) throw new Error("通话记录存储已满，当前执行记录均未结束");
        next.splice(oldest, 1); encoded = JSON.stringify({ version: 1, calls: next });
      }
      await mkdir(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, encoded, { mode: 0o600 }); await rename(temporary, this.file); }
      finally { await rm(temporary, { force: true }); }
      this.entries = next;
    });
    this.writes = pending;
    return pending;
  }

  observe(value: unknown, pluginId?: string): void {
    const current = this.active.getStore();
    if (!current || !value || typeof value !== "object") return;
    const result = value as Partial<AgentResponse>;
    if (pluginId) current.executionPluginId = pluginId;
    if (typeof result.text === "string") { current.response = bounded(result.text); current.responseTruncated = result.text.length > BODY_LIMIT; }
    if (typeof result.sessionId === "string") current.sessionId = result.sessionId.slice(0, 512);
    if (result.interaction) current.status = "waiting";
    if (result.attachments?.length) current.attachments = metadata(result.attachments);
    this.observeUsage((result as { usage?: Usage }).usage);
  }

  observeUsage(usage: Usage | undefined): void {
    const current = this.active.getStore();
    if (!current || !usage || !validNumber(usage.credits) || usage.source !== "workbuddy") return;
    const clean: Usage = { credits: usage.credits, source: usage.source };
    if (validNumber(usage.originalCredits)) clean.originalCredits = usage.originalCredits;
    for (const key of ["conversationId", "messageId"] as const) if (typeof usage[key] === "string") clean[key] = usage[key]!.slice(0, 512);
    if (Array.isArray(usage.items)) clean.items = usage.items.slice(0, 100).filter(item => typeof item.messageId === "string" && validNumber(item.credits)).map(item => ({ messageId: item.messageId.slice(0, 512), credits: item.credits, ...(validNumber(item.originalCredits) ? { originalCredits: item.originalCredits } : {}) }));
    current.usage = clean;
  }

  result(result: { status?: "completed" | "failed" | "unknown"; text?: string; error?: string }): void {
    const current = this.active.getStore();
    if (!current) return;
    if (result.status) current.status = result.status;
    if (typeof result.text === "string") { current.response = bounded(result.text); current.responseTruncated = result.text.length > BODY_LIMIT; }
    if (typeof result.error === "string") current.error = bounded(result.error);
  }

  async track<T>(input: CallInput, work: () => Promise<T>): Promise<T> {
    if (this.active.getStore()) { const result = await work(); this.observe(result, input.pluginId); return result; }
    const started = Date.now();
    const record: CallRecord = { ...input, id: randomUUID(), startedAt: new Date(started).toISOString(), status: "running", request: bounded(input.request), ...(input.request.length > BODY_LIMIT ? { requestTruncated: true } : {}) };
    await this.saveSafely(record);
    return this.active.run(record, async () => {
      try {
        const result = await work(); this.observe(result);
        if (record.status === "running") record.status = "completed";
        return result;
      } catch (error) {
        record.status = "failed"; record.error = bounded(error instanceof Error ? error.message : String(error));
        throw error;
      } finally { record.endedAt = new Date().toISOString(); record.durationMs = Math.max(0, Date.now() - started); await this.saveSafely(record); }
    });
  }

  async recordPeer(record: AunPeerMessageRecord, pluginId = "aun"): Promise<void> {
    const payload = record.payload;
    const replies = (record.replies ?? []).filter(item => item.payload.role !== "ack");
    const terminal = record.status !== "pending";
    const end = replies.at(-1)?.receivedAt ?? (terminal ? Date.now() : undefined);
    const request = typeof payload.text === "string" ? payload.text : JSON.stringify(payload);
    const response = replies.map(item => typeof item.payload.text === "string" ? item.payload.text : JSON.stringify(item.payload.result ?? item.payload)).join("\n\n");
    await this.saveSafely({ id: createHash("sha256").update(JSON.stringify([record.selfAid, record.requestId])).digest("hex"),
      direction: "outbound", channel: "aun", pluginId, agentAid: record.selfAid, peerAid: record.peerAid, requestId: record.requestId,
      startedAt: new Date(record.createdAt).toISOString(), status: record.status === "pending" ? "running" : record.status,
      request: bounded(request), ...(request.length > BODY_LIMIT ? { requestTruncated: true } : {}),
      ...(replies.length ? { response: bounded(response), ...(response.length > BODY_LIMIT ? { responseTruncated: true } : {}) } : {}),
      ...(typeof payload.thread_id === "string" ? { threadId: payload.thread_id.slice(0, 512) } : {}),
      ...(record.origin ? { sessionId: record.origin.nativeSessionId } : {}),
      ...(terminal && end !== undefined ? { endedAt: new Date(end).toISOString(), durationMs: Math.max(0, end - record.createdAt) } : {}) });
  }

  async page(page = 1) {
    if (!Number.isSafeInteger(page) || page < 1) throw new Error("通话记录页码无效");
    await this.ready(); await this.writes;
    const pageSize = 25, ordered = [...this.entries].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const calls = ordered.slice((page - 1) * pageSize, page * pageSize).map(({ request, response, error: _error, ...item }) => ({ ...item, requestPreview: request.slice(0, 160), responsePreview: response?.slice(0, 160) }));
    return { calls, page, pageSize, total: ordered.length, hasNext: page * pageSize < ordered.length };
  }

  async get(id: string): Promise<CallRecord | undefined> {
    await this.ready(); await this.writes;
    const record = this.entries.find(item => item.id === id);
    return record && structuredClone(record);
  }
}
