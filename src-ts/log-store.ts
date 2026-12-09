import { appendFile, mkdir, open, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join } from "node:path";

export interface LogEntry { time: string; level: "info" | "warn" | "error"; source: string; message: string; fields?: Record<string, unknown>; }
const MAX_BYTES = 32 * 1024 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRY_BYTES = 64 * 1024;
const LOG_READ_CHUNK_BYTES = 64 * 1024;
const BODY_KEYS = /^(?:text|prompt|task|content|body|payload|params|response|data)$/i;
const SECRET_KEYS = /(?:secret|password|private.?key|seed|token|api.?key|authorization|credential)/i;

function safeValue(value: unknown, key = ""): unknown {
  if (SECRET_KEYS.test(key)) return "[已隐藏]";
  if (BODY_KEYS.test(key)) return "[正文已省略]";
  if (typeof value === "string") return value.replace(/https?:\/\/[^\s"'<>]+/gi, url => url.includes("?") ? `${url.slice(0, url.indexOf("?"))}?[参数已隐藏]` : url).slice(0, 4096);
  if (Array.isArray(value)) return value.slice(0, 100).map(item => safeValue(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 100).map(([name, item]) => [name, safeValue(item, name)]));
  return value;
}

function parseLine(line: string, cutoff: number): LogEntry | undefined {
  try {
    const entry = JSON.parse(line) as LogEntry;
    if (!Number.isFinite(Date.parse(entry.time)) || Date.parse(entry.time) < cutoff) return undefined;
    return entry;
  } catch { return undefined; }
}

async function* readLinesReverse(file: string): AsyncGenerator<string> {
  let handle: FileHandle;
  try { handle = await open(file, "r"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  let position = (await handle.stat()).size;
  let remainder = Buffer.alloc(0);
  let skippingOversizedLine = false;
  try {
    while (position > 0) {
      const length = Math.min(LOG_READ_CHUNK_BYTES, position);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      const data = Buffer.concat([chunk.subarray(0, bytesRead), remainder]);
      let end = data.length;
      for (let index = data.length - 1; index >= 0; index--) {
        if (data[index] !== 10) continue;
        if (!skippingOversizedLine && end - index - 1 <= MAX_ENTRY_BYTES) yield data.toString("utf8", index + 1, end);
        skippingOversizedLine = false;
        end = index;
      }
      remainder = data.subarray(0, end);
      if (remainder.length > MAX_ENTRY_BYTES) { remainder = Buffer.alloc(0); skippingOversizedLine = true; }
    }
    if (remainder.length && !skippingOversizedLine && remainder.length <= MAX_ENTRY_BYTES) yield remainder.toString("utf8");
  } finally { await handle.close(); }
}

export class LogStore {
  private queue: Promise<void> = Promise.resolve();
  private nextCleanupAt = 0;
  private cleanupScheduled = false;
  constructor(private readonly directory: string, private readonly maxBytes = MAX_BYTES, private readonly now: () => number = Date.now) {}
  append(entry: LogEntry): void {
    this.queue = this.queue.catch(() => undefined).then(async () => {
      await mkdir(this.directory, { recursive: true });
      const file = join(this.directory, "mab.log");
      const safe = safeValue(entry) as LogEntry;
      let line = `${JSON.stringify(safe)}\n`;
      if (Buffer.byteLength(line) > MAX_ENTRY_BYTES) line = `${JSON.stringify({ time: entry.time, level: entry.level, source: entry.source, message: entry.message.slice(0, 1000), fields: { omitted: "日志字段超过单条大小限制" } })}\n`;
      let size = 0; try { size = (await stat(file)).size; } catch { /* 首次写入 */ }
      const activeLimit = Math.max(1, Math.floor(this.maxBytes / 2));
      if (Buffer.byteLength(line) > activeLimit) {
        line = `${JSON.stringify({ time: entry.time, level: entry.level, source: "日志", message: "日志过长，已省略" })}\n`;
        if (Buffer.byteLength(line) > activeLimit) return;
      }
      const archive = join(this.directory, "mab.log.1");
      try { if ((await stat(archive)).size > activeLimit) await unlink(archive); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (size + Buffer.byteLength(line) > activeLimit) {
        try { await unlink(archive); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (size > activeLimit) await unlink(file);
        else if (size) await rename(file, archive);
      }
      await appendFile(file, line, "utf8");
    }).catch(() => undefined);
  }
  async flush(): Promise<void> { await this.queue; }
  async page(page = 1, pageSize = 100, minLevel?: string, query?: string, source?: string, since?: string, until?: string): Promise<{ logs: LogEntry[]; page: number; pageSize: number; total: number | null; hasNext: boolean }> {
    // 清理期间读取已落盘快照，避免翻页被全文件清理及其后的写入阻塞。
    if (!this.cleanupScheduled) await this.queue;
    await mkdir(this.directory, { recursive: true });
    const size = Math.min(100, Math.max(1, Math.floor(pageSize) || 100)); const current = Math.max(1, Math.floor(page) || 1);
    const start = (current - 1) * size; const limit = start + size;
    const files = [join(this.directory, "mab.log"), join(this.directory, "mab.log.1")];
    const entries: LogEntry[] = [];
    const levels = ["info", "warn", "error"];
    const minimum = levels.includes(minLevel ?? "") ? levels.indexOf(minLevel!) : 0;
    const keyword = query?.trim().toLocaleLowerCase();
    const selectedSource = source?.trim().toLocaleLowerCase();
    const startTime = since ? Date.parse(since) : Number.NEGATIVE_INFINITY;
    const endTime = until ? Date.parse(until) : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(startTime) && since || !Number.isFinite(endTime) && until) throw new Error("日志时间格式无效");
    if (startTime > endTime) throw new Error("开始时间不能晚于结束时间");
    for (const file of files) {
      for await (const line of readLinesReverse(file)) {
        const entry = parseLine(line, this.now() - RETENTION_MS);
        if (!entry) continue;
        const timestamp = Date.parse(entry.time);
        const searchable = [entry.source, entry.message, JSON.stringify(entry.fields ?? {})].join(" ").toLocaleLowerCase();
        if (levels.indexOf(entry.level) < minimum || selectedSource && entry.source.toLocaleLowerCase() !== selectedSource || timestamp < startTime || timestamp > endTime || keyword && !searchable.includes(keyword)) continue;
        entries.push(entry);
        if (entries.length > limit) break;
      }
      if (entries.length > limit) break;
    }
    entries.sort((a, b) => b.time.localeCompare(a.time));
    const result = { logs: entries.slice(start, limit), page: current, pageSize: size, total: null, hasNext: entries.length > limit };
    this.scheduleCleanup();
    return result;
  }
  private scheduleCleanup(): void {
    const now = this.now();
    if (now < this.nextCleanupAt || this.cleanupScheduled) return;
    this.cleanupScheduled = true;
    const task = this.queue.catch(() => undefined).then(() => this.cleanup()).finally(() => {
      this.cleanupScheduled = false;
      this.nextCleanupAt = now + 60 * 60 * 1000;
    });
    this.queue = task.catch(() => undefined);
  }
  private async cleanup(): Promise<void> {
    const now = this.now();
    const cutoff = now - RETENTION_MS;
    for (const name of ["mab.log.1", "mab.log"]) {
      const file = join(this.directory, name); const temp = `${file}.${process.pid}.tmp`;
      let source;
      let target;
      try {
        const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
        target = createWriteStream(temp, { flags: "w" });
        for await (const line of lines) {
          if (!parseLine(line, cutoff)) continue;
          if (!target.write(`${line}\n`)) await once(target, "drain");
        }
        target.end(); await once(target, "close");
        await rename(temp, file);
      } catch (error) {
        target?.destroy();
        await unlink(temp).catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    let total = 0;
    for (const name of ["mab.log.1", "mab.log"]) { try { total += (await stat(join(this.directory, name))).size; } catch { /* 尚未创建 */ } }
    if (total > this.maxBytes) await unlink(join(this.directory, "mab.log.1")).catch(() => undefined);
  }
}
