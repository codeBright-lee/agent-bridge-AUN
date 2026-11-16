import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { AID_PATTERN } from "../../aid-pattern";

export interface OwnedAgentMdChange { aid: string; etag: string; event_id: string; }
interface Entry extends OwnedAgentMdChange { ownerAid: string; pending: boolean; }
const aidPattern = AID_PATTERN;

function valid(value: unknown): value is Entry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Entry;
  return [entry.ownerAid, entry.aid].every(aid => typeof aid === "string" && aidPattern.test(aid))
    && [entry.etag, entry.event_id].every(text => typeof text === "string" && text.length > 0 && text.length <= 512) && typeof entry.pending === "boolean";
}

export class OwnedProfileSync {
  private entries = new Map<string, Entry>();
  private work: Promise<unknown> = Promise.resolve();
  private closed = false;
  private constructor(private readonly file: string, private readonly apply: (ownerAid: string, event: OwnedAgentMdChange) => Promise<void>) {}

  static async open(file: string, apply: (ownerAid: string, event: OwnedAgentMdChange) => Promise<void>): Promise<OwnedProfileSync> {
    const store = new OwnedProfileSync(file, apply);
    let raw: string;
    try { raw = await readFile(file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return store; throw error; }
    let snapshot: { version: number; entries: Entry[] };
    try { snapshot = JSON.parse(raw); }
    catch { throw new Error("Owner 资料同步账本损坏"); }
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.entries) || !snapshot.entries.every(valid)) throw new Error("Owner 资料同步账本格式无效");
    for (const entry of snapshot.entries) {
      const key = JSON.stringify([entry.ownerAid, entry.aid]);
      if (store.entries.has(key)) throw new Error("Owner 资料同步账本存在重复身份");
      store.entries.set(key, entry);
    }
    return store;
  }

  get pending(): number { return [...this.entries.values()].filter(entry => entry.pending).length; }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Owner 资料同步已关闭"));
    const next = this.work.catch(() => undefined).then(run);
    this.work = next;
    return next;
  }

  private async persist(key: string, entry: Entry): Promise<void> {
    const next = new Map(this.entries).set(key, entry);
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temp, "wx", 0o600);
      try { await handle.writeFile(`${JSON.stringify({ version: 1, entries: [...next.values()] })}\n`, "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temp, this.file);
      this.entries = next;
    } finally { await rm(temp, { force: true }); }
  }

  handle(ownerAid: string, value: unknown): Promise<void> {
    if (!value || typeof value !== "object" || !valid({ ...value, ownerAid, pending: true })) return Promise.reject(new Error("Owner 名片变更事件格式无效"));
    const event = value as OwnedAgentMdChange;
    return this.serial(async () => {
      const key = JSON.stringify([ownerAid, event.aid]), previous = this.entries.get(key);
      if (previous?.event_id === event.event_id && !previous.pending) return;
      const entry: Entry = { aid: event.aid, etag: event.etag, event_id: event.event_id, ownerAid, pending: true };
      this.entries.set(key, entry);
      await this.persist(key, entry);
      await this.apply(ownerAid, event);
      await this.persist(key, { ...entry, pending: false });
    });
  }

  retry(): Promise<void> {
    return this.serial(async () => {
      for (const [key, entry] of this.entries) {
        if (!entry.pending) continue;
        await this.persist(key, entry);
        try { await this.apply(entry.ownerAid, entry); }
        catch { continue; }
        await this.persist(key, { ...entry, pending: false });
      }
    });
  }

  async close(): Promise<void> { this.closed = true; await this.work.catch(() => undefined); }
}
