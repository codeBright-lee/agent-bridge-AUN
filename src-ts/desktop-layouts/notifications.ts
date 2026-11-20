import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { nextLayoutRetry, sha256, type LayoutDiagnostic, type LayoutRetry } from "./profile";
import type { AunDesktopLayoutsPort, LayoutNotificationRequest } from "../plugins/aun/desktop-layouts";
import { isValidAid } from "../aid-pattern";
import { parseLayoutDiagnostic, parseLayoutRetry } from "./records";

function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export interface LayoutNotificationRecord extends LayoutNotificationRequest {
  status: "pending" | "accepted" | "delivered" | "unknown" | "failed" | "cancelled";
  createdAt: number; updatedAt: number; errorCode?: string; retry?: LayoutRetry;
}
/** 诊断去重与发送结果独立落盘；未知结果只查询原请求，永不重发。 */
export class LayoutNotifications {
  private records?: LayoutNotificationRecord[];
  private loading?: Promise<LayoutNotificationRecord[]>;
  private queue: Promise<unknown> = Promise.resolve();
  private writes: Promise<unknown> = Promise.resolve();
  private draining?: Promise<void>;
  private controller = new AbortController();
  private closed = false;
  constructor(private readonly options: { stateDir: string; owner: () => Promise<string | undefined>; port: () => AunDesktopLayoutsPort | undefined; now?: () => number }) {}
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private serial<T>(action: () => Promise<T>): Promise<T> { const next = this.queue.catch(() => {}).then(action); this.queue = next; return next; }
  async state(): Promise<LayoutNotificationRecord[]> { await this.queue; return structuredClone(await this.load()); }
  invalidate(): void {
    this.controller.abort(new DOMException("布局通知连接或配置已改变", "AbortError"));
    this.controller = new AbortController();
  }
  close(): void { this.closed = true; this.invalidate(); }
  cancel(pluginId?: string): Promise<void> {
    this.invalidate();
    return this.serial(async () => {
      for (const record of await this.load()) if ((!pluginId || record.diagnostic.identity.pluginId === pluginId) && !["delivered", "failed", "cancelled"].includes(record.status)) {
        record.status = "cancelled"; record.errorCode = "LAYOUT_BINDING_CHANGED"; record.updatedAt = this.now();
      }
      await this.save();
    });
  }
  async authorize(requestId: string): Promise<LayoutNotificationRecord> {
    const record = (await this.load()).find(item => item.requestId === requestId);
    if (this.closed || !record || record.ownerAid !== await this.options.owner() || ["failed", "cancelled"].includes(record.status)) throw new Error("布局通知配置已改变或请求已结束");
    return structuredClone(record);
  }
  report(diagnostic: LayoutDiagnostic): Promise<void> { return this.serial(async () => {
    if (this.closed) return;
    diagnostic = parseLayoutDiagnostic(diagnostic);
    const ownerAid = await this.options.owner();
    if (!ownerAid || diagnostic.kind === "version-unknown") return;
    const requestId = "layout-" + sha256(new TextEncoder().encode(JSON.stringify([ownerAid, diagnostic.identity, diagnostic.kind])));
    const records = await this.load();
    if (records.some(item => item.requestId === requestId)) return;
    if (records.length >= 512) throw new Error("布局通知账本已满");
    records.push({ requestId, ownerAid, diagnostic: structuredClone(diagnostic), status: "pending", createdAt: this.now(), updatedAt: this.now() });
    await this.save();
    // 网络投递不占用诊断写入队列或用户请求；五分钟 tick 可继续恢复账本。
    void this.tick().catch(() => {});
  }); }
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.draining ??= this.queue.catch(() => {}).then(() => this.drainRecords(this.controller.signal)).finally(() => { this.draining = undefined; });
    return this.draining;
  }
  private async drainRecords(generation: AbortSignal): Promise<void> {
    const owner = await this.options.owner();
    for (const record of await this.load()) {
      if (generation.aborted || this.closed) return;
      if (["delivered", "failed", "cancelled"].includes(record.status)) continue;
      if (record.ownerAid !== owner) { record.status = "cancelled"; record.errorCode = "LAYOUT_OWNER_CHANGED"; continue; }
      const now = this.now();
      record.retry ??= { firstFailureAt: record.createdAt, deadlineAt: record.createdAt + 3_600_000, nextAttemptAt: record.createdAt, attempts: 0, lastCode: "DELIVERY_PENDING" };
      if (record.retry && now >= record.retry.deadlineAt) { record.status = "failed"; record.errorCode = "LAYOUT_NOTIFICATION_TIMEOUT"; continue; }
      if (record.retry && now < record.retry.nextAttemptAt) continue;
      // 发送前先持久化 unknown；即使进程在网络回执前退出也只查询原请求。
      const send = record.status === "pending";
      if (send) { record.status = "unknown"; record.updatedAt = now; await this.save(); }
      try {
        const port = this.options.port();
        if (!port) throw Object.assign(new Error("AUN 未就绪"), { code: "LAYOUT_PORT_UNAVAILABLE", sent: false });
        const signal = AbortSignal.any([generation, AbortSignal.timeout(Math.max(1, Math.min(15_000, (record.retry?.deadlineAt ?? now + 3_600_000) - now)))]);
        const result = await bounded(send ? port.notify({ requestId: record.requestId, ownerAid: record.ownerAid, diagnostic: record.diagnostic }, signal) : port.queryNotification(record.requestId, signal), signal);
        signal.throwIfAborted();
        if (record.status !== "cancelled") record.status = result.status === "delivered" ? "delivered" : result.status === "accepted" ? "accepted" : result.status === "failed" ? "failed" : "unknown";
        record.errorCode = undefined;
      } catch (error) {
        const code = (error as { code?: string }).code;
        record.errorCode = code && /^[A-Z0-9_]{1,64}$/.test(code) ? code : "LAYOUT_NOTIFICATION_FAILED";
        if (!generation.aborted && (error as { sent?: boolean }).sent === false) record.status = "pending";
        if (["LAYOUT_BINDING_CHANGED", "LAYOUT_OWNER_CHANGED"].includes(record.errorCode)) record.status = "cancelled";
        else if (["ACCESS_DENIED", "UNSUPPORTED", "INVALID_REQUEST"].includes(record.errorCode)) record.status = "failed";
        if (record.ownerAid !== await this.options.owner()) { record.status = "cancelled"; record.errorCode = "LAYOUT_OWNER_CHANGED"; }
      }
      record.updatedAt = this.now();
      if (!["delivered", "failed", "cancelled"].includes(record.status)) {
        record.retry ??= { firstFailureAt: now, deadlineAt: now + 3_600_000, nextAttemptAt: now, attempts: 0, lastCode: record.errorCode ?? "DELIVERY_PENDING" };
        record.retry.attempts++; record.retry.lastCode = record.errorCode ?? "DELIVERY_PENDING";
        const next = nextLayoutRetry(record.retry, this.now(), 0.5);
        if (next === undefined) record.status = "failed"; else record.retry.nextAttemptAt = next;
      }
      await this.save();
    }
    await this.save();
  }
  private async load(): Promise<LayoutNotificationRecord[]> {
    if (this.records) return this.records;
    this.loading ??= (async () => { try {
      const data = await readFile(join(this.options.stateDir, "desktop-layouts", "notifications.json"));
      if (data.length > 2 * 1024 * 1024) throw new Error("布局通知账本超出大小限制");
      const value = JSON.parse(data.toString("utf8"));
      if (!value || value.schema !== 1 || Object.keys(value).some(key => !["schema", "records"].includes(key)) || !Array.isArray(value.records) || value.records.length > 512) throw new Error("布局通知账本无效");
      const ids = new Set<string>();
      for (const record of value.records) {
        if (!record || typeof record !== "object" || Array.isArray(record) || Object.keys(record).some(key => !["requestId", "ownerAid", "diagnostic", "status", "createdAt", "updatedAt", "errorCode", "retry"].includes(key))
          || !isValidAid(record.ownerAid) || !/^layout-[a-f0-9]{64}$/.test(record.requestId) || ids.has(record.requestId)
          || !["pending", "accepted", "delivered", "unknown", "failed", "cancelled"].includes(record.status)
          || !Number.isSafeInteger(record.createdAt) || record.createdAt < 0 || !Number.isSafeInteger(record.updatedAt) || record.updatedAt < record.createdAt
          || record.errorCode !== undefined && !/^[A-Z0-9_]{1,64}$/.test(record.errorCode)) throw new Error("布局通知记录无效");
        parseLayoutDiagnostic(record.diagnostic);
        if (record.retry !== undefined) parseLayoutRetry(record.retry);
        ids.add(record.requestId);
      }
      this.records = value.records;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; this.records = []; }
    return this.records!;
    })();
    return this.loading;
  }
  private async save(): Promise<void> {
    const snapshot = JSON.stringify({ schema: 1, records: this.records });
    const pending = this.writes.catch(() => {}).then(async () => {
    const dir = join(this.options.stateDir, "desktop-layouts"), file = join(dir, "notifications.json"), temp = `${file}.${randomUUID()}.tmp`;
    await mkdir(dir, { recursive: true });
    try { await writeFile(temp, snapshot, { mode: 0o600 }); await rename(temp, file); }
    finally { await rm(temp, { force: true }); }
    });
    this.writes = pending; await pending;
  }
}
