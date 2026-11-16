import { createHash, randomBytes } from "node:crypto";
import { AID_PATTERN } from "../../aid-pattern";

export interface OwnerSession { id: string; expiresAt: number }

interface OwnerRecord {
  providerAid: string;
  ownerAid: string;
  sessionExpiresAt: number;
  expiresAt: number;
  nonceHash?: string;
}

const lifetime = 10 * 60_000;
const confirmationLifetime = 12 * 60 * 60_000;
const limit = 1024;
const aidPattern = AID_PATTERN;

function key(session: OwnerSession, providerAid: string, ownerAid: string): string {
  return JSON.stringify([session.id, providerAid, ownerAid]);
}

function validSession(session: OwnerSession, now: number): boolean {
  return typeof session.id === "string" && session.id.length > 0 && session.id.length <= 512
    && !/[\u0000-\u001f\u007f]/.test(session.id) && Number.isSafeInteger(session.expiresAt) && session.expiresAt > now;
}

export class OwnerProof {
  private readonly entries = new Map<string, OwnerRecord>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) { this.now = options.now ?? Date.now; }

  private prune(now: number): void {
    for (const [recordKey, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(recordKey);
  }

  start(session: OwnerSession, providerAid: string, ownerAid: string): { nonce: string; expiresAt: number } {
    const now = this.now();
    if (!validSession(session, now)) throw new Error("管理会话无效或已过期");
    if (typeof providerAid !== "string" || !aidPattern.test(providerAid) || typeof ownerAid !== "string" || !aidPattern.test(ownerAid)) throw new Error("Provider 或 Owner AID 无效");
    this.prune(now);
    const recordKey = key(session, providerAid, ownerAid);
    if (!this.entries.has(recordKey) && this.entries.size >= limit) throw new Error("Owner 证明记录已达上限，请稍后重试");
    const nonce = randomBytes(32).toString("hex");
    const expiresAt = Math.min(session.expiresAt, now + confirmationLifetime);
    this.entries.set(recordKey, { providerAid, ownerAid, sessionExpiresAt: session.expiresAt, expiresAt, nonceHash: createHash("sha256").update(nonce).digest("hex") });
    return { nonce, expiresAt };
  }

  accept(providerAid: string, authenticatedSenderAid: string | undefined, nonce: string, encrypted: boolean): boolean {
    const now = this.now();
    this.prune(now);
    if (encrypted !== true || !authenticatedSenderAid || typeof nonce !== "string" || !/^[0-9a-f]{64}$/.test(nonce)) return false;
    const nonceHash = createHash("sha256").update(nonce).digest("hex");
    for (const entry of this.entries.values()) {
      if (entry.providerAid !== providerAid || entry.ownerAid !== authenticatedSenderAid || entry.nonceHash !== nonceHash) continue;
      delete entry.nonceHash;
      entry.expiresAt = Math.min(entry.sessionExpiresAt, now + lifetime);
      return true;
    }
    return false;
  }

  acceptConfirmation(providerAid: string, authenticatedSenderAid: string | undefined, text: string, encrypted: boolean): boolean {
    const now = this.now();
    this.prune(now);
    if (encrypted !== true || !authenticatedSenderAid || text !== "确认") return false;
    for (const entry of this.entries.values()) {
      if (entry.providerAid !== providerAid || entry.ownerAid !== authenticatedSenderAid || entry.nonceHash === undefined) continue;
      this.clear(providerAid);
      return true;
    }
    return false;
  }

  hasPendingConfirmation(providerAid: string): boolean {
    const now = this.now();
    this.prune(now);
    for (const entry of this.entries.values()) if (entry.providerAid === providerAid && entry.nonceHash !== undefined) return true;
    return false;
  }

  verified(session: OwnerSession, providerAid: string, ownerAid: string): boolean {
    const now = this.now();
    this.prune(now);
    if (!validSession(session, now)) return false;
    const entry = this.entries.get(key(session, providerAid, ownerAid));
    return entry !== undefined && entry.nonceHash === undefined;
  }

  clear(providerAid?: string): void {
    if (providerAid === undefined) this.entries.clear();
    else for (const [recordKey, entry] of this.entries) if (entry.providerAid === providerAid) this.entries.delete(recordKey);
  }
}
