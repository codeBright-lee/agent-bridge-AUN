import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const requestTypes = new Set(["menu.token.request", "menu.list", "menu.query", "menu.options", "menu.update", "menu.action"]);
const resources = ["allowInternalContacts", "allowExternalContacts", "allowAllContacts"] as const;
type Resource = typeof resources[number];
interface AccessPolicy {
  requestLimit: { maxTimes: number; coolDown: number };
  allowInternalContacts: boolean;
  allowExternalContacts: boolean;
  allowAllContacts: boolean;
  allowedAids: string[];
  deniedAids: string[];
}
interface AccessRecord { ownerAid: string; accessRevision: string; policy: AccessPolicy; }
interface MenuPort {
  target(aid: string): string | undefined;
  owner(aid: string): Promise<string>;
  directory(aid: string, ownerAid: string): Promise<Record<string, any>>;
  send(aid: string, params: Record<string, unknown>): Promise<unknown>;
  allowFrom(): string | undefined;
}
class MenuError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function object(value: unknown): value is Record<string, any> { return !!value && typeof value === "object" && !Array.isArray(value); }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function allowedFrom(peer: string, allowFrom?: string): boolean {
  const rules = (allowFrom ?? "").split(",").map(item => item.trim()).filter(Boolean);
  return !rules.length || rules.includes("*") || rules.includes(peer);
}
function policyValid(value: unknown): value is AccessPolicy {
  return object(value) && resources.every(key => typeof value[key] === "boolean")
    && object(value.requestLimit) && Number.isSafeInteger(value.requestLimit.maxTimes) && value.requestLimit.maxTimes >= 0
    && Number.isSafeInteger(value.requestLimit.coolDown) && value.requestLimit.coolDown >= 0
    && [value.allowedAids, value.deniedAids].every(items => Array.isArray(items) && items.every(item => typeof item === "string"));
}

export class AunMenu {
  private records: Record<string, AccessRecord> = {};
  private writes: Promise<unknown> = Promise.resolve();
  private readonly tokens = new Map<string, { hash: string; lastUsed: number }>();
  private readonly responses = new Map<string, { hash: string; at: number; response: Promise<Record<string, unknown>> }>();
  private readonly idleSeconds = 30 * 24 * 60 * 60;
  constructor(private readonly dataDir: string, private readonly port: MenuPort) {}

  async load(): Promise<void> {
    let text: string;
    try { text = await readFile(join(this.dataDir, "access-policy.json"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const file: unknown = JSON.parse(text);
    if (!object(file) || file.schemaVersion !== 1 || !object(file.records)
      || Object.values(file.records).some(entry => !object(entry) || typeof entry.ownerAid !== "string"
        || typeof entry.accessRevision !== "string" || !entry.accessRevision || !policyValid(entry.policy))) throw new Error("AUN 访问策略文件无效，未启用通道");
    this.records = file.records;
  }

  private snapshot(aid: string, ownerAid: string): AccessRecord {
    const exists = Object.hasOwn(this.records, aid);
    const saved = exists ? this.records[aid] : undefined;
    if (saved?.ownerAid === ownerAid) return saved;
    // 旧身份尚无策略时，查询如实反映既有全开放行为，显式写入后才启用名录准入。
    const policy: AccessPolicy = { requestLimit: { maxTimes: 600, coolDown: 3600 }, allowInternalContacts: !exists,
      allowExternalContacts: !exists, allowAllContacts: !exists, allowedAids: [], deniedAids: [] };
    return { ownerAid, policy, accessRevision: `legacy-${hash(JSON.stringify([aid, ownerAid, saved?.accessRevision, policy]))}` };
  }

  async accept(aid: string, raw: Record<string, any>): Promise<boolean> {
    const req = raw.payload;
    if (!object(req) || typeof req.type !== "string" || !req.type.startsWith("menu.")) return false;
    if (req.type === "menu.response" || req.type === "menu.event") return true;
    const peer = raw.from ?? raw.envelope?.from;
    if (typeof peer !== "string" || !peer || peer === aid || !allowedFrom(peer, this.port.allowFrom())) return true;
    if (typeof req.id !== "string" || !req.id.trim() || req.id.length > 256) return true;
    const header = { type: "menu.response", id: req.id, ...(typeof req.name === "string" ? { name: req.name } : {}) };
    let response: Record<string, unknown>;
    try {
      if (!requestTypes.has(req.type)) throw new MenuError("NOT_SUPPORTED", "当前 AUN 插件不支持此菜单请求");
      if (raw.encrypted !== true || raw.to !== aid || raw.envelope?.from !== undefined && raw.envelope.from !== peer
        || raw.envelope?.to !== undefined && raw.envelope.to !== aid || raw.group_id || raw.group_aid || req.agent !== undefined
        || req.args !== undefined && !object(req.args)) throw new MenuError("NOT_ALLOWED", "菜单仅接受当前身份的直接加密私信");
      const target = this.port.target(aid);
      if (!target) throw new MenuError("AGENT_UNAVAILABLE", "当前 Agent 关联不可用");
      const ownerAid = await this.port.owner(aid);
      if (ownerAid !== peer || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "需要当前身份的已确认 Owner");
      if (req.args?.self !== undefined && req.args.self !== aid) throw new MenuError("NOT_ALLOWED", "菜单目标身份不匹配");
      for (const key of ["sender_device_id", "sender_slot_id"]) if (raw[key] !== undefined && (typeof raw[key] !== "string" || raw[key].length > 256)) throw new MenuError("NOT_ALLOWED", "菜单发送端身份无效");
      const subject = JSON.stringify([aid, peer, target, raw.sender_device_id ?? "", raw.sender_slot_id ?? ""]);
      const now = Date.now();
      for (const [key, token] of this.tokens) if (now - token.lastUsed >= this.idleSeconds * 1000) this.tokens.delete(key);
      if (req.type === "menu.token.request") {
        if (this.tokens.size >= 1000 && !this.tokens.has(subject)) throw new MenuError("MENU_TOKEN_REJECTED", "菜单授权数量已达上限");
        const token = `mt_${randomBytes(32).toString("base64url")}`;
        this.tokens.set(subject, { hash: hash(token), lastUsed: now });
        response = { ...header, data: { menu_token: token, idle_timeout: this.idleSeconds } };
      } else {
        const token = this.tokens.get(subject);
        if (!token || typeof req.menu_token !== "string" || req.menu_token.length > 256 || token.hash !== hash(req.menu_token)) throw new MenuError("MENU_TOKEN_REQUIRED", "请重新申请菜单授权");
        token.lastUsed = now;
        if (req.type === "menu.update") {
          const key = JSON.stringify([subject, req.id]), requestHash = hash(JSON.stringify({ ...req, menu_token: undefined }));
          for (const [key, item] of this.responses) if (now - item.at > 10 * 60_000) this.responses.delete(key);
          const cached = this.responses.get(key);
          if (cached && cached.hash !== requestHash) throw new MenuError("INVALID_ARGUMENT", "同一请求 ID 不能用于不同更新");
          if (cached) response = await cached.response;
          else {
            const pending = this.execute(req, aid, ownerAid, target).then(data => ({ ...header, data }));
            this.responses.set(key, { hash: requestHash, at: now, response: pending });
            while (this.responses.size > 1000) this.responses.delete(this.responses.keys().next().value!);
            try { response = await pending; } catch (error) { this.responses.delete(key); throw error; }
          }
        } else response = { ...header, data: await this.execute(req, aid, ownerAid, target) };
      }
    } catch (error) {
      response = { ...header, error: error instanceof MenuError ? { code: error.code, message: error.message }
        : { code: "INTERNAL_ERROR", message: "菜单处理失败，请稍后重试" } };
    }
    // 菜单永不降级明文；传输重试不会重新执行上面的策略更新。
    await this.port.send(aid, { to: peer, payload: response, encrypt: true, message_class: "control", ttl: 60,
      ...(typeof raw.sender_device_id === "string" ? { to_device_id: raw.sender_device_id } : {}) });
    return true;
  }

  private async execute(req: Record<string, any>, aid: string, ownerAid: string, target: string): Promise<unknown> {
    if (req.type === "menu.list") {
      if (req.args?.view !== undefined) throw new MenuError("NOT_SUPPORTED", "当前不支持此菜单目录视图");
      return [{ group: "权限管理", commands: [{ cmd: "/connect", label: "通信准入", desc: "读取及更新联系人准入策略" }] }];
    }
    if ((req.name !== "connect" && req.cmd !== "/connect") || req.name !== undefined && req.name !== "connect"
      || req.cmd !== undefined && req.cmd !== "/connect") throw new MenuError("NOT_SUPPORTED", "当前仅支持 connect/access 菜单");
    if (req.args?.self !== aid) throw new MenuError("INVALID_ARGUMENT", "connect 菜单需要当前 self AID");
    if (req.type === "menu.query" && req.args?.view === "access") {
      const snapshot = this.snapshot(aid, ownerAid);
      return { $schema_version: 1, self: aid, view: "access", policy: snapshot.policy, accessRevision: snapshot.accessRevision };
    }
    if (req.type !== "menu.update") throw new MenuError("NOT_SUPPORTED", "当前不支持此菜单操作");
    const resource = req.args?.resource as Resource;
    if (!resources.includes(resource)) throw new MenuError("NOT_SUPPORTED", "当前只支持三项联系人准入开关");
    if (req.value !== "true" && req.value !== "false" || typeof req.args?.expectedAccessRevision !== "string" || !req.args.expectedAccessRevision) throw new MenuError("INVALID_ARGUMENT", "需要 JSON 布尔字符串和访问策略版本");
    const mutation = this.writes.then(async () => {
      const current = this.snapshot(aid, ownerAid);
      if (current.accessRevision !== req.args.expectedAccessRevision) throw new MenuError("CONFLICT", "访问策略已变更，请重新读取后操作");
      const value = req.value === "true", changed = current.policy[resource] !== value;
      const saved = this.records[aid];
      if (!changed && saved?.ownerAid === ownerAid) return { $schema_version: 1, self: aid, resource, policy: current.policy, accessRevision: current.accessRevision, changed };
      const next = { ownerAid, policy: { ...current.policy, [resource]: value }, accessRevision: randomUUID() };
      const records = { ...this.records, [aid]: next };
      const temporary = join(this.dataDir, `access-policy-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, `${JSON.stringify({ schemaVersion: 1, records }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        if (this.port.target(aid) !== target || await this.port.owner(aid) !== ownerAid || this.port.target(aid) !== target) throw new MenuError("NOT_ALLOWED", "Owner 或 Agent 关联已变更，本次更新未保存");
        await rename(temporary, join(this.dataDir, "access-policy.json"));
        this.records = records;
      } finally { await rm(temporary, { force: true }); }
      return { $schema_version: 1, self: aid, resource, policy: next.policy, accessRevision: next.accessRevision, changed };
    });
    this.writes = mutation.catch(() => undefined);
    return mutation;
  }

  async allowsChat(aid: string, peer: string): Promise<boolean> {
    const saved = this.records[aid];
    if (!saved) return true;
    const target = this.port.target(aid);
    try {
      const ownerAid = await this.port.owner(aid);
      if (saved.ownerAid !== ownerAid || saved.policy.deniedAids.includes(peer)) return false;
      let directory: Record<string, any> | undefined;
      try { directory = await this.port.directory(aid, ownerAid); }
      catch { /* 名录不可确认时，仅保留实时 Owner 的修复通道。 */ }
      if (this.records[aid] !== saved || this.port.target(aid) !== target) return false;
      if (await this.port.owner(aid) !== ownerAid || this.records[aid] !== saved || this.port.target(aid) !== target) return false;
      if (!directory) return peer === ownerAid;
      if (directory.blocked_aids.some((entry: Record<string, unknown>) => entry.target_type === "aid" && entry.target_id === peer)) return false;
      if (peer === ownerAid || peer === directory.personal_assistant?.aid) return true;
      if (saved.policy.allowAllContacts || saved.policy.allowedAids.includes(peer)) return true;
      const contact = directory.entries.find((entry: Record<string, unknown>) => entry.aid === peer);
      return Boolean(contact && (contact.owner_aid === ownerAid ? saved.policy.allowInternalContacts : saved.policy.allowExternalContacts));
    } catch { return false; }
  }
}
