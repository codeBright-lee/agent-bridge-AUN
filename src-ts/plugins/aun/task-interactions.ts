import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { isInteraction, isInteractionResponse, matchesInteractionResponse, type AgentInteraction, type AgentInteractionResponse } from "../../agent-interaction";

export interface AunTaskInteractionScope {
  selfAid: string;
  peerAid: string;
  threadId: string;
  requestId: string;
  association: string;
}
interface PendingInteraction { scope: AunTaskInteractionScope; snapshot: AgentInteraction; resolve(value: AgentInteractionResponse): void; reject(error: Error): void; }
interface Receipt { scope: AunTaskInteractionScope; snapshot: AgentInteraction; response: AgentInteractionResponse; consumedAt: number; }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const same = isDeepStrictEqual;
export function normalizeAunInteractionResponse(value: unknown): AgentInteractionResponse | undefined {
  if (isInteractionResponse(value)) return value;
  if (!object(value) || Object.hasOwn(value, "input") || !Object.hasOwn(value, "text")) return undefined;
  const { text, ...rest } = value;
  const response = { ...rest, input: text };
  return isInteractionResponse(response) ? response : undefined;
}
const validScope = (value: AunTaskInteractionScope) => [value.selfAid, value.peerAid].every(item => typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{2,255}$/.test(item))
  && [value.threadId, value.requestId].every(item => typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(item))
  && typeof value.association === "string" && value.association.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value.association);

/** 将交互响应绑定到原始已认证任务，并先持久化消费回执再释放原任务。 */
export class AunTaskInteractions {
  private readonly pending = new Map<string, PendingInteraction>();
  private receipts = new Map<string, Receipt>();
  private writes: Promise<unknown> = Promise.resolve();
  private loaded?: Promise<void>;
  private static readonly maxBytes = 8 * 1024 * 1024;

  constructor(private readonly dataDir: string, private readonly now: () => number = Date.now) {}

  wait(scope: AunTaskInteractionScope, snapshot: AgentInteraction, signal: AbortSignal): { result: Promise<AgentInteractionResponse>; close(): void } {
    if (!validScope(scope) || !isInteraction(snapshot) || snapshot.sessionId.length > 512) throw new Error("AUN 交互任务绑定无效");
    const key = this.key(scope);
    if (this.pending.has(key)) throw new Error("该 AUN 原任务已有待确认交互");
    let resolve!: (value: AgentInteractionResponse) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<AgentInteractionResponse>((ok, fail) => { resolve = ok; reject = fail; });
    void result.catch(() => undefined);
    const entry: PendingInteraction = { scope: structuredClone(scope), snapshot: structuredClone(snapshot), resolve, reject };
    this.pending.set(key, entry);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", abort);
      if (this.pending.get(key) === entry) this.pending.delete(key);
    };
    const abort = () => {
      if (this.pending.get(key) !== entry) return;
      close(); reject(signal.reason instanceof Error ? signal.reason : new Error("AUN 原任务已取消"));
    };
    if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
    void this.ensureLoaded().catch(error => { if (this.pending.get(key) === entry) { close(); reject(error instanceof Error ? error : new Error(String(error))); } });
    return { result, close };
  }

  async respond(scope: AunTaskInteractionScope, value: unknown): Promise<"accepted" | "consumed"> {
    const response = normalizeAunInteractionResponse(value);
    if (!validScope(scope) || !response || response.requestId !== scope.requestId) throw new Error("AUN 交互响应字段或原任务请求不一致");
    await this.ensureLoaded();
    return this.serial(async () => {
      const key = this.key(scope);
      const pending = this.pending.get(key);
      const receipt = this.receipts.get(response.interactionId);
      if (receipt || !pending) {
        if (receipt && same(receipt.scope, scope) && same(receipt.response, response)) return "consumed";
        if (receipt) throw new Error("AUN 交互已消费或响应内容不一致");
        throw new Error("AUN 交互未知、过期或没有待确认任务");
      }
      if (!same(pending.scope, scope) || response.requestId !== pending.scope.requestId || !matchesInteractionResponse(pending.snapshot, response)) throw new Error("AUN 交互响应与原任务快照、选项或输入不一致");
      const consumed: Receipt = { scope: structuredClone(scope), snapshot: structuredClone(pending.snapshot), response: structuredClone(response), consumedAt: this.now() };
      const next = new Map(this.receipts); next.set(response.interactionId, consumed);
      await this.persist(next);
      if (this.pending.get(key) !== pending) throw new Error("AUN 原任务已取消，响应已记录但未执行");
      this.pending.delete(key);
      pending.resolve(structuredClone(response));
      return "accepted";
    });
  }

  closeAid(aid: string): void {
    for (const [key, pending] of this.pending) if (pending.scope.selfAid === aid) { this.pending.delete(key); pending.reject(new Error("AUN 身份关联已解除，确认未执行")); }
  }

  closeAll(reason = new Error("AUN 插件已停止")): void {
    for (const [key, pending] of this.pending) { this.pending.delete(key); pending.reject(reason); }
  }

  private key(scope: AunTaskInteractionScope): string { return `${scope.selfAid}\n${scope.peerAid}\n${scope.threadId}\n${scope.requestId}\n${scope.association}`; }
  private serial<T>(run: () => Promise<T>): Promise<T> { const next = this.writes.catch(() => undefined).then(run); this.writes = next; return next; }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return this.loaded;
    this.loaded = (async () => {
      const file = `${this.dataDir}/task-interactions.json`;
      let text: string;
      try { if ((await stat(file)).size > AunTaskInteractions.maxBytes) throw new Error("AUN 交互账本超过安全上限"); text = await readFile(file, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      let value: unknown;
      try { value = JSON.parse(text); } catch { throw new Error("AUN 交互账本损坏"); }
      if (!object(value) || value.version !== 1 || !Array.isArray(value.receipts) || value.receipts.length > 4096) throw new Error("AUN 交互账本格式无效");
      for (const item of value.receipts) {
        if (!object(item) || !object(item.scope) || !validScope(item.scope as unknown as AunTaskInteractionScope) || !isInteraction(item.snapshot)
          || !isInteractionResponse(item.response) || !Number.isSafeInteger(item.consumedAt)
          || item.response.requestId !== item.scope.requestId || !matchesInteractionResponse(item.snapshot, item.response as AgentInteractionResponse)
          || this.receipts.has(item.response.interactionId)) throw new Error("AUN 交互账本记录无效");
        this.receipts.set(item.response.interactionId, item as unknown as Receipt);
      }
    })();
    return this.loaded;
  }

  private async persist(next: Map<string, Receipt>): Promise<void> {
    const file = `${this.dataDir}/task-interactions.json`;
    const data = `${JSON.stringify({ version: 1, receipts: [...next.values()] })}\n`;
    if (Buffer.byteLength(data) > AunTaskInteractions.maxBytes || next.size > 4096) throw new Error("AUN 交互回执账本已满");
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, file); this.receipts = next;
    } finally { await rm(temporary, { force: true }); }
  }
}
