import type { SessionHistorySession } from "../../session-history";

/** AUN 话题协议只在插件边界内实现，不依赖外部 Agent 的运行时。 */
// active/closed/archived 是当前协议状态；后三个旧值仅为读取旧存储和旧客户端保留。
export const topicStatuses = ["active", "closed", "archived", "pending", "in_progress", "completed"] as const;
export type TopicStatus = typeof topicStatuses[number];
export class AunThreadError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export const isTopicAid = (value: unknown): value is string => typeof value === "string"
  && value.split(".").length >= 2 && value.split(".").every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]*[a-zA-Z0-9])?$/.test(label));
export const isTopicId = (value: unknown): boolean => typeof value === "string"
  && /^thread-(?:[0-9]+-[0-9a-f]{4}-[0-9a-f]{4}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(value);
/** 关系菜单把 AID 放进字符串键；只在这个 URL 风格字段中编码。 */
export function topicPeerKey(peer: string): string {
  if (!isTopicAid(peer)) throw new AunThreadError("INVALID_ARGUMENT", "需要有效的对端 AID");
  return `aun#${encodeURIComponent(peer)}`;
}
export function topicPeer(value: string): string {
  let peer: string;
  try { peer = value.startsWith("aun#") ? decodeURIComponent(value.slice(4)) : value.replace(/^@/, ""); }
  catch { throw new AunThreadError("INVALID_ARGUMENT", "对端 AID 的 URL 编码无效"); }
  if (!isTopicAid(peer)) throw new AunThreadError("INVALID_ARGUMENT", "需要有效的对端 AID");
  return peer;
}
export function mainTopicId(self: string, peer: string): string {
  if (!isTopicAid(self) || !isTopicAid(peer)) throw new AunThreadError("INVALID_ARGUMENT", "主话题需要双方 AID");
  return `main:${[self, peer].sort().join(":")}`;
}
export function wireThread(self: string, peer: string, value?: string): string | undefined {
  if (!value || value === "main") return undefined;
  if (value.startsWith("main:")) {
    const parts = value.slice(5).split(":");
    if (parts.length !== 2 || !parts.includes(self) || !parts.includes(peer)
      || mainTopicId(parts[0], parts[1]) !== mainTopicId(self, peer)) throw new AunThreadError("INVALID_ARGUMENT", "主话题与当前关系不匹配");
    return undefined;
  }
  if (!isTopicId(value)) throw new AunThreadError("INVALID_THREAD_REF", "话题 ID 格式无效");
  return value;
}
export function topicStatus(value: unknown): TopicStatus {
  if (value === "active" || value === "closed" || value === "archived") return value;
  // 兼容协议将历史任务状态读作 active；不让旧 AUN 数据阻塞新客户端创建话题。
  if (value === "pending" || value === "in_progress" || value === "completed") return "active";
  throw new AunThreadError("INVALID_ARGS", "topicStatus 必须是 active、closed 或 archived");
}
export function topicLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length > 100 || /[\u0000-\u001f\u007f]/.test(value)) throw new AunThreadError("INVALID_ARGS", "分类最多 100 个字符，且不能包含控制字符");
  return value.trim() || null;
}
export function topicTitle(value: unknown, manual = false): string {
  if (typeof value !== "string" || !value.trim()) throw new AunThreadError("MISSING_VALUE", "话题名称不能为空");
  const text = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new AunThreadError("INVALID_ARGS", "话题名称不能包含控制字符");
  const graphemes = [...new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(text)].map(item => item.segment);
  if (manual && graphemes.length > 33) throw new AunThreadError("NAME_TOO_LONG", "话题名称超过 33 个字形，请缩写后重试");
  return graphemes.length > 33 ? `${graphemes.slice(0, 30).join("")}...` : text;
}
export const isNativeCwd = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096
  && /^(?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(value) && !/[\u0000-\u001f\u007f]/.test(value);
export const codexGoalLabel = /^Goal(?:进行中|已暂停|受阻|达到用量限制|达到预算限制|已完成|状态未确认)$/;
export function topicDisplayName(record: Pick<ThreadRecord, "name" | "nativeCwd" | "nativeGoalLabel">): string {
  const goal = record.nativeGoalLabel ? `【${record.nativeGoalLabel}】` : "";
  if (!record.nativeCwd) return goal ? topicTitle(`${goal}${record.name}`) : record.name;
  const leaf = record.nativeCwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").at(-1) || record.nativeCwd;
  const parts = [...new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(leaf)].map(item => item.segment);
  const prefix = `【${parts.length > 14 ? `${parts.slice(0, 13).join("")}…` : leaf}】`;
  return topicTitle(`${goal}${record.name.startsWith(prefix) ? record.name : `${prefix}${record.name}`}`);
}
export interface ThreadHistoryMessage {
  msgId: string; dir: "in" | "out"; from: string; to: string;
  time: string; timestamp: number; msgType: string; content: string;
}
export interface ThreadSummary { rev: number; content: string | null; updatedAt: number; coveredThroughTs?: number; }
export interface ThreadRecord {
  self: string; peer: string; threadId: string; sessionId: string;
  name: string; nameUpdatedAt: number; label: string | null; topicStatus: TopicStatus;
  createdAt: number; lastActiveAt: number; generation: number; runtimeThreadId?: string;
  deleted: boolean; summaries: ThreadSummary[]; messages: ThreadHistoryMessage[];
  firstMessageId?: string;
  prunedMessages?: Array<Pick<ThreadHistoryMessage, "msgId" | "dir">>;
  nativeProjection?: true; agentPlugin?: string; agentSessionId?: string; agentSessionUpdatedAt?: number;
  nativeAssociation?: string; nativeTitle?: string;
  nativeCwd?: string;
  nativeGoalLabel?: string;
  nativeTask?: { agentPlugin: string; association: string; state: "unstarted" | "unknown" | "ready"; sessionId?: string; attemptedAt?: number };
  renamePending?: boolean;
  retired?: Array<{ sessionId: string; name: string; generation: number; runtimeThreadId?: string; summaries: ThreadSummary[]; nativeTask?: ThreadRecord["nativeTask"] }>;
}
export interface ThreadFile {
  schemaVersion: 1; records: ThreadRecord[];
  receipts: Array<{ key: string; hash: string; result: unknown }>;
}
export interface ThreadBinding { source: string; agentPlugin: string; sessionId: string; updatedAt: string; name?: string; newSession?: boolean; }
export interface ThreadContext { self: string; peer?: string; threadId?: string; }
export interface ThreadOperation { key?: string; guard?: () => void | Promise<void>; }
export interface ThreadNativePage {
  agentPlugin: string; association: string; sessions: Array<SessionHistorySession & { cwd?: string }>;
  complete: boolean; missingReasons: string[]; readAt: string; nextCursor?: string;
}
