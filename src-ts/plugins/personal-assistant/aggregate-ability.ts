import Ajv from "ajv";
import { createHash } from "node:crypto";
import { abortable } from "../../agent";
import type { PluginAbility, PluginAbilityDefinition, PluginAbilityInvocation } from "../../plugin";
import { PersonalStorage, type PersonalCaller } from "./personal-storage";
import type { AbilitySummary, RemoteAbilityClient } from "./remote-ability";

interface Options {
  selfAid: string; dataDir: string; client: RemoteAbilityClient;
  listBindings?: () => Promise<Array<{ aid: string; pluginId: string }>>;
  providerAids: readonly string[];
  allowedPeers?: readonly string[]; allowedProviders?: readonly string[]; allowedAgents?: readonly string[];
  signal?: AbortSignal;
}
interface Provider { providerAid: string; pluginId?: string }
interface CatalogProvider extends Provider { abilities: AbilitySummary[]; error?: { message: string } }
const aidSchema = { type: "string", minLength: 3, maxLength: 256, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{2,255}$" };
const idSchema = { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$" };
const receiptSchema = { type: "object", required: ["providerAid", "status"], properties: { providerAid: aidSchema, status: { enum: ["completed", "pending", "sent", "failed", "unknown"] }, requestId: idSchema, phase: { enum: ["discover", "call"] }, result: {}, response: { type: "object" }, error: {} }, additionalProperties: false };
const ajv = new Ajv({ strict: false });

export class AggregateAbilityCatalog {
  readonly abilities: PluginAbility[];

  constructor(private readonly options: Options) {
    const definitions = [
      { path: "agent/ability/list", name: "列出聚合能力", summary: "读取本机已绑定及登记的跨机 Provider 的能力摘要、用途与契约引用；选定 Provider 后读取完整契约，调用前严格校验。单个 Provider 失败不阻塞其余结果。", params_schema: { type: "object", properties: {}, additionalProperties: false }, result_schema: { type: "object", required: ["providers"], properties: { providers: { type: "array", items: { type: "object", required: ["providerAid", "abilities"], properties: { providerAid: aidSchema, pluginId: { type: "string" }, abilities: { type: "array", items: { type: "object" } }, error: { type: "object", required: ["message"], properties: { message: { type: "string" } }, additionalProperties: false } }, additionalProperties: false } } }, additionalProperties: false }, effects: ["state.read", "data.egress"] },
      { path: "agent/ability/call", name: "提交聚合能力调用", summary: "按目录中真实 Provider AID、path 和精确 definition_id 提交一次调用；两端 Owner 授权均保留。pending 表示待审批或执行，不是完成；用查询能力继续读取，不重复提交。附件保留真实 Provider 的 AUN FS 引用。", params_schema: { type: "object", required: ["providerAid", "path", "definition_id", "params"], properties: { providerAid: aidSchema, path: { type: "string", minLength: 1, maxLength: 256 }, definition_id: idSchema, params: { type: "object" } }, additionalProperties: false }, result_schema: receiptSchema, effects: ["state.read", "state.write", "data.egress", "data.local_write", "credential.access", "code.execute", "system.interact"] },
      { path: "agent/ability/request", name: "查询聚合调用结果", summary: "查询当前认证 Peer 经本入口发起的请求；不重复发送任务。重载后仍可查询，不能查询其他 Peer 的请求。", params_schema: { type: "object", required: ["providerAid", "requestId"], properties: { providerAid: aidSchema, requestId: idSchema }, additionalProperties: false }, result_schema: receiptSchema, effects: ["state.read", "data.egress"] },
    ];
    this.abilities = definitions.map(item => {
      const definition: PluginAbilityDefinition = { ...item, contract_revision: "1", auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 };
      const validate = ajv.compile(definition.params_schema);
      return { definition, handler: async (value, context) => {
        const signal = this.signal(context.signal);
        this.authorize(context, signal);
        if (!validate(value)) throw new Error(`聚合 Ability 参数无效：${ajv.errorsText(validate.errors)}`);
        if (definition.path === "agent/ability/list") return this.list(signal);
        const params = value as { providerAid: string; path: string; definition_id: string; params: object; requestId: string };
        if (!(await this.providers(signal)).some(item => item.providerAid === params.providerAid)) throw new Error("Provider 未登记或未加入白名单，不能聚合调用");
        this.authorize(context, signal);
        const caller: PersonalCaller = { channel: "aun", peerId: context.callerAid! };
        if (definition.path === "agent/ability/request") {
          return { providerAid: params.providerAid, ...await this.getRequest(params.providerAid, params.requestId, caller, signal) };
        }
        return { providerAid: params.providerAid, ...await this.call(params.providerAid, params.path, params.params, caller, params.definition_id, signal) };
      } };
    });
  }

  async call(providerAid: string, path: string, params: unknown, caller: PersonalCaller, definitionId?: string, signal?: AbortSignal) {
    signal = this.signal(signal);
    const storage = this.storage(caller, providerAid, signal);
    return this.options.client.call(providerAid, path, params, definitionId, signal, async requestId => {
      const content = this.receipt(providerAid, requestId);
      await storage.update(this.receiptPath(providerAid, requestId), () => ({ content, result: undefined }));
    });
  }

  async getRequest(providerAid: string, requestId: string, caller: PersonalCaller, signal?: AbortSignal) {
    signal = this.signal(signal);
    const storage = this.storage(caller, providerAid, signal);
    const ownership = await storage.read(this.receiptPath(providerAid, requestId), 2048);
    if (ownership !== this.receipt(providerAid, requestId)) throw new Error("请求不存在或不属于当前 Peer");
    const result = await this.options.client.getRequest(providerAid, requestId, signal);
    signal?.throwIfAborted();
    return result;
  }

  private receipt(providerAid: string, requestId: string): string { return JSON.stringify({ selfAid: this.options.selfAid, providerAid, requestId }); }
  private receiptPath(providerAid: string, requestId: string): string { return `ability-requests/${createHash("sha256").update(this.receipt(providerAid, requestId)).digest("hex")}.json`; }
  private storage(caller: PersonalCaller, providerAid: string, signal?: AbortSignal): PersonalStorage {
    const authorize = () => {
      this.authorize({ providerAid: this.options.selfAid, callerAid: caller.peerId, path: "", signal: signal! }, signal);
      if (providerAid === this.options.selfAid || !allowed(this.options.allowedProviders, providerAid)) throw new Error("Provider 未加入远程 Ability 白名单或指向自身");
    };
    authorize();
    return new PersonalStorage(this.options.dataDir, caller, async () => authorize());
  }

  async list(signal?: AbortSignal): Promise<{ providers: CatalogProvider[] }> {
    signal = this.signal(signal);
    const providers = await this.providers(signal), result: CatalogProvider[] = [];
    for (let offset = 0; offset < providers.length; offset += 4) {
      result.push(...await Promise.all(providers.slice(offset, offset + 4).map(async provider => {
        try { return { ...provider, abilities: await this.options.client.summarize(provider.providerAid, signal) }; }
        catch (error) { signal?.throwIfAborted(); return { ...provider, abilities: [], error: { message: error instanceof Error ? error.message : "能力发现失败" } }; }
      })));
    }
    signal?.throwIfAborted();
    return { providers: result };
  }

  private async providers(signal?: AbortSignal): Promise<Provider[]> {
    signal?.throwIfAborted();
    if (!this.options.listBindings) throw new Error("核心未提供 AUN 绑定查询，请升级核心以启用聚合能力");
    const bindings = await abortable(this.options.listBindings(), signal);
    signal?.throwIfAborted();
    const providers = new Map<string, Provider>();
    for (const { aid, pluginId } of bindings) if (allowed(this.options.allowedAgents, pluginId)) providers.set(aid, { providerAid: aid, pluginId });
    for (const aid of this.options.providerAids) if (!bindings.some(binding => binding.aid === aid) && !providers.has(aid)) providers.set(aid, { providerAid: aid });
    const result = [...providers.values()].filter(item => item.providerAid !== this.options.selfAid && allowed(this.options.allowedProviders, item.providerAid)).sort((a, b) => a.providerAid.localeCompare(b.providerAid));
    if (result.length > 64) throw new Error("聚合 Provider 超过 64 个，请收窄配置");
    return result;
  }

  private signal(signal?: AbortSignal): AbortSignal | undefined { return this.options.signal && signal ? AbortSignal.any([this.options.signal, signal]) : this.options.signal ?? signal; }
  private authorize(context: PluginAbilityInvocation, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (context.providerAid !== this.options.selfAid || !context.callerAid) throw new Error("聚合 Ability 缺少有效的 Provider 或调用者身份");
    if (!allowed(this.options.allowedPeers, context.callerAid)) throw new Error("调用者未加入个人助理 Peer 白名单");
  }
}

function allowed(list: readonly string[] | undefined, value: string): boolean { return !list?.length || list.includes("*") || list.includes(value); }
