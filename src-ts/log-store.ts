import { appendFile, mkdir, readdir, readFile, stat, unlink, rename } from "node:fs/promises";
import { join } from "node:path";

export interface LogEntry { time: string; level: "info" | "warn" | "error"; source: string; message: string; fields?: Record<string, unknown>; }
const MAX_BYTES = 500 * 1024 * 1024;

export class LogStore {
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly directory: string, private readonly maxBytes = MAX_BYTES) {}
  append(entry: LogEntry): void {
    this.queue = this.queue.catch(() => undefined).then(async () => {
      await mkdir(this.directory, { recursive: true });
      const file = join(this.directory, "mab.log");
      const line = `${JSON.stringify(entry)}\n`;
      let size = 0; try { size = (await stat(file)).size; } catch { /* 首次写入 */ }
      if (size + Buffer.byteLength(line) > this.maxBytes / 2) {
        const archive = join(this.directory, "mab.log.1");
        try { await unlink(archive); } catch { /* 无归档 */ }
        try { await rename(file, archive); } catch { /* 并发首次写入 */ }
      }
      await appendFile(file, line, "utf8");
    });
  }
  async flush(): Promise<void> { await this.queue; }
  async page(page = 1, pageSize = 100): Promise<{ logs: LogEntry[]; page: number; pageSize: number; total: number; hasNext: boolean }> {
    const size = Math.min(100, Math.max(1, Math.floor(pageSize) || 100)); const current = Math.max(1, Math.floor(page) || 1);
    const files = [join(this.directory, "mab.log.1"), join(this.directory, "mab.log")]; const entries: LogEntry[] = [];
    for (const file of files) { try { const text = await readFile(file, "utf8"); for (const line of text.split("\n")) { if (!line.trim()) continue; try { entries.push(JSON.parse(line)); } catch { /* 忽略损坏行 */ } } } catch { /* 文件尚未创建 */ } }
    entries.sort((a, b) => b.time.localeCompare(a.time)); const start = (current - 1) * size;
    return { logs: entries.slice(start, start + size), page: current, pageSize: size, total: entries.length, hasNext: start + size < entries.length };
  }
}
