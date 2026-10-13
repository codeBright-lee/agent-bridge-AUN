export interface NormalizedAunMessage {
  peerId: string;
  messageId?: string;
  text: string;
  threadId?: string;
}

export function extractAunText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object") return "";
  const text = (payload as Record<string, unknown>).text;
  return typeof text === "string" ? text : "";
}

export function isAllowedSender(sender: string, allowFrom?: string): boolean {
  const rules = (allowFrom ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  return rules.length === 0 || rules.includes(sender);
}

export function normalizeAunMessage(payload: unknown, selfAid: string, allowFrom?: string): NormalizedAunMessage | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const data = payload as Record<string, unknown>;
  const peerId = typeof data.from === "string" ? data.from.trim() : "";
  if (!peerId || peerId === selfAid || !isAllowedSender(peerId, allowFrom)) return undefined;
  const text = extractAunText(data.payload);
  if (!text.trim()) return undefined;
  const messageId = typeof data.message_id === "string" ? data.message_id : undefined;
  const body = data.payload && typeof data.payload === "object" ? data.payload as Record<string, unknown> : {};
  const threadId = typeof body.thread_id === "string" ? body.thread_id : undefined;
  return { peerId, ...(messageId ? { messageId } : {}), text, ...(threadId ? { threadId } : {}) };
}

export class DuplicateTracker {
  private readonly ids = new Map<string, number>();
  constructor(private readonly limit = 10000, private readonly ttlMs = 5 * 60 * 1000) {}
  add(id: string, now = Date.now()): boolean {
    if (!id) return true;
    const seen = this.ids.get(id);
    if (seen !== undefined && now - seen < this.ttlMs) return false;
    this.ids.delete(id);
    this.ids.set(id, now);
    while (this.ids.size > this.limit) this.ids.delete(this.ids.keys().next().value as string);
    return true;
  }
}
