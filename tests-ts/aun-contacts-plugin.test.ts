import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ControlServer } from "../src-ts/control-server";
import { configRevision, PluginManager } from "../src-ts/plugin-manager";
import type { Plugin, PluginContext } from "../src-ts/plugin";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";

const self = "contacts.agentid.cn", owner = "owner.agentid.cn", peer = "friend.agentid.cn", other = "second.agentid.cn";
async function fixture(localOwner = true, initialPeers = [peer]) {
  const root = await mkdtemp(join(tmpdir(), "aun-contacts-plugin-")), routes = new Map<string, any>();
  const sent: Array<{ from: string; params: Record<string, any> }> = [], listeners = new Map<string, (raw: unknown) => void | Promise<void>>(), states = new Map<string, (raw: unknown) => void | Promise<void>>();
  let managerRevision = 0;
  let managerPeers: string[] = [];
  const identities = localOwner ? [self, owner] : [self];
  const bindings = { [self]: "workbuddy", ...(localOwner ? { [owner]: "manager" } : {}) };
  const association = JSON.stringify(["workbuddy", ""]);
  await writeFile(join(root, "access-policy.json"), JSON.stringify({ schemaVersion: 1, records: {
    [self]: { ownerAid: owner, accessRevision: "old-approved-policy", policy: { requestLimit: { maxTimes: 10, coolDown: 60 },
      allowInternalContacts: true, allowExternalContacts: false, allowAllContacts: false, allowedAids: initialPeers, deniedAids: [] } },
  }, requests: [] }));
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: identities.map(aid => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      async resolve(aid: string) {
        const parent = aid === self || aid === owner ? owner : "outside-owner.agentid.cn";
        return { ok: true, data: { agent_md: { aid, content: `---\naid: ${aid}\ntype: agent\nowner: ${parent}\nownership:\n  statement:\n    sub_aid: ${aid}\n    owner_aid: ${parent}\n---\n`, verification: { status: "verified" } },
          ownership: { status: "consensus", sub_aid: aid, owner_aid: parent, relation_version: 3, lock: "locked", cached: false } } };
      }
      close() {}
    },
    AUNClient: class {
      state = "ready";
      constructor(readonly aid: string) {}
      on(event: string, listener: (raw: unknown) => void | Promise<void>) { if (event === "message.received") listeners.set(this.aid, listener); if (event === "state_change") states.set(this.aid, listener); return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async checkOwnershipConsensus() { return { status: "consensus" }; }
      async call(_method: string, params: Record<string, any>) { sent.push({ from: this.aid, params }); return { status: "delivered", storage: "persistent", persistent_seq: sent.length }; }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { async publish() {} } });
  const internal = plugin as any;
  internal.ensureBridgeAgentMd = async () => undefined;
  internal.controlPayload = async (path: string) => {
    assert.equal(path, "/api/plugins/manager/config");
    return { aid: owner, allowedPeers: managerPeers, allowedAgents: ["workbuddy"], _revision: `manager-${managerRevision}` };
  };
  const activate = () => plugin.activate({ dataDir: root, config: { created_aids: identities, bindings }, logger: { info() {}, warn() {}, error() {} },
    managementActor: () => "local", pluginStatus: () => "ready", callPlugin: async () => ({ text: "完成" }),
    saveAunManagementPeers: async (aid: string, revision: string, peers: string[]) => plugin.updateAunManagementPeers(aid, revision, peers, async () => {
      assert.equal(revision, `manager-${managerRevision}`); managerPeers = [...peers]; managerRevision++; return { action: "reload" as const, restartRequired: false };
    }),
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
  });
  await activate();
  const run = async (args: string[]) => {
    const request = (async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["friends", ...args] })); })();
    Object.assign(request, { socket: { remoteAddress: "127.0.0.1" } });
    const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(raw: string) { this.body = JSON.parse(raw); } };
    await routes.get("POST /api/plugins/aun/commands")(request, response);
    return response.body;
  };
  const list = async () => { const result = await run(["list", "--self", self]); assert.equal(result.ok, true, result.message); return result.data.agents[0]; };
  const receive = (raw: Record<string, unknown>, aid = self) => receiveAunMessage(plugin, listeners.get(aid)!, { to: aid, encrypted: true, message_id: randomUUID(), ...raw });
  const menu = async (payload: Record<string, unknown>) => {
    const id = randomUUID(); await receive({ from: owner, payload: { ...payload, id } });
    return sent.filter(item => item.params.payload?.id === id).at(-1)?.params.payload;
  };
  const change = async (action: string, target = peer) => {
    const state = await list();
    return run([action, target, "--self", self, "--owner", state.ownerAid, "--relation-version", String(state.relationVersion), "--association", state.association, "--revision", state.accessRevision]);
  };
  return { plugin, internal, root, sent, run, list, receive, menu, change, association,
    managerPeers: () => [...managerPeers],
    async emitState(aid: string, state: string) { internal.clients.get(aid).client.state = state; await states.get(aid)!({ state }); },
    seedLegacyManagerPeer() { managerPeers = [peer]; managerRevision++; },
    manualManagerPeers: (peers: string[]) => plugin.updateAunManagementPeers(owner, `manager-${managerRevision}`, peers, async () => {
      managerPeers = [...peers]; managerRevision++; return { action: "reload" as const, restartRequired: false };
    }),
    async flush() { await internal.friends.flush(); await internal.contactOwnerPolicies.flush(); await internal.friends.flush(); },
    async restart() { await plugin.deactivate("reload"); await activate(); },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("真实插件命令显示升级前好友，删除与黑名单回执可回读，静默拒绝沿用固定消息标识", async () => {
  const f = await fixture();
  try {
    let state = await f.list();
    assert.equal(state.contacts.find((row: any) => row.aid === peer)?.state, "friend");
    assert.equal(state.canApprove, true);
    const removed = await f.change("remove");
    assert.equal(removed.ok, true, removed.message); assert.equal(removed.data.state, "removed"); assert.equal(removed.data.managementState, "not_applicable");
    assert.equal((await f.list()).contactOperations.find((row: any) => row.operationId === removed.data.operationId)?.phase, "completed");
    const blocked = await f.change("block"); assert.equal(blocked.ok, true, blocked.message); assert.equal(blocked.data.state, "blocked");
    const now = Date.now(), inviteId = "blocked-plugin-invite";
    await f.receive({ from: peer, payload: { type: "friend.invite.v1", schema_version: 1, invite_id: inviteId, applicant_aid: peer, target_aid: self,
      created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: "请求重新建立联系人" } });
    await f.flush();
    state = await f.list(); assert.equal(state.requests.filter((row: any) => row.state === "pending").length, 0);
    const results = f.sent.filter(item => item.params.payload?.type === "friend.invite.result.v1" && item.params.payload.invite_id === inviteId);
    assert.equal(results.length, 1); assert.equal(results[0].from, owner); assert.equal(results[0].params.payload.status, "rejected");
    assert.match(results[0].params.message_id, /^friend-auto-/);
    assert.equal(f.sent.some(item => item.params.payload?.type === "friend.request.v1" && item.params.payload.invite?.invite_id === inviteId), false);
    const unblocked = await f.change("unblock"); assert.equal(unblocked.ok, true, unblocked.message); assert.equal(unblocked.data.state, "unblocked");
    await f.restart(); state = await f.list(); assert.equal(state.contacts.find((row: any) => row.aid === peer)?.state, "removed");
  } finally { await f.close(); }
});

test("真实菜单旧名单减项进入同一联系人操作并登记Owner授权，不只删除数组元素", async () => {
  const f = await fixture(true, [peer, other]);
  try {
    const token = (await f.menu({ type: "menu.token.request" })).data.menu_token;
    const state = await f.list();
    const response = await f.menu({ type: "menu.update", name: "connect", menu_token: token, value: JSON.stringify([other]), args: { self, resource: "allowedAids", expectedAccessRevision: state.accessRevision } });
    assert.equal(response.error, undefined, JSON.stringify(response));
    const refreshed = await f.list(); assert.ok(refreshed.removedAids.includes(peer)); assert.ok(refreshed.allowedAids.includes(other));
    assert.equal(refreshed.contactOperations.find((row: any) => row.peerAid === peer)?.action, "remove");
    const ledger = JSON.parse(await readFile(join(f.root, "friend-contact-policies.json"), "utf8"));
    assert.equal(ledger.policies.find((row: any) => row.peerAid === peer)?.authority, "owner");
  } finally { await f.close(); }
});

test("远端Owner的本机命令保持同步门槛，认证能力与菜单原意图可落盘并查询原操作", async () => {
  const f = await fixture(false);
  try {
    const refused = await f.change("block"); assert.equal(refused.ok, false); assert.equal(refused.data.code, "CONTACT_OWNER_SYNC_REQUIRED");
    await f.internal.flushContacts();
    const challenge = f.sent.filter(item => item.params.payload?.type === "friend.contacts.capabilities.query.v1").at(-1)!.params.payload;
    await f.receive({ from: owner, payload: { ...challenge, type: "friend.contacts.capabilities.result.v1", policy_sync_version: 1, auto_reject_version: 1, scope: { target_agent_aid: self, owner_aid: owner } } });
    const token = (await f.menu({ type: "menu.token.request" })).data.menu_token, state = await f.list();
    const operationId = "remote-owner-block-operation";
    const response = await f.menu({ type: "menu.action", name: "connect", menu_token: token, args: { self, action: "contact_block", operation_id: operationId, policy_revision: 1,
      target_agent_aid: self, applicant_aid: peer, owner_aid: owner, relation_version: state.relationVersion, association: state.association,
      expectedAccessRevision: state.accessRevision, expectedContactGeneration: 0, restriction_source: "manual", restrictions: [{ restriction_source: "manual" }] } });
    assert.equal(response.error, undefined, JSON.stringify(response)); assert.equal(response.data.blocked, true); assert.equal(response.data.operationId, operationId);
    const queried = await f.menu({ type: "menu.query", name: "connect", menu_token: token, args: { self, view: "contact", peerAid: peer, operation_id: operationId } });
    assert.equal(queried.data.operationId, operationId); assert.equal(queried.data.policyRevision, 1);
    assert.equal((await f.list()).canApprove, false);
  } finally { await f.close(); }
});

test("联系人CLI严格使用比较快照，额外参数与非十进制版本不产生关系变更", async () => {
  const f = await fixture();
  try {
    const state = await f.list(), args = ["remove", peer, "--self", self, "--owner", owner, "--relation-version", "3", "--association", state.association, "--revision", state.accessRevision];
    assert.equal((await f.run([...args, "extra"])).ok, false);
    const invalidVersion = [...args]; invalidVersion[7] = "3.0"; assert.equal((await f.run(invalidVersion)).ok, false);
    assert.equal((await f.list()).contacts.find((row: any) => row.aid === peer)?.state, "friend");
  } finally { await f.close(); }
});


test("Bridge真实好友批准和删除共用授权来源锁，纯好友管理权限可撤回且旧入口不能再派发", async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    await f.receive({ from: peer, payload: { type: "friend.invite.v1", schema_version: 1, invite_id: "bridge-pure-friend", applicant_aid: peer, target_aid: owner,
      created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: "请求添加桥接联系人" } }, owner);
    await f.flush();
    let manager = (await f.run(["list", "--self", owner])).data.agents[0];
    const request = manager.requests.find((row: any) => row.peer === peer && row.state === "pending"); assert.ok(request);
    const approved = await f.run(["approve", request.id, "--self", owner]); assert.equal(approved.ok, true, approved.message);
    assert.deepEqual(f.managerPeers(), [peer]); assert.equal(await f.internal.bridgeDispatchAllowed(owner, peer), true);
    manager = (await f.run(["list", "--self", owner])).data.agents[0];
    const removed = await f.run(["remove", peer, "--self", owner, "--owner", manager.ownerAid, "--relation-version", String(manager.relationVersion), "--association", manager.association, "--revision", manager.accessRevision]);
    assert.equal(removed.ok, true, removed.message); assert.equal(removed.data.managementState, "revoked"); assert.deepEqual(f.managerPeers(), []);
    assert.equal(await f.internal.bridgeDispatchAllowed(owner, peer), false);
    const ledger = JSON.parse(await readFile(join(f.root, "friend-management-grants.json"), "utf8"));
    assert.equal(ledger.records.find((row: any) => row.peer === peer).grants[0].source, "friend");
  } finally { await f.close(); }
});

test("真实管理名单手工来源在删除好友时保留，旧无来源管理名单不能假报撤权完成", async () => {
  const f = await fixture();
  try {
    await f.manualManagerPeers([peer]);
    const manager = (await f.run(["list", "--self", owner])).data.agents[0];
    const blocked = await f.run(["block", peer, "--self", owner, "--owner", owner, "--relation-version", String(manager.relationVersion), "--association", manager.association, "--revision", manager.accessRevision]);
    assert.equal(blocked.ok, true, blocked.message); assert.equal(blocked.data.managementState, "retained"); assert.deepEqual(f.managerPeers(), [peer]);
    await f.manualManagerPeers([]); assert.deepEqual(f.managerPeers(), []);
  } finally { await f.close(); }
  const legacy = await fixture();
  try {
    legacy.seedLegacyManagerPeer();
    const manager = (await legacy.run(["list", "--self", owner])).data.agents[0];
    const blocked = await legacy.run(["block", peer, "--self", owner, "--owner", owner, "--relation-version", String(manager.relationVersion), "--association", manager.association, "--revision", manager.accessRevision]);
    assert.equal(blocked.ok, true, blocked.message); assert.equal(blocked.data.phase, "revoking"); assert.equal(blocked.data.state, "processing");
    assert.deepEqual(legacy.managerPeers(), [peer]); assert.equal(await legacy.internal.bridgeDispatchAllowed(owner, peer), false);
  } finally { await legacy.close(); }
});

test("认证Owner菜单逐来源解除仍保留名录屏蔽，代次与静默申请范围一致", async () => {
  const f = await fixture(false);
  try {
    await f.internal.flushContacts();
    const challenge = f.sent.filter(item => item.params.payload?.type === "friend.contacts.capabilities.query.v1").at(-1)!.params.payload;
    await f.receive({ from: owner, payload: { ...challenge, type: "friend.contacts.capabilities.result.v1", policy_sync_version: 1, auto_reject_version: 1, scope: { target_agent_aid: self, owner_aid: owner } } });
    const token = (await f.menu({ type: "menu.token.request" })).data.menu_token;
    const apply = async (action: string, source: string, restrictions: Array<Record<string, unknown>>, revision: number) => {
      const state = await f.list();
      const response = await f.menu({ type: "menu.action", name: "connect", menu_token: token, args: { self, action, operation_id: `owner-sources-${revision}`, policy_revision: revision,
        target_agent_aid: self, applicant_aid: peer, owner_aid: owner, relation_version: state.relationVersion, association: state.association,
        expectedAccessRevision: state.accessRevision, expectedContactGeneration: state.contactGeneration[peer] ?? 0, restriction_source: source,
        ...(source === "owner_directory" ? { source_revision: "directory-1" } : {}), restrictions } });
      assert.equal(response.error, undefined, JSON.stringify(response)); return response.data;
    };
    const directory = { restriction_source: "owner_directory", source_revision: "directory-1" };
    await apply("contact_block", "owner_directory", [directory], 1);
    await apply("contact_block", "manual", [{ restriction_source: "manual" }, directory], 2);
    const result = await apply("contact_unblock", "manual", [directory], 3);
    assert.equal(result.blocked, true); assert.equal(result.contactGeneration, 2);
    const state = await f.list(), contact = state.contacts.find((row: any) => row.aid === peer);
    assert.equal(state.deniedAids.includes(peer), false); assert.equal(contact.state, "blocked"); assert.equal(contact.canUnblock, false);
    const now = Date.now();
    await f.receive({ from: peer, payload: { type: "friend.invite.v1", schema_version: 1, invite_id: "upper-source-invite", applicant_aid: peer, target_aid: self,
      created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: "验证上级来源仍然生效" } });
    await f.flush();
    const automatic = f.sent.find(item => item.params.payload?.type === "friend.auto_reject.request.v1" && item.params.payload.invite?.invite_id === "upper-source-invite");
    assert.equal(automatic?.params.payload.contact_generation, 2); assert.equal(automatic?.params.payload.policy_revision, 3);
    const original = automatic!.params.payload, decision = { type: "friend.invite.result.v1", schema_version: 1, invite_id: original.invite.invite_id,
      applicant_aid: peer, target_aid: self, responder_aid: owner, relation_version: 3, status: "rejected", decision_id: "external-owner-original-decision", decided_at_ms: Date.now() };
    await f.receive({ from: owner, payload: { type: "friend.auto_reject.ack.v1", schema_version: 1, event_id: original.event_id,
      target_agent_aid: self, applicant_aid: peer, owner_aid: owner, relation_version: 3, association: state.association,
      policy_revision: 3, contact_generation: 2, invite_id: original.invite.invite_id, decision_id: decision.decision_id, result: decision, state: "sent" } });
    await f.flush();
    const ack = f.internal.contactOwnerPolicies.remoteAutoRejectStatus(await f.internal.friendBinding(self), original.event_id);
    assert.equal(ack?.state, "sent"); assert.equal(ack?.result?.decision_id, decision.decision_id);
    assert.equal(f.sent.some(item => item.from === self && item.params.payload?.type === "friend.invite.result.v1" && item.params.payload.invite_id === original.invite.invite_id), false);
    assert.equal((await f.list()).requests.some((row: any) => row.state === "pending"), false);
  } finally { await f.close(); }
});


test("真实HTTP管理配置进入AUN来源账本，好友内部直接writer同链重入且不误记手工来源", { timeout: 15_000 }, async () => {
  const f = await fixture(), root = await mkdtemp(join(tmpdir(), "aun-contacts-http-"));
  const core = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  let server: ControlServer | undefined;
  try {
    for (const [id, type] of [["manager", "agent"], ["aun", "channel"]]) {
      const directory = join(root, "plugins", id); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: type === "channel" ? ["channel"] : [], ...(id === "manager" ? { configSchema: "config.schema.json" } : {}) }));
      await writeFile(join(directory, "index.js"), "module.exports={activate:async function(context){this.context=context;this.config=context.config},reloadConfig:async function(config){this.config=config},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'完成'})};");
      if (id === "manager") {
        const schema = JSON.parse(await readFile(resolve("plugins/manager/config.schema.json"), "utf8"));
        await writeFile(join(directory, "config.schema.json"), JSON.stringify({ ...schema, "x-agent-bridge": { reload: "hot" } }));
      }
    }
    await core.discover();
    await core.saveConfig("manager", { aid: owner, allowedPeers: [], allowedAgents: ["workbuddy"] });
    await core.saveConfig("aun", { bindings: { [owner]: "manager" } });
    await core.start("aun"); await core.start("manager");
    const host = core.get("aun")!.instance as Plugin & { context: PluginContext };
    Object.assign(host, { updateAunManagementPeers: f.plugin.updateAunManagementPeers });
    f.internal.context.saveAunManagementPeers = host.context.saveAunManagementPeers;
    f.internal.controlPayload = async (path: string, method = "GET") => {
      if (path === "/api/plugins/manager/config" && method === "GET") { const config = await core.config("manager"); return { ...config, _revision: configRevision(config) }; }
      if (path === "/api/plugins/manager/reload" && method === "POST") { await core.reload("manager"); return { ok: true }; }
      throw new Error(`意外后台调用：${method} ${path}`);
    };
    server = new ControlServer({ manager: core, host: "127.0.0.1", port: 0 });
    const address = await server.start(), config = await core.config("manager");
    const response = await fetch(`http://${address.host}:${address.port}/api/plugins/manager/config`, { method: "PATCH", body: JSON.stringify({ _expectedRevision: configRevision(config), _changes: { allowedPeers: [peer] } }) });
    const saved = await response.json() as { ok?: boolean; error?: string };
    assert.equal(response.status, 200, JSON.stringify(saved)); assert.equal(saved.ok, true);
    const now = Date.now();
    await f.receive({ from: other, payload: { type: "friend.invite.v1", schema_version: 1, invite_id: "http-internal-friend", applicant_aid: other, target_aid: owner,
      created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: "验证后台直接writer" } }, owner);
    await f.flush();
    const manager = (await f.run(["list", "--self", owner])).data.agents[0], request = manager.requests.find((row: any) => row.peer === other);
    const approved = await f.run(["approve", request.id, "--self", owner]); assert.equal(approved.ok, true, approved.message);
    assert.deepEqual((await core.config("manager")).allowedPeers, [peer, other]);
    const ledger = JSON.parse(await readFile(join(f.root, "friend-management-grants.json"), "utf8"));
    assert.ok(ledger.records.find((row: any) => row.peer === peer).grants.some((grant: any) => grant.source === "manual"));
    assert.deepEqual(ledger.records.find((row: any) => row.peer === other).grants.map((grant: any) => grant.source), ["friend"]);
  } finally {
    await f.close(); await server?.stop();
    for (const id of ["aun", "manager"]) await core.stop(id).catch(() => {});
    await core.logs.flush(); await rm(root, { recursive: true, force: true });
  }
});


test("桌面联系人身份范围只含桥接与共享桌面清单，未连接身份保留且普通CLI名单兼容", async () => {
  const f = await fixture();
  try {
    const offline = "offline-desktop.agentid.cn", service = "service.agentid.cn";
    f.internal.bindings[offline] = "hermes"; f.internal.bindings[service] = "personal-assistant";
    const full = await f.run(["list"]); assert.equal(full.ok, true, full.message);
    assert.ok(full.data.agents.some((agent: any) => agent.aid === service));
    const desktop = await f.run(["list", "--desktop"]); assert.equal(desktop.ok, true, desktop.message);
    assert.deepEqual(desktop.data.agents.map((agent: any) => agent.aid), [self, owner, offline]);
    const unavailable = desktop.data.agents.find((agent: any) => agent.aid === offline);
    assert.equal(unavailable.pluginId, "hermes"); assert.equal(unavailable.canApprove, false); assert.match(unavailable.error, /连接/);
  } finally { await f.close(); }
});

test("Owner连接断开使子目标已确认的能力同时失效，旧挑战结果不能恢复授权", async () => {
  const f = await fixture();
  try {
    await f.internal.flushContacts();
    const challenge = f.sent.filter(item => item.params.payload?.type === "friend.contacts.capabilities.query.v1" && item.params.payload.target_agent_aid === self).at(-1)!.params.payload;
    const payload = { ...challenge, type: "friend.contacts.capabilities.result.v1", policy_sync_version: 1, auto_reject_version: 1, scope: { target_agent_aid: self, owner_aid: owner } };
    await f.receive({ from: owner, payload });
    const binding = await f.internal.friendBinding(self);
    assert.equal(f.internal.contactOwnerPolicies.supported(binding), true);
    await f.emitState(owner, "closed");
    assert.equal(f.internal.contactOwnerPolicies.supported(binding), false);
    await f.receive({ from: owner, payload });
    assert.equal(f.internal.contactOwnerPolicies.supported(binding), false);
  } finally { await f.close(); }
});


test("远端Owner原意图确定未应用后，真实查询只透传匹配原凭证的失效终态并允许新版重试", async () => {
  const f = await fixture(false, [peer, other]);
  try {
    await f.internal.flushContacts();
    const challenge = f.sent.filter(item => item.params.payload?.type === "friend.contacts.capabilities.query.v1").at(-1)!.params.payload;
    await f.receive({ from: owner, payload: { ...challenge, type: "friend.contacts.capabilities.result.v1", policy_sync_version: 1, auto_reject_version: 1, scope: { target_agent_aid: self, owner_aid: owner } } });
    const token = (await f.menu({ type: "menu.token.request" })).data.menu_token, state = await f.list();
    const operationId = "remote-unapplied-conflict", menu = f.internal.menu, change = menu.changeContact.bind(menu);
    let conflict = true;
    menu.changeContact = async (...args: any[]) => {
      if (conflict && args[1] === peer) {
        conflict = false;
        await change(self, other, owner, state.association, "remove", state.accessRevision, async () => {});
      }
      return change(...args);
    };
    const apply = (revision: number, id: string, snapshot: any) => f.menu({ type: "menu.action", name: "connect", menu_token: token, args: { self, action: "contact_block", operation_id: id, policy_revision: revision,
      target_agent_aid: self, applicant_aid: peer, owner_aid: owner, relation_version: snapshot.relationVersion, association: snapshot.association,
      expectedAccessRevision: snapshot.accessRevision, expectedContactGeneration: snapshot.contactGeneration[peer] ?? 0, restriction_source: "manual", restrictions: [{ restriction_source: "manual" }] } });
    const rejected = await apply(1, operationId, state); assert.equal(rejected.error.code, "CONFLICT");
    const operation = (await f.list()).contactOperations.find((row: any) => row.operationId === operationId);
    assert.equal(operation.phase, "invalidated"); assert.equal(operation.state, "unconfirmed"); assert.equal(operation.retryable, true); assert.equal(operation.result, undefined);
    const query = (id: string) => f.menu({ type: "menu.query", name: "connect", menu_token: token, args: { self, view: "contact", peerAid: peer, operation_id: id } });
    const terminal = await query(operationId);
    assert.equal(terminal.error, undefined, JSON.stringify(terminal)); assert.equal(terminal.data.operationId, operationId); assert.equal(terminal.data.policyRevision, 1); assert.equal(terminal.data.invalidated, true);
    assert.equal(terminal.data.blocked, false); assert.equal(terminal.data.contactGeneration, 0);
    const unmatched = await query("another-operation"); assert.equal(unmatched.data.invalidated, undefined); assert.equal(unmatched.data.operationId, undefined);
    await assert.rejects(f.internal.contactOwnerPolicies.recover());
    assert.equal(f.internal.contactOwnerPolicies.currentPolicy(await f.internal.friendBinding(self), peer).phase, "invalidated");
    const completed = await apply(2, "remote-retry-after-conflict", await f.list());
    assert.equal(completed.error, undefined, JSON.stringify(completed)); assert.equal(completed.data.blocked, true); assert.equal(completed.data.policyRevision, 2); assert.equal(completed.data.invalidated, undefined);
  } finally { await f.close(); }
});
