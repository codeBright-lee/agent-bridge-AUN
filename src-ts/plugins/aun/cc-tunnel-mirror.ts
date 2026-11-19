import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface CcMirrorEntry {
  key: string;
  aid: string;
  peer: string;
  threadId: string;
  sessionId: string;
  association: string;
  enabled: boolean;
  cursor?: string;
  seen: string[];
  inFlightSourceId?: string;
  unknownSourceId?: string;
  resetRequired?: boolean;
  pauseReason?: "delivery_unknown" | "source_changed" | "authorization_changed";
  updatedAt: number;
}
interface MirrorFile { schemaVersion: 1; entries: CcMirrorEntry[]; }

function validText(value: unknown, max: number, empty = false): value is string {
  return typeof value === "string" && (empty || value.length > 0) && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}
function validEntry(value: unknown): value is CcMirrorEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as CcMirrorEntry;
  return validText(entry.key, 1024) && validText(entry.aid, 256) && validText(entry.peer, 256)
    && validText(entry.threadId, 512) && validText(entry.sessionId, 512) && validText(entry.association, 512, true)
    && typeof entry.enabled === "boolean" && (entry.cursor === undefined || validText(entry.cursor, 4096))
    && Array.isArray(entry.seen) && entry.seen.length <= 10_000 && entry.seen.every(item => validText(item, 512))
    && new Set(entry.seen).size === entry.seen.length
    && (entry.inFlightSourceId === undefined || validText(entry.inFlightSourceId, 512))
    && (entry.unknownSourceId === undefined || validText(entry.unknownSourceId, 512))
    && (entry.resetRequired === undefined || typeof entry.resetRequired === "boolean")
    && (entry.pauseReason === undefined || ["delivery_unknown", "source_changed", "authorization_changed"].includes(entry.pauseReason))
    && Number.isSafeInteger(entry.updatedAt) && entry.updatedAt > 0;
}

/** 本地镜像账本；不保存正文，只保存源消息键、游标和未知投递状态。 */
export class CcTunnelMirrorStore {
  private entries = new Map<string, CcMirrorEntry>();
  private constructor(private readonly path: string) {}

  static async open(path: string): Promise<CcTunnelMirrorStore> {
    const store = new CcTunnelMirrorStore(path);
    try {
      const file = JSON.parse(await readFile(path, "utf8")) as MirrorFile;
      if (file.schemaVersion !== 1 || !Array.isArray(file.entries) || file.entries.length > 1_000 || !file.entries.every(validEntry)) throw new Error("镜像账本结构无效");
      store.entries = new Map(file.entries.map(entry => [entry.key, structuredClone(entry)]));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Claude 镜像账本不可用，已停止自动同步");
    }
    return store;
  }

  list(): CcMirrorEntry[] { return [...this.entries.values()].map(entry => structuredClone(entry)); }
  get(key: string): CcMirrorEntry | undefined { const entry = this.entries.get(key); return entry && structuredClone(entry); }
  async put(entry: CcMirrorEntry): Promise<void> {
    if (!validEntry(entry)) throw new Error("Claude 镜像记录结构无效");
    this.entries.set(entry.key, structuredClone(entry));
    await this.save();
  }
  async remove(key: string): Promise<void> { this.entries.delete(key); await this.save(); }

  private async save(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    try { await writeFile(temporary, JSON.stringify({ schemaVersion: 1, entries: this.list() }, null, 2)); await rename(temporary, this.path); }
    finally { await rm(temporary, { force: true }); }
  }
}

export function ccMirrorKey(aid: string, peer: string, threadId: string): string { return JSON.stringify([aid, peer, threadId]); }
