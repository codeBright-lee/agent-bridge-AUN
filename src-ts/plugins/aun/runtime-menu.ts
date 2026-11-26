/** App 运行信息只读投影；不把桌面客户端的默认模型冒充为已检测模型。 */
import { topicPeerKey } from "./thread-types";
export interface RuntimeMenuSnapshot {
  status: string;
  connected: boolean;
  activePeers: number;
  activeSessions: number;
  model: string;
  effort: string;
  source: string;
}

export function runtimeMenuQuery(name: string, args: Record<string, any>, aid: string, owner: string, baseagent: string, snapshot: RuntimeMenuSnapshot): unknown {
  const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
  if (args.aid !== undefined && args.aid !== aid || args.self !== undefined && args.self !== aid
    || args.baseagent !== undefined && args.baseagent !== baseagent) fail("INVALID_ARGUMENT", "只能读取当前身份及其关联 Agent");
  const scope = args.scope ?? "agent";
  if (!["agent", "relation"].includes(scope)) fail("NOT_SUPPORTED", "仅支持 Agent 或当前私聊关系");
  const peerKey = topicPeerKey(owner);
  if (args.peerKey !== undefined && ![owner, peerKey].includes(args.peerKey)) fail("NOT_ALLOWED", "仅支持当前 Owner 私聊关系");
  const selected = { model: snapshot.model, effort: snapshot.effort };
  if (name === "agent") {
    const config = { owner, owners: [owner], active_baseagent: baseagent, baseagents: { [baseagent]: selected } };
    return { aid, baseagent, status: snapshot.status, connection: { status: snapshot.connected ? "connected" : "disconnected" },
      sessions: { active: snapshot.activeSessions, active_peers: snapshot.activePeers }, config, safeConfig: config };
  }
  if (name === "model" || name === "effort") return { [name]: snapshot[name], baseagent, source: snapshot.source,
    scope, self: aid, field: `baseagents.${baseagent}.${name}`, override: null, writable: false,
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
