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
