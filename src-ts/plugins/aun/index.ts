import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import type { AgentRequest, AgentResponse } from "../../agent";
import { AgentOperationError, errorDetails } from "../../agent";
import type { ChannelIngress, ChannelMessage } from "../../channel";
import type { ChannelIdentity, Plugin, PluginContext, PluginHealth, PluginHttpHandler } from "../../plugin";
import type { PluginManifest } from "../../plugin-manifest";
import { configureAidForPlugin, runEc } from "./evolcore";
import { DuplicateTracker, normalizeAunMessage, type NormalizedAunMessage } from "./messages";
import { AunDownloadUrlError, downloadAunAttachments, uploadAunAttachments, type AunStorage } from "./attachments";

export interface AunSdk {
  AIDStore: new (options: Record<string, unknown>) => {
    register(aid: string): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }>;
    load(aid: string): { ok: boolean; data?: { aid: unknown }; error?: { message?: string } };
    list(): { ok: boolean; data?: { identities?: Array<{ aid: string }> }; error?: { message?: string } };
    close(): void | Promise<void>;
  };
  AUNClient: new (aid: unknown) => {
    on(event: string, handler: (payload: unknown) => void | Promise<void>): { unsubscribe(): void };
    connect(options?: Record<string, unknown>): Promise<void>;
    close(): void | Promise<void>;
    call(method: string, params: Record<string, unknown>): Promise<unknown>;
    storage?: AunStorage;
  };
  E2EEError?: new (...args: never[]) => Error;
  E2EEDecryptFailedError?: new (...args: never[]) => Error;
  E2EEDegradedError?: new (...args: never[]) => Error;
}
export interface AunManagement {
  list(): Promise<{ aids: string[]; bindings: Record<string, string> }>;
  create(input: { aid: string; ownerAid?: string }): Promise<{ aid: string; status: string; connection: "ready" | "degraded" }>;
  bind(input: { aid: string; agentId: string; replace: boolean }): Promise<{ aid: string; agent: string; replacedAids: string[] }>;
}
const manifest: PluginManifest = {
  id: "aun", version: "1.0.41", type: "channel", displayName: "AUN 通道",
  entry: "dist/src-ts/plugins/aun/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["channel", "channel.identity.create", "channel.receive", "channel.send", "health", "cli"],
  configSchema: "config.schema.json",
  managementPage: "/abweb/channels/aun",
};
const newSessionCommand = /^\/new(?:[ \t]+[^\r\n]+)?$/;
const successfulSendStatuses = new Set(["accepted", "sent", "delivered", "duplicate"]);

function attachmentDownloadLinks(refs: readonly Record<string, unknown>[]): string[] {
  return refs.flatMap((ref) => typeof ref.url === "string" && ref.url ? [ref.url]
    : typeof ref.owner_aid === "string" && typeof ref.object_key === "string" ? [`https://${ref.owner_aid}/${ref.object_key}`] : []);
}

function withAttachmentDownloadLinks(text: string | undefined, kind: string, refs: readonly Record<string, unknown>[]): string | undefined {
  const links = attachmentDownloadLinks(refs);
  if (!links.length) return text;
  return `${text || "附件已生成。"}\n${kind === "file" ? "文件" : "附件"}下载链接：\n${links.join("\n")}`;
}

function withFailureDownloadLinks(text: string | undefined, refs: readonly Record<string, unknown>[]): string | undefined {
  const links = attachmentDownloadLinks(refs);
  if (!links.length || text?.includes("下载链接")) return text;
  return `${text || "附件已生成。"}\n附件下载链接（消息未确认时）：\n${links.join("\n")}`;
}
async function loadSdk(): Promise<AunSdk> {
  const resolver = createRequire(__filename);
  const dynamicImport = new Function("url", "return import(url)") as (url: string) => Promise<AunSdk>;
  for (const modules of resolver.resolve.paths("@agentunion/fastaun") ?? []) {
    const packageRoot = join(modules, "@agentunion", "fastaun");
    try {
      const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
        main?: string;
        exports?: { "."?: { import?: string } | string };
      };
      const entry = typeof metadata.exports?.["."] === "object" ? metadata.exports["."]?.import : metadata.exports?.["."];
      return await dynamicImport(pathToFileURL(join(packageRoot, entry ?? metadata.main ?? "index.js")).href);
    } catch { /* 继续查找上一级 node_modules */ }
  }
  throw new Error("未找到 @agentunion/fastaun，请确认 AUN 插件依赖已安装");
}
const aidPattern = /^[a-z0-9][a-z0-9_-]{2,63}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const aunRootFingerprint = "DD:09:E9:FD:31:6C:42:DC:7D:F3:5C:98:9C:2C:76:3A:A1:88:D8:4C:9C:C9:FC:D4:2E:A3:10:A2:62:1E:C5:45";
const cliCommands = [
  { name: "status", summary: "查看 AUN 通道状态", usage: "mab aun status" },
  { name: "list", summary: "查看已连接 AID 和 Agent 关联", usage: "mab aun list" },
  { name: "agents", summary: "列出当前已就绪的 Agent 插件", usage: "mab aun agents" },
  { name: "default-owner", summary: "查询或设置默认 Owner AID", usage: "mab aun default-owner [set <owner-aid>]", examples: ["mab aun default-owner", "mab aun default-owner set owner.agentid.cn"] },
  { name: "create", summary: "创建并连接 AID，可选关联 Agent", usage: "mab aun create <aid> [--owner <owner-aid>] [--agent <plugin-id>]", examples: ["mab aun create new.agentid.cn --owner owner.agentid.cn --agent qwenwork"] },
  { name: "bind", summary: "将 AID 关联到 Agent", usage: "mab aun bind <aid> <plugin-id>", examples: ["mab aun bind new.agentid.cn qwenwork"] },
  { name: "unbind", summary: "解除指定 AID 与 Agent 的关联", usage: "mab aun unbind <aid>", examples: ["mab aun unbind old.agentid.cn"] },
];

class AunCommandError extends Error {
  constructor(message: string, readonly statusCode = 400, readonly data?: unknown) { super(message); }
}

export class AunPlugin implements Plugin {
  readonly manifest = manifest;
  private context?: PluginContext;
  private sdk?: AunSdk;
  private store?: InstanceType<AunSdk["AIDStore"]>;
  private readonly clients = new Map<string, { client: InstanceType<AunSdk["AUNClient"]>; subscription?: { unsubscribe(): void }; reconnecting?: Promise<void> }>();
  private readonly identities = new Set<string>();
  private readonly legacyCreatedAids = new Set<string>();
  private readonly createdAids = new Set<string>();
  private bindings: Record<string, string> = {};
  private bindingTimes: Record<string, string> = {};
  private creating = false;
  private unregister: Array<() => void> = [];
  private ingress?: ChannelIngress;
  private aid = "";
  private config: Record<string, unknown> = {};
  private status: PluginHealth["status"] = "degraded";
  private healthMessage = "尚未配置 AID";
  private readonly seen = new DuplicateTracker();
  private readonly pendingMessages = new Map<string, Promise<void>>();
  private acceptingMessages = false;

  constructor(private readonly options: { sdk?: AunSdk; ingress?: ChannelIngress; runEc?: typeof runEc } = {}) { this.sdk = options.sdk; this.ingress = options.ingress; }

  readonly aunManagement: AunManagement = {
    list: async () => {
      const groups = await this.identity.list();
      const aids = [...new Set([...groups.evolcore, ...groups.muAgentBridge, ...(groups.localMuAgentBridge ?? []), ...this.listStoreAids()])]
        .filter((aid) => aidPattern.test(aid)).sort();
      const bindings = Object.fromEntries(Object.entries(this.bindings)
        .filter(([aid, agentId]) => aidPattern.test(aid) && /^[a-z][a-z0-9-]{1,63}$/.test(agentId) && agentId !== "aun" && agentId !== "abweb")
        .sort(([left], [right]) => left.localeCompare(right)));
      return { aids, bindings };
    },
    create: async ({ aid, ownerAid }) => {
      if (typeof aid !== "string" || !aidPattern.test(aid.trim())) throw new AunCommandError("AID 格式无效");
      const validAid = aid.trim();
      const owner = typeof ownerAid === "string" && ownerAid.trim()
        ? ownerAid.trim()
        : typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
      if (!owner) throw new AunCommandError("未提供 Owner AID，且未配置默认 Owner");
      if (!aidPattern.test(owner)) throw new AunCommandError("Owner AID 格式无效");
      const result = await this.createIdentity(validAid, owner);
      const connection = result.connection === "ready" ? "ready" : "degraded";
      if (connection !== "ready") throw new AunCommandError("AID 已创建但连接失败，请先查询 AID 列表确认状态，不要重试创建", 502, { created: true, aid: validAid, connection });
      return { aid: validAid, status: result.status, connection };
    },
    bind: async ({ aid, agentId, replace }) => {
      if (typeof aid !== "string" || !aidPattern.test(aid.trim())) throw new AunCommandError("AID 格式无效");
      if (typeof agentId !== "string" || !/^[a-z][a-z0-9-]{1,63}$/.test(agentId) || agentId === "aun" || agentId === "abweb") throw new AunCommandError("Agent 插件 ID 无效");
      if (typeof replace !== "boolean") throw new AunCommandError("必须明确指定是否替换现有绑定");
      const validAid = aid.trim();
      const previousAgent = this.bindings[validAid];
      const existing = Object.entries(this.bindings)
        .filter(([, target]) => target === agentId)
        .map(([boundAid]) => boundAid)
        .filter((previousAid) => previousAid !== validAid)
        .sort();
      if (previousAgent && previousAgent !== agentId) throw new AunCommandError("该 AID 已绑定到其他 Agent，不能通过替换转移");
      if (existing.length && !replace) throw new AunCommandError("目标 Agent 已有其他 AID 绑定；如需替换请明确设置 replace");
      try { await this.patchAgentAid(agentId, validAid); }
      catch { throw new AunCommandError("AUN 身份关联失败", 502); }
      return { aid: validAid, agent: agentId, replacedAids: existing };
    },
  };

  readonly identity: ChannelIdentity = {
    list: async () => {
      const own = new Set([...this.createdAids, ...this.legacyCreatedAids]);
      const known = new Set([...this.clients.keys(), ...this.listStoreAids()]);
      return {
        evolcore: [...known].filter((aid) => !own.has(aid)).sort(),
        muAgentBridge: [...known].filter((aid) => own.has(aid)).sort(),
        localMuAgentBridge: [...own].filter((aid) => !known.has(aid)).sort(),
      };
    },
    create: async (aid, owner) => {
      if (!aidPattern.test(aid) || !aidPattern.test(owner)) throw new Error("需要有效的 AID 和 Owner AID");
      if (this.creating) throw new Error("正在创建身份，请稍后再试");
      this.creating = true;
      try {
        if (!this.identities.has(aid)) {
          // Owner AID 是本地归属配置；身份签发沿用 EvolCore 的兼容注册流程。
          if (!this.listStoreAids().includes(aid)) {
            await this.prepareTrustRoots(aid);
            const result = await this.store!.register(aid);
            if (!result.ok) throw new Error(redact(result.error?.message ?? result.error?.code ?? "AID 注册失败"));
            this.createdAids.add(aid);
            await this.persist();
          }
          const loaded = this.store!.load(aid);
          if (!loaded.ok || !loaded.data) throw new Error(loaded.error?.message ?? "注册后未能加载本地身份");
          this.identities.add(aid);
          this.config.aid = this.aid = aid;
          this.config.owner_aid = owner;
          this.config.aun_path = this.path();
          await this.persist();
          this.context?.logger.info("AUN 身份已创建", { aid });
        }
        const connectionError = !this.clients.has(aid) ? await this.connectAid(aid) : undefined;
        return { aid, status: "已创建", connection: this.clients.has(aid) ? "ready" : "degraded", ...(connectionError ? { connectionError } : {}) };
      } finally { this.creating = false; }
    },
    bind: async (pluginId, aid, port) => {
      if (!aid || !aidPattern.test(aid)) throw new Error("AID 格式无效，必须指定要关联的 AID");
      if (pluginId === "aun" || pluginId === "abweb") throw new Error("只能关联 Agent 插件");
      if (this.context?.pluginStatus(pluginId) !== "ready") throw new Error("目标 Agent 插件未启动");
      const previous = this.bindings;
      const previousTimes = this.bindingTimes;
      const connection = this.clients.get(aid);
      const hadIdentity = this.identities.has(aid);
      const hadSubscription = Boolean(connection?.subscription);
      try {
        const loaded = this.store!.load(aid);
        if (!loaded.ok || !loaded.data) throw new Error("AID 不在本地密钥库中，无法关联");
        // 仅接管用户本次选中的 EvolCore Agent；纯密钥库身份不调用 ec。
        if (existsSync(join(this.path(), "agents", aid, "config.json"))) {
          const method = await configureAidForPlugin(pluginId, aid, port, this.options.runEc ?? runEc, this.path());
          if (method === "json") this.context?.logger.warn("ec 命令不可用或失败，已通过 JSON 停用原 Agent 并配置 ecagent", { aid, pluginId });
          else this.context?.logger.info("已通过 ec 命令停用原 Agent 并切换为 ecagent", { aid, pluginId });
        }
        this.identities.add(aid);
        if (!connection) await this.connectAid(aid);
        if (!this.clients.has(aid)) throw new Error("AID 当前未连接");
        this.bindings = { ...previous, [aid]: pluginId };
        this.bindingTimes = { ...previousTimes, [aid]: new Date().toISOString() };
        this.subscribeAid(aid);
        await this.persist();
      } catch (error) {
        this.bindings = previous; this.bindingTimes = previousTimes;
        this.config.bindings = previous; this.config.binding_times = previousTimes;
        if (!hadIdentity) this.identities.delete(aid);
        this.config.identities = [...this.identities].sort();
        if (!hadSubscription) {
          this.clients.get(aid)?.subscription?.unsubscribe();
          if (connection) connection.subscription = undefined;
        }
        if (!connection) {
          try { await this.clients.get(aid)?.client.close(); }
          catch (closeError) { this.context?.logger.warn("AUN 关联回滚关闭连接失败", { aid, error: safeError(closeError) }); }
          finally {
            this.clients.delete(aid);
            if (!this.clients.size) { this.status = "degraded"; this.healthMessage = "暂无已连接 AID"; }
          }
        }
        this.context?.logger.error("AUN 身份关联失败", { aid, pluginId, error: safeError(error) });
        throw error;
      }
      this.context?.logger.info("AUN 身份关联已更新", { aid, pluginId });
    },
    unbind: async (pluginId, aid) => {
      if (!aidPattern.test(aid)) throw new Error("AID 格式无效");
      if (this.bindings[aid] !== pluginId) throw new Error("指定 AID 当前未关联到该 Agent");
      if ([...this.pendingMessages.keys()].some(key => JSON.parse(key)[0] === aid)) throw new Error("该 AID 正在处理消息，请等待任务完成后再解绑");
      const previous = this.bindings;
      const previousTimes = this.bindingTimes;
      this.bindings = { ...previous };
      this.bindingTimes = { ...previousTimes };
      delete this.bindings[aid];
      delete this.bindingTimes[aid];
      try { await this.persist(); }
      catch (error) { this.bindings = previous; this.bindingTimes = previousTimes; this.config.bindings = previous; this.config.binding_times = previousTimes; throw error; }
      const connection = this.clients.get(aid);
      connection?.subscription?.unsubscribe();
      try { await connection?.client.close(); }
      catch (error) { this.context?.logger.warn("AUN 解绑已完成，关闭连接失败", { aid, pluginId, error: safeError(error) }); }
      finally {
        this.clients.delete(aid);
        if (!this.clients.size) { this.status = "degraded"; this.healthMessage = "暂无已连接 AID"; }
      }
      this.context?.logger.info("AUN 单个身份关联已解除", { aid, pluginId });
    },
  };

  private async persist(): Promise<void> {
    this.config.identities = [...this.identities].sort();
    this.config.created_aids = [...new Set([...this.createdAids, ...this.legacyCreatedAids])].sort();
    this.config.bindings = this.bindings;
    this.config.binding_times = this.bindingTimes;
    await writeFile(join(this.context!.dataDir, "config.json"), `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 });
  }

  async activate(context: PluginContext): Promise<void> {
    this.context = context;
    this.config = { ...context.config };
    this.identities.clear();
    this.legacyCreatedAids.clear();
    this.createdAids.clear();
    try {
      const created = JSON.parse(await readFile(join(context.dataDir, "..", "created-aids.json"), "utf8"));
      if (Array.isArray(created)) for (const aid of created) if (typeof aid === "string" && aidPattern.test(aid)) this.legacyCreatedAids.add(aid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") context.logger.warn("读取旧版身份创建记录失败", { error: safeError(error) });
    }
    for (const aid of Array.isArray(this.config.created_aids) ? this.config.created_aids : []) {
      if (typeof aid === "string" && aidPattern.test(aid)) this.createdAids.add(aid);
    }
    for (const key of ["aid", "owner_aid", "aun_path", "encryption_seed", "root_ca_path", "allow_from"]) {
      if (this.config[key] !== undefined && typeof this.config[key] !== "string") throw new Error(`${key} 必须是字符串`);
    }
    if (this.config.verify_ssl !== undefined && typeof this.config.verify_ssl !== "boolean") throw new Error("verify_ssl 必须是布尔值");
    if (this.config.delivery_mode !== undefined && !["fanout", "queue"].includes(String(this.config.delivery_mode))) throw new Error("delivery_mode 只能是 fanout 或 queue");
    if (this.config.aid && !aidPattern.test(String(this.config.aid))) throw new Error("AID 格式无效");
    if (this.config.owner_aid && !aidPattern.test(String(this.config.owner_aid))) throw new Error("Owner AID 格式无效");
    this.ingress ??= context.ingress;
    if (!this.ingress) throw new Error("运行时未提供通道消息入口");
    this.sdk ??= await loadSdk();
    await mkdir(this.path(), { recursive: true });
    this.store = this.newStore();
    for (const [method, path, handler] of [
      ["POST", "/api/plugins/aun/aid", this.createAid],
      ["GET", "/api/plugins/aun/identities", this.listIdentities],
      ["POST", "/api/plugins/aun/bind", this.bindAgent],
      ["POST", "/api/plugins/aun/unbind", this.unbindAgent],
      ["POST", "/api/plugins/aun/settings", this.saveSettings],
      ["GET", "/api/plugins/aun/commands", this.listCommands],
      ["POST", "/api/plugins/aun/commands", this.runCommand],
      ...(["", "/app.js", "/style.css"].map((suffix) => ["GET", `/abweb/channels/aun${suffix}`, this.servePage] as const)),
    ] as const) { const dispose = context.http.register({ method, path, handler }); if (typeof dispose === "function") this.unregister.push(dispose); }
    this.aid = typeof this.config.aid === "string" ? this.config.aid.trim() : "";
    this.bindings = this.config.bindings && typeof this.config.bindings === "object" && !Array.isArray(this.config.bindings) ? { ...this.config.bindings as Record<string, string> } : {};
    this.bindingTimes = this.config.binding_times && typeof this.config.binding_times === "object" && !Array.isArray(this.config.binding_times) ? { ...this.config.binding_times as Record<string, string> } : {};
    for (const aid of Array.isArray(this.config.identities) ? this.config.identities : []) {
      if (typeof aid === "string" && aidPattern.test(aid)) this.identities.add(aid);
    }
    if (this.aid) this.identities.add(this.aid);
    this.acceptingMessages = true;
    // 只订阅明确关联 Agent 的身份，避免接管 EvolCore 或其它 AID 的消息。
    for (const aid of Object.keys(this.bindings)) {
      const target = this.bindings[aid];
      if (!target || !context.pluginStatus(target)) {
        context.logger.warn("AUN 跳过目标插件不存在的旧绑定，未连接身份", { aid, agentPlugin: target });
        continue;
      }
      if (context.pluginStatus(target) !== "ready") context.logger.warn("AUN 恢复已有显式绑定，目标插件尚未就绪；关联保持不变", { aid, agentPlugin: target, status: context.pluginStatus(target) });
      if (aidPattern.test(aid)) await this.connectAid(aid);
    }
  }

  private subscribeAid(aid: string): void {
    const connection = this.clients.get(aid);
    if (!connection || connection.subscription || !this.bindings[aid]) return;
    connection.subscription = connection.client.on("message.received", (payload) => this.onMessage(payload, aid));
  }

  private async connectAid(aid: string): Promise<string | undefined> {
    try {
      await this.prepareTrustRoots(aid);
      const loaded = this.store!.load(aid);
      if (!loaded.ok || !loaded.data) throw new Error(loaded.error?.message ?? "本地密钥库中不存在该 AID");
      const client = new this.sdk!.AUNClient(loaded.data.aid);
      const subscription = this.bindings[aid]
        ? client.on("message.received", (payload) => this.onMessage(payload, aid))
        : undefined;
      try { await client.connect(); }
      catch (error) { subscription?.unsubscribe(); await client.close(); throw error; }
      this.clients.set(aid, { client, subscription });
      this.status = "ready";
      this.healthMessage = "已连接";
    } catch (error) {
      this.status = "degraded";
      this.healthMessage = safeError(error);
      this.context?.logger.warn("AUN 通道连接失败", { aid, error: this.healthMessage });
      return this.healthMessage;
    }
  }

  async deactivate(_reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.status = "degraded";
    this.acceptingMessages = false;
    for (const { subscription } of this.clients.values()) subscription?.unsubscribe();
    await Promise.allSettled(this.pendingMessages.values());
    for (const { client } of this.clients.values()) await client.close();
    this.clients.clear();
    await this.store?.close();
    this.store = undefined;
    for (const dispose of this.unregister.splice(0)) dispose();
    this.context?.http.unregister("aun");
    this.context = undefined;
  }

  async health(): Promise<PluginHealth> {
    return { status: this.clients.size ? "ready" : this.status, message: this.healthMessage, details: { aid: this.aid || undefined, connected: this.clients.size > 0, aids: [...this.clients.keys()], identities: [...this.identities], bindings: this.bindings } };
  }

  async handle(_request: AgentRequest): Promise<AgentResponse> { throw new Error("AUN 是入站通道插件"); }

  private path(): string {
    const configured = this.config.aun_path;
    if (typeof configured === "string" && configured.trim()) return configured;
    return resolve(process.env.AUN_HOME ?? process.env.EVOLCORE_HOME ?? join(homedir(), ".evolcore"));
  }

  private newStore(): InstanceType<AunSdk["AIDStore"]> {
    const rootCaPath = this.rootCaPath();
    return new this.sdk!.AIDStore({ aunPath: this.path(), encryptionSeed: typeof this.config.encryption_seed === "string" && this.config.encryption_seed ? this.config.encryption_seed : "evol", verifySsl: typeof this.config.verify_ssl === "boolean" ? this.config.verify_ssl : true, rootCaPath: existsSync(rootCaPath) ? rootCaPath : undefined });
  }

  private rootCaPath(): string {
    return typeof this.config.root_ca_path === "string" && this.config.root_ca_path
      ? this.config.root_ca_path
      : join(this.context!.dataDir, "CA", "root", "root.crt");
  }

  private async prepareTrustRoots(aid: string): Promise<void> {
    const rootCaPath = this.rootCaPath();
    const customPath = typeof this.config.root_ca_path === "string" && this.config.root_ca_path.trim();
    if (existsSync(rootCaPath)) {
      if (customPath) return;
      const existing = new X509Certificate(await readFile(rootCaPath, "utf8"));
      if (existing.fingerprint256 !== aunRootFingerprint) throw new Error("AUN 插件根证书指纹校验失败");
      return;
    }
    if (customPath) throw new Error("配置的 AUN 根证书文件不存在");
    try {
      const cert = new X509Certificate(await readFile(join(__dirname, "certs", "root.crt"), "utf8"));
      if (cert.fingerprint256 !== aunRootFingerprint) throw new Error("内置 AUN 根证书指纹校验失败");
      await mkdir(dirname(rootCaPath), { recursive: true });
      await writeFile(rootCaPath, cert.toString(), { mode: 0o600, flag: "wx" });
      const oldStore = this.store;
      const newStore = this.newStore();
      this.store = newStore;
      try { await oldStore?.close(); }
      catch (error) { this.context?.logger.warn("关闭旧 AUN Store 失败", { error: safeError(error) }); }
      this.context?.logger.info("AUN 固定信任根证书已安装", { aid });
    } catch (error) {
      this.context?.logger.warn("AUN Gateway 信任根证书初始化失败", { aid, error: safeError(error) });
      throw new Error(`AUN Gateway 信任根证书初始化失败：${safeError(error)}`);
    }
  }

  private createAid: PluginHttpHandler = async (request, response) => {
    let input: unknown;
    try {
      let body = "";
      for await (const chunk of request) {
        body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (body.length > 65536) throw new Error("请求内容过大");
      }
      input = JSON.parse(body);
    } catch (error) {
      return this.json(response, 400, { error: error instanceof Error && error.message === "请求内容过大" ? error.message : "JSON 请求格式无效" });
    }
    const aid = input && typeof input === "object" && typeof (input as Record<string, unknown>).aid === "string" ? ((input as Record<string, unknown>).aid as string).trim() : "";
    if (!aidPattern.test(aid)) return this.json(response, 400, { error: "AID 格式无效" });
    try {
      const body = input as Record<string, unknown>;
      const requestedOwner = body.owner_aid ?? body.ownerAid;
      const owner = typeof requestedOwner === "string" && requestedOwner.trim()
        ? requestedOwner.trim()
        : typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
      if (!owner) return this.json(response, 400, { error: "创建 AID 时必须提供 Owner AID" });
      if (!aidPattern.test(owner)) return this.json(response, 400, { error: "Owner AID 格式无效" });
      const result = await this.identity.create(aid, owner);
      return this.json(response, result.status === "等待 Owner 确认" ? 202 : 201, result);
    } catch (error) {
      this.context?.logger.warn("AUN AID 注册失败", { error: safeError(error) });
      return this.json(response, 502, { error: safeError(error) });
    }
  };

  private listStoreAids(): string[] {
    const result = this.store?.list();
    if (!result?.ok || !Array.isArray(result.data?.identities)) return [];
    return [...new Set(result.data.identities.filter((item) => item && typeof item.aid === "string" && aidPattern.test(item.aid)).map((item) => item.aid))].sort();
  }

  private listIdentities: PluginHttpHandler = async (_request, response) => {
    const groups = await this.identity.list();
    const connected = new Set([...groups.evolcore, ...groups.muAgentBridge]);
    const localAids = this.listStoreAids().filter((aid) => !connected.has(aid));
    this.json(response, 200, { groups, localAids, bindings: this.bindings, bindingTimes: this.bindingTimes });
  };

  private saveSettings: PluginHttpHandler = async (request, response) => {
    try {
      let raw = ""; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw new Error("请求内容过大"); }
      const body = JSON.parse(raw || "{}");
      for (const key of ["allow_from", "aun_path"]) if (typeof body[key] !== "string") return this.json(response, 400, { error: `${key} 必须是字符串` });
      if (body.encryption_seed !== undefined && typeof body.encryption_seed !== "string") return this.json(response, 400, { error: "encryption_seed 必须是字符串" });
      this.config = { ...this.config, allow_from: body.allow_from, aun_path: body.aun_path, ...(body.encryption_seed ? { encryption_seed: body.encryption_seed } : {}) };
      await this.persist(); this.context?.logger.info("AUN 通道配置已保存"); this.json(response, 200, { ok: true });
    } catch (error) { this.context?.logger.warn("AUN 通道配置失败", { error: safeError(error) }); this.json(response, 400, { error: safeError(error) }); }
  };

  private bindAgent: PluginHttpHandler = async (request, response) => {
    try {
      let raw = ""; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw new Error("请求内容过大"); }
      const body = JSON.parse(raw || "{}");
      const aid = typeof body.aid === "string" ? body.aid.trim() : "";
      const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
      const port = Number(body.port);
      if (!aidPattern.test(aid) || !/^[a-z][a-z0-9-]{1,63}$/.test(pluginId) || !Number.isInteger(port) || port < 1 || port > 65535) return this.json(response, 400, { error: "关联参数无效" });
      await this.identity.bind(pluginId, aid, port);
      this.json(response, 200, { ok: true });
    } catch (error) { this.json(response, 400, { error: safeError(error) }); }
  };

  private unbindAgent: PluginHttpHandler = async (request, response) => {
    try {
      let raw = ""; for await (const chunk of request) { raw += chunk; if (raw.length > 65536) throw new Error("请求内容过大"); }
      const body = JSON.parse(raw || "{}");
      const aid = typeof body.aid === "string" ? body.aid.trim() : "";
      if (!aidPattern.test(aid)) return this.json(response, 400, { error: "AID 格式无效" });
      const pluginId = this.bindings[aid];
      if (!pluginId) return this.json(response, 404, { error: "指定 AID 当前未关联 Agent" });
      await this.identity.unbind(pluginId, aid, Number(this.context?.runtime?.ports?.aun ?? 0));
      this.json(response, 200, { ok: true, aid, pluginId });
    } catch (error) { this.json(response, 400, { error: safeError(error) }); }
  };

  private listCommands: PluginHttpHandler = async (_request, response) => {
    response.setHeader("cache-control", "no-store");
    this.json(response, 200, { protocolVersion: 1, plugin: "aun", version: manifest.version, commands: cliCommands });
  };

  private runCommand: PluginHttpHandler = async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.length;
        if (size > 65536) throw new AunCommandError("请求内容过大");
        chunks.push(buffer);
      }
      let input: { protocolVersion?: unknown; argv?: unknown };
      try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { protocolVersion?: unknown; argv?: unknown }; }
      catch { throw new AunCommandError("命令请求 JSON 格式无效"); }
      if (!input || typeof input !== "object" || input.protocolVersion !== 1 || !Array.isArray(input.argv) || !input.argv.every((arg) => typeof arg === "string")) {
        throw new AunCommandError("命令请求格式无效");
      }
      const result = await this.executeCommand(input.argv);
      this.commandResult(response, 200, true, result.message, result.data);
    } catch (error) {
      const failure = error instanceof AunCommandError ? error : new AunCommandError(safeError(error), 502);
      this.commandResult(response, failure.statusCode, false, failure.message, failure.data);
    }
  };

  private async executeCommand(argv: string[]): Promise<{ message: string; data?: unknown }> {
    const [command, ...args] = argv;
    if (command === "status" && !args.length) return { message: this.healthMessage, data: await this.health() };
    if (command === "list" && !args.length) {
      const groups = await this.identity.list();
      const aids = [...new Set([...groups.evolcore, ...groups.muAgentBridge, ...(groups.localMuAgentBridge ?? []), ...this.listStoreAids()])].sort();
      return { message: aids.length ? `AID 列表：\n${aids.join("\n")}` : "暂无本地 AID", data: {
        aids,
        bindings: this.bindings,
        bindingTimes: this.bindingTimes,
      } };
    }
    if (command === "agents" && !args.length) {
      const agents = await this.agents();
      return { message: agents.length ? `当前已就绪的 Agent 插件：\n${agents.map((agent) => `${agent.id}（${agent.displayName}）`).join("\n")}` : "暂无已就绪的 Agent 插件", data: agents };
    }
    if (command === "default-owner") return this.defaultOwnerCommand(args);
    if (command === "create") return this.createCommand(args);
    if (command === "bind" && args.length === 2) {
      const [aid, pluginId] = args;
      if (!aidPattern.test(aid)) throw new AunCommandError("AID 格式无效");
      this.validatePluginId(pluginId);
      await this.requireAgent(pluginId);
      try { await this.patchAgentAid(pluginId, aid); }
      catch (error) {
        const bindingState = await this.bindingState(pluginId).catch(() => undefined);
        throw new AunCommandError(`AID 关联请求失败，已回读当前状态：${safeError(error)}`, error instanceof AunCommandError ? error.statusCode : 502, { aid, agent: pluginId, ...(bindingState ? { bindingState } : { bindingState: "unknown" }) });
      }
      return {
        message: `AID ${aid} 已关联到 ${pluginId}`,
        data: { aid, agent: pluginId },
      };
    }
    if (command === "unbind" && args.length === 1) {
      const [aid] = args;
      if (!aidPattern.test(aid)) throw new AunCommandError("AID 格式无效");
      const pluginId = this.bindings[aid];
      if (!pluginId) throw new AunCommandError("指定 AID 当前未关联 Agent");
      try { await this.identity.unbind(pluginId, aid, 0); }
      catch (error) {
        const bindingState = await this.bindingState(pluginId).catch(() => undefined);
        throw new AunCommandError(`解除关联请求失败，已回读当前状态：${safeError(error)}`, error instanceof AunCommandError ? error.statusCode : 502, { aid, agent: pluginId, ...(bindingState ? { bindingState } : { bindingState: "unknown" }) });
      }
      return { message: `已解除 AID ${aid} 与 ${pluginId} 的关联`, data: { aid, agent: pluginId } };
    }
    if (!["status", "list", "agents", "default-owner", "create", "bind", "unbind"].includes(command ?? "")) throw new AunCommandError(`未知 AUN 命令：${command ?? ""}`);
    throw new AunCommandError(`AUN 命令参数无效：${command}`);
  }

  private async defaultOwnerCommand(args: string[]): Promise<{ message: string; data: unknown }> {
    const owner = typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
    if (!args.length) return { message: owner ? `默认 Owner：${owner}` : "未配置默认 Owner", data: { owner_aid: owner || undefined } };
    if (args.length !== 2 || args[0] !== "set") throw new AunCommandError("AUN 默认 Owner 命令参数无效");
    const nextOwner = args[1].trim();
    if (!aidPattern.test(nextOwner)) throw new AunCommandError("Owner AID 格式无效");
    this.config.owner_aid = nextOwner;
    try { await this.persist(); }
    catch (error) { this.config.owner_aid = owner; throw error; }
    return { message: "默认 Owner 已保存", data: { configured: true } };
  }

  private async createCommand(args: string[]): Promise<{ message: string; data: unknown }> {
    const aid = args[0] ?? "";
    if (!aidPattern.test(aid)) throw new AunCommandError("AID 格式无效");
    let owner = "";
    let agent = "";
    for (let index = 1; index < args.length; index++) {
      const option = args[index];
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new AunCommandError(`${option} 需要参数`);
      if (option === "--owner" && !owner) owner = value;
      else if (option === "--agent" && !agent) agent = value;
      else throw new AunCommandError(`不支持的创建参数：${option}`);
    }
    if (!owner) owner = typeof this.config.owner_aid === "string" ? this.config.owner_aid.trim() : "";
    if (!owner || !aidPattern.test(owner)) throw new AunCommandError("需要有效的 --owner AID，或先设置默认 Owner");
    if (agent) {
      this.validatePluginId(agent);
      await this.requireAgent(agent);
    }
    const created = await this.createIdentity(aid, owner);
    const data = { created: true, aid, connection: created.connection ?? "ready" };
    if (created.connection !== "ready") throw new AunCommandError("AID 已创建，但连接失败；请先执行 mab aun list 确认，不要重试创建", 502, { ...data, connectionError: created.connectionError });
    if (agent) {
      try {
        await this.patchAgentAid(agent, aid);
      }
      catch (error) {
        const bindingState = await this.bindingState(agent).catch(() => undefined);
        throw new AunCommandError(`AID 已创建，但 Agent 关联失败，已回读当前状态：${safeError(error)}`, 502, { ...data, agent, ...(bindingState ? { bindingState } : { bindingState: "unknown" }) });
      }
    }
    return {
      message: agent ? `AID 已创建并关联到 ${agent}` : "AID 已创建并连接",
      data: { ...data, ...(agent ? { agent } : {}) },
    };
  }

  private async createIdentity(aid: string, owner: string): Promise<Awaited<ReturnType<NonNullable<Plugin["identity"]>["create"]>>> {
    try { return await this.identity.create(aid, owner); }
    catch (error) {
      if (this.identities.has(aid) || this.listStoreAids().includes(aid)) {
        throw new AunCommandError("AID 可能已创建，但后续连接或保存失败；请先执行 mab aun list 确认，不要重试创建", 502, { created: true, aid });
      }
      throw new AunCommandError(`AID 创建失败：${safeError(error).replaceAll(owner, "[已隐藏]")}`, 502);
    }
  }

  private async agents(readyOnly = true): Promise<Array<{ id: string; displayName: string }>> {
    const payload = await this.controlRequest("/api/plugins");
    if (!Array.isArray(payload.plugins)) throw new AunCommandError("控制 API 插件列表格式无效", 502);
    return payload.plugins.filter((plugin): plugin is Record<string, unknown> => !!plugin && typeof plugin === "object" && !Array.isArray(plugin))
      .filter((plugin) => plugin.type === "agent" && (!readyOnly || plugin.status === "ready") && typeof plugin.id === "string" && /^[a-z][a-z0-9-]{1,63}$/.test(plugin.id))
      .map((plugin) => ({ id: plugin.id as string, displayName: typeof plugin.displayName === "string" ? plugin.displayName : plugin.id as string }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  private async requireAgent(pluginId: string, readyOnly = true): Promise<void> {
    if (!(await this.agents(readyOnly)).some((agent) => agent.id === pluginId)) throw new AunCommandError(readyOnly ? "目标 Agent 不存在或尚未就绪" : "目标插件不存在或不是 Agent 插件");
  }

  private validatePluginId(pluginId: string): void {
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(pluginId) || pluginId === "aun" || pluginId === "abweb") throw new AunCommandError("Agent 插件 ID 无效");
  }

  private async patchAgentAid(pluginId: string, aid: string): Promise<void> {
    await this.controlRequest(`/api/plugins/${encodeURIComponent(pluginId)}/aid`, "PATCH", { aid });
  }

  private async agentBindings(pluginId: string): Promise<string[]> {
    const aun = await this.controlPayload("/api/plugins/aun/identities");
    if (!aun.bindings || typeof aun.bindings !== "object" || Array.isArray(aun.bindings)) throw new AunCommandError("AUN 身份列表格式无效", 502);
    const bindings = aun.bindings as Record<string, unknown>;
    return Object.entries(bindings).filter(([, target]) => target === pluginId).map(([aid]) => aid).sort();
  }

  private async bindingState(pluginId: string): Promise<{ aunAids: string[]; agentAid: string }> {
    const [aun, agent] = await Promise.all([
      this.agentBindings(pluginId),
      this.controlPayload(`/api/plugins/${encodeURIComponent(pluginId)}/config`),
    ]);
    return {
      aunAids: aun,
      agentAid: typeof agent.aid === "string" ? agent.aid : "",
    };
  }

  private async controlRequest(path: string, method: "GET" | "PATCH" | "POST" = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const result = await this.controlPayload(path, method, body);
    if (result.ok !== true) throw new AunCommandError("本机控制 API 响应未确认操作成功", 502);
    return result;
  }

  private async controlPayload(path: string, method: "GET" | "PATCH" | "POST" = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const base = this.controlUrl();
    let response: Response;
    try {
      response = await fetch(new URL(path, base), {
        method,
        headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "PATCH" ? 120_000 : 5000),
        redirect: "error",
      });
    } catch (error) { throw new AunCommandError(`本机控制 API 请求失败：${safeError(error)}`, 502); }
    let raw: string;
    try { raw = await readResponse(response, 65536); }
    catch (error) {
      if (error instanceof AunCommandError) throw error;
      throw new AunCommandError(`本机控制 API 响应读取失败：${safeError(error)}`, 502);
    }
    let payload: unknown;
    try { payload = JSON.parse(raw); }
    catch { throw new AunCommandError("本机控制 API 返回的 JSON 无效", 502); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new AunCommandError("本机控制 API 响应格式无效", 502);
    const result = payload as Record<string, unknown>;
    if (!response.ok) {
      const message = typeof result.error === "string" ? result.error : `HTTP ${response.status}`;
      throw new AunCommandError(`本机控制 API 操作失败：${message}`, response.status >= 400 && response.status < 500 ? response.status : 502);
    }
    return result;
  }

  private controlUrl(): URL {
    const controlUrl = (this.context as { runtime?: { controlUrl?: string } } | undefined)?.runtime?.controlUrl;
    if (!controlUrl) throw new AunCommandError("运行时未提供 controlUrl，请更新核心服务", 502);
    let url: URL;
    try { url = new URL(controlUrl); } catch { throw new AunCommandError("运行时 controlUrl 无效", 502); }
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol !== "http:" || !["127.0.0.1", "::1"].includes(hostname) || url.username || url.password || (url.pathname !== "/") || url.search || url.hash) {
      throw new AunCommandError("运行时 controlUrl 必须指向本机回环地址", 502);
    }
    return url;
  }

  private commandResult(response: import("node:http").ServerResponse, status: number, ok: boolean, message: string, data?: unknown): void {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.setHeader("cache-control", "no-store");
    response.end(JSON.stringify({ ok, message, ...(data === undefined ? {} : { data }) }));
  }

  private servePage: PluginHttpHandler = async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const file = path.endsWith("/app.js") ? "app.js" : path.endsWith("/style.css") ? "style.css" : "index.html";
    try {
      const content = await readFile(join(__dirname, "public", file));
      response.statusCode = 200; response.setHeader("content-type", file.endsWith(".js") ? "text/javascript; charset=utf-8" : file.endsWith(".css") ? "text/css; charset=utf-8" : "text/html; charset=utf-8");
      response.setHeader("cache-control", "no-store"); response.end(content);
    } catch { this.json(response, 503, { error: "AUN 设置页面资源不可用" }); }
  };

  private async onMessage(payload: unknown, aid: string): Promise<void> {
    const agentPlugin = this.bindings[aid];
    if (!this.acceptingMessages || !agentPlugin) return;
    const message = normalizeAunMessage(payload, aid, typeof this.config.allow_from === "string" ? this.config.allow_from : undefined);
    if (!message || !this.seen.add(message.messageId ? `${aid}:${message.messageId}` : "")) return;
    const sourceKey = JSON.stringify([aid, message.peerId, message.threadId ?? ""]);
    const pending = this.pendingMessages.get(sourceKey);
    if (pending && !message.attachments?.length && !message.attachmentError && newSessionCommand.test(message.text.trim())) {
      try { await this.sendText(aid, message.peerId, "新建会话失败：当前会话正在执行任务，请等待完成后再新建会话", message.threadId); }
      catch (error) { this.context?.logger.warn("AUN 错误回复失败", { error: safeError(error) }); }
      return;
    }
    const current = (pending ?? Promise.resolve()).catch(() => undefined).then(() => this.processMessage(message, aid, agentPlugin));
    this.pendingMessages.set(sourceKey, current);
    try { await current; }
    finally {
      if (this.pendingMessages.get(sourceKey) === current) this.pendingMessages.delete(sourceKey);
    }
  }

  private async processMessage(message: NormalizedAunMessage, aid: string, agentPlugin: string): Promise<void> {
    let deliveryFailed = false;
    const trace = { aid, peer: message.peerId, threadId: message.threadId ?? "", messageId: message.messageId ?? "", agentPlugin };
    this.context?.logger.info("AUN 收到任务", { ...trace, stage: "接收消息", attachments: message.attachments?.length ?? 0 });
    const client = this.clients.get(aid)?.client;
    let attachments = [] as import("../../agent").AgentAttachment[];
    let uploadedItems: readonly import("../../agent").AgentAttachment[] | undefined;
    let uploadedRefs: Array<Record<string, unknown>> | undefined;
    if (this.context?.pluginStatus(agentPlugin) !== "ready") {
      this.context?.logger.warn("AUN 关联 Agent 尚未就绪，消息未转发", { aid, agentPlugin, status: this.context?.pluginStatus(agentPlugin) });
      try { await this.sendText(aid, message.peerId, `绑定的 Agent 插件 ${agentPlugin} 尚未就绪，消息未转发；AID 关联保持不变。`, message.threadId); }
      catch (error) { this.context?.logger.warn("AUN Agent 未就绪提示发送失败", { aid, agentPlugin, error: safeError(error) }); }
      return;
    }
    try {
      if (message.attachmentError) throw new Error(message.attachmentError);
      if (message.attachments?.length) {
        if (!client?.storage) throw new Error("AUN SDK 不支持附件存储接口");
        attachments = await downloadAunAttachments({ storage: client.storage }, message.attachments);
      }
    } catch (error) {
      this.context?.logger.warn("AUN 附件下载失败", { ...trace, stage: "下载入站附件", error: safeError(errorDetails(error)), ...(error instanceof AunDownloadUrlError ? { downloadUrl: error.diagnostic } : {}) });
      try { await this.sendText(aid, message.peerId, `附件接收失败：下载入站附件失败：${safeError(errorDetails(error))}`, message.threadId); } catch { /* 尽力反馈 */ }
      return;
    }
    const channelMessage: ChannelMessage = {
      channel: "aun", recipientId: aid, peerId: message.peerId, messageId: message.messageId, text: message.text, threadId: message.threadId,
      ...(attachments.length ? { attachments } : {}),
      agentPlugin,
      reply: async (text, signal) => {
        signal?.throwIfAborted();
        if (!text.trim()) return;
        try {
          await this.sendText(aid, message.peerId, text, message.threadId);
          this.context?.logger.info("AUN 文本已发送", { ...trace, stage: "发送文本消息" });
        } catch (error) {
          deliveryFailed = true;
          throw new AgentOperationError("AUN_TEXT_SEND_FAILED", "发送 AUN 文本消息（结果未确认，不自动重发）", error);
        }
      },
      replyAttachments: async (items, text, signal) => {
        signal?.throwIfAborted();
        if (!items.length) return;
        let sent = 0;
        let groupsCount = 0;
        let sending = false;
        let fallbackText: string | undefined;
        let fallbackLinks: string[] = [];
        try {
          if (!client?.storage) throw new Error("AUN SDK 不支持附件存储接口");
          const refs = uploadedRefs && uploadedItems === items ? uploadedRefs : await uploadAunAttachments({ storage: client.storage }, aid, message.peerId, items);
          signal?.throwIfAborted();
          this.context?.logger.info("AUN FS 标准附件上传完成", { ...trace, stage: "上传附件", files: items.map(item => ({ filename: item.filename, sizeBytes: item.data.byteLength })) });
          if (!uploadedRefs || uploadedItems !== items) { uploadedItems = items; uploadedRefs = refs; }
          const groups = new Map<string, typeof refs>();
          for (const [index, item] of items.entries()) {
            const kind = item.kind === "file" && item.contentType.toLowerCase().startsWith("video/") ? "video" : item.kind;
            const group = groups.get(kind) ?? [];
            group.push(refs[index]);
            groups.set(kind, group);
          }
          groupsCount = groups.size;
          for (const [kind, group] of groups) {
            signal?.throwIfAborted();
            const payloadText = withAttachmentDownloadLinks(text || (kind === "image" ? "图片已生成。" : kind === "video" ? "视频已生成。" : "文件已生成。"), kind, group);
            // AUN 网页会隐藏带普通正文的单图卡片，图片说明需另发文本。
            const payload: Record<string, unknown> = { type: kind, ...(kind === "image" ? {} : { text: payloadText }), attachments: group };
            if (message.threadId) payload.thread_id = message.threadId;
            if (message.messageId) payload.ref_message_id = message.messageId;
            fallbackText = payloadText;
            fallbackLinks = attachmentDownloadLinks(group);
            sending = true;
            // message.send 失败时可能已送达，不自动重试或降级明文，避免重复发送和泄露引用。
            const sendResult = await this.callAunWithRecovery(aid, { to: message.peerId, payload, encrypt: true }) as { status?: unknown } | undefined;
            if (typeof sendResult?.status !== "string" || !successfulSendStatuses.has(sendResult.status)) throw new Error(`AUN 附件发送状态未确认：${sendResult?.status === undefined ? "未返回状态" : String(sendResult.status)}`);
            this.context?.logger.info("AUN 附件消息已发送", { ...trace, stage: "发送附件消息", kind, count: group.length });
            sending = false;
            sent++;
            if (kind === "image" && payloadText) {
              try {
                signal?.throwIfAborted();
                const { attachments: _attachments, ...caption } = payload;
                const result = await this.callAunWithRecovery(aid, { to: message.peerId, payload: { ...caption, type: "text", text: payloadText }, encrypt: true }) as { status?: unknown } | undefined;
                if (typeof result?.status !== "string" || !successfulSendStatuses.has(result.status)) throw new Error(`AUN 图片说明发送状态未确认：${result?.status === undefined ? "未返回状态" : String(result.status)}`);
                this.context?.logger.info("AUN 图片说明已发送", { ...trace, stage: "发送图片说明" });
              } catch (error) {
                throw new AgentOperationError("AUN_ATTACHMENT_CAPTION_SEND_FAILED", "图片已发送，发送 AUN 图片说明（结果未确认，不自动重发）", error);
              }
            }
          }
        } catch (error) {
          signal?.throwIfAborted();
          deliveryFailed = true;
          const failure = sending ? new AgentOperationError("AUN_ATTACHMENT_SEND_FAILED", "发送 AUN 附件消息（FS 上传已完成）", error) : error;
          const progress = sending ? `（已确认发送 ${sent}/${groupsCount} 组，当前组结果未确认，请勿重复发送）` : "";
          const fallback = fallbackText && fallbackLinks.length ? `\n${withFailureDownloadLinks(fallbackText, fallbackLinks.map((url) => ({ url })) )}` : "";
          try { await this.sendText(aid, message.peerId, `附件回传失败${progress}：${safeError(errorDetails(failure))}${fallback}`, message.threadId, true); } catch { /* 尽力反馈 */ }
          throw failure;
        }
      },
    };
    try {
      this.context?.logger.info("AUN 开始调用 Agent", { ...trace, stage: "调用 Agent" });
      await this.ingress!.publish(channelMessage);
      this.context?.logger.info("AUN 任务处理完成", { ...trace, stage: "回复已发送" });
    }
    catch (error) {
      this.context?.logger.warn("AUN 消息处理失败", { ...trace, stage: deliveryFailed ? "回传回复" : "执行 Agent 任务", error: safeError(errorDetails(error)) });
      if (!deliveryFailed) {
        const action = attachments.length > 0 ? "附件处理失败" : newSessionCommand.test(message.text.trim()) ? "新建会话失败" : "消息处理失败";
        try { await channelMessage.reply(`${action}：${safeError(errorDetails(error))}`); }
        catch (replyError) { this.context?.logger.warn("AUN 错误回复失败", { ...trace, stage: "发送最终错误消息", error: safeError(errorDetails(replyError)) }); }
      }
    }
  }

  private async sendText(aid: string, peerId: string, text: string, threadId?: string, encryptedOnly = false): Promise<void> {
    const payload: Record<string, unknown> = { type: "text", text };
    if (threadId) payload.thread_id = threadId;
    const params = { to: peerId, payload, encrypt: true };
    try { await this.callAunWithRecovery(aid, params); }
    catch (error) {
      if (encryptedOnly || !this.isE2eeError(error)) throw error;
      await this.callAunWithRecovery(aid, { ...params, encrypt: false });
    }
  }

  private async callAunWithRecovery(aid: string, params: Record<string, unknown>): Promise<unknown> {
    const connection = this.clients.get(aid);
    if (!connection) throw new AgentOperationError("AUN_CONNECTION_MISSING", "查找 AUN 身份连接", new Error(`AID ${aid} 当前没有已连接的客户端`));
    try { return await connection.client.call("message.send", params); }
    catch (error) {
      if (!isAunWriteNotStarted(error)) throw error;
      this.context?.logger.warn("AUN 发送前连接已断开，正在恢复 AUN 到 Peer 的连接并重试一次", { aid, peer: params.to, stage: "恢复 AUN 连接", error: safeError(errorDetails(error)) });
      try {
        connection.reconnecting ??= connection.client.connect({ auto_reconnect: true }).finally(() => { connection.reconnecting = undefined; });
        await connection.reconnecting;
      } catch (cause) {
        throw new AgentOperationError("AUN_RECONNECT_FAILED", "恢复 AUN 到 Peer 的连接（消息确认未写出）", cause);
      }
      try { return await connection.client.call("message.send", params); }
      catch (cause) { throw new AgentOperationError("AUN_SEND_FAILED", "AUN 重连后发送消息（仅重试一次）", cause); }
    }
  }

  private isE2eeError(error: unknown): boolean {
    const sdk = this.sdk!;
    return [sdk.E2EEError, sdk.E2EEDecryptFailedError, sdk.E2EEDegradedError].some((type) => !!type && error instanceof type)
      || (error instanceof Error && /^(E2EE|E2EE[A-Za-z]+Error)/.test(error.name));
  }

  private json(response: import("node:http").ServerResponse, status: number, value: Record<string, unknown>): void {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify(value));
  }
}

export default AunPlugin;

function safeError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function isAunWriteNotStarted(error: unknown): boolean {
  for (let current = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    const value = current as { name?: unknown; message?: unknown };
    if (value.name === "ConnectionError" && typeof value.message === "string" && /^(?:client is not connected|transport not connected|send cancelled before write:|transport closed$)/i.test(value.message)) return true;
  }
  return false;
}

async function readResponse(response: Response, limit: number): Promise<string> {
  if (!response.body) {
    const raw = await response.text();
    if (Buffer.byteLength(raw) > limit) throw new AunCommandError("响应内容过大", 502);
    return raw;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new AunCommandError("响应内容过大", 502); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

function redact(message: string): string {
  return message.replace(/https?:\/\/[^\s"'<>]+/gi, (value) => value.includes("?") ? `${value.slice(0, value.indexOf("?"))}?[已隐藏]` : value)
    .replace(/(private[_ -]?key|seed|token|share_id|certificate)["']?\s*[:=]\s*["']?[^\s,;"'}]+/gi, "$1=[已隐藏]");
}
