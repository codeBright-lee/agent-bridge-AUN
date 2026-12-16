import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { validAunOwnershipArchive, type AunOwnershipSnapshot } from "./ownership";

type Json = Record<string, unknown>;
export const AGENTMD_PROTECTED_FIELDS = ["aid", "type", "owner", "ownership", "ownership_proof", "ownership_release", "entity_cert_fingerprint"];
export interface AgentMdMenuPort {
  read(): Promise<{ content: string; etag: string; ownership: AunOwnershipSnapshot }>;
  parse(content: string): { payload: string; frontmatter: Json };
  upload(content: string, sourceGuard: () => void): Promise<void>;
  current(): boolean;
}
const object = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const idleTimeout = 30 * 24 * 60 * 60;

/** 仅实现 App 名片编辑器所需的 Menu 子集，不把控制消息交给模型。 */
export class AgentMdMenu {
  private tokens = new Map<string, { token: string; usedAt: number }>();
  private queues = new Map<string, Promise<unknown>>();

  clear(): void { this.tokens.clear(); }

  /** 本机入口由宿主管理认证保护，与远端 Menu 共用写锁和发布校验。 */
  async local(aid: string, verb: string, values: string[], port: AgentMdMenuPort): Promise<unknown> {
    return this.command(aid, verb, values, port);
  }

  /** 关联后的用途发布与 CLI/Menu 共用写锁，只在标准名称或描述缺失时更新。 */
  async ensureLocalProfile(aid: string, profile: (frontmatter: Json) => { name: string; description: string }, port: AgentMdMenuPort): Promise<unknown> {
    return this.command(aid, "profile", [], port, undefined, aid, profile);
  }

  /** 手机文本入口保留原始认证信封，不伪造本机调用者或 Menu token。 */
  async text(event: Json, aid: string, verb: string, values: string[], port: AgentMdMenuPort, transportAid = aid): Promise<unknown> {
    return this.command(aid, verb, values, port, event, transportAid);
  }

  private async command(aid: string, verb: string, values: string[], port: AgentMdMenuPort, event?: Json, transportAid = aid, profile?: (frontmatter: Json) => { name: string; description: string }): Promise<unknown> {
    const previous = this.queues.get(aid) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(async () => {
      const execute = (payload: Json) => this.execute({ ...event, payload }, aid, port, event ? "text" : "local", transportAid);
      if (verb === "get" && !values.length) return execute({ type: "menu.query", name: "aid", args: { view: "agentmd" } });
      // 先核验调用者，再读取用于字段更新的基线。
      const current = await execute({ type: "menu.query", name: "aid", args: { view: "agentmd" } });
      const base = await port.read();
      let content: string;
      if (profile) {
        const parsed = port.parse(base.content), fields = profile(parsed.frontmatter);
        if (fields.name === parsed.frontmatter.name && fields.description === parsed.frontmatter.description) return { ...current as Json, published: false };
        const match = parsed.payload.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        if (!match) reject("INVALID_ARGUMENT", "名片头部格式无效");
        const document = parseDocument(match[1]);
        document.set("name", fields.name); document.set("description", fields.description);
        content = `---\n${document.toString()}---\n${parsed.payload.slice(match[0].length)}`;
      } else if (verb === "put" && values.length === 1) content = values[0];
      else if (verb === "set" && values.length === 2) {
        const [field, value] = values;
        if (!["name", "description", "version", "tags", "exttype", "body"].includes(field)) reject("INVALID_ARGUMENT", "仅支持 name/description/version/tags/exttype/body");
        const parsed = port.parse(base.content);
        const match = parsed.payload.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        if (!match) reject("INVALID_ARGUMENT", "名片头部格式无效");
        if (field === "body") content = `${match[0].trimEnd()}\n${value}\n`;
        else {
          const document = parseDocument(match[1]);
          let next: unknown = value;
          if (field === "tags") {
            try { next = JSON.parse(value); } catch { reject("INVALID_ARGUMENT", "tags 必须是 JSON 字符串数组"); }
            if (!Array.isArray(next) || next.some(item => typeof item !== "string")) reject("INVALID_ARGUMENT", "tags 必须是 JSON 字符串数组");
          }
          document.set(field, next);
          content = `---\n${document.toString()}---\n${parsed.payload.slice(match[0].length)}`;
        }
      } else reject("INVALID_ARGUMENT", "用法：aba aun agentmd get <aid> | set <aid> <字段> <值> | put <aid> <完整Markdown>");
      return execute({ type: "menu.action", name: "aid", action: "agentmd.publish", args: { content, expectedEtag: base.etag, expectedRelationVersion: base.ownership.relation_version } });
    });
    this.queues.set(aid, pending);
    try { return await pending; }
    finally { if (this.queues.get(aid) === pending) this.queues.delete(aid); }
  }

  async handle(event: unknown, aid: string, port: AgentMdMenuPort, authorized = false): Promise<Json | undefined> {
    if (!object(event) || !object(event.payload) || typeof event.payload.type !== "string" || !event.payload.type.startsWith("menu.")) return undefined;
    const request = event.payload;
    // 响应及事件也在此消费，避免其中的 text 被误当作桌面任务。
    if (["menu.response", "menu.event"].includes(String(request.type))) return undefined;
    if (typeof request.id !== "string" || !request.id.trim() || request.id.length > 256) return undefined;
    const header = { type: "menu.response", id: request.id, ...(typeof request.name === "string" ? { name: request.name } : {}) };
    const run = async (): Promise<Json> => {
      try { return { ...header, data: await this.execute(event, aid, port, authorized ? "text" : "menu") }; }
      catch (error) {
        const code = typeof (error as { code?: unknown }).code === "string" ? String((error as { code: string }).code) : "REQUEST_FAILED";
        // SDK 异常可能带服务端或存储细节，不原样返回。
        return { ...header, error: { code, message: error instanceof MenuError ? error.message : "名片操作未完成，请刷新后核对远端状态" } };
      }
    };
    const previous = this.queues.get(aid) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(run);
    this.queues.set(aid, pending);
    try { return await pending; }
    finally { if (this.queues.get(aid) === pending) this.queues.delete(aid); }
  }

  private async execute(event: Json, aid: string, port: AgentMdMenuPort, mode: "menu" | "local" | "text" = "menu", transportAid = aid): Promise<unknown> {
    const local = mode === "local";
    const request = event.payload as Json;
    const envelope = object(event.envelope) ? event.envelope : {};
    const peer = local ? (await port.read()).ownership.owner_aid : typeof event.from === "string" ? event.from : envelope.from;
    if (!local && (typeof peer !== "string" || !peer || peer === aid || event.encrypted !== true
      || (envelope.from !== undefined && envelope.from !== peer) || (envelope.to !== undefined && envelope.to !== transportAid)
      || (event.to !== undefined && event.to !== transportAid) || event.group_id || envelope.group_id
      || event.chat_type === "group" || envelope.chat_type === "group")) reject("FORBIDDEN", "名片管理仅支持经过认证的加密私聊");
    const device = typeof event.sender_device_id === "string" ? event.sender_device_id : "";
    const slot = typeof event.sender_slot_id === "string" ? event.sender_slot_id : "";
    const key = JSON.stringify([aid, peer, device, slot]);
    const read = async () => {
      if (!port.current()) reject("FORBIDDEN", "通道或关联已改变，请重新打开编辑器");
      const card = await port.read();
      if (!port.current()) reject("FORBIDDEN", "通道或关联已改变，请重新打开编辑器");
      const owner = card.ownership;
      if (owner.status !== "consensus" || owner.sub_aid !== aid || owner.owner_aid !== peer || !(owner.cached === false || validAunOwnershipArchive(owner, card.content, card.etag)) || owner.lock !== "locked") reject("FORBIDDEN", "仅当前协议 Owner 可编辑名片");
      if (!Number.isSafeInteger(owner.relation_version) || Number(owner.relation_version) < 1 || !card.etag || owner.agent_md_etag !== card.etag) reject("OWNERSHIP_CONFLICT", "名片与归属版本不一致，请刷新");
      const parsed = port.parse(card.content);
      if (["human", "group", "org", "host"].includes(String(parsed.frontmatter.type).trim().toLowerCase())) reject("NOT_SUPPORTED", "此入口仅编辑普通 Agent 名片");
      if (parsed.frontmatter.aid !== aid || parsed.frontmatter.owner !== peer) reject("OWNERSHIP_CONFLICT", "名片身份与归属不一致");
      return { ...card, ...parsed };
    };
    const base = await read();
    const now = Date.now();
    for (const [tokenKey, record] of this.tokens) if (now - record.usedAt >= idleTimeout * 1000) this.tokens.delete(tokenKey);
    if (request.type === "menu.token.request") {
      if (!this.tokens.has(key) && this.tokens.size >= 1000) reject("MENU_TOKEN_REJECTED", "Menu 授权数量已达上限");
      const token = `mt_${randomBytes(32).toString("base64url")}`;
      this.tokens.set(key, { token, usedAt: now });
      return { menu_token: token, idle_timeout: idleTimeout };
    }
    const token = this.tokens.get(key);
    if (mode === "menu" && (!token || token.token !== request.menu_token)) reject("MENU_TOKEN_REQUIRED", "Menu token 已失效，请重新申请");
    if (token) token.usedAt = now;
    const args = object(request.args) ? request.args : {};
    if (request.type === "menu.list" && request.name === "menu" && args.view === "catalog") {
      if (!object(args.context) || args.context.kind !== "agent" || Object.keys(args.context).some(key => key !== "kind")) reject("INVALID_CONTEXT", "名片目录需要 Agent 上下文");
      if (Object.keys(args).some(key => !["view", "context", "acceptSchemaVersions"].includes(key))) reject("INVALID_ARGUMENT", "目录参数不受支持");
      if (args.acceptSchemaVersions !== undefined && !(Array.isArray(args.acceptSchemaVersions) ? args.acceptSchemaVersions : [args.acceptSchemaVersions]).includes(1)) reject("SCHEMA_VERSION_UNSUPPORTED", "仅支持目录版本 1");
      return { kind: "menu.catalog", $schema_version: 1, context: { kind: "agent", self: aid, actor: peer, requesterRole: "owner" }, entries: [{
        id: "aid.agentmd", name: "aid", type: "setting", label: "能力介绍与名片", section: "agent", order: 71,
        control: "markdown-editor", operations: {
          query: { supported: true, allowed: true, cmd: "/aid", args: { view: "agentmd", protocolVersion: 1 } },
          action: { supported: true, allowed: true, cmd: "/aid", action: "agentmd.publish", args: { protocolVersion: 1 } },
        },
      }] };
    }
    if (request.name !== "aid" && request.cmd !== "/aid") reject("NOT_SUPPORTED", "当前仅支持名片编辑 Menu");
    const publish = request.type === "menu.action" && request.action === "agentmd.publish";
    const query = request.type === "menu.query" && args.view === "agentmd";
    if (!publish && !query) reject("NOT_SUPPORTED", "名片操作不受支持");
    const allowed = query ? ["view", "protocolVersion", "aid", "self", "scope"] : ["content", "expectedEtag", "expectedRelationVersion", "protocolVersion", "aid", "self", "scope"];
    if (Object.keys(args).some(key => !allowed.includes(key)) || (args.aid !== undefined && args.aid !== aid) || (args.self !== undefined && args.self !== aid) || (args.scope !== undefined && args.scope !== "agent")) reject("INVALID_ARGUMENT", "名片参数或目标不受支持");
    if (args.protocolVersion !== undefined && args.protocolVersion !== 1) reject("SCHEMA_VERSION_UNSUPPORTED", "仅支持名片协议版本 1");
    const data = (card: typeof base) => ({
      protocol: "evol.agentmd", protocolVersion: 1, aid, content: card.payload, etag: card.etag,
      relationVersion: card.ownership.relation_version, verification: "verified", atomicVersionCheck: false,
    });
    if (query) return { ...data(base), protectedFields: AGENTMD_PROTECTED_FIELDS, limits: { maxPayloadBytes: 4096, maxDescriptionCharacters: 100 } };
    if (typeof args.content !== "string" || Buffer.byteLength(args.content) > 6144 || typeof args.expectedEtag !== "string" || !args.expectedEtag.trim() || args.expectedEtag.length > 512 || /[\r\n]/.test(args.expectedEtag) || !Number.isSafeInteger(args.expectedRelationVersion) || Number(args.expectedRelationVersion) < 1) reject("INVALID_ARGUMENT", "发布需要正文、ETag 和归属版本");
    if (base.etag !== args.expectedEtag) reject("REMOTE_VERSION_CONFLICT", "名片已改变，请重新读取后发布");
    if (base.ownership.relation_version !== args.expectedRelationVersion) reject("OWNERSHIP_CONFLICT", "归属已改变，请重新读取");
    const candidate = port.parse(args.content);
    for (const field of AGENTMD_PROTECTED_FIELDS) if (Object.hasOwn(base.frontmatter, field) !== Object.hasOwn(candidate.frontmatter, field) || !isDeepStrictEqual(base.frontmatter[field], candidate.frontmatter[field])) reject("PROTECTED_FIELD", `不能修改身份字段：${field}`);
    // SDK 不暴露条件上传，串行写入并在上传前重读，明确返回非原子版本检查。
    const latest = await read();
    if (latest.etag !== base.etag) reject("REMOTE_VERSION_CONFLICT", "名片已改变，请重新读取");
    if (latest.ownership.relation_version !== base.ownership.relation_version) reject("OWNERSHIP_CONFLICT", "归属已改变，请重新读取");
    const guard = () => { if (!port.current()) reject("FORBIDDEN", "通道或关联已失效"); };
    guard();
    await port.upload(candidate.payload, guard);
    const accepted = await read();
    const body = (payload: string) => payload.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "").trim();
    if (accepted.ownership.relation_version !== base.ownership.relation_version || !isDeepStrictEqual(accepted.frontmatter, candidate.frontmatter) || body(accepted.payload) !== body(candidate.payload)) reject("PUBLISH_NOT_CONFIRMED", "远端尚未确认本次发布，请刷新核对");
    return { ...data(accepted), published: true, versionChecked: true, nameChanged: base.frontmatter.name !== accepted.frontmatter.name };
  }
}

class MenuError extends Error { constructor(readonly code: string, message: string) { super(message); } }
function reject(code: string, message: string): never { throw new MenuError(code, message); }
