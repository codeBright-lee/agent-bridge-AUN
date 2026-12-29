import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { AunThreadError, codexGoalLabel, isNativeCwd, isTopicAid, isTopicId, mainTopicId, topicStatuses, type ThreadFile, type ThreadRecord } from "./thread-types";

const locks = new Map<string, Promise<unknown>>();
const maxBytes = 64 * 1024 * 1024;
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

/** 每次读取磁盘快照；同进程多实例共用写锁，失败后保留上一次完整提交。 */
export class AunThreadStore {
  readonly path: string;
  private identities?: { revision: string; task: Promise<ThreadIdentity[] | undefined> };
  constructor(path: string) { this.path = resolve(path); }
  async readIdentity(self: string, peer: string, threadId: string): Promise<ThreadIdentity | undefined> {
    const revision = async () => {
      try {
        const value = await stat(this.path, { bigint: true });
        if (value.size > BigInt(maxBytes)) throw new AunThreadError("THREAD_STORE_LIMIT", "话题存储超过读取上限");
        return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(":");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        if (error instanceof AunThreadError) throw error;
        throw new AunThreadError("THREAD_STORE_CORRUPT", "话题存储不可读，未沿用旧身份快照");
      }
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await revision();
      if (current === undefined) { this.identities = undefined; return undefined; }
      if (this.identities?.revision !== current) {
        const snapshot = { revision: current, task: Promise.resolve<ThreadIdentity[] | undefined>(undefined) };
        snapshot.task = (async () => {
          try {
            const file = await this.read();
            // 已观察到替换或删除就丢弃旧快照，不能向本次核验返回旧身份。
            if (await revision() !== current) { if (this.identities === snapshot) this.identities = undefined; return undefined; }
            return file.records.map(({ self, peer, threadId, sessionId, generation, deleted, topicStatus, nativeTask, nativeProjection, agentSessionId, nativeAssociation }) =>
              ({ self, peer, threadId, sessionId, generation, deleted, topicStatus, nativeTask, nativeProjection, agentSessionId, nativeAssociation }));
          } catch (error) { if (this.identities === snapshot) this.identities = undefined; throw error; }
        })();
        this.identities = snapshot;
      }
      const records = await this.identities.task;
      if (records) return structuredClone(records.find(record => record.self === self && record.peer === peer && record.threadId === threadId));
    }
    throw new AunThreadError("THREAD_STORE_CHANGED", "话题文件在核验期间持续变化，暂缓本次同步");
  }

  async read(): Promise<ThreadFile> {
    try {
      if ((await stat(this.path)).size > maxBytes) throw new AunThreadError("THREAD_STORE_LIMIT", "话题存储超过读取上限");
      const file: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (!validate(file)) throw new Error("话题存储结构无效");
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, records: [], receipts: [] };
      if (error instanceof AunThreadError) throw error;
      throw new AunThreadError("THREAD_STORE_CORRUPT", "话题存储不可读，未使用空目录覆盖，请恢复备份");
    }
  }
  async transaction<T>(operation: (file: ThreadFile) => T | Promise<T>, guard?: () => void | Promise<void>): Promise<T> {
    const previous = locks.get(this.path) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      await guard?.();
      const file = await this.read();
      const result = await operation(file);
      if (!validate(file)) throw new AunThreadError("THREAD_STORE_INVALID", "拒绝提交无效的话题存储");
      const bytes = Buffer.from(`${JSON.stringify(file)}\n`);
      if (bytes.length > maxBytes) throw new AunThreadError("THREAD_STORE_LIMIT", "话题存储超过容量上限，原数据保持不变");
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = join(dirname(this.path), `.aun-thread-${randomUUID()}.tmp`);
      try {
        const handle = await open(temporary, "wx", 0o600);
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
        // Windows 读取句柄或安全扫描可能短暂占用目标；只重试替换，不重做事务或发送消息。
        for (let attempt = 0; ; attempt++) {
          await guard?.();
          try { await rename(temporary, this.path); break; }
          catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? "";
            if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
            if (attempt >= 11) throw new AunThreadError("THREAD_STORE_WRITE_BUSY", `THREAD_STORE_WRITE_BUSY：保存 AUN 话题记录失败，文件持续被占用（${code}）；已重试 12 次，原提交保留`);
            await setTimeout(Math.min(25 * 2 ** attempt, 1_000));
          }
        }
      } finally { await rm(temporary, { force: true }); }
      return structuredClone(result);
    });
    locks.set(this.path, task);
    try { return await task; } finally { if (locks.get(this.path) === task) locks.delete(this.path); }
  }
}
