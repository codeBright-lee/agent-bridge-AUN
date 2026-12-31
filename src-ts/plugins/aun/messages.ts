import { parseAunAttachment, type AunAttachmentReference } from "./attachments";
import { MAX_ATTACHMENTS } from "../../attachments";

export interface NormalizedAunMessage {
  peerId: string;
  messageId?: string;
  text: string;
  requestId?: string;
  taskBoundInteraction?: boolean;
  inputMode?: "interrupt" | "follow_up" | "steer";
  threadId?: string;
  topicName?: string;
  topicStatus?: unknown;
  attachments?: AunAttachmentReference[];
  attachmentError?: string;
}

export function isAunReply(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const body = payload as Record<string, unknown>;
  return ["reply", "response", "assistant", "result", "ack"].includes(String(body.role))
    || ["error", "notice", "event", "topic-renamed", "tool_call", "tool_result", "thought", "status", "task.status"].includes(String(body.type));
}

export function normalizeAunMessage(payload: unknown, selfAid: string, allowFrom?: string): NormalizedAunMessage | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const data = payload as Record<string, unknown>;
  const peerId = typeof data.from === "string" ? data.from.trim() : "";
  const rules = (allowFrom ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!peerId || peerId === selfAid || (rules.length > 0 && !rules.includes("*") && !rules.includes(peerId))) return undefined;
  const body = data.payload && typeof data.payload === "object" ? data.payload as Record<string, unknown> : {};
  // 自动回复只展示或由请求账本收集，转为新任务会导致两个 Agent 循环互答。
  if (isAunReply(body)) return undefined;
  const text = typeof data.payload === "string" ? data.payload : typeof body.text === "string" ? body.text : "";
  let attachments: AunAttachmentReference[] = [];
  let attachmentError: string | undefined;
  if (body.attachments !== undefined) {
    try {
      if (!Array.isArray(body.attachments)) throw new Error("AUN 附件列表无效");
      if (body.attachments.length > MAX_ATTACHMENTS) throw new Error("单条消息最多包含 8 个附件");
      attachments = body.attachments.map((item) => {
        const ref = parseAunAttachment(item);
        if (!ref.token && ref.ownerAid !== peerId) throw new Error("AUN 附件所有者必须是消息对端，第三方对象需要显式分享令牌");
        return ref;
      });
    } catch (error) { attachments = []; attachmentError = error instanceof Error ? error.message : "AUN 附件引用无效"; }
  }
  if (!text.trim() && !attachments.length && !attachmentError) return undefined;
  return {
    peerId,
    ...(typeof data.message_id === "string" ? { messageId: data.message_id } : {}),
    text,
    ...(typeof body.request_id === "string" ? { requestId: body.request_id } : {}),
    ...(body.interaction_mode === "task-bound" ? { taskBoundInteraction: true } : {}),
    ...(["interrupt", "follow_up", "steer"].includes(String(body.input_mode)) ? { inputMode: body.input_mode as NormalizedAunMessage["inputMode"] } : {}),
    ...(typeof body.thread_id === "string" ? { threadId: body.thread_id } : {}),
    ...(typeof body.topicName === "string" ? { topicName: body.topicName } : {}),
    ...(body.topicStatus !== undefined ? { topicStatus: body.topicStatus } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(attachmentError ? { attachmentError } : {}),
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
