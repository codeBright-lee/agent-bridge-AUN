import { resolve } from "node:path";
import { AunThreadDatabase } from "./thread-database";
import { codexGoalLabel, isNativeCwd, isTopicAid, isTopicId, mainTopicId, topicStatuses, type ThreadFile, type ThreadRecord } from "./thread-types";

const number = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const object = (value: any): boolean => !!value && typeof value === "object" && !Array.isArray(value);
type ThreadIdentity = Pick<ThreadRecord, "self" | "peer" | "threadId" | "sessionId" | "generation" | "deleted" | "topicStatus" | "nativeTask" | "nativeProjection" | "agentSessionId" | "nativeAssociation">;
function validate(value: any): value is ThreadFile {
  return object(value) && value.schemaVersion === 1 && Array.isArray(value.records) && Array.isArray(value.receipts)
    && value.records.every((r: any) => object(r) && isTopicAid(r.self) && isTopicAid(r.peer)
      && (isTopicId(r.threadId) || r.threadId === mainTopicId(r.self, r.peer)) && typeof r.sessionId === "string" && !!r.sessionId
      && typeof r.name === "string" && !!r.name && number(r.nameUpdatedAt) && (r.label === null || typeof r.label === "string")
      && topicStatuses.includes(r.topicStatus) && [r.createdAt, r.lastActiveAt, r.generation].every(number)
      && typeof r.deleted === "boolean" && (r.runtimeThreadId === undefined || typeof r.runtimeThreadId === "string")
      && (r.firstMessageId === undefined || typeof r.firstMessageId === "string" && !!r.firstMessageId)
      && (r.prunedMessages === undefined || Array.isArray(r.prunedMessages) && r.prunedMessages.every((m: any) => object(m)
        && typeof m.msgId === "string" && !!m.msgId && ["in", "out"].includes(m.dir)))
      && (r.nativeTask === undefined || object(r.nativeTask) && r.nativeProjection === undefined
        && (isTopicId(r.threadId) || r.threadId === mainTopicId(r.self, r.peer) && r.nativeTask.agentPlugin === "codex-tunnel")
        && typeof r.nativeTask.agentPlugin === "string" && !!r.nativeTask.agentPlugin && typeof r.nativeTask.association === "string"
        && (r.nativeTask.attemptedAt === undefined || number(r.nativeTask.attemptedAt))
        && (["unstarted", "unknown"].includes(r.nativeTask.state) && r.nativeTask.sessionId === undefined
          || r.nativeTask.state === "ready" && typeof r.nativeTask.sessionId === "string" && !!r.nativeTask.sessionId
            && r.nativeTask.sessionId.length <= 512 && !/[\u0000-\u001f\u007f]/.test(r.nativeTask.sessionId)))
      && (r.nativeProjection === undefined
        ? [r.agentPlugin, r.agentSessionId, r.agentSessionUpdatedAt, r.nativeAssociation, r.nativeTitle].every(v => v === undefined)
        : r.nativeProjection === true && typeof r.agentPlugin === "string" && !!r.agentPlugin
          && typeof r.agentSessionId === "string" && !!r.agentSessionId && number(r.agentSessionUpdatedAt)
          && typeof r.nativeAssociation === "string"
          && (r.nativeTitle === undefined || typeof r.nativeTitle === "string"))
      && (r.renamePending === undefined || typeof r.renamePending === "boolean")
      && (r.nativeCwd === undefined || isNativeCwd(r.nativeCwd) && (r.nativeProjection && ["codex-tunnel", "cc-tunnel"].includes(r.agentPlugin ?? "") || ["codex-tunnel", "cc-tunnel"].includes(r.nativeTask?.agentPlugin ?? "") && r.nativeTask?.state === "ready"))
      && (r.nativeGoalLabel === undefined || typeof r.nativeGoalLabel === "string" && codexGoalLabel.test(r.nativeGoalLabel)
        && (r.nativeProjection && r.agentPlugin === "codex-tunnel" || r.nativeTask?.agentPlugin === "codex-tunnel" && r.nativeTask?.state === "ready"))
      && (r.retired === undefined || Array.isArray(r.retired) && r.retired.every((entry: any) => object(entry)
        && typeof entry.sessionId === "string" && typeof entry.name === "string" && number(entry.generation)
        && (entry.nativeTask === undefined || object(entry.nativeTask) && typeof entry.nativeTask.agentPlugin === "string"
          && typeof entry.nativeTask.association === "string" && ["unstarted", "unknown", "ready"].includes(entry.nativeTask.state)
          && (entry.nativeTask.sessionId === undefined || typeof entry.nativeTask.sessionId === "string"))
        && (entry.runtimeThreadId === undefined || typeof entry.runtimeThreadId === "string")
        && Array.isArray(entry.summaries) && entry.summaries.every((s: any, i: number) => object(s) && s.rev === i + 1
          && (typeof s.content === "string" || s.content === null) && number(s.updatedAt))))
      && Array.isArray(r.summaries) && r.summaries.every((s: any, i: number) => object(s) && s.rev === i + 1
        && (typeof s.content === "string" || s.content === null) && number(s.updatedAt)
        && (s.coveredThroughTs === undefined || number(s.coveredThroughTs)))
      && Array.isArray(r.messages) && r.messages.every((m: any) => object(m) && typeof m.msgId === "string" && !!m.msgId
        && ["in", "out"].includes(m.dir) && [m.from, m.to, m.time, m.msgType, m.content].every(v => typeof v === "string") && number(m.timestamp)))
    && new Set(value.records.map((r: any) => JSON.stringify([r.self, r.peer, r.threadId]))).size === value.records.length
    && value.receipts.every((r: any) => object(r) && typeof r.key === "string" && typeof r.hash === "string" && Object.hasOwn(r, "result"))
    && new Set(value.receipts.map((r: any) => r.key)).size === value.receipts.length;
}

/** 所有桌面共用 SQLite 存储；旧 JSON 保留为迁移备份，不再承担日常读写。 */
export class AunThreadStore {
  readonly path: string;
  readonly databasePath: string;
  private readonly database: AunThreadDatabase;
  constructor(path: string, options: { maxBytes?: number } = {}) {
    this.path = resolve(path).replace(/\.sqlite$/i, ".json");
    this.databasePath = this.path.replace(/\.json$/i, "") + ".sqlite";
    this.database = new AunThreadDatabase(this.databasePath, this.path, validate, options);
  }
  async readIdentity(self: string, peer: string, threadId: string): Promise<ThreadIdentity | undefined> {
    const record = await this.database.identity(self, peer, threadId);
    if (!record) return;
    const { sessionId, generation, deleted, topicStatus, nativeTask, nativeProjection, agentSessionId, nativeAssociation } = record;
    return { self, peer, threadId, sessionId: sessionId!, generation: generation!, deleted: deleted!, topicStatus: topicStatus!, nativeTask, nativeProjection, agentSessionId, nativeAssociation };
  }
  read(): Promise<ThreadFile> { return this.database.read(); }
  transaction<T>(operation: (file: ThreadFile) => T | Promise<T>, guard?: () => void | Promise<void>): Promise<T> { return this.database.transaction(operation, guard); }
  usage(): Promise<Record<string, unknown>> { return this.database.usage(); }
  compact(): Promise<Record<string, unknown>> { return this.database.compact(); }
}
