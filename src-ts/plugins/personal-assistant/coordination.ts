import { randomUUID } from "node:crypto";
import type { AunPeerMessagingPort, AunPeerMessageRecord, AunPeerMessageReply } from "../aun/peer-messaging";
const isAid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{2,255}$/.test(value);
const isAgentId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const isThreadId = (value: unknown): value is string => typeof value === "string" && /^task-[A-Za-z0-9-]{20,80}$/.test(value);

export interface CoordinatorOptions {
  selfAid: string;
  allowedAgents: readonly { id: string; aids: readonly string[] }[];
  peerMessaging?: AunPeerMessagingPort;
}

export interface DispatchRequest { agentId: string; aid: string; task: string; }
export interface ThreadStatus { status: "pending" | "unknown" | "failed"; aid: string; threadId: string; historyScope: "local"; history: AunPeerMessageReply[]; }

export function createCoordinator(options: CoordinatorOptions) {
  if (!isAid(options.selfAid)) throw new Error("selfAid 无效");
  const allowed = new Map<string, Set<string>>();
  for (const agent of options.allowedAgents) {
    if (!isAgentId(agent.id) || !Array.isArray(agent.aids) || agent.aids.some((aid) => !isAid(aid))) throw new Error("Agent 白名单无效");
    allowed.set(agent.id, new Set(agent.aids));
  }
  if (!options.peerMessaging) throw new Error("AUN 消息端口未配置，无法派活");
  const peerMessaging = options.peerMessaging;

  return {
    async dispatch({ agentId, aid, task }: DispatchRequest) {
      if (!isAgentId(agentId) || !isAid(aid) || !allowed.get(agentId)?.has(aid)) throw new Error("目标 Agent/AID 不在白名单中");
      if (typeof task !== "string" || !task.trim() || task.length > 20_000) throw new Error("任务长度无效");
      const threadId = `task-${randomUUID()}`;
      const record = await peerMessaging.send({ selfAid: options.selfAid, peerAid: aid, requestId: threadId,
        payload: { type: "text", text: task, thread_id: threadId }, ttlSeconds: 24 * 60 * 60 });
      return { status: "pending" as const, agentId, aid, threadId, ...(record.status === "unknown" ? { delivery: "unknown" as const } : {}) };
    },
    async getStatus({ aid, threadId }: { aid: string; threadId: string }): Promise<ThreadStatus> {
      if (!isAid(aid)) throw new Error("AID 无效");
      if (!isThreadId(threadId)) throw new Error("threadId 无效");
      const record = await peerMessaging.query({ selfAid: options.selfAid, peerAid: aid, requestId: threadId });
      if (record.payload.type !== "text" || record.payload.thread_id !== threadId) throw new Error("thread 不属于本个人助理已派发的任务");
      return statusFromRecord(record, aid, threadId);
    },
  };
}

function statusFromRecord(record: AunPeerMessageRecord, aid: string, threadId: string): ThreadStatus {
  const status = record.status === "failed" ? "failed" : record.status === "unknown" ? "unknown" : "pending";
  return { status, aid, threadId, historyScope: "local", history: record.replies ?? [] };
}
