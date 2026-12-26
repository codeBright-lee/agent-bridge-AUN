import { AID_PATTERN } from "../../aid-pattern";
import { isAunReply } from "./messages";

export interface NormalizedAunGroupMessage {
  groupAid: string;
  senderAid: string;
  encrypted: boolean;
  threadId?: string;
  messageId?: string;
  payload: Record<string, unknown>;
}

export type NormalizeGroupAid = (raw: unknown) => string;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const chatTypes = new Set(["text", "quote", "image", "video", "voice", "audio", "file", "json", "merge", "link", "location", "personal_card", "contact.request.response"]);
const mentionKeys = new Set(["aid", "scope", "display", "offset", "length"]);

export function aunGroupMentionDecision(event: Record<string, unknown>, selfAid: string, text: string): { text: string; mentionMode: "disabled" | "mention-only"; reason?: string } {
  const body = event.payload as Record<string, unknown>;
  const mentionMode = [event.mention_mode, body.mention_mode].find((value): value is "disabled" | "mention-only" => value === "disabled" || value === "mention-only") ?? "disabled";
  const raw = body.mentions === undefined ? [] : body.mentions;
  const invalid = () => ({ text, mentionMode, reason: "提及字段无效" });
  if (!Array.isArray(raw)) return invalid();
  let mentioned = false;
  for (const entry of raw) {
    if (!isRecord(entry) || Object.keys(entry).some(key => !mentionKeys.has(key))
      || Object.hasOwn(entry, "aid") === Object.hasOwn(entry, "scope")
      || Object.hasOwn(entry, "aid") && (typeof entry.aid !== "string" || !AID_PATTERN.test(entry.aid))
      || Object.hasOwn(entry, "scope") && entry.scope !== "all"
      || Object.hasOwn(entry, "display") && typeof entry.display !== "string"
      || ["offset", "length"].some(key => Object.hasOwn(entry, key) && (!Number.isSafeInteger(entry[key]) || Number(entry[key]) < 0))) return invalid();
    mentioned ||= entry.aid === selfAid || entry.scope === "all";
  }
  // 客户端可用友好名称展示 @，命令目标仍只认结构化 mentions。
  const command = text.trim().replace(/^(?:@[^\s]+\s+)+(?=\/)/u, "")
    .replace(/(^|\s)@[\w.-]+(?=$|\s|[.,!?;:，。！？；：]|[\u4e00-\u9fff])/g, "$1").trim();
  const slash = command.startsWith("/");
  const reason = !mentioned && (slash || mentionMode === "mention-only")
    ? slash ? "群命令未结构化提及本机或全体" : "提及模式下未提及本机或全体" : undefined;
  return { text: slash ? command : text, mentionMode, ...(reason ? { reason } : {}) };
}

export function parseAunGroupMessage(value: unknown, selfAid: string, normalizeGroupAid: NormalizeGroupAid): NormalizedAunGroupMessage | undefined {
  if (!isRecord(value) || !isRecord(value.envelope) || !isRecord(value.payload) || !AID_PATTERN.test(selfAid)) return undefined;
  const envelope = value.envelope;
  const rawGroupId = envelope.group_id;
  const senderAid = envelope.from;
  if (typeof rawGroupId !== "string" || typeof senderAid !== "string" || !AID_PATTERN.test(senderAid)
    || senderAid === selfAid || typeof envelope.encrypted !== "boolean") return undefined;

  const groupAid = normalizeGroupAid(rawGroupId);
  if (typeof groupAid !== "string" || !AID_PATTERN.test(groupAid)) return undefined;
  for (const field of ["group_id", "group_aid"] as const) {
    if (value[field] !== undefined && (typeof value[field] !== "string" || normalizeGroupAid(value[field]) !== groupAid)) return undefined;
    if (envelope[field] !== undefined && (typeof envelope[field] !== "string" || normalizeGroupAid(envelope[field]) !== groupAid)) return undefined;
  }
  for (const field of ["from", "from_aid", "sender_aid"] as const) {
    if (value[field] !== undefined && value[field] !== senderAid) return undefined;
  }
  if (value.encrypted !== undefined && value.encrypted !== envelope.encrypted) return undefined;
  if (typeof value.message_id !== "string" || !value.message_id.trim() || isAunReply(value.payload)) return undefined;
  // 群操作卡片和控制事件留在 SDK 事件流，不将其展示正文当作新任务。
  if (value.payload.type !== undefined && (typeof value.payload.type !== "string" || !chatTypes.has(value.payload.type))) return undefined;

  const rawThreadId = value.payload.thread_id;
  if (rawThreadId !== undefined && typeof rawThreadId !== "string") return undefined;
  return {
    groupAid,
    senderAid,
    encrypted: envelope.encrypted,
    ...(typeof rawThreadId === "string" && rawThreadId ? { threadId: rawThreadId } : {}),
    messageId: value.message_id,
    payload: value.payload,
  };
}

export function aunGroupConversationKey(selfAid: string, message: Pick<NormalizedAunGroupMessage, "groupAid" | "threadId">): string {
  return JSON.stringify([selfAid, "group", message.groupAid, message.threadId || ""]);
}
