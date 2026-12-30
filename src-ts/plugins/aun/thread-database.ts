import { chmod, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AunThreadError, type ThreadFile, type ThreadRecord } from "./thread-types";

const writers = new Map<string, Promise<unknown>>();
const initializers = new Map<string, Promise<void>>();
export const THREAD_DATABASE_MAX_BYTES = 64 * 1024 * 1024;
const walLimit = 16 * 1024 * 1024;
const empty = (): ThreadFile => ({ schemaVersion: 1, records: [], receipts: [] });
const key = (r: Pick<ThreadRecord, "self" | "peer" | "threadId">) => JSON.stringify([r.self, r.peer, r.threadId]);
const encode = (value: unknown) => JSON.stringify(value);
const metadata = ({ messages: _messages, summaries: _summaries, ...record }: ThreadRecord) => record;
const bytes = async (path: string) => { try { return (await stat(path)).size; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; } };
const exists = async (path: string) => { try { await stat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } };
const busy = (error: unknown) => [5, 6].includes(Number((error as { errcode?: number }).errcode) & 0xff);

function storageError(error: unknown): Error {
  if (error instanceof AunThreadError) return error;
  const code = Number((error as { errcode?: number }).errcode) & 0xff;
  if (code === 5 || code === 6) return new AunThreadError("THREAD_STORE_BUSY", "话题数据库写入仍被占用，原提交保留；未重复执行桌面任务");
  if (code === 13) return new AunThreadError("THREAD_STORE_LIMIT", "话题数据库达到容量上限或磁盘空间不足，原提交保留；请预览清理历史后重试");
  return new AunThreadError("THREAD_STORE_CORRUPT", "话题数据库不可读写，原数据已保留，未回退空目录或旧 JSON；请检查磁盘、权限或恢复备份");
}

/** AUNCore 共用的行级存储；JSON 仅作为一次性迁移源，后续写入不替换数据库文件。 */
export class AunThreadDatabase {
  private readonly maxBytes: number;
  constructor(readonly path: string, readonly legacyPath: string, private readonly validate: (value: unknown) => value is ThreadFile, options: { maxBytes?: number } = {}) {
    this.maxBytes = options.maxBytes ?? THREAD_DATABASE_MAX_BYTES;
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 65536 || this.maxBytes > THREAD_DATABASE_MAX_BYTES || this.maxBytes % 4096) throw new AunThreadError("INVALID_ARGUMENT", "话题数据库容量须为 64 KiB 至 64 MiB 之间的 4096 字节倍数");
  }

  private configure(db: DatabaseSync, write = true): void {
    db.exec("PRAGMA busy_timeout=50; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=128; PRAGMA journal_size_limit=2097152;");
    if (write) {
      const pageSize = Number((db.prepare("PRAGMA page_size").get() as any).page_size);
      const actual = Number((db.prepare(`PRAGMA max_page_count=${Math.floor(this.maxBytes / pageSize)}`).get() as any).max_page_count);
      if (actual * pageSize > this.maxBytes) throw new AunThreadError("THREAD_STORE_LIMIT", "话题数据库已超过容量预算，未继续写入；请先备份并离线清理");
    }
  }

  /** 只等待取得写锁，不在 Node 主线程连续阻塞五秒，也不重放业务回调。 */
  private async lock(operation: () => void): Promise<void> {
    const deadline = performance.now() + 5000;
    for (;;) {
      try { operation(); return; }
      catch (error) { if (!busy(error) || performance.now() >= deadline) throw error; }
      await delay(50);
    }
  }

  private async markMigrated(): Promise<void> {
    if (await exists(`${this.path}.migrated`)) return;
    try {
      const marker = await open(`${this.path}.migrated`, "wx", 0o600);
      try { await marker.writeFile('{"engine":"sqlite","schemaVersion":1}\n'); await marker.sync(); }
      finally { await marker.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }

  private async initialize(create: boolean): Promise<boolean> {
    if (!await exists(this.path)) {
      if (await exists(`${this.path}.migrated`)) throw new AunThreadError("THREAD_STORE_MISSING", "已迁移的话题数据库丢失，未重新导入过期 JSON；请恢复数据库备份");
      if (!create && !await exists(this.legacyPath)) return false;
    }
    const pending = initializers.get(this.path);
    if (pending) { await pending; return true; }
    const task = (async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(this.path);
      try {
        await chmod(this.path, 0o600);
        let version = 0;
        await this.lock(() => {
          this.configure(db, false);
          version = Number((db.prepare("PRAGMA user_version").get() as any).user_version);
          if (version === 0) this.configure(db);
        });
        if (version === 1) { await this.markMigrated(); return; }
        if (version !== 0) throw new AunThreadError("THREAD_STORE_VERSION", "话题数据库版本不受支持，未覆盖原库");
        let source: Buffer | undefined, file = empty();
        if (await exists(this.legacyPath)) {
          if (await bytes(this.legacyPath) > THREAD_DATABASE_MAX_BYTES) throw new AunThreadError("THREAD_STORE_LIMIT", "旧话题 JSON 超过迁移上限，原文件保留");
          source = await readFile(this.legacyPath);
          const decoded: unknown = JSON.parse(source.toString("utf8"));
          if (!this.validate(decoded)) throw new AunThreadError("THREAD_STORE_CORRUPT", "旧话题 JSON 结构损坏，未导入空目录；请恢复备份");
          file = decoded;
        }
        await this.lock(() => { db.exec("PRAGMA journal_mode=WAL"); });
        await this.lock(() => { db.exec("BEGIN IMMEDIATE"); });
        try {
          // 另一个进程可能已在等待期间完成迁移；同一数据库只导入一次。
          if (Number((db.prepare("PRAGMA user_version").get() as any).user_version) === 0) {
            if (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().length) throw new AunThreadError("THREAD_STORE_VERSION", "话题数据库结构不受支持，未覆盖原库");
            db.exec(`CREATE TABLE topics (self TEXT NOT NULL, peer TEXT NOT NULL, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(self,peer,thread_id));
              CREATE TABLE messages (self TEXT NOT NULL, peer TEXT NOT NULL, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(self,peer,thread_id,ordinal), FOREIGN KEY(self,peer,thread_id) REFERENCES topics ON DELETE CASCADE);
              CREATE TABLE summaries (self TEXT NOT NULL, peer TEXT NOT NULL, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(self,peer,thread_id,ordinal), FOREIGN KEY(self,peer,thread_id) REFERENCES topics ON DELETE CASCADE);
              CREATE TABLE receipts (key TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, data TEXT NOT NULL);
              CREATE TABLE store_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
              PRAGMA user_version=1;`);
            this.persist(db, empty(), file);
            db.prepare("INSERT INTO store_metadata VALUES ('legacy_sha256', ?)").run(source ? createHash("sha256").update(source).digest("hex") : "none");
          }
          await this.markMigrated();
          db.exec("COMMIT");
        } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
        try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* 已提交迁移可从 WAL 恢复。 */ }
      } finally { db.close(); }
    })();
    initializers.set(this.path, task);
    try { await task; return true; } finally { if (initializers.get(this.path) === task) initializers.delete(this.path); }
  }

  private async open(create: boolean): Promise<DatabaseSync | undefined> {
    try {
      if (!await this.initialize(create)) return;
      const db = new DatabaseSync(this.path, { readOnly: !create });
      try { await this.lock(() => this.configure(db, create)); return db; } catch (error) { db.close(); throw error; }
    } catch (error) { throw storageError(error); }
  }

  private snapshot(db: DatabaseSync): ThreadFile {
    const records = db.prepare("SELECT data FROM topics ORDER BY ordinal").all().map(row => ({ ...JSON.parse(String(row.data)), messages: [], summaries: [] })) as ThreadRecord[];
    const index = new Map(records.map(record => [key(record), record]));
    for (const table of ["messages", "summaries"] as const) for (const row of db.prepare(`SELECT self,peer,thread_id,data FROM ${table} ORDER BY ordinal`).all()) {
      const record = index.get(encode([row.self, row.peer, row.thread_id]));
      if (!record) throw new AunThreadError("THREAD_STORE_CORRUPT", "话题数据库存在孤立消息，未忽略或覆盖原数据");
      (record[table] as unknown[]).push(JSON.parse(String(row.data)));
    }
    const file: ThreadFile = { schemaVersion: 1, records, receipts: db.prepare("SELECT data FROM receipts ORDER BY ordinal").all().map(row => JSON.parse(String(row.data))) };
    if (!this.validate(file)) throw new AunThreadError("THREAD_STORE_CORRUPT", "话题数据库内容校验失败，原数据保留");
    return file;
  }

  private persist(db: DatabaseSync, before: ThreadFile, after: ThreadFile): void {
    const old = new Map(before.records.map(record => [key(record), record]));
    const next = new Set(after.records.map(key));
    const remove = db.prepare("DELETE FROM topics WHERE self=? AND peer=? AND thread_id=?");
    for (const record of before.records) if (!next.has(key(record))) remove.run(record.self, record.peer, record.threadId);
    const topic = db.prepare("INSERT INTO topics VALUES (?,?,?,?,?) ON CONFLICT(self,peer,thread_id) DO UPDATE SET ordinal=excluded.ordinal,data=excluded.data");
    for (const [ordinal, record] of after.records.entries()) {
      const previous = old.get(key(record));
      // 容量触顶后仍能清理：先释放历史页，再保存较小的去重元数据。
      for (const table of ["messages", "summaries"] as const) if (previous && previous[table].length > record[table].length) {
        db.prepare(`DELETE FROM ${table} WHERE self=? AND peer=? AND thread_id=? AND ordinal>=?`).run(record.self, record.peer, record.threadId, record[table].length);
      }
      if (!previous || encode(metadata(previous)) !== encode(metadata(record)) || before.records[ordinal] !== previous) topic.run(record.self, record.peer, record.threadId, ordinal, encode(metadata(record)));
      for (const table of ["messages", "summaries"] as const) {
        const put = db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?,?) ON CONFLICT(self,peer,thread_id,ordinal) DO UPDATE SET data=excluded.data`);
        for (const [i, item] of record[table].entries()) if (!previous || encode(previous[table][i]) !== encode(item)) put.run(record.self, record.peer, record.threadId, i, encode(item));
      }
    }
    const oldReceipts = new Map(before.receipts.map(receipt => [receipt.key, receipt]));
    const receiptKeys = new Set(after.receipts.map(receipt => receipt.key));
    for (const receipt of before.receipts) if (!receiptKeys.has(receipt.key)) db.prepare("DELETE FROM receipts WHERE key=?").run(receipt.key);
    const receipt = db.prepare("INSERT INTO receipts VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET ordinal=excluded.ordinal,data=excluded.data");
    for (const [i, item] of after.receipts.entries()) if (encode(oldReceipts.get(item.key)) !== encode(item) || before.receipts[i]?.key !== item.key) receipt.run(item.key, i, encode(item));
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = writers.get(this.path) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(operation);
    writers.set(this.path, task);
    try { return await task; } finally { if (writers.get(this.path) === task) writers.delete(this.path); }
  }

  async read(): Promise<ThreadFile> {
    let db: DatabaseSync | undefined;
    try {
      db = await this.open(false); if (!db) return empty();
      db.exec("BEGIN"); const file = this.snapshot(db); db.exec("COMMIT"); return file;
    } catch (error) { throw storageError(error); } finally { db?.close(); }
  }

  async identity(self: string, peer: string, threadId: string): Promise<Partial<ThreadRecord> | undefined> {
    let db: DatabaseSync | undefined;
    try {
      db = await this.open(false); if (!db) return;
      const row = db.prepare("SELECT data FROM topics WHERE self=? AND peer=? AND thread_id=?").get(self, peer, threadId);
      if (!row) return;
      const record = JSON.parse(String(row.data));
      if (!this.validate({ schemaVersion: 1, records: [{ ...record, messages: [], summaries: [] }], receipts: [] })) throw new AunThreadError("THREAD_STORE_CORRUPT", "话题数据库身份记录无效，未沿用旧身份");
      return record;
    } catch (error) { throw storageError(error); } finally { db?.close(); }
  }

  async transaction<T>(operation: (file: ThreadFile) => T | Promise<T>, guard?: () => void | Promise<void>): Promise<T> {
    return this.exclusive(async () => {
      let db: DatabaseSync | undefined;
      try {
        await guard?.(); db = (await this.open(true))!;
        if (await bytes(`${this.path}-wal`) > walLimit) {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          if (await bytes(`${this.path}-wal`) > walLimit) throw new AunThreadError("THREAD_STORE_LIMIT", "话题数据库 WAL 超过 16 MiB 且仍有长期读取，暂缓写入；请结束旧读取后重试");
        }
        await this.lock(() => { db!.exec("BEGIN IMMEDIATE"); });
        const before = this.snapshot(db), file = structuredClone(before);
        const result = await operation(file);
        if (!this.validate(file)) throw new AunThreadError("THREAD_STORE_INVALID", "拒绝提交无效的话题存储");
        await guard?.();
        const cloned = structuredClone(result);
        this.persist(db, before, file); db.exec("COMMIT");
        // 维护失败不能把已经提交的业务谎报为失败；下一轮仍按 WAL 压力门槛检查。
        try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* 已提交数据仍由 SQLite 日志恢复。 */ }
        return cloned;
      } catch (error) {
        if (db?.isTransaction) db.exec("ROLLBACK");
        if (error instanceof AunThreadError || !(error as any)?.code?.startsWith("ERR_SQLITE")) throw error;
        throw storageError(error);
      } finally { db?.close(); }
    });
  }

  async usage(): Promise<Record<string, unknown>> {
    let db: DatabaseSync | undefined;
    try {
      db = await this.open(false);
      const databaseBytes = await bytes(this.path), walBytes = await bytes(`${this.path}-wal`), shmBytes = await bytes(`${this.path}-shm`);
      const pageSize = Number((db?.prepare("PRAGMA page_size").get() as any)?.page_size ?? 4096);
      return { engine: "sqlite", path: this.path, legacyBackup: this.legacyPath, databaseBytes, walBytes, shmBytes, totalBytes: databaseBytes + walBytes + shmBytes,
        maxDatabaseBytes: this.maxBytes, walPressureBytes: walLimit, freeBytes: Number((db?.prepare("PRAGMA freelist_count").get() as any)?.freelist_count ?? 0) * pageSize,
        topics: Number((db?.prepare("SELECT COUNT(*) AS count FROM topics").get() as any)?.count ?? 0), messages: Number((db?.prepare("SELECT COUNT(*) AS count FROM messages").get() as any)?.count ?? 0),
        receipts: Number((db?.prepare("SELECT COUNT(*) AS count FROM receipts").get() as any)?.count ?? 0) };
    } catch (error) { throw storageError(error); } finally { db?.close(); }
  }

  async compact(): Promise<Record<string, unknown>> {
    return this.exclusive(async () => {
      let db: DatabaseSync | undefined;
      try {
        db = await this.open(true);
        if (db) {
          for (const vacuum of [true, false]) {
            const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
            if (Number(checkpoint?.busy)) throw new AunThreadError("THREAD_STORE_BUSY", "数据库仍有读取或写入，未完成日志截断；请稍后重新压缩");
            if (vacuum) db.exec("VACUUM");
          }
        }
      }
      catch (error) { throw storageError(error); } finally { db?.close(); }
      return this.usage();
    });
  }
}
