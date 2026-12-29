import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AunThreadStore } from "./thread-store";
import { AunThreadRuntime } from "./thread-runtime";
import { AunThreadError, codexGoalLabel, isNativeCwd, isTopicId, mainTopicId, topicDisplayName, topicLabel, topicPeer, topicStatus, topicTitle, wireThread,
  type ThreadBinding, type ThreadContext, type ThreadFile, type ThreadHistoryMessage, type ThreadNativePage, type ThreadOperation, type ThreadRecord } from "./thread-types";
import { commandContext, parseThreadCommand } from "./thread-commands";

export interface ThreadPort {
  bindings?(): Promise<ThreadBinding[]>;
  nativeRecent?(context: ThreadContext, operation?: ThreadOperation): Promise<ThreadNativePage | undefined>;
  nativeOwner?(self: string): Promise<string | undefined>;
  association?(self: string): string;
  plugin(self: string): string | undefined;
  send(self: string, peer: string, payload: Record<string, unknown>): Promise<void>;
  retired?(record: ThreadRecord): void;
}
const key = (r: Pick<ThreadRecord, "self" | "peer" | "threadId">) => JSON.stringify([r.self, r.peer, r.threadId]);
const latest = (record: ThreadRecord) => { const summary = record.summaries.at(-1); return summary?.content === null ? null : summary ?? null; };
const hasMessage = (record: ThreadRecord, message: ThreadHistoryMessage) => [...record.messages, ...(record.prunedMessages ?? [])]
  .some(item => item.msgId === message.msgId && item.dir === message.dir);
const publicThread = (record: ThreadRecord) => ({ threadId: record.threadId, peer: record.peer, sessionId: record.sessionId,
  channelType: "aun", peerKind: "private", name: topicDisplayName(record), nameUpdatedAt: record.nameUpdatedAt, label: record.label,
  ...(isTopicId(record.threadId) ? { topicStatus: topicStatus(record.topicStatus) } : {}), createdAt: record.createdAt, lastActiveAt: record.lastActiveAt });

export class AunThreadService {
  readonly runtime = new AunThreadRuntime();
  constructor(readonly store: AunThreadStore, private readonly port: ThreadPort) {}
  private nativeScope(self: string): { agentPlugin: string; association: string } | undefined {
    const agentPlugin = this.port.plugin(self), association = this.port.association?.(self);
    return agentPlugin && association !== undefined ? { agentPlugin, association } : undefined;
  }
  private nativeVisible(record: ThreadRecord, context: ThreadContext): boolean {
    if (record.nativeTask) {
      const scope = this.nativeScope(context.self);
      return !!scope && record.nativeTask.agentPlugin === scope.agentPlugin && record.nativeTask.association === scope.association;
    }
    if (!record.nativeProjection) return true;
    if (record.agentPlugin === "codex-tunnel" && !record.messages.length) return false;
    const scope = this.nativeScope(context.self);
    return !!scope && record.agentPlugin === scope.agentPlugin && record.nativeAssociation === scope.association;
  }
  private nativeTimestamp(value: string | undefined, fallback: number): number {
    const timestamp = value === undefined ? NaN : Date.parse(value);
    return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : fallback;
  }
  private async projectNative(context: ThreadContext, page: ThreadNativePage | undefined, op?: ThreadOperation): Promise<void> {
    if (!context.peer || !page) return;
    const peer = context.peer;
    const scope = this.nativeScope(context.self);
    if (!scope || page.agentPlugin !== scope.agentPlugin || page.association !== scope.association) return;
    if (!Array.isArray(page.sessions) || typeof page.complete !== "boolean" || !Array.isArray(page.missingReasons)
      || typeof page.readAt !== "string" || (page.nextCursor !== undefined && typeof page.nextCursor !== "string")) {
      throw new AunThreadError("INVALID_STATE", "原生会话目录结构无效");
    }
    const sessions = new Map<string, ThreadNativePage["sessions"][number]>();
    for (const session of page.sessions) {
      if (!session || typeof session.id !== "string" || !session.id.trim() || typeof session.title !== "string" || !session.title.trim()
        || (session.updatedAt !== undefined && typeof session.updatedAt !== "string")) throw new AunThreadError("INVALID_STATE", "原生会话目录包含无效条目");
      if (sessions.has(session.id)) throw new AunThreadError("INVALID_STATE", "原生会话目录包含重复 ID");
      if (session.cwd !== undefined && (!["codex-tunnel", "cc-tunnel"].includes(scope.agentPlugin) || !isNativeCwd(session.cwd))) throw new AunThreadError("INVALID_STATE", "原生会话工作目录无效");
      sessions.set(session.id, session);
    }
    await this.store.transaction(file => {
      for (const session of sessions.values()) {
        const prefix = scope.agentPlugin === "codex-tunnel" ? session.title.match(/^【([^】]+)】/) : undefined;
        const goal = prefix && codexGoalLabel.test(prefix[1]) ? prefix[1] : undefined;
        const title = topicTitle(goal ? session.title.slice(prefix![0].length) : session.title);
        const bound = file.records.find(record => !record.deleted && record.self === context.self && record.peer === peer
          && record.nativeTask?.agentPlugin === scope.agentPlugin && record.nativeTask.association === scope.association
          && record.nativeTask.state === "ready" && record.nativeTask.sessionId === session.id);
        if (bound) {
          this.syncNativeCwd(bound, session.cwd);
          this.syncNativeGoal(bound, goal);
          bound.lastActiveAt = Math.max(bound.lastActiveAt, this.nativeTimestamp(session.updatedAt, bound.lastActiveAt));
          continue;
        }
        if (file.records.some(record => record.self === context.self && record.peer === peer
          && [record.nativeTask, ...(record.retired ?? []).map(item => item.nativeTask)].some(task =>
            task?.agentPlugin === scope.agentPlugin && task.sessionId === session.id))) continue;
        const matches = file.records.filter(record => record.self === context.self && record.peer === peer
          && record.nativeProjection && record.agentPlugin === scope.agentPlugin
          && record.nativeAssociation === scope.association && record.agentSessionId === session.id);
        const existing = matches.find(record => !record.deleted) ?? matches[0];
        if (existing?.deleted) continue;
        const fallback = existing?.agentSessionUpdatedAt ?? this.nativeTimestamp(page.readAt, Date.now());
        const updatedAt = this.nativeTimestamp(session.updatedAt, fallback);
        if (!existing) {
          // Codex 服务可共用多个 AID，未绑定的全局线程不自动归入当前对话。
          if (scope.agentPlugin === "codex-tunnel") continue;
          const record = this.make(context.self, peer, `thread-${Date.now()}-${randomBytes(2).toString("hex")}-${randomBytes(2).toString("hex")}`, title, updatedAt);
          Object.assign(record, { nativeProjection: true as const, agentPlugin: scope.agentPlugin, agentSessionId: session.id,
            agentSessionUpdatedAt: updatedAt, nativeAssociation: scope.association, nativeTitle: title });
          this.syncNativeCwd(record, session.cwd);
          this.syncNativeGoal(record, goal);
          file.records.push(record);
          continue;
        }
        const localTitle = existing.nativeTitle === undefined || existing.name === existing.nativeTitle;
        if (localTitle && existing.name !== title) {
          existing.name = title;
          existing.nameUpdatedAt = Math.max(Date.now(), existing.nameUpdatedAt + 1);
        }
        existing.nativeTitle = title;
        existing.agentSessionUpdatedAt = updatedAt;
        existing.lastActiveAt = Math.max(existing.lastActiveAt, updatedAt);
        this.syncNativeCwd(existing, session.cwd);
        this.syncNativeGoal(existing, goal);
      }
    }, op?.guard);
  }
  private syncNativeCwd(record: ThreadRecord, cwd?: string): void {
    if (record.nativeCwd === cwd) return;
    record.nativeCwd = cwd;
    // 目录前缀改变时提升名称版本，客户端才会替换原来的截断名称。
    record.nameUpdatedAt = Math.max(Date.now(), record.nameUpdatedAt + 1);
  }
  private syncNativeGoal(record: ThreadRecord, goal?: string): void {
    if (record.nativeGoalLabel === goal) return;
    record.nativeGoalLabel = goal;
    record.nameUpdatedAt = Math.max(Date.now(), record.nameUpdatedAt + 1);
  }
  private async mutate<T>(params: unknown, op: ThreadOperation | undefined, fn: (file: ThreadFile) => T): Promise<T> {
    const hash = createHash("sha256").update(JSON.stringify(params)).digest("hex");
    return this.store.transaction(file => {
      const cached = op?.key ? file.receipts.find(item => item.key === op.key) : undefined;
      if (cached) {
        if (cached.hash !== hash) throw new AunThreadError("INVALID_ARGUMENT", "同一请求 ID 不能用于不同操作");
        return cached.result as T;
      }
      if (op?.key && file.receipts.length >= 10000) throw new AunThreadError("THREAD_STORE_LIMIT", "话题幂等账本已达上限");
      const result = fn(file);
      if (op?.key) file.receipts.push({ key: op.key, hash, result });
      return result;
    }, op?.guard);
  }
  private make(self: string, peer: string, threadId: string, name: string, now = Date.now()): ThreadRecord {
    return { self, peer, threadId, sessionId: randomUUID(), name: topicTitle(name), nameUpdatedAt: now,
      label: null, topicStatus: "active", createdAt: now, lastActiveAt: now, generation: 0, deleted: false, summaries: [], messages: [] };
  }
  private find(file: ThreadFile, context: ThreadContext, ref: string, deleted = false): ThreadRecord {
    let peer: string | undefined, id: string;
    if (ref === "current") {
      if (!context.peer) throw new AunThreadError("INVALID_ARGUMENT", "current 需要可信的当前会话");
      peer = context.peer; id = wireThread(context.self, peer, context.threadId) ?? mainTopicId(context.self, peer);
    } else if (ref.startsWith("main:")) {
      const parts = ref.slice(5).split(":");
      peer = parts.length === 2 ? parts.find(part => part !== context.self) : undefined;
      if (!peer) throw new AunThreadError("INVALID_ARGUMENT", "主话题不属于当前身份");
      wireThread(context.self, peer, ref); id = mainTopicId(context.self, peer);
    } else if (ref.includes("/")) {
      const slash = ref.lastIndexOf("/"); peer = topicPeer(ref.slice(0, slash)); id = ref.slice(slash + 1);
      if (!isTopicId(id)) throw new AunThreadError("INVALID_THREAD_REF", "peer/thread 需要独立话题 ID");
    } else if (isTopicId(ref)) id = ref;
    else { peer = topicPeer(ref); id = mainTopicId(context.self, peer); }
    const matches = file.records.filter(r => r.self === context.self && r.threadId === id && (!peer || r.peer === peer) && (deleted || !r.deleted));
    if (matches.length !== 1) throw new AunThreadError(matches.length ? "CONFLICT" : "TOPIC_NOT_FOUND", matches.length ? "话题存在多个对端，请明确 peer/thread" : "话题不存在");
    if (!this.nativeVisible(matches[0], context)) throw new AunThreadError("TOPIC_NOT_FOUND", "话题不存在");
    if (context.peer && matches[0].peer !== context.peer) throw new AunThreadError("NOT_ALLOWED", "不能访问其它对端的话题");
    return matches[0];
  }
  private unique(file: ThreadFile, record: ThreadRecord, name: string): void {
    if (file.records.some(r => !r.deleted && key(r) !== key(record) && r.self === record.self && r.peer === record.peer && r.name === name)) throw new AunThreadError("CONFLICT", "同名话题已存在");
  }
  async refresh(self: string, persist = true): Promise<ThreadBinding[]> {
    const scope = this.nativeScope(self);
    const nativeOwner = scope?.agentPlugin === "cc-tunnel" ? await this.port.nativeOwner?.(self) : undefined;
    const bindings = this.port.bindings ? await this.port.bindings() : [];
    const filtered: Array<{ peer: string; id: string; binding: ThreadBinding; nativeTimestamp?: number }> = [];
    for (const binding of bindings) {
      if (binding.agentPlugin !== this.port.plugin(self)) continue;
      let source: unknown;
      try { source = JSON.parse(binding.source); } catch { continue; }
      if (!Array.isArray(source) || source.length !== 5 || !source.every(value => typeof value === "string")
        || source[0] !== "aun" || source[1] !== self || source[2] !== "") continue;
      try {
        const peer = topicPeer(source[3]);
        const runtimeSource = scope?.agentPlugin === "cc-tunnel" && /^aun-runtime-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(source[4]);
        if (source[4] && !isTopicId(source[4]) && !runtimeSource) continue;
        let nativeTimestamp: number | undefined;
        if (scope?.agentPlugin === "cc-tunnel" && binding.agentPlugin === scope.agentPlugin && (isTopicId(source[4]) || runtimeSource)
          && source[3] === peer && peer === nativeOwner && (binding.newSession === undefined || binding.newSession === false)
          && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(binding.sessionId)) {
          const timestamp = Date.parse(binding.updatedAt), associatedAt = Date.parse(scope.association);
          // 宿主保存的绑定时间采用标准 ISO 字符串；不可验证的代次不升级为原生话题。
          if (Number.isFinite(timestamp) && Number.isFinite(associatedAt) && timestamp >= associatedAt
            && new Date(timestamp).toISOString() === binding.updatedAt && new Date(associatedAt).toISOString() === scope.association) nativeTimestamp = timestamp;
        }
        filtered.push({ peer, id: source[4] || mainTopicId(self, peer), binding, nativeTimestamp });
      } catch { /* 其它内部控制来源不进入普通话题目录。 */ }
    }
    if (filtered.length && persist) {
      const retired = await this.store.transaction(file => {
        const retired: ThreadRecord[] = [];
        for (const item of filtered.sort((a, b) => b.binding.updatedAt.localeCompare(a.binding.updatedAt))) {
          const runtimeSource = item.id.startsWith("aun-runtime-");
          let record = file.records.find(r => r.self === self && r.peer === item.peer
            && (runtimeSource ? !r.deleted && r.runtimeThreadId === item.id : r.threadId === item.id));
          // 删除重建后的执行来源已轮换；旧 wire ID 或退役 runtime ID 不得重新绑定当前话题。
          if (runtimeSource && !record || scope?.agentPlugin === "cc-tunnel" && record?.runtimeThreadId && record.runtimeThreadId !== item.id) continue;
          if (!record) {
            const timestamp = Date.parse(item.binding.updatedAt);
            record = this.make(self, item.peer, item.id, item.binding.name || (isTopicId(item.id) ? "未命名话题" : item.peer), Number.isFinite(timestamp) ? timestamp : Date.now());
            file.records.push(record);
          }
          if (item.nativeTimestamp === undefined || record.deleted || record.nativeProjection || record.nativeTask || scope?.agentPlugin !== "cc-tunnel") continue;
          if (file.records.some(r => r.self === self && r.peer === item.peer
            && [r.nativeTask, ...(r.retired ?? []).map(entry => entry.nativeTask)].some(task =>
              task?.agentPlugin === scope.agentPlugin && task.sessionId === item.binding.sessionId))) continue;
          const duplicates = file.records.filter(r => r !== record && r.self === self && r.peer === item.peer && r.nativeProjection
            && r.agentPlugin === scope.agentPlugin && r.nativeAssociation === scope.association && r.agentSessionId === item.binding.sessionId);
          if (duplicates.some(r => r.deleted || r.messages.length || r.summaries.length || r.retired?.length || this.runtime.count(r)
            || r.label !== null || topicStatus(r.topicStatus) !== "active" || !r.nativeTitle || r.name !== r.nativeTitle || r.renamePending)) {
            throw new AunThreadError("CONFLICT", "Claude 会话已有使用中的话题映射，无法自动合并");
          }
          for (const duplicate of duplicates) {
            retired.push(structuredClone(duplicate));
            duplicate.retired = [{ sessionId: duplicate.sessionId, name: duplicate.name, generation: duplicate.generation,
              ...(duplicate.runtimeThreadId ? { runtimeThreadId: duplicate.runtimeThreadId } : {}), summaries: [] }];
            duplicate.deleted = true; duplicate.generation++; duplicate.runtimeThreadId = `aun-runtime-${randomUUID()}`; duplicate.renamePending = false;
          }
          // 复用 App 的原话题及历史，避免桌面目录再投影一个重复入口；空原生标题保护本地题名。
          Object.assign(record, { nativeProjection: true as const, agentPlugin: scope.agentPlugin, agentSessionId: item.binding.sessionId,
            agentSessionUpdatedAt: item.nativeTimestamp, nativeAssociation: scope.association, nativeTitle: "" });
        }
        return retired;
      }, scope?.agentPlugin === "cc-tunnel" ? async () => {
        const ownerMatches = !filtered.some(item => item.nativeTimestamp !== undefined) || await this.port.nativeOwner?.(self) === nativeOwner;
        const current = this.nativeScope(self);
        if (!ownerMatches || current?.agentPlugin !== scope.agentPlugin || current.association !== scope.association) throw new AunThreadError("NOT_ALLOWED", "话题归属或关联已变更，请重新读取");
      } : undefined);
      for (const record of retired) { this.runtime.retire(record); this.port.retired?.(record); }
    }
    return bindings;
  }
  async register(context: Required<Pick<ThreadContext, "self" | "peer">> & Pick<ThreadContext, "threadId">,
    input: { name?: string; status?: unknown; message?: ThreadHistoryMessage }, op?: ThreadOperation): Promise<ThreadRecord> {
    const id = wireThread(context.self, context.peer, context.threadId) ?? mainTopicId(context.self, context.peer);
    // APP 可能以多段首条正文命名；仅折叠标题空白，消息正文保持原样。
    const name = input.name?.replace(/\s+/g, " ").trim();
    return this.mutate(["register", context, input.message?.msgId], op, file => {
      let record = file.records.find(r => r.self === context.self && r.peer === context.peer && r.threadId === id);
      if (record?.nativeProjection) throw new AunThreadError("CONFLICT", "原生话题必须通过原生会话续聊入口");
      if (!record) {
        record = this.make(context.self, context.peer, id, name || input.message?.content.replace(/\s+/g, " ").trim() || "新话题");
        if (input.status !== undefined && isTopicId(id)) record.topicStatus = topicStatus(input.status);
        file.records.push(record);
      } else if (record.deleted) {
        if (input.message && hasMessage(record, input.message)) return record;
        const replacement = this.make(context.self, context.peer, id, name || input.message?.content.replace(/\s+/g, " ").trim() || "新话题");
        delete record.nativeTask;
        delete record.nativeCwd;
        delete record.nativeGoalLabel;
        delete record.firstMessageId;
        Object.assign(record, replacement, { generation: record.generation, runtimeThreadId: record.runtimeThreadId, messages: record.messages, retired: record.retired });
        if (input.message) record.firstMessageId = input.message.msgId;
        if (input.status !== undefined) record.topicStatus = topicStatus(input.status);
      }
      if (input.message && !hasMessage(record, input.message)) {
        if (!record.messages.length && !record.firstMessageId) record.firstMessageId = input.message.msgId;
        record.messages.push(input.message); record.lastActiveAt = Math.max(record.lastActiveAt, input.message.timestamp);
      }
      return record;
    });
  }
  async append(record: ThreadRecord, message: ThreadHistoryMessage): Promise<void> {
    await this.store.transaction(file => {
      const current = file.records.find(r => key(r) === key(record));
      if (!current || current.deleted || current.sessionId !== record.sessionId) return;
      if (!hasMessage(current, message)) current.messages.push(message);
      current.lastActiveAt = Math.max(current.lastActiveAt, message.timestamp);
    });
  }
  async importNativeTask(context: Required<ThreadContext>, name: string, nativeTask: NonNullable<ThreadRecord["nativeTask"]>, guard: () => void | Promise<void>): Promise<ThreadRecord> {
    if (!isTopicId(context.threadId) || nativeTask.state !== "ready" || !nativeTask.sessionId
      || nativeTask.sessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(nativeTask.sessionId)) throw new AunThreadError("INVALID_ARGUMENT", "原生历史绑定无效");
    return this.store.transaction(file => {
      const scope = this.nativeScope(context.self);
      if (scope?.agentPlugin !== nativeTask.agentPlugin || scope.association !== nativeTask.association) throw new AunThreadError("NOT_ALLOWED", "原生历史关联已改变");
      let task = file.records.find(r => r.self === context.self && r.peer === context.peer && r.threadId === context.threadId);
      if (task && (task.deleted || task.nativeProjection || task.nativeTask?.state !== "ready"
        || task.nativeTask.sessionId !== nativeTask.sessionId || task.nativeTask.agentPlugin !== nativeTask.agentPlugin
        || task.nativeTask.association !== nativeTask.association)) throw new AunThreadError("CONFLICT", "话题已删除或绑定其它原生任务");
      const counterpart = file.records.find(r => r.self === context.peer && r.peer === context.self && r.threadId === context.threadId);
      if (counterpart && (counterpart.deleted || counterpart.nativeProjection || counterpart.nativeTask)) throw new AunThreadError("CONFLICT", "管理员话题已删除或关联冲突");
      if (!task) {
        task = this.make(context.self, context.peer, context.threadId, name);
        task.nativeTask = { ...nativeTask };
        file.records.push(task);
      }
      if (!counterpart) file.records.push(this.make(context.peer, context.self, context.threadId, name));
      return task;
    }, guard);
  }
  async bindNativeTask(record: ThreadRecord, nativeTask: NonNullable<ThreadRecord["nativeTask"]>, guard: () => void | Promise<void>): Promise<void> {
    await this.store.transaction(file => {
      const current = file.records.find(r => key(r) === key(record));
      if (!current || current.deleted || current.sessionId !== record.sessionId || current.nativeProjection) throw new AunThreadError("INVALID_STATE", "新话题已删除或执行代次已变化");
      if (current.nativeTask && (current.nativeTask.agentPlugin !== nativeTask.agentPlugin || current.nativeTask.association !== nativeTask.association
        || current.nativeTask.state === "ready")) throw new AunThreadError("INVALID_STATE", "新话题原生任务已绑定或身份关联已变化");
      if (current.nativeTask?.state === "unknown" && nativeTask.state !== "ready") throw new AunThreadError("NATIVE_TASK_STATE_UNKNOWN", "新话题原生任务创建状态未知，不能重复占用");
      current.nativeTask = nativeTask.agentPlugin === "doubao" && nativeTask.state === "unknown" ? { ...nativeTask, attemptedAt: Date.now() } : nativeTask;
    }, guard);
  }
  /** 仅由调用方已确认没有创建或发送的失败路径恢复，不能用于超时或首轮结果未知。 */
  async resetUnstartedNativeTask(record: ThreadRecord, expected: { agentPlugin: string; association: string }, guard: () => void | Promise<void>): Promise<void> {
    await this.store.transaction(file => {
      const current = file.records.find(r => key(r) === key(record));
      if (!current || current.deleted || current.sessionId !== record.sessionId || current.nativeProjection
        || current.nativeTask?.state !== "unknown" || current.nativeTask.sessionId
        || current.nativeTask.agentPlugin !== expected.agentPlugin || current.nativeTask.association !== expected.association) {
        throw new AunThreadError("INVALID_STATE", "话题代次或原生任务关联已变化，不能恢复未开始状态");
      }
      current.nativeTask = { ...expected, state: "unstarted" };
    }, guard);
  }
  async rename(context: ThreadContext, ref: string, name: string, op?: ThreadOperation): Promise<ThreadRecord> {
    const normalized = topicTitle(name, true);
    const record = await this.mutate(["rename", context, ref, normalized], op, file => {
      const record = this.find(file, context, ref); this.unique(file, record, normalized);
      if (record.name !== normalized) { record.name = normalized; record.nameUpdatedAt = Math.max(Date.now(), record.nameUpdatedAt + 1); record.renamePending = true; }
      return record;
    });
    await this.flushRename(record);
    return record;
  }
  private async flushRename(record: ThreadRecord): Promise<void> {
    const actual = (await this.store.read()).records.find(r => key(r) === key(record));
    if (!actual || actual.deleted || actual.sessionId !== record.sessionId || !actual.renamePending) return;
    await this.port.send(record.self, record.peer, { type: "event", event: "topic.renamed", thread_id: actual.threadId,
      data: { schema_version: 1, name: topicDisplayName(actual), name_updated_at: actual.nameUpdatedAt } });
    await this.store.transaction(file => {
      const current = file.records.find(r => key(r) === key(record));
      if (current?.sessionId === actual.sessionId && current.nameUpdatedAt === actual.nameUpdatedAt) current.renamePending = false;
    });
  }
  async inboundRename(context: ThreadContext, ref: string, name: string, version: number): Promise<void> {
    if (!Number.isSafeInteger(version) || version <= 0) throw new AunThreadError("INVALID_ARGS", "话题名称版本无效");
    await this.store.transaction(file => {
      const record = this.find(file, context, ref);
      if (version > record.nameUpdatedAt) { record.name = topicTitle(name); record.nameUpdatedAt = version; record.renamePending = false; }
    });
  }
  async remove(context: ThreadContext, ref: string, cli: boolean, op?: ThreadOperation): Promise<{ deleted: true }> {
    const outcome = await this.mutate(["delete", context, ref, cli], op, file => {
      const record = this.find(file, context, ref);
      if (!isTopicId(record.threadId)) throw new AunThreadError(cli ? "NOT_A_TOPIC" : "NOT_SUPPORTED", "主话题不支持删除");
      if (cli && this.runtime.count(record)) throw new AunThreadError("TOPIC_BUSY", "话题正在处理中，无法删除");
      const previous = structuredClone(record);
      record.retired = [...(record.retired ?? []), { sessionId: record.sessionId, name: record.name,
        generation: record.generation, ...(record.runtimeThreadId ? { runtimeThreadId: record.runtimeThreadId } : {}), summaries: structuredClone(record.summaries),
        ...(record.nativeTask ? { nativeTask: structuredClone(record.nativeTask) } : {}) }];
      record.deleted = true; record.generation++; record.runtimeThreadId = `aun-runtime-${randomUUID()}`; record.renamePending = false;
      return { deleted: true as const, previous };
    });
    // 提交后可能已经收到重建消息；仍须取消被删除的旧代次，不能依赖当前记录的 deleted 值。
    this.runtime.retire(outcome.previous); this.port.retired?.(outcome.previous);
    return { deleted: true };
  }
  async options(context: ThreadContext, args: Record<string, any>, op?: ThreadOperation): Promise<unknown[]> {
    await this.refresh(context.self);
    if (context.peer && this.port.nativeRecent) await this.projectNative(context, await this.port.nativeRecent(context, op), op);
    const file = await this.store.read();
    if (args.mode === "fork-turns") {
      this.find(file, context, String(args.sourceThreadId || (context.peer ? mainTopicId(context.self, context.peer) : "current")));
      return []; // 现有插件端口没有原生历史分叉能力，空目录与参考的无能力分支一致。
    }
    if (args.mode !== undefined) throw new AunThreadError("NOT_SUPPORTED", "不支持此话题目录模式");
    const archived = args.archived === undefined && args.topicStatus === "archived" ? true : args.archived ?? false;
    if (![false, true, "all"].includes(archived)) throw new AunThreadError("INVALID_ARGS", "archived 必须是布尔值或 all");
    const status = args.topicStatus === undefined ? undefined : topicStatus(args.topicStatus);
    const hasLabel = Object.hasOwn(args, "label") || Object.hasOwn(args, "lable");
    const label = hasLabel ? topicLabel(Object.hasOwn(args, "label") ? args.label : args.lable) : undefined;
    const records = file.records.filter(r => !r.deleted && r.self === context.self && (!context.peer || r.peer === context.peer)
      && this.nativeVisible(r, context) && isTopicId(r.threadId)
      && (archived === "all" || (topicStatus(r.topicStatus) === "archived") === archived)
      && (!status || topicStatus(r.topicStatus) === status) && (!hasLabel || r.label === label))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    // 已提交标题的通知可在下一次授权目录读取时续投，始终复用同一版本。
    await Promise.allSettled(records.filter(r => r.renamePending).map(r => this.flushRename(r)));
    return records.map(r => ({ value: r.threadId, label: topicDisplayName(r), nameUpdatedAt: r.nameUpdatedAt,
      ...(r.nativeCwd ? { workingDirectory: r.nativeCwd, preview: `工作目录：${r.nativeCwd}` } : {}),
      topicLabel: r.label, topicStatus: topicStatus(r.topicStatus), lastActive: r.lastActiveAt, agentSessionId: r.nativeTask?.sessionId ?? (r.nativeProjection ? r.agentSessionId : null) }));
  }
  async query(context: ThreadContext, ref: string, view?: string): Promise<Record<string, unknown>> {
    await this.refresh(context.self);
    const record = this.find(await this.store.read(), context, ref);
    if (view === "fork-history") throw new AunThreadError("NOT_SUPPORTED", "当前话题没有分叉历史");
    if (view === "subtasks") throw new AunThreadError("NOT_SUPPORTED", "现有后端没有保留子任务历史接口");
    if (view !== undefined) throw new AunThreadError("NOT_SUPPORTED", "不支持此话题详情视图");
    const count = this.runtime.count(record);
    return { threadId: record.threadId, name: topicDisplayName(record), nameUpdatedAt: record.nameUpdatedAt, label: record.label,
      ...(record.nativeCwd ? { workingDirectory: record.nativeCwd } : {}),
      topicStatus: topicStatus(record.topicStatus), agentSessionId: record.nativeTask?.sessionId ?? (record.nativeProjection ? record.agentSessionId : null),
      status: count ? "processing" : "idle", createdAt: record.createdAt, updatedAt: record.lastActiveAt,
      ...(count > 1 ? { queueLength: count - 1 } : {}) };
  }
  async setField(context: ThreadContext, ref: string, field: "label" | "topicStatus", value: unknown, op?: ThreadOperation): Promise<ThreadRecord> {
    const normalized = field === "label" ? topicLabel(value) : topicStatus(value);
    return this.mutate([field, context, ref, normalized], op, file => {
      const record = this.find(file, context, ref);
      if (!isTopicId(record.threadId)) throw new AunThreadError("NOT_SUPPORTED", "主话题不支持分类或业务状态");
      Object.assign(record, { [field]: normalized }); return record;
    });
  }
  async execute(argv: string[], context: ThreadContext, remote = false, op?: ThreadOperation): Promise<unknown> {
    const parsed = parseThreadCommand(argv, remote); commandContext(parsed, context);
    const { command, values, options } = parsed;
    if (command === "storage show") return this.store.usage();
    if (command === "storage compact") { await op?.guard?.(); return this.store.compact(); }
    if (command === "storage clean") {
      const cutoff = Number(options.before);
      if (cutoff > Date.now() - 7 * 86400000) throw new AunThreadError("INVALID_ARGUMENT", "清理仅允许七天以前的已关闭、已归档或已删除话题历史");
      let selected: ThreadRecord[] = [];
      const clean = (file: ThreadFile) => {
        const records = file.records.filter(record => record.self === context.self && (!context.peer || record.peer === context.peer)
          && (record.deleted || ["closed", "archived"].includes(record.topicStatus)) && record.lastActiveAt < cutoff && !this.runtime.count(record));
        selected = records;
        const result = { dryRun: !options.execute, self: context.self, peer: context.peer, before: cutoff,
          topics: records.filter(record => record.messages.length).length, messages: records.reduce((count, record) => count + record.messages.length, 0),
          contentBytes: records.reduce((count, record) => count + record.messages.reduce((sum, item) => sum + Buffer.byteLength(item.content), 0), 0) };
        if (options.execute) for (const record of records) {
          // 清理正文不清理消息身份，旧投递不能复活已删除的话题。
          record.firstMessageId ??= record.messages[0]?.msgId;
          record.prunedMessages = [...(record.prunedMessages ?? []), ...record.messages.map(({ msgId, dir }) => ({ msgId, dir }))];
          record.messages = [];
        }
        return result;
      };
      return options.execute ? this.store.transaction(clean, async () => {
        await op?.guard?.();
        if (selected.some(record => this.runtime.count(record))) throw new AunThreadError("TOPIC_BUSY", "清理期间话题开始执行，已取消本次清理");
      }) : clean(await this.store.read());
    }
    const prior = await this.store.read();
    const dryRun = command === "rebuild-index" && Boolean(options.check || options["dry-run"]);
    const bindings = await this.refresh(context.self, !dryRun && command !== "check-index");
    const file = await this.store.read();
    const ref = values[0];
    if (command === "peers") {
      const records = file.records.filter(r => r.self === context.self && !r.deleted && (!context.peer || r.peer === context.peer) && this.nativeVisible(r, context));
      return [...new Set(records.map(r => r.peer))].map(peer => {
        const entries = records.filter(r => r.peer === peer);
        return { peer, peerKind: "private", threadCount: entries.filter(r => isTopicId(r.threadId)).length || 1,
          lastActiveAt: entries.reduce((ts, r) => Math.max(ts, r.lastActiveAt), 0) };
      }).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    }
    if (command === "check-index" || command === "rebuild-index") {
      const records = file.records.filter(r => r.self === context.self && !r.deleted && isTopicId(r.threadId));
      const unindexed = new Set<string>();
      for (const binding of bindings) {
        if (binding.agentPlugin !== this.port.plugin(context.self)) continue;
        try {
          const source = JSON.parse(binding.source);
          if (!Array.isArray(source) || source.length !== 5 || source[0] !== "aun" || source[1] !== context.self || source[2] !== "" || !isTopicId(source[4])) continue;
          const peer = topicPeer(source[3]);
          if (!prior.records.some(r => r.self === context.self && r.peer === peer && r.threadId === source[4])) unindexed.add(source[4]);
        } catch { /* 不属于当前 AUN 关系的来源不参与重建。 */ }
      }
      // records 自身是权威快照，结构错误由 store 拒绝；缺项只从可信的宿主来源发现。
      return command === "check-index" ? { total: records.length, missing: unindexed.size, missingIds: [...unindexed], stale: 0, staleIds: [] }
        : { rebuilt: dryRun ? records.length + unindexed.size : records.length, added: unindexed.size, dryRun,
          preserved: prior.records.filter(r => r.self === context.self).length };
    }
    if (command === "list") {
      const peer = topicPeer(ref);
      if (context.peer && context.peer !== peer) throw new AunThreadError("NOT_ALLOWED", "不能列出其它对端话题");
      const all = file.records.filter(r => r.self === context.self && r.peer === peer && !r.deleted && this.nativeVisible(r, context));
      const requestedStatus = options.status === undefined ? undefined : topicStatus(options.status);
      const filtered = all.filter(r => (isTopicId(r.threadId) || r.messages.length > 0 && !requestedStatus && !options.label && !options.unlabeled)
        && (!requestedStatus || topicStatus(r.topicStatus) === requestedStatus) && (options.label === undefined || r.label === options.label) && (!options.unlabeled || !r.label))
        .sort((a, b) => options.sort === "created" ? b.createdAt - a.createdAt : b.lastActiveAt - a.lastActiveAt);
      const page = Number(options.page ?? 1), limit = Math.min(Number(options.limit ?? 10), 200), start = (page - 1) * limit;
      const threads = filtered.slice(start, start + limit).map(r => ({ ...publicThread(r), internal: false,
        ...(!isTopicId(r.threadId) ? { mainSession: true } : {}), msgTotal: r.messages.length,
        msg24h: r.messages.filter(m => m.timestamp >= Date.now() - 86400000).length,
        lastMsgSnippet: r.messages.at(-1)?.content.replace(/\n/g, " ").slice(0, 50) ?? "",
        ...(latest(r) ? { summarySnippet: latest(r)!.content!.replace(/\n/g, " ").slice(0, 100) } : {}) }));
      return { threads, totalMsgCount: threads.reduce((sum, r) => sum + r.msgTotal, 0),
        total: filtered.length, page, limit, hasMore: start + limit < filtered.length, peer, selfAid: context.self,
        sort: options.sort ?? "recent", ...(options.status === undefined ? {} : { status: options.status }),
        peerKnown: !!all.length, peerTopicCount: all.filter(r => isTopicId(r.threadId)).length, hasMainChat: all.some(r => !isTopicId(r.threadId)), indexState: "ok" };
    }
    if (command === "create") {
      const peer = topicPeer(ref);
      if (context.peer && context.peer !== peer) throw new AunThreadError("NOT_ALLOWED", "不能创建其它对端话题");
      return this.mutate(["create", context, parsed], op, file => {
        const record = this.make(context.self, peer, `thread-${Date.now()}-${randomBytes(2).toString("hex")}-${randomBytes(2).toString("hex")}`, topicTitle(String(options.name || "新话题"), true));
        record.label = topicLabel(options.label); if (options.status) record.topicStatus = topicStatus(options.status);
        this.unique(file, record, record.name); file.records.push(record); return publicThread(record);
      });
    }
    if (command === "rename") return publicThread(await this.rename(context, ref, values[1], op));
    if (command === "label" || command === "status") return publicThread(await this.setField(context, ref, command === "label" ? "label" : "topicStatus", options.clear ? null : values[1], op));
    if (command === "delete") return this.remove(context, ref, true, op);
    const record = this.find(file, context, ref, command === "history" || command.startsWith("summary "));
    if (command === "show") return { ...publicThread(record), running: !!this.runtime.count(record) };
    if (command === "history") {
      const matches = record.messages.filter(m => (options.before === undefined || m.timestamp <= Number(options.before))
        && (options.after === undefined || m.timestamp >= Number(options.after)) && (!options.direction || options.direction === "all" || m.dir === options.direction))
        .sort((a, b) => a.timestamp - b.timestamp);
      const messages = matches.slice(-Number(options.limit ?? 50));
      return { count: messages.length, total: matches.length, messages, peer: record.peer,
        threadId: isTopicId(record.threadId) ? record.threadId : ref.startsWith("main:") ? mainTopicId(context.self, record.peer) : "" };
    }
    if (command === "summary show" || command === "summary log") return { thread: publicThread(record), currentSummary: latest(record),
      ...(command === "summary log" ? { summaries: record.summaries.filter(s => s.content !== null) } : {}) };
    if (command === "summary set" || command === "summary clear") {
      const result = await this.mutate([command, context, parsed], op, file => {
        const current = this.find(file, context, ref, true);
        if (options["if-rev"] !== undefined && Number(options["if-rev"]) !== current.summaries.length) throw new AunThreadError("SUMMARY_CAS_CONFLICT", `摘要版本冲突，当前为 ${current.summaries.length}`);
        if (command === "summary clear" && !current.summaries.length) return { rev: 0 };
        const timestamp = current.messages.length ? current.messages.reduce((ts, m) => Math.max(ts, m.timestamp), 0) : undefined;
        const entry = { rev: current.summaries.length + 1, content: command === "summary clear" ? null : values[1], updatedAt: Date.now(),
          ...(command === "summary set" && timestamp !== undefined ? { coveredThroughTs: timestamp } : {}) };
        current.summaries.push(entry);
        const result: { rev: number; coveredThroughTs?: number; renamedTo?: string; renamedChanged?: boolean; renameError?: string } = {
          rev: entry.rev, ...(entry.coveredThroughTs === undefined ? {} : { coveredThroughTs: entry.coveredThroughTs }) };
        if (command === "summary set" && options.name !== "-") {
          try {
            if (current.deleted) throw new AunThreadError("TOPIC_NOT_FOUND", "已删除话题无法改名");
            const name = topicTitle(String(options.name), true); this.unique(file, current, name);
            result.renamedChanged = current.name !== name; result.renamedTo = name;
            if (result.renamedChanged) { current.name = name; current.nameUpdatedAt = Math.max(Date.now(), current.nameUpdatedAt + 1); current.renamePending = true; }
          } catch (error) { result.renameError = error instanceof Error ? error.message : String(error); }
        }
        return result;
      });
      if ("renamedTo" in result && result.renamedTo) {
        try { const current = this.find(await this.store.read(), context, ref, true); await this.flushRename(current); }
        catch (error) { return { ...result, renameError: error instanceof Error ? error.message : String(error) }; }
      }
      return result;
    }
    throw new AunThreadError("NOT_SUPPORTED", "尚未支持此话题操作");
  }
}
