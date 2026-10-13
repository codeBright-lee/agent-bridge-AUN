export interface NormalizedAunMessage {
  peerId: string;
  messageId?: string;
  text: string;
  threadId?: string;
}

export function normalizeAunMessage(payload: unknown, selfAid: string, allowFrom?: string): NormalizedAunMessage | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const data = payload as Record<string, unknown>;
  const peerId = typeof data.from === "string" ? data.from.trim() : "";
  const rules = (allowFrom ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!peerId || peerId === selfAid || (rules.length > 0 && !rules.includes(peerId))) return undefined;
  const body = data.payload && typeof data.payload === "object" ? data.payload as Record<string, unknown> : {};
  const text = typeof data.payload === "string" ? data.payload : typeof body.text === "string" ? body.text : "";
  if (!text.trim()) return undefined;
  return {
    peerId,
    ...(typeof data.message_id === "string" ? { messageId: data.message_id } : {}),
    text,
    ...(typeof body.thread_id === "string" ? { threadId: body.thread_id } : {}),
  };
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
