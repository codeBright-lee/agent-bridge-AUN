import { AunThreadError, type ThreadRecord } from "./thread-types";

export interface ThreadLease { signal: AbortSignal; finish(): void; }
/** 排队也算运行；退役同时取消所有排队/执行信号，旧回调不能重新进入新代次。 */
export class AunThreadRuntime {
  private readonly active = new Map<string, Set<AbortController>>();
  private readonly retired = new Set<string>();
  begin(record: ThreadRecord): ThreadLease {
    if (this.retired.has(record.sessionId)) throw new AunThreadError("INVALID_STATE", "话题执行代次已退役");
    const controller = new AbortController();
    const entries = this.active.get(record.sessionId) ?? new Set<AbortController>();
    entries.add(controller); this.active.set(record.sessionId, entries);
    return { signal: controller.signal, finish: () => { entries.delete(controller); if (!entries.size && this.active.get(record.sessionId) === entries) this.active.delete(record.sessionId); } };
  }
  count(record: ThreadRecord): number { return this.active.get(record.sessionId)?.size ?? 0; }
  interrupt(record: ThreadRecord): void {
    const entries = this.active.get(record.sessionId);
    this.active.delete(record.sessionId);
    for (const controller of entries ?? []) controller.abort(new AunThreadError("TASK_STOPPED", "当前话题已停止，待发消息已取消"));
  }
  retire(record: ThreadRecord): void {
    this.retired.add(record.sessionId);
    for (const controller of this.active.get(record.sessionId) ?? []) controller.abort(new Error("话题绑定已退役"));
    this.active.delete(record.sessionId);
  }
  close(): void {
    for (const entries of this.active.values()) for (const controller of entries) controller.abort(new Error("AUN 话题服务已停用"));
    this.active.clear();
  }
}
