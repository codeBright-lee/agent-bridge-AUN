import { AsyncLocalStorage } from "node:async_hooks";
import { readFile, mkdir, writeFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { LayoutIdentity, LayoutOperation, LayoutVerification } from "./profile";
import { parseLayoutVerification } from "./records";

interface PeerExecution {
  pluginId: string; peerAid: string; peerRequestId: string;
  selected?: { candidateHash: string; identity: LayoutIdentity; sourceCommit: string };
  operations: Set<LayoutOperation>;
}

/** 只有宿主的已认证 AUN 入站链路能够创建执行上下文；不保存聊天正文。 */
export class LayoutEvidenceLedger {
  private readonly scope = new AsyncLocalStorage<PeerExecution>();
  private records?: LayoutVerification[];
  private writes: Promise<unknown> = Promise.resolve();
  constructor(private readonly stateDir: string, private readonly now = Date.now) {}
  current(): PeerExecution | undefined { return this.scope.getStore(); }
  async run<T>(input: Pick<PeerExecution, "pluginId" | "peerAid" | "peerRequestId"> | undefined, work: () => Promise<T>): Promise<T> {
    if (!input) return work();
    const execution: PeerExecution = { ...input, operations: new Set() };
    return this.scope.run(execution, async () => {
      const result = await work();
      if (execution.selected && execution.operations.size) {
        const selected = execution.selected;
        const record: LayoutVerification = { ...selected, peerAid: input.peerAid, peerRequestId: input.peerRequestId, operations: [...execution.operations], resultReceivedAt: this.now() };
        const next = this.writes.catch(() => {}).then(async () => {
          const records = await this.load();
          const updated = [...records.filter(item => item.peerRequestId !== record.peerRequestId || item.peerAid !== record.peerAid), record].slice(-512);
          await this.save(updated); this.records = updated;
        });
        this.writes = next; await next;
      }
      return result;
    });
  }
  applied(candidateHash: string, identity: LayoutIdentity, sourceCommit: string, operation: LayoutOperation): void {
    const current = this.current();
    if (!current || current.pluginId !== identity.pluginId) return;
    if (current.selected && current.selected.candidateHash !== candidateHash) throw new Error("同次验收不能切换布局候选");
    current.selected = { candidateHash, identity: structuredClone(identity), sourceCommit };
    current.operations.add(operation);
  }
  async verify(value: LayoutVerification): Promise<boolean> {
    await this.writes;
    return (await this.load()).some(item => item.candidateHash === value.candidateHash && item.sourceCommit === value.sourceCommit
      && item.peerAid === value.peerAid && item.peerRequestId === value.peerRequestId && item.resultReceivedAt === value.resultReceivedAt
      && JSON.stringify(item.identity) === JSON.stringify(value.identity) && value.operations.every(op => item.operations.includes(op)));
  }
  async list(candidateHash: string): Promise<LayoutVerification[]> {
    await this.writes; return structuredClone((await this.load()).filter(record => record.candidateHash === candidateHash));
  }
  private async load(): Promise<LayoutVerification[]> {
    if (this.records) return this.records;
    try {
      const data = await readFile(join(this.stateDir, "desktop-layouts", "evidence.json"));
      if (data.length > 1024 * 1024) throw new Error("布局验收账本超过大小限制");
      const parsed = JSON.parse(data.toString("utf8"));
      if (!parsed || parsed.schema !== 1 || Object.keys(parsed).some(key => !["schema", "records"].includes(key)) || !Array.isArray(parsed.records) || parsed.records.length > 512) throw new Error("布局验收账本无效");
      this.records = parsed.records.map((record: unknown) => parseLayoutVerification(record, this.now()));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; this.records = []; }
    return this.records!;
  }
  private async save(records: LayoutVerification[]): Promise<void> {
    const dir = join(this.stateDir, "desktop-layouts"), path = join(dir, "evidence.json"), temp = `${path}.${randomUUID()}.tmp`;
    await mkdir(dir, { recursive: true });
    try { await writeFile(temp, JSON.stringify({ schema: 1, records }), { mode: 0o600 }); await rename(temp, path); }
    finally { await rm(temp, { force: true }); }
  }
}
