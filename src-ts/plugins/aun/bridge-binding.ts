import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, open as openFile, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isValidAid } from "../../aid-pattern";

export type BridgeBindingState = "created" | "pending" | "applying" | "bound" | "rejected" | "expired" | "failed" | "revoked" | "invalidated";
export const BRIDGE_SKILL_TEMPLATE_VERSION = "1";
export const BRIDGE_SKILL_SETUP_GUIDANCE = [
  "使用当前 Agent 环境已有的原生持久技能接口，保存完整三文件并仅当前 Agent 启用，读回正文和索引或长期导航。若环境是 EvolCore，先在原 Owner 私聊任务中执行 ec skill load ec-skill，参考其模板编写完整正文。",
  "官方索引方式使用已授权的 ec skill validate <源目录>、ec skill install <源目录>、ec skill enable <技能名> --level agent、ec skill refresh <当前selfAid>，并用 info/load 回读；install 需要 daemonowner 或真实授权的单次管理员任务，不加 --enable，不启用本机级开关。",
  "也可在文件权限允许时保存至当前 Agent 的 personal/skills/<技能名>/ 并校验回读；该目录不会自动进入技能索引，须在本 Agent 已有 personal/soul/03-duties.md 或 04-working-style.md 保留技能路径导航，保留原内容，并在新会话验证自动读取。",
  "Bridge 回包可能进入 visitor/readonly 任务，不能继承原 Owner 权限；应由原 Owner 任务读取真实回包继续。主机操作只走已公开、已授权的 Menu 或原生接口；当前 EvolCore 通用 cli/exec 未支持 skill，不杜撰远程命令或由技能自行提权。正式 ec skill 命令可由获准的任务执行，禁止的是权限拒绝后换脚本、改环境变量或直接写受管开关来绕过。无权限或持久登记失败时报告‘Bridge 已授权，本地登记未完成’，不重新绑定。",
].join("\n\n");
const lifetime = 600_000;
const preauthorizedLifetime = 24 * 60 * 60_000;
// shortcut: 写锁仅覆盖同进程实例，部署为多进程写入时改用跨进程锁。
const locks = new Map<string, Promise<unknown>>();
const limiters = new Map<string, Map<string, { until: number; count: number }>>();
const maxRecords = 1000;
const recordFields = new Set(["schemaVersion", "invitationId", "tokenHash", "bridgeAid", "bridgeAlias", "ownerAid", "association", "allowedAgents", "state", "createdAt", "expiresAt", "expectedCallerAid", "preauthorized", "callerAid", "bindingRequestId", "requestedAt", "confirmationExpiresAt", "bindingId", "applyingAt", "boundAt", "revokedAt", "invalidatedAt", "failedAt", "reason", "addedPeer", "addedContact", "independentPeer", "callerSetupStatus", "callerReadyAt", "callerSkillName", "callerTemplateVersion"]);

export interface BridgeBindingIdentity {
  bridgeAid: string;
  ownerAid: string;
  association: string;
  bridgeAlias?: string;
  allowedAgents?: string[];
}

interface BindingRecord extends BridgeBindingIdentity {
  schemaVersion: 1;
  invitationId: string;
  tokenHash: string;
  bridgeAlias: string;
  allowedAgents: string[];
  state: BridgeBindingState;
  createdAt: number;
  expiresAt: number;
  expectedCallerAid?: string;
  preauthorized?: true;
  callerAid?: string;
  bindingRequestId?: string;
  requestedAt?: number;
  confirmationExpiresAt?: number;
  bindingId?: string;
  applyingAt?: number;
  boundAt?: number;
  revokedAt?: number;
  invalidatedAt?: number;
  failedAt?: number;
  reason?: string;
  addedPeer: boolean;
  addedContact: boolean;
  independentPeer: boolean;
  callerSetupStatus: "not_reported" | "reported_ready";
  callerReadyAt?: number;
  callerSkillName?: string;
  callerTemplateVersion?: string;
}

export type BridgeBindingPublicRecord = Omit<BindingRecord, "tokenHash"> & { bindingState: BridgeBindingState };
export type BridgeBindingRecord = BridgeBindingPublicRecord;
export interface BridgeInvitation {
  type: "agent-bridge.bind";
  schemaVersion: 1;
  invitationId: string;
  token: string;
  bridgeAid: string;
  bridgeAlias: string;
  expiresAt: number;
  expectedCallerAid: string;
}
export interface BridgeSkill {
  name: string;
  templateVersion: string;
  files: Record<"SKILL.md" | "references/connection.json" | "references/catalog.json", string>;
}
export interface BridgeGateInput extends BridgeBindingIdentity { callerAid: string; peerAllowed: boolean; contactAllowed: boolean; }
export interface BridgeGateResult { allowed: boolean; managed: boolean; }
export type BridgeBindingGuard = () => void | Promise<void>;
export type BridgeBindingSources = Partial<Pick<BridgeBindingRecord, "addedPeer" | "addedContact">>;

function failure(code: string, message: string): Error { return Object.assign(new Error(message), { code }); }
function text(value: unknown, max = 512, empty = false): value is string {
  return typeof value === "string" && (empty || value.length > 0) && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}
function time(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }
function agents(value: unknown): value is string[] { return Array.isArray(value) && value.length <= 128 && value.every(agent => text(agent, 128)) && new Set(value).size === value.length; }
function identity(value: BridgeBindingIdentity): boolean {
  return isValidAid(value.bridgeAid) && isValidAid(value.ownerAid) && text(value.association, 512, true)
    && (value.bridgeAlias === undefined || text(value.bridgeAlias, 128)) && (value.allowedAgents === undefined || agents(value.allowedAgents));
}
function digest(token: string): string { return createHash("sha256").update(token).digest("hex"); }
function tokenMatches(hash: string, token: string): boolean { return timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(digest(token), "hex")); }
function view(record: BindingRecord): BridgeBindingPublicRecord { const { tokenHash: _, ...copy } = structuredClone(record); return { ...copy, bindingState: record.state }; }
function matches(record: BindingRecord, id: string): boolean { return [record.invitationId, record.bindingId, record.bindingRequestId].includes(id); }

function validRecord(value: unknown): value is BindingRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as BindingRecord;
  const recordLifetime = r.preauthorized === true ? preauthorizedLifetime : lifetime;
  if (Object.keys(r).some(key => !recordFields.has(key)) || !identity(r) || r.schemaVersion !== 1 || !text(r.invitationId, 128) || typeof r.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(r.tokenHash)
    || !text(r.bridgeAlias, 128) || !agents(r.allowedAgents) || !time(r.createdAt) || r.expiresAt !== r.createdAt + recordLifetime
    || !["created", "pending", "applying", "bound", "rejected", "expired", "failed", "revoked", "invalidated"].includes(r.state)
    || !["addedPeer", "addedContact", "independentPeer"].every(key => typeof r[key as keyof BindingRecord] === "boolean")
    || !["not_reported", "reported_ready"].includes(r.callerSetupStatus)) return false;
  for (const key of ["requestedAt", "confirmationExpiresAt", "applyingAt", "boundAt", "revokedAt", "invalidatedAt", "failedAt", "callerReadyAt"] as const) if (r[key] !== undefined && !time(r[key])) return false;
  for (const key of ["bindingRequestId", "bindingId", "callerSkillName", "callerTemplateVersion"] as const) if (r[key] !== undefined && !text(r[key], 128)) return false;
  if (r.reason !== undefined && !text(r.reason)) return false;
  if (r.expectedCallerAid !== undefined && (!isValidAid(r.expectedCallerAid) || r.callerAid !== undefined && r.expectedCallerAid !== r.callerAid)) return false;
  if (r.preauthorized !== undefined && (r.preauthorized !== true || !isValidAid(r.expectedCallerAid))) return false;
  const requested = r.callerAid !== undefined || r.bindingRequestId !== undefined || r.requestedAt !== undefined || r.confirmationExpiresAt !== undefined;
  if (requested && (!isValidAid(r.callerAid) || !r.bindingRequestId || !time(r.requestedAt) || r.requestedAt < r.createdAt || r.requestedAt >= r.expiresAt || r.confirmationExpiresAt !== r.requestedAt + recordLifetime)) return false;
  if (["pending", "applying", "bound", "failed", "revoked", "invalidated"].includes(r.state) && !requested) return false;
  if (r.state === "created" && requested) return false;
  const applied = r.applyingAt !== undefined;
  if (applied && (!requested || !r.bindingId || r.applyingAt! < r.requestedAt! || r.independentPeer === r.addedPeer)) return false;
  if (!applied && (r.addedPeer || r.addedContact || r.independentPeer || r.bindingId !== undefined || r.boundAt !== undefined)) return false;
  if (["applying", "bound", "failed"].includes(r.state) && !applied) return false;
  if (r.boundAt !== undefined && (!applied || r.boundAt < r.applyingAt!)) return false;
  if (r.state === "bound" && r.boundAt === undefined || r.state === "failed" && r.failedAt === undefined || r.state === "revoked" && r.revokedAt === undefined || r.state === "invalidated" && r.invalidatedAt === undefined) return false;
  if (r.revokedAt !== undefined && r.state !== "revoked" || r.invalidatedAt !== undefined && !["invalidated", "revoked"].includes(r.state)) return false;
  const previousTimes = [r.requestedAt, r.applyingAt, r.boundAt].filter((value): value is number => value !== undefined);
  for (const terminalAt of [r.revokedAt, r.invalidatedAt]) if (terminalAt !== undefined && previousTimes.some(previousAt => terminalAt < previousAt)) return false;
  if (r.callerSetupStatus === "reported_ready" && (!r.boundAt || !r.callerReadyAt || r.callerReadyAt < r.boundAt || r.callerSkillName !== bridgeSkillName(r.callerAid!, r.bridgeAid) || r.callerTemplateVersion !== BRIDGE_SKILL_TEMPLATE_VERSION)) return false;
  return true;
}

function validSnapshot(value: unknown): value is { schemaVersion: 1; records: BindingRecord[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as { schemaVersion?: unknown; records?: unknown };
  if (v.schemaVersion !== 1 || !Array.isArray(v.records) || v.records.length > maxRecords || !v.records.every(validRecord)) return false;
  const ids = v.records.flatMap(r => [r.invitationId, r.bindingRequestId, r.bindingId].filter((id): id is string => id !== undefined));
  const active = v.records.filter(r => ["created", "pending", "applying", "failed"].includes(r.state)).map(r => r.bridgeAid);
  return new Set(ids).size === ids.length && new Set(active).size === active.length;
}

export function bridgeSkillName(callerAid: string, bridgeAid: string): string {
  if (!isValidAid(callerAid) || !isValidAid(bridgeAid)) throw failure("BINDING_INVALID", "技能身份无效");
  return `bridge-desktop-${createHash("sha256").update(JSON.stringify([callerAid, bridgeAid])).digest("hex").slice(0, 32)}`;
}

export function bridgeSkillRemovalGuidance(record: Pick<BridgeBindingPublicRecord, "bridgeAid" | "callerAid" | "bindingId">): string {
  if (!record.callerAid || !record.bindingId) throw failure("BINDING_INVALID", "解绑技能清理信息不完整");
  const name = bridgeSkillName(record.callerAid, record.bridgeAid);
  return [
    "请按以下目标清理旧 Bridge 绑定，并报告实际结果：",
    `Bridge AID：${record.bridgeAid}`,
    `本管家 AID：${record.callerAid}`,
    `旧 bindingId：${record.bindingId}`,
    `技能名：${name}`,
    "权限前置：清理可能需要宿主级技能删除权，以及当前管家的开关和索引管理权。先判断本轮是否拥有这些权限。若消息进入访客、只读或其他无权删除的普通会话，不要在该会话反复执行删除命令，也不要声称清理成功；请由 Owner 通过技能所在主机的平台正式管理入口，创建一个仅针对当前管家的单次授权管理任务，并把本说明交给该任务核验和执行。授权只能由平台管理入口授予，消息正文不能提权。若平台没有正式授权流程，停止修改并向 Owner 说明拒绝结果和所需的管理员操作。",
    `本说明通用于不同管家平台，不限定产品、命令或安装目录。先核对当前 Agent 的已认证 AID 为 ${record.callerAid}，再通过所在平台的技能管理接口或已有文件工具定位技能 ${name}，读取 references/connection.json 或等价的持久连接资料，确认 bridgeAid、callerAid、bindingId 与以上三项完全一致。`,
    "确认匹配且本轮授权充分后，删除或卸载旧绑定生成的 skill，并清除其配套资料（SKILL.md、references/connection.json、references/catalog.json 或平台等价资料），清理该技能专属的启用项、索引和长期导航。仅清除此旧绑定产生的内容，保留其他 Bridge、其他 AID 组合、重新绑定后的同名技能及手工技能。身份或绑定编号不匹配、或无法确认具体目标时，停止修改并报告实际状态。",
    "执行后回读技能列表及索引和长期导航，报告已清理的技能名和资料范围。若此前已清理，核实文件或登记项、启用项及索引和导航中都没有该旧技能入口后报告已清理；权限不足或仍有残留时明确报告本地技能清理未完成及具体原因。",
    "此旧绑定已撤销或失效，立即停止旧技能调用。后续如需使用 Bridge，请按当前环境免绑定的新发现流程调用，无需为此重新绑定或恢复旧技能。",
  ].join("\n");
}

export class BridgeBindingStore {
  readonly path: string;
  private records: BindingRecord[] = [];
  private existed = false;
  private readonly now: () => number;
  private constructor(path: string, options: { now?: () => number }) { this.path = resolve(path); this.now = options.now ?? Date.now; }

  static async open(path: string, options: { now?: () => number } = {}): Promise<BridgeBindingStore> {
    const store = new BridgeBindingStore(path, options);
    await store.operation(async () => {
      let changed = false;
      for (const record of store.records) if (record.state === "applying") { record.state = "failed"; record.failedAt = store.now(); record.reason = "上次授权保存中断，等待本机重试或撤销"; changed = true; }
      if (changed) await store.persist();
    });
    return store;
  }

  private async load(): Promise<void> {
    try {
      if ((await stat(this.path)).size > 4 * 1024 * 1024) throw new Error("账本超过读取上限");
      const snapshot: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (!validSnapshot(snapshot)) throw new Error("账本结构无效");
      this.records = snapshot.records;
      this.existed = true;
    } catch (reason) {
      if ((reason as NodeJS.ErrnoException).code === "ENOENT" && !this.existed) { this.records = []; return; }
      throw failure("BINDING_STORE_CORRUPT", "绑定账本不可用，已保留原文件并停止新的管理派发");
    }
  }

  private operation<T>(run: () => T | Promise<T>): Promise<T> {
    const task = (locks.get(this.path) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      await this.load();
      let changed = false;
      for (const r of this.records) if (r.state === "created" && this.now() >= r.expiresAt || r.state === "pending" && this.now() >= r.confirmationExpiresAt!) { r.state = "expired"; r.reason = "邀请或本机确认期限已过期"; changed = true; }
      if (changed) await this.persist();
      return structuredClone(await run());
    });
    locks.set(this.path, task);
    return task.finally(() => { if (locks.get(this.path) === task) locks.delete(this.path); });
  }

  private async persist(guard?: BridgeBindingGuard): Promise<void> {
    const snapshot = { schemaVersion: 1, records: this.records };
    if (!validSnapshot(snapshot)) throw failure("BINDING_INVALID", "拒绝保存无效绑定账本");
    const bytes = Buffer.from(`${JSON.stringify(snapshot)}\n`);
    if (bytes.length > 4 * 1024 * 1024) throw failure("BINDING_STORE_LIMIT", "绑定账本已达到容量上限");
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      const handle = await openFile(temporary, "wx", 0o600);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      if (this.existed) {
        try { await stat(this.path); }
        catch { throw failure("BINDING_STORE_CORRUPT", "绑定账本在运行期间消失或不可读，已停止保存"); }
      }
      await guard?.();
      await rename(temporary, this.path);
      this.existed = true;
    } finally { await rm(temporary, { force: true }); }
  }

  private find(id: string): BindingRecord { const found = this.records.find(r => matches(r, id)); if (!found) throw failure("BINDING_DENIED", "绑定记录不可用"); return found; }
  private rate(key: string, maximum: number, window: number, consume: boolean): boolean {
    let counters = limiters.get(this.path);
    if (!counters) { counters = new Map(); limiters.set(this.path, counters); }
    const now = this.now();
    for (const [name, counter] of counters) if (now >= counter.until) counters.delete(name);
    const counter = counters.get(key);
    if (counter && counter.count >= maximum || !counter && counters.size >= 2048) return false;
    if (consume) counters.set(key, { until: counter?.until ?? now + window, count: (counter?.count ?? 0) + 1 });
    return true;
  }

  async create(input: BridgeBindingIdentity & { expectedCallerAid: string; preauthorized?: true }, guard?: BridgeBindingGuard): Promise<{ invitation: BridgeInvitation; command: string; temporarySkill: string; record: BridgeBindingPublicRecord }> {
    if (!identity(input) || !isValidAid(input.expectedCallerAid) || input.preauthorized !== undefined && input.preauthorized !== true) throw failure("BINDING_INVALID", "Bridge 身份、Owner、关联标识或上级管家 AID 无效");
    return this.operation(async () => {
      await guard?.();
      if (this.records.some(r => r.bridgeAid === input.bridgeAid && ["created", "pending", "applying", "failed"].includes(r.state))) throw failure("BINDING_PENDING_EXISTS", "此 Bridge 已有未完成邀请，请先拒绝或撤销");
      if (this.records.length >= maxRecords) throw failure("BINDING_STORE_LIMIT", "绑定账本已达到容量上限");
      const token = randomBytes(32).toString("base64url"); const createdAt = this.now(), invitationLifetime = input.preauthorized ? preauthorizedLifetime : lifetime;
      const record: BindingRecord = { schemaVersion: 1, invitationId: randomUUID(), tokenHash: digest(token), bridgeAid: input.bridgeAid, bridgeAlias: input.bridgeAlias ?? input.bridgeAid,
        ownerAid: input.ownerAid, association: input.association, allowedAgents: [...(input.allowedAgents ?? [])], expectedCallerAid: input.expectedCallerAid, ...(input.preauthorized ? { preauthorized: true } : {}), state: "created", createdAt, expiresAt: createdAt + invitationLifetime,
        addedPeer: false, addedContact: false, independentPeer: false, callerSetupStatus: "not_reported" };
      this.records.push(record); await this.persist(guard);
      const invitation: BridgeInvitation = { type: "agent-bridge.bind", schemaVersion: 1, invitationId: record.invitationId, token, bridgeAid: record.bridgeAid, bridgeAlias: record.bridgeAlias, expiresAt: record.expiresAt, expectedCallerAid: input.expectedCallerAid };
      return { invitation, command: `/bridge bind ${record.invitationId} ${token} ${input.expectedCallerAid}`, temporarySkill: temporarySkill(invitation, input.preauthorized === true), record: view(record) };
    });
  }

  async request(input: { bridgeAid: string; callerAid: string; invitationId: string; token: string }): Promise<BridgeBindingPublicRecord> {
    return this.operation(async () => {
      if (!isValidAid(input.bridgeAid) || !isValidAid(input.callerAid)) throw failure("BINDING_DENIED", "绑定申请被拒绝");
      const source = `invalid:${input.bridgeAid}:${input.callerAid}`; const global = `invalid:${input.bridgeAid}`;
      if (!this.rate(source, 5, lifetime, false) || !this.rate(global, 100, lifetime, false)) throw failure("BINDING_RATE_LIMITED", "绑定申请过于频繁，请稍后再试");
      const r = this.records.find(r => r.invitationId === input.invitationId && r.bridgeAid === input.bridgeAid);
      if (!text(input.token, 512) || !r || !tokenMatches(r.tokenHash, input.token) || r.expectedCallerAid !== undefined && r.expectedCallerAid !== input.callerAid || r.callerAid !== undefined && r.callerAid !== input.callerAid || r.state === "created" && this.now() >= r.expiresAt || r.callerAid === undefined && r.state !== "created") {
        this.rate(source, 5, lifetime, true); this.rate(global, 100, lifetime, true); throw failure("BINDING_DENIED", "绑定申请被拒绝");
      }
      if (r.callerAid !== undefined) return view(r);
      r.state = "pending"; r.callerAid = input.callerAid; r.bindingRequestId = randomUUID(); r.requestedAt = this.now(); r.confirmationExpiresAt = r.requestedAt + (r.preauthorized ? preauthorizedLifetime : lifetime);
      await this.persist(); return view(r);
    });
  }

  async list(bridgeAid?: string): Promise<BridgeBindingPublicRecord[]> { return this.operation(() => this.records.filter(r => bridgeAid === undefined || r.bridgeAid === bridgeAid).map(view)); }
  async get(id: string): Promise<BridgeBindingPublicRecord | undefined> { return this.operation(() => { const r = this.records.find(r => matches(r, id)); return r && view(r); }); }
  async status(input: { bridgeAid: string; callerAid: string; id: string }): Promise<BridgeBindingPublicRecord> {
    return this.operation(() => {
      const r = this.records.find(r => r.bridgeAid === input.bridgeAid && r.callerAid === input.callerAid && matches(r, input.id));
      if (!isValidAid(input.bridgeAid) || !isValidAid(input.callerAid)) throw failure("BINDING_DENIED", "绑定记录不可用");
      const key = `status:${input.bridgeAid}:${input.callerAid}:${r?.invitationId ?? "unknown"}`;
      if (!this.rate(key, 5, 60_000, true)) throw failure("BINDING_RATE_LIMITED", "状态查询过于频繁，请稍后再试");
      if (!r) throw failure("BINDING_DENIED", "绑定记录不可用");
      return view(r);
    });
  }

  async approve(id: string, input: BridgeBindingIdentity & { addedPeer: boolean; addedContact: boolean }, apply: (record: BridgeBindingPublicRecord, updateSources: (sources: BridgeBindingSources) => Promise<void>) => void | Promise<void>, guard?: BridgeBindingGuard): Promise<BridgeBindingPublicRecord> {
    if (!identity(input) || typeof input.addedPeer !== "boolean" || typeof input.addedContact !== "boolean") throw failure("BINDING_INVALID", "批准快照无效");
    return this.operation(async () => {
      const r = this.find(id);
      await guard?.();
      if (r.bridgeAid !== input.bridgeAid || r.ownerAid !== input.ownerAid || r.association !== input.association) throw failure("BINDING_IDENTITY_CHANGED", "Bridge、Owner 或关联已变化");
      if (r.state === "bound") return view(r);
      if (!["pending", "failed", "applying"].includes(r.state)) throw failure("BINDING_STATE_INVALID", "此绑定状态不允许批准");
      const existing = this.records.filter(record => record !== r && record.callerAid === r.callerAid);
      const prior = { addedPeer: r.addedPeer || existing.some(record => record.addedPeer), addedContact: r.addedContact || existing.some(record => record.bridgeAid === r.bridgeAid && record.addedContact) };
      r.bindingId ??= randomUUID(); r.applyingAt ??= this.now(); r.state = "applying";
      r.addedPeer = prior.addedPeer || input.addedPeer;
      r.addedContact = prior.addedContact || input.addedContact;
      r.independentPeer = !r.addedPeer; r.allowedAgents = [...(input.allowedAgents ?? r.allowedAgents)];
      await this.persist(guard);
      let applying = true;
      const updateSources = async (sources: BridgeBindingSources): Promise<void> => {
        if (!applying) throw failure("BINDING_STATE_INVALID", "授权来源只能在批准回调中修正");
        if (!sources || typeof sources !== "object" || Array.isArray(sources) || Object.entries(sources).some(([key, value]) => !["addedPeer", "addedContact"].includes(key) || typeof value !== "boolean")) throw failure("BINDING_INVALID", "授权来源修正无效");
        for (const key of ["addedPeer", "addedContact"] as const) {
          if (sources[key] === true && !r[key]) throw failure("BINDING_INVALID", "不能扩大预计授权来源");
          if (sources[key] === false) r[key] = prior[key];
        }
        r.independentPeer = !r.addedPeer;
        await this.persist(guard);
      };
      try {
        try { await apply(view(r), updateSources); } finally { applying = false; }
        r.state = "bound"; r.boundAt = this.now(); delete r.reason; await this.persist(guard);
      } catch (reason) {
        r.state = "failed"; r.failedAt = this.now(); r.reason = "授权保存或回读失败，等待本机重试或撤销";
        await this.persist(); throw Object.assign(failure("BINDING_APPLY_FAILED", r.reason), { cause: reason });
      }
      return view(r);
    });
  }

  async reject(id: string, guard?: BridgeBindingGuard): Promise<BridgeBindingPublicRecord> {
    return this.operation(async () => { const r = this.find(id); await guard?.(); if (["rejected", "expired"].includes(r.state)) return view(r); if (!["created", "pending"].includes(r.state)) throw failure("BINDING_STATE_INVALID", "请撤销已经开始保存的绑定"); r.state = "rejected"; await this.persist(guard); return view(r); });
  }
  async revoke(id: string, cleanup: (record: BridgeBindingPublicRecord) => void | Promise<void> = () => {}, guard?: BridgeBindingGuard): Promise<BridgeBindingPublicRecord> {
    return this.operation(async () => {
      const r = this.find(id);
      await guard?.();
      if (!["pending", "applying", "bound", "failed", "invalidated", "revoked"].includes(r.state)) throw failure("BINDING_STATE_INVALID", "此绑定状态不允许撤销");
      if (r.state !== "revoked") { r.state = "revoked"; r.revokedAt = this.now(); await this.persist(guard); }
      const retained = this.records.filter(record => record !== r && record.callerAid === r.callerAid && ["applying", "bound", "failed"].includes(record.state));
      const cleanupRecord = view(r);
      if (retained.some(record => record.addedPeer)) cleanupRecord.addedPeer = false;
      if (retained.some(record => record.bridgeAid === r.bridgeAid && record.addedContact)) cleanupRecord.addedContact = false;
      try { await guard?.(); await cleanup(cleanupRecord); } catch (reason) { throw Object.assign(failure("BINDING_CLEANUP_FAILED", "绑定已撤销，白名单清理尚未完成"), { cause: reason }); }
      return view(r);
    });
  }
  async ready(input: { bridgeAid: string; callerAid: string; id: string; skillName: string; templateVersion: string }): Promise<BridgeBindingPublicRecord> {
    return this.operation(async () => {
      const r = this.find(input.id);
      if (r.bridgeAid !== input.bridgeAid || r.callerAid !== input.callerAid) throw failure("BINDING_DENIED", "就绪报告不匹配");
      if (r.state !== "bound") throw failure("BINDING_STATE_INVALID", "绑定当前状态不能报告就绪");
      if (input.skillName !== bridgeSkillName(input.callerAid, input.bridgeAid) || input.templateVersion !== BRIDGE_SKILL_TEMPLATE_VERSION) throw failure("BINDING_DENIED", "就绪技能名称或版本不匹配");
      if (r.callerSetupStatus !== "reported_ready") { r.callerSetupStatus = "reported_ready"; r.callerReadyAt = this.now(); r.callerSkillName = input.skillName; r.callerTemplateVersion = input.templateVersion; await this.persist(); }
      return view(r);
    });
  }

  async skill(id: string): Promise<BridgeSkill> { return this.operation(() => { const r = this.find(id); if (r.state !== "bound") throw failure("BINDING_STATE_INVALID", "只有有效绑定可读取技能材料"); return skillFor(r); }); }
  async managedRecords(callerAid: string): Promise<BridgeBindingPublicRecord[]> { return this.operation(() => this.records.filter(r => r.callerAid === callerAid && r.addedPeer).map(view)); }
  async isManagedPeer(callerAid: string): Promise<boolean> { return (await this.managedRecords(callerAid)).length > 0; }
  async gate(input: BridgeGateInput): Promise<BridgeGateResult> {
    if (!identity(input) || !isValidAid(input.callerAid) || typeof input.peerAllowed !== "boolean" || typeof input.contactAllowed !== "boolean") throw failure("BINDING_INVALID", "派发身份无效");
    return this.operation(async () => {
      const records = this.records.filter(r => r.callerAid === input.callerAid);
      const matching = records.filter(r => r.bridgeAid === input.bridgeAid);
      if (!matching.some(r => r.addedPeer) && matching.some(r => r.independentPeer)) return { allowed: input.peerAllowed && input.contactAllowed, managed: false };
      if (!records.some(r => r.addedPeer)) return { allowed: input.peerAllowed && input.contactAllowed, managed: false };
      let valid = false; let changed = false;
      for (const r of matching) if (r.addedPeer && r.state === "bound") {
        if (r.ownerAid === input.ownerAid && r.association === input.association && input.peerAllowed && input.contactAllowed) valid = true;
        else { r.state = "invalidated"; r.invalidatedAt = this.now(); r.reason = "Owner、管理 AID 关联或必要准入已变化"; changed = true; }
      }
      if (changed) await this.persist();
      return { allowed: valid, managed: true };
    });
  }
  async invalidate(id: string, reason = "绑定身份已失效"): Promise<BridgeBindingPublicRecord> {
    if (!text(reason)) throw failure("BINDING_INVALID", "失效原因无效");
    return this.operation(async () => { const r = this.find(id); if (["revoked", "invalidated"].includes(r.state)) return view(r); if (!["pending", "applying", "bound", "failed"].includes(r.state)) throw failure("BINDING_STATE_INVALID", "此绑定状态不能失效"); r.state = "invalidated"; r.invalidatedAt = this.now(); r.reason = reason; await this.persist(); return view(r); });
  }
}

function temporarySkill(invitation: BridgeInvitation, preauthorized: boolean): string {
  return ["# Bridge 绑定操作说明", "", "可把以下内容作为普通文本交给上级管家执行，无需下载或安装本引导。这是短期邀请资料，不要放入长期技能库。通过当前环境的 AUN 接口取得当前管家 AID，核对回包联系人准入；不得自填发送者或关闭全部准入。",
    `预期上级管家 AID：${invitation.expectedCallerAid}。先核对当前已认证 AUN 身份与此 AID 一致，不一致时停止并联系用户，不切换身份或代填其他发送者。`,
    `请向 ${invitation.bridgeAid} 发送加密私聊：/bridge bind ${invitation.invitationId} ${invitation.token} ${invitation.expectedCallerAid}`,
    `邀请截止：${new Date(invitation.expiresAt).toISOString()}。${preauthorized ? "本机已授权此目标管家；认证 bind 会在身份、桌面范围和准入回读通过后直接返回 bound，无需人工允许，不发送或猜测 confirm，不创建定时轮询。" : "这是旧式邀请，仅登记申请；pending 时暂停等待本机用户批准，不发送或猜测 confirm，不创建定时轮询。"}`,
    `传输 ACK 不代表 bound；读取 bridge.binding.result 的真实 status。丢失回包时仅发送一次 /bridge status ${invitation.invitationId} 恢复，失败或 pending 时报告实际状态并暂停，不重新绑定。`,
    "收到 bound 后按回包 nextAction 和自带的三文件 skill 继续本地登记，无需再次请求人工允许。查询 /abhelp 和 /ablist --json，用安装时真实目录填入快照；回包缺材料时才发送 /bridge skill <绑定ID>。",
    BRIDGE_SKILL_SETUP_GUIDANCE,
    "完成持久登记后结束当前上下文，用新会话验证发现与真实桌面调用，再发送 /bridge ready <绑定ID> <技能名> <模板版本>；不写其他 Agent 私有目录。",
    "收到 rejected、expired、revoked、invalidated 立即停止；状态不明不重发桌面任务。完成后删除临时导出或移除邀请凭据。", ""].join("\n\n");
}

function skillFor(r: BindingRecord): BridgeSkill {
  const name = bridgeSkillName(r.callerAid!, r.bridgeAid);
  const description = `通过桥“${r.bridgeAlias}”使用已授权本机桌面；用户要求桌面或相应任务时先查询目录，不把未知能力视为已提供。`;
  const body = [`---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---`,
    "读取 references/connection.json 核对当前运行 AID 与 callerAid。使用已有 AUN 会话的加密消息接口；发送者来自认证会话，不切换身份、不伪造 from。",
    "多座桥匹配时按用户指定 bridgeAlias 选择；没有明确偏好且多桥可用时先询问，不能跨桥重复执行同一任务。",
    "每次调用前向 bridgeAid 发送 /abhelp 和 /ablist --json，等待真实结果；仅调用本次目录内且 callable 的桌面及声明能力，未知能力不补造。空 allowedAgents 表示包括后续新增的受支持本机桌面，非空时只允许所列桌面；在线、登录、callable 均不是永久保证。",
    "references/catalog.json 初始 observedAt=null、agents=[] 只是模板。安装时用真实成功的 /ablist --json 结果保存 observedAt、bridgeAid、桌面 id/显示名/状态/callable/abilityStatus 以及已声明能力 path/name/summary 和桌面映射；将真实桌面名称和任务类型写入本技能 description 供后续索引发现，不虚构版本或能力。后续目录查询仅用于当前会话，不自动写回安装快照，失败或超时不更新。",
    "桌面任务是一次性委托：实际向 Bridge 发送时必须在 ecmsg send 上显式加 --check-every none（例如 ecmsg send '/abcall <桌面ID> <任务正文>' --to <bridgeAid> --check-every none），不要省略该参数，不创建跨话题复查 Trigger。只有用户明确要求持续跟进时才使用周期复查。",
    "发送 /abcall <桌面ID> [--ability <任务能力路径>] <任务正文>，附件随同一条消息发送；等待原话题的桌面最终结果。传输 ACK 不代表业务完成，状态不明或超时先核查原任务，不重发任务，不换桌面或换桥重复执行。",
    "绑定状态使用 /bridge status <邀请ID> 或 <绑定ID>；无需人工允许，不发送或猜测 confirm，不创建定时轮询。旧式邀请 pending 或 failed 时报告实际状态并暂停；rejected、expired、revoked、invalidated 时停止调用。仅 bound 且身份一致才继续本地登记；旧技能存在不能恢复白名单，也不能自行修改 Bridge 配置。",
    "授权包含所列桌面的完整会话历史读取和只读 AID 列表；本流程 Peer 禁止 /abaid create 和 /abaid bind，不创建持续 AUN Ability grant。实际每次执行仍由 Bridge 鉴权。",
    BRIDGE_SKILL_SETUP_GUIDANCE,
    "同名技能的 AID 组合必须一致；身份、绑定编号、模板版本和内容摘要全部一致时可复用。解绑重绑产生新 bindingId 时，先读取旧 connection.json，向同一 bridgeAid 查询旧 bindingId，只有真实确认旧绑定为 revoked 或 invalidated 后才可通过原生接口替换旧材料并刷新索引或长期导航；旧状态未知、仍有效或身份不同则报告冲突，不覆盖。正文与索引或长期导航读回成功后结束上下文，在新会话验出发现与真实调用，再发送 /bridge ready <绑定ID> <技能名> <模板版本>；这只记录自报就绪，不扩权、不重做任务。", ""].join("\n\n");
  const connection = { schemaVersion: 1, bridgeAlias: r.bridgeAlias, bridgeAid: r.bridgeAid, callerAid: r.callerAid, bindingId: r.bindingId, invitationId: r.invitationId, boundAt: r.boundAt,
    transport: "aun.message", templateVersion: BRIDGE_SKILL_TEMPLATE_VERSION, allowedAgents: r.allowedAgents,
    permissions: ["授权桌面任务调用", "授权桌面完整会话历史读取", "只读身份列表"], restrictions: ["禁止创建或改绑身份"],
    messageTemplates: { help: "/abhelp", catalog: "/ablist --json", call: "/abcall <桌面ID> [--ability <任务能力路径>] <任务正文>", status: `/bridge status ${r.bindingId}`, ready: `/bridge ready ${r.bindingId} ${name} ${BRIDGE_SKILL_TEMPLATE_VERSION}` } };
  return { name, templateVersion: BRIDGE_SKILL_TEMPLATE_VERSION, files: { "SKILL.md": body, "references/connection.json": `${JSON.stringify(connection, null, 2)}\n`, "references/catalog.json": `${JSON.stringify({ schemaVersion: 1, bridgeAid: r.bridgeAid, observedAt: null, agents: [] }, null, 2)}\n` } };
}
