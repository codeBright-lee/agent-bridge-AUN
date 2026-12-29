import { AID_PATTERN } from "../../aid-pattern";
import { isAunReply } from "./messages";
import { aunLogId } from "./peer-messaging";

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
const chatTypes = new Set(["text", "quote", "image", "video", "voice", "file", "json", "merge", "link", "location", "personal_card", "contact.request.response"]);
const mentionKeys = new Set(["aid", "scope", "display", "offset", "length"]);

/** 仅提取 SDK 消息标识，正文、附件与 SDK 错误原文不进入日志。 */
export function aunGroupLogFields(value: unknown): Record<string, unknown> {
  const event = isRecord(value) ? value : {};
  const inline = isRecord(event.inline_message) ? event.inline_message : {};
  const envelope = isRecord(event.envelope) ? event.envelope : {};
  const seq = event.seq ?? envelope.seq ?? inline.seq;
  return {
    groupAid: aunLogId(envelope.group_aid) ?? aunLogId(event.group_aid) ?? aunLogId(envelope.group_id) ?? aunLogId(event.group_id),
    senderAid: aunLogId(envelope.from) ?? aunLogId(event.from) ?? aunLogId(event.sender_aid) ?? aunLogId(inline.from),
    messageId: aunLogId(event.message_id) ?? aunLogId(envelope.message_id) ?? aunLogId(inline.message_id),
    seq: Number.isSafeInteger(seq) ? seq : undefined,
    hasEnvelope: isRecord(event.envelope),
  };
}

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
  // 只清理命令前缀的展示标签，参数中的 @token 必须保留；命令目标仍只认结构化 mentions。
  const command = text.trim().replace(/^(?:@[^\s]+\s+)+(?=\/)/u, "");
  const slash = command.startsWith("/");
  const reason = !mentioned && (slash || mentionMode === "mention-only")
    ? slash ? "群命令未结构化提及本机或全体" : "提及模式下未提及本机或全体" : undefined;
  return { text: slash ? command : text, mentionMode, ...(reason ? { reason } : {}) };
}

export function parseAunGroupMessage(value: unknown, selfAid: string, normalizeGroupAid: NormalizeGroupAid, onIgnored?: (reason: string) => void): NormalizedAunGroupMessage | undefined {
  const ignore = (reason: string) => { onIgnored?.(reason); return undefined; };
  if (!isRecord(value) || !isRecord(value.envelope)) return ignore("缺少 SDK 群消息信封");
  if (!isRecord(value.payload)) return ignore("群消息载荷无效");
  const envelope = value.envelope;
  const rawGroupId = envelope.group_id;
  const senderAid = envelope.from;
  if (!AID_PATTERN.test(selfAid) || typeof rawGroupId !== "string" || typeof senderAid !== "string"
    || !AID_PATTERN.test(senderAid) || typeof envelope.encrypted !== "boolean") return ignore("SDK 群消息信封无效");
  if (senderAid === selfAid) return ignore("本身份发出的群消息");

  const groupAid = normalizeGroupAid(rawGroupId);
  if (typeof groupAid !== "string" || !AID_PATTERN.test(groupAid)) return ignore("群标识无效");
  for (const field of ["group_id", "group_aid"] as const) {
    if (value[field] !== undefined && (typeof value[field] !== "string" || normalizeGroupAid(value[field]) !== groupAid)) return ignore("群标识与信封不一致");
    if (envelope[field] !== undefined && (typeof envelope[field] !== "string" || normalizeGroupAid(envelope[field]) !== groupAid)) return ignore("信封中的群标识不一致");
  }
  for (const field of ["from", "from_aid", "sender_aid"] as const) {
    if (value[field] !== undefined && value[field] !== senderAid) return ignore("发言人与信封不一致");
  }
  if (value.encrypted !== undefined && value.encrypted !== envelope.encrypted) return ignore("加密状态与信封不一致");
  if (typeof value.message_id !== "string" || !value.message_id.trim()) return ignore("缺少群消息标识");
  if (isAunReply(value.payload)) return ignore("自动回复或通知");
  // 群操作卡片和控制事件留在 SDK 事件流，不将其展示正文当作新任务。
  if (value.payload.type !== undefined && (typeof value.payload.type !== "string" || !chatTypes.has(value.payload.type))) return ignore("载荷类型不用于群对话");

  const rawThreadId = value.payload.thread_id;
  if (rawThreadId !== undefined && typeof rawThreadId !== "string") return ignore("群话题标识无效");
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
