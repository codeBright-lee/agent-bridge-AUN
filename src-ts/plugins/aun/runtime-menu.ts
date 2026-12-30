/** App 运行信息投影；模型写权限由原生能力声明，不猜测桌面实际模型。 */
import { topicPeerKey } from "./thread-types";
import type { CodexModelSnapshot } from "../codex-tunnel/app-server-client";
export interface RuntimeMenuSnapshot {
  status: string;
  connected: boolean;
  activePeers: number;
  activeSessions: number;
  model: string | null;
  effort: string | null;
  source: string;
  native?: CodexModelSnapshot;
  nativeWritable?: boolean;
}

function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }); }

export function runtimeMenuQuery(name: string, args: Record<string, any>, aid: string, owner: string, baseagent: string, snapshot: RuntimeMenuSnapshot, options = false): unknown {
  if (args.aid !== undefined && args.aid !== aid || args.self !== undefined && args.self !== aid
    || args.baseagent !== undefined && args.baseagent !== baseagent) fail("INVALID_ARGUMENT", "只能读取当前身份及其关联 Agent");
  const scope = args.scope ?? "agent";
  if (!["agent", "relation"].includes(scope)) fail("NOT_SUPPORTED", "仅支持 Agent 或当前私聊关系");
  const peerKey = topicPeerKey(owner);
  if (args.peerKey !== undefined && ![owner, peerKey].includes(args.peerKey)) fail("NOT_ALLOWED", "仅支持当前 Owner 私聊关系");
  if (name === "baseagent") return { baseagent, scope: "agent", override: null, source: "agent" };
  if (baseagent === "codex" && (name === "model" || name === "effort")) {
    if (!snapshot.native) fail("AGENT_UNAVAILABLE", "Codex 原生模型信息不可用，请检查插件连接后重试");
    const models = snapshot.native?.models ?? [];
    const modelOptions = models.map(({ value, label }) => ({ value, label, selected: value === snapshot.model }));
    if (options) return name === "model" ? modelOptions
      : (models.find(model => model.value === (args.model ?? snapshot.model))?.efforts ?? [])
        .map(value => ({ value, label: value, selected: value === snapshot.effort && (args.model ?? snapshot.model) === snapshot.model }));
    if (name === "model" && ["page", "catalog"].includes(args.view)) {
      if (scope !== "agent") fail("NOT_SUPPORTED", "模型目录仅支持读取 Agent 配置");
      const providerId = snapshot.native?.provider ?? "codex";
      const providers = snapshot.native?.providers?.length ? snapshot.native.providers : [{ id: providerId, name: providerId === "codex" ? "Codex" : providerId }];
      const provider = providers.find(item => item.id === providerId) ?? { id: providerId, name: providerId };
      const catalog = { self: { aid }, baseagent, providerId, lastSelectedModel: snapshot.model, models: modelOptions };
      if (args.view === "catalog") {
        if (args.providerId !== providerId) fail("INVALID_ARGUMENT", "只能读取当前 Codex 模型来源");
        return catalog;
      }
      return { self: { aid }, baseagent, provider: { selected: provider, options: providers, catalog },
        selectedModel: snapshot.model, permissions: { canRead: true, canWrite: snapshot.nativeWritable === true } };
    }
  }
  const selected = { model: snapshot.model, effort: snapshot.effort };
  if (name === "agent") {
    const config = { owner, owners: [owner], active_baseagent: baseagent, baseagents: { [baseagent]: selected } };
    return { aid, baseagent, status: snapshot.status, connection: { status: snapshot.connected ? "connected" : "disconnected" },
      sessions: { active: snapshot.activeSessions, active_peers: snapshot.activePeers }, config, safeConfig: config };
  }
  if (name === "model" || name === "effort") return { [name]: snapshot[name], baseagent, source: snapshot.source,
    scope, self: aid, field: `baseagents.${baseagent}.${name}`, ...(baseagent === "codex" && scope === "agent" ? {} : { override: null }), writable: baseagent === "codex" && scope === "agent" && snapshot.nativeWritable === true,
    ...(scope === "relation" ? { peerKey } : {}) };
  if (name === "chatmode") {
    if (args.field !== undefined && !["private", "chatmode.private"].includes(args.field)) fail("NOT_SUPPORTED", "当前只支持私聊交互模式");
    return { mode: "interactive", source: "agent", scope, self: aid, field: "chatmode.private", override: null, writable: false,
      ...(scope === "relation" ? { peerKey } : {}) };
  }
  if (name === "role") {
    const common = { $schema_version: 1, self: aid, policyRevision: "aun-runtime-readonly-v1" };
    if (args.view === "target") {
      if (args.target?.kind !== "private" || args.target.peerAid !== owner) fail("NOT_ALLOWED", "仅提供当前 Owner 的私聊只读快照");
      return { ...common, target: args.target, relationRevision: null, explicitRole: null,
        effectiveRole: { roleId: "owner", source: "ownership", allowAccess: true },
        relationConfig: { explicit: {}, fields: Object.entries({ "chatmode.private": "interactive", [`baseagents.${baseagent}.model`]: snapshot.model, [`baseagents.${baseagent}.effort`]: snapshot.effort }).map(([field, value]) => ({
          field, hasExplicitValue: false, effectiveValue: value, effectiveContext: "private", source: "agent", readable: true, writable: false, writeReason: "由关联客户端管理" })) } };
    }
    if (args.view === "role" && args.roleId === "owner") return { ...common, roleId: "owner",
      meta: { origin: "builtin", overridden: false, kind: "management", assignable: false, editable: false, deletable: false, resettable: false },
      definition: { description: "当前协议 Owner 的运行信息只读视图", allowAccess: true, permissions: {}, commandPermissions: {} } };
    if (args.view === "capabilities") return { ...common, capabilities: Object.fromEntries([
      "roleList", "roleRead", "roleWrite", "roleCreate", "roleDelete", "roleReset", "defaultRoleRead", "defaultRoleWrite", "permissionFields", "permissionValues", "operations", "privateTargetsList", "joinedGroupsList", "assignmentInventory", "relationSnapshot", "privateRoleAssign", "groupRoleAssign", "deleteWithReplacement", "jsonStringUpdateValue",
    ].map(key => [key, key === "roleRead" || key === "relationSnapshot"])) };
  }
  return fail("NOT_SUPPORTED", "当前不支持此运行信息查询");
}

const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);

export function codexRuntimeMenuBatch(args: Record<string, any>, aid: string, owner: string, snapshot: RuntimeMenuSnapshot): unknown {
  if (args.view !== "queries" || args.schemaVersion !== 1 || ![undefined, "best-effort"].includes(args.consistency)
    || args.context !== undefined || !Array.isArray(args.items) || !args.items.length || args.items.length > 32) fail("INVALID_ARGUMENT", "无效的模型批量查询");
  const completed = new Map<string, { data?: any }>();
  const items = args.items.map(item => {
    if (!object(item) || typeof item.itemId !== "string" || !item.itemId.trim() || item.itemId.length > 200 || completed.has(item.itemId)
      || typeof item.name !== "string" || !item.name.trim() || item.name.length > 100) fail("INVALID_ARGUMENT", "无效的批量查询项");
    const header = { itemId: item.itemId, name: item.name };
    try {
      if (!["baseagent", "agent", "model", "effort", "chatmode", "role"].includes(item.name) || item.context !== undefined
        || item.args !== undefined && !object(item.args) || item.argsFrom !== undefined && !object(item.argsFrom)) fail("NOT_SUPPORTED", "当前不支持该批量查询项");
      const query = { ...item.args };
      for (const [key, ref] of Object.entries(item.argsFrom ?? {})) {
        if (!object(ref) || Object.hasOwn(query, key) || typeof ref.itemId !== "string") fail("INVALID_ARGUMENT", "无效的查询依赖");
        const source = completed.get(ref.itemId)?.data;
        const value = key === "baseagent" && ref.path === "/baseagent" ? source?.baseagent
          : key === "roleId" && ref.path === "/effectiveRole/roleId" ? source?.effectiveRole?.roleId : undefined;
        if (typeof value !== "string") fail("DEPENDENCY_FAILED", "所需的前置查询未返回结果");
        query[key] = value;
      }
      const result = { ...header, ok: true, data: runtimeMenuQuery(item.name, query, aid, owner, "codex", snapshot) };
      completed.set(item.itemId, result);
      return result;
    } catch (error) {
      completed.set(item.itemId, {});
      return { ...header, ok: false, error: { code: (error as { code?: string }).code ?? "INTERNAL_ERROR", message: "无法读取该批量查询项" } };
    }
  });
  return { $schema_version: 1, kind: "menu.query_batch", consistency: "best-effort", observedAt: Date.now(), items };
}
