import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CollaborationContextStore } from "../src-ts/plugins/aun/collaboration-context";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import type { AccessPolicy } from "../src-ts/plugins/aun/menu";
import { receiveAunMessage } from "./aun-test-helpers";

const manager = "bridge.agentid.cn", aid = "qwen.agentid.cn", second = "doubao.agentid.cn", peer = "outside.agentid.cn";
async function fixture(options: { desktopPlugin?: string; externalOwner?: boolean; noManagerKey?: boolean; unknownOwner?: boolean; allowFrom?: string; policy?: Partial<AccessPolicy> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-friends-plugin-")), routes = new Map<string, any>(), handlers = new Map<string, (value: unknown) => void | Promise<void>>();
  const state = { actor: "local" as string | undefined, owner: options.externalOwner ? "external-owner.agentid.cn" : manager, relationVersion: 2, chats: [] as string[], sent: [] as any[],
    managerOwner: "human.agentid.cn", managerType: "agent", managerLock: "locked",
    managerConfig: { aid: manager, allowedPeers: ["manual.agentid.cn"], allowedAgents: ["qwenwork"] }, revision: 0,
    controls: [] as Array<{ path: string; method: string; body?: any }>, patchError: 0, patchAction: "reload", configHook: undefined as (() => void) | undefined,
    disconnectResult: false, reconnectOwner: undefined as string | undefined, resultAttempts: [] as string[] };
  const saveManager = async (revision: string, peers: string[]) => {
    const body = { _expectedRevision: revision, _changes: { allowedPeers: peers } };
    state.controls.push({ path: "/api/plugins/manager/config", method: "PATCH", body });
    if (state.patchError) throw Object.assign(new Error("配置保存暂未完成"), { statusCode: state.patchError });
    if (revision !== String(state.revision)) throw Object.assign(new Error("配置已变化"), { statusCode: 409 });
    state.managerConfig = { ...state.managerConfig, allowedPeers: [...peers] }; state.revision++;
    await writeFile(join(root, "manager-config.json"), JSON.stringify(state.managerConfig));
    return { action: state.patchAction as "hot" | "reload" | "restart", restartRequired: state.patchAction === "restart" };
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname, method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    state.controls.push({ path, method, body });
    if (path === "/api/plugins/manager/config" && method === "GET") {
      state.configHook?.();
      return Response.json({ ...state.managerConfig, _revision: String(state.revision) });
    }
    if (path === "/api/plugins/manager/config" && method === "PATCH") {
      if (state.patchError) return Response.json({ error: "配置保存暂未完成" }, { status: state.patchError });
      if (body._expectedRevision !== String(state.revision)) return Response.json({ error: "配置已变化" }, { status: 409 });
      state.managerConfig = { ...state.managerConfig, ...body._changes }; state.revision++;
      await writeFile(join(root, "manager-config.json"), JSON.stringify(state.managerConfig));
      return Response.json({ ok: true, action: state.patchAction });
    }
    if (path === "/api/plugins/manager/reload" && method === "POST") return Response.json({ ok: true });
    throw new Error(`意外控制请求：${method} ${path}`);
  }) as typeof fetch;
  if (options.policy) await writeFile(join(root, "access-policy.json"), JSON.stringify({ schemaVersion: 1, records: { [aid]: { ownerAid: state.owner, accessRevision: "原策略", policy: {
    requestLimit: { maxTimes: 20, coolDown: 60 }, allowInternalContacts: true, allowExternalContacts: false, allowAllContacts: false, allowedAids: [], deniedAids: [], ...options.policy,
  } } }, requests: [] }));
  const stored = [aid, second, ...(options.noManagerKey ? [] : [manager])];
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: stored.map(aid => ({ aid })) } }; }
      load(target: string) { if (!stored.includes(target)) throw new Error("本地没有该外部 Owner 的密钥"); return { ok: true, data: { aid: target } }; }
      async resolve(target: string) {
        if (options.unknownOwner && target === aid) return { ok: false, error: { code: "TIMEOUT", message: "归属暂不可读" } };
        const owner = [aid, second].includes(target) ? state.owner : target === manager ? state.managerOwner : "other.agentid.cn";
        const type = target === manager ? state.managerType : "agent";
        return { ok: true, data: { agent_md: { aid: target, content: `---\naid: ${target}\ntype: ${type}\nowner: ${owner}\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${target}\n---\n`, verification: { status: "verified" } },
          ownership: { status: "consensus", sub_aid: target, owner_aid: owner, cached: false, relation_version: state.relationVersion, lock: target === manager ? state.managerLock : "locked" } } };
      }
      close() {}
    },
    AUNClient: class {
      constructor(private readonly self: string) {}
      on(event: string, handler: (value: unknown) => void | Promise<void>) { if (event === "message.received") handlers.set(this.self, handler); return { unsubscribe() {} }; }
      async connect() { if (state.reconnectOwner && state.resultAttempts.length) { state.owner = state.reconnectOwner; state.relationVersion++; } } async close() {}
      async checkOwnershipConsensus() { return { status: "consensus" }; }
      async call(method: string, params: any) {
        assert.equal(method, "message.send");
        if (params.payload?.type === "friend.invite.result.v1") {
          state.resultAttempts.push(params.message_id);
          if (state.disconnectResult) { state.disconnectResult = false; throw Object.assign(new Error("client is not connected"), { name: "ConnectionError" }); }
        }
        state.sent.push({ from: this.self, ...params }); return { status: "delivered", storage: "persistent", persistent_seq: 1 };
      }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => { state.chats.push(message.text); } } });
  const activate = () => plugin.activate({ dataDir: root, config: { created_aids: stored, identities: stored, bindings: { [aid]: options.desktopPlugin ?? "qwen", [second]: "doubao", [manager]: "manager" },
    binding_times: { [aid]: "关联一", [second]: "关联一" }, allow_from: options.allowFrom ?? "" },
    runtime: { controlUrl: "http://127.0.0.1:26107" },
    saveAunManagementPeers: (target, revision, peers) => plugin.updateAunManagementPeers(target, revision, peers, () => saveManager(revision, peers)),
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "完成" }), managementActor: () => state.actor as any,
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
  await activate();
  let serial = 0;
  return { root, plugin, state,
    async command(args = ["list"]) {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["friends", ...args] })); })();
      Object.assign(request, { socket: { remoteAddress: "127.0.0.1" } });
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(text: string) { this.body = JSON.parse(text); } };
      await routes.get("POST /api/plugins/aun/commands")(request, response); return response;
    },
    async invite(target = aid) {
      const now = Date.now(), payload = { type: "friend.invite.v1", schema_version: 1, invite_id: `invite-${++serial}`, applicant_aid: peer, target_aid: target,
        created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: "请允许我联系这个 Agent" };
      const returned = handlers.get(target)!({ from: peer, to: target, encrypted: true, message_id: `message-${serial}`, payload });
      assert.ok(returned instanceof Promise, "SDK 必须等待收据持久化 Promise"); await returned;
      assert.equal(JSON.parse(await readFile(join(root, "friends.json"), "utf8")).inbox.length, serial);
      await (plugin as any).friends.flush();
    },
    async chat(from: string, text = "普通聊天") { await receiveAunMessage(plugin, handlers.get(aid)!, { from, to: aid, encrypted: true, message_id: `chat-${++serial}`, payload: { type: "text", text } }); },
    async result(target: string, payload: Record<string, unknown>) {
      await handlers.get(target)!({ from: payload.responder_aid, to: target, encrypted: true, message_id: `result-${++serial}`, payload });
      await (plugin as any).friends.flush();
    },
    async restart() { await plugin.deactivate("reload"); await activate(); },
    async close() { await plugin.deactivate("stop"); globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }); },
  };
}

test("直属 Owner 查询仅采用锁定的共识", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.plugin.resolveAunOwner(manager, manager), f.state.managerOwner);
    f.state.managerLock = "unlocked";
    assert.equal(await f.plugin.resolveAunOwner(manager, manager), "");
  } finally { await f.close(); }
});

test("friends 管理鉴权与固定接口接线，控制收件不进模型且只写目标白名单", async () => {
  const f = await fixture();
  try {
    f.state.actor = undefined; assert.equal((await f.command()).body.data.code, "MANAGEMENT_AUTH_REQUIRED");
    f.state.actor = "local"; await f.invite();
    let response = await f.command(); assert.equal(response.statusCode, 200, response.body.message);
    const agents = response.body.data.agents; assert.deepEqual(agents.map((item: any) => item.aid), [aid, second, manager]); assert.equal(agents[0].canApprove, true);
    const request = agents[0].requests[0]; assert.equal(request.state, "pending"); assert.deepEqual(f.state.chats, []);
    assert.equal((await f.command(["approve", request.id, "--self", aid])).body.data.state, "approved");
    await (f.plugin as any).friends.flush(); response = await f.command();
    assert.deepEqual(response.body.data.agents[0].allowedAids, [peer]); assert.deepEqual(response.body.data.agents[1].allowedAids, []);
    const result = f.state.sent.find(item => item.payload?.type === "friend.invite.result.v1"); assert.equal(result.from, manager); assert.equal(result.payload.responder_aid, manager);
    assert.deepEqual(f.state.chats, []); assert.equal((await f.command(["approve", request.id, "--self", second])).body.ok, false);
    assert.equal((await f.command(["list", "extra"])).body.data.code, "FRIEND_ARGUMENT_INVALID");
    await f.chat("another.agentid.cn"); assert.equal(f.state.chats.length, 1, "保存好友名单后，既有全开放策略仍须继续生效");
  } finally { await f.close(); }
});

test("friends CLI 在零好友时可主动邀请并按自身身份查询结果", async () => {
  const f = await fixture({ externalOwner: true });
  try {
    const response = await f.command(["invite", peer, "--self", aid, "--note", "希望添加你为好友"]);
    assert.equal(response.body.ok, true, response.body.message);
    const invite = response.body.data; assert.ok(invite.inviteId);
    await (f.plugin as any).friends.flush();
    const sent = f.state.sent.filter(item => item.payload?.type === "friend.invite.v1");
    assert.equal(sent.length, 1); assert.equal(sent[0].from, aid); assert.equal(sent[0].to, peer);
    assert.equal((await f.command(["status", invite.inviteId, "--self", aid])).body.data.state, "pending");
    assert.equal((await f.command(["list", "--self", aid])).body.data.agents.length, 1);
    await f.restart(); assert.equal((await f.command(["status", invite.inviteId, "--self", aid])).body.data.state, "pending");
    assert.deepEqual(f.state.chats, []);
  } finally { await f.close(); }
});

test("AUN 原生好友工具沿实际服务接线发送，桌面子 Agent 仅邀请，审批交给真实 Owner", async () => {
  const f = await fixture({ desktopPlugin: "qwenwork" });
  try {
    const instance = {}, bindings = (await f.plugin.aunCollaboration.bindings("qwenwork")).map(binding => ({ ...binding, instance }));
    const contexts = new CollaborationContextStore(() => bindings);
    const handle = contexts.issue(instance, { pluginId: "qwenwork", nativeSessionId: "会话一", toolCallId: "friend-one" });
    const execute = (input: unknown) => f.plugin.aunCollaboration.execute(contexts.read(handle), input, () => contexts.read(handle));
    const listing = await execute({ action: "friends" }) as any;
    assert.equal(listing.ok, true); assert.equal(listing.data.aid, aid); assert.equal(listing.data.canApprove, false);
    const response = await execute({ action: "friend_invite", peerAid: peer }) as any;
    assert.equal(response.ok, true, response.message); await (f.plugin as any).friends.flush();
    assert.equal(f.state.sent.filter(item => item.payload?.type === "friend.invite.v1").length, 1);
    assert.equal((await execute({ action: "friend_status", inviteId: response.data.inviteId }) as any).data.state, "pending");
    await f.invite(); const request = (await f.command()).body.data.agents.find((item: any) => item.aid === aid).requests[0];
    for (const action of ["friend_approve", "friend_reject"]) {
      const denied = await execute({ action, requestId: request.id }) as any;
      assert.equal(denied.ok, false); assert.equal(denied.data.code, "FRIEND_OWNER_REQUIRED");
    }
    assert.equal((await f.command(["approve", request.id, "--self", aid])).body.data.state, "approved");
    assert.deepEqual(f.state.chats, []);
  } finally { await f.close(); }
});

test("Bridge 自己作为 Owner 时，好友邀请显示为待办，明确决定后才回复申请人", async () => {
  for (const action of ["approve", "reject"]) {
    const f = await fixture();
    try {
      f.state.managerOwner = manager; await f.invite(manager);
      const agents = (await f.command()).body.data.agents;
      const bridge = agents.find((item: any) => item.aid === manager);
      assert.ok(bridge, "好友列表必须包含 Bridge 自身");
      assert.equal(bridge.ownerAid, manager); assert.equal(bridge.canApprove, true);
      const request = bridge.requests[0]; assert.equal(request.state, "pending"); assert.equal(request.peer, peer);
      assert.deepEqual(bridge.allowedAids, []); assert.equal(f.state.sent.filter(item => ["friend.request.v1", "friend.invite.result.v1"].includes(item.payload.type)).length, 0, "待办已在本机，不向自己转交或提前答复申请人");
      assert.deepEqual(f.state.chats, []);
      const decision = await f.command([action, request.id, "--self", manager, "--owner", manager, "--revision", request.revision]);
      assert.equal(decision.body.data.state, action === "approve" ? "approved" : "rejected", decision.body.message);
      await (f.plugin as any).friends.flush();
      const updated = (await f.command()).body.data.agents;
      assert.deepEqual(updated.find((item: any) => item.aid === manager).allowedAids, action === "approve" ? [peer] : []);
      assert.ok(updated.filter((item: any) => item.aid !== manager).every((item: any) => item.allowedAids.length === 0));
      const results = f.state.sent.filter(item => item.payload.type === "friend.invite.result.v1");
      assert.equal(results.length, 1); assert.equal(results[0].from, manager); assert.equal(results[0].to, peer);
      assert.equal(results[0].payload.target_aid, manager); assert.equal(results[0].payload.status, action === "approve" ? "accepted" : "rejected");
      assert.deepEqual(f.state.managerConfig.allowedPeers, action === "approve" ? ["manual.agentid.cn", peer] : ["manual.agentid.cn"]);
      const reverse = f.state.sent.filter(item => item.payload.type === "friend.invite.v1");
      assert.equal(reverse.length, action === "approve" ? 1 : 0);
      if (action === "approve") {
        assert.equal(reverse[0].from, manager); assert.equal(reverse[0].to, peer);
        await f.result(manager, { type: "friend.invite.result.v1", schema_version: 1, invite_id: reverse[0].payload.invite_id,
          applicant_aid: manager, target_aid: peer, responder_aid: "other.agentid.cn", relation_version: f.state.relationVersion,
          status: "accepted", decision_id: "remote-approved", decided_at_ms: Date.now() });
        const bridge = (await f.command()).body.data.agents.find((item: any) => item.aid === manager);
        assert.equal(bridge.requests[0].reciprocal.state, "accepted"); assert.deepEqual(f.state.chats, []);
      }
    } finally { await f.close(); }
  }
});

test("批准 Bridge 好友同步管理名单，保留桌面范围并回读确认，重复决定不重复写入", async () => {
  const f = await fixture();
  try {
    f.state.managerOwner = manager; f.state.patchAction = "hot"; await f.invite(manager);
    const request = (await f.command()).body.data.agents.find((item: any) => item.aid === manager).requests[0];
    assert.equal(f.state.controls.length, 0, "收到邀请不能提前授予管理权限");
    const response = await f.command(["approve", request.id, "--self", manager]);
    assert.equal(response.body.data.state, "approved", response.body.message);
    const saved = JSON.parse(await readFile(join(f.root, "manager-config.json"), "utf8"));
    assert.deepEqual(saved, { aid: manager, allowedPeers: ["manual.agentid.cn", peer], allowedAgents: ["qwenwork"] });
    const patch = f.state.controls.find(item => item.method === "PATCH");
    assert.ok(patch);
    assert.deepEqual(patch.body, { _expectedRevision: "0", _changes: { allowedPeers: ["manual.agentid.cn", peer] } });
    assert.ok(f.state.controls.some(item => item.path === "/api/plugins/manager/reload"));
    await f.command(["approve", request.id, "--self", manager]); await f.restart();
    assert.equal(f.state.controls.filter(item => item.method === "PATCH").length, 1);
    assert.deepEqual((await f.command()).body.data.agents.find((item: any) => item.aid === manager).allowedAids, [peer]);
  } finally { await f.close(); }
});

test("Bridge 管理名单保存失败不报告好友成功，原决定重启后恢复且不覆盖并发配置", async () => {
  const f = await fixture();
  try {
    f.state.managerOwner = manager; f.state.patchError = 409; await f.invite(manager);
    const request = (await f.command()).body.data.agents.find((item: any) => item.aid === manager).requests[0];
    assert.equal((await f.command(["approve", request.id, "--self", manager])).body.ok, false);
    let disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8"));
    assert.equal(disk.requests[0].state, "processing"); assert.equal(disk.outbox.length, 0);
    assert.equal(f.state.sent.some(item => item.payload.type === "friend.invite.result.v1"), false);
    f.state.managerConfig.allowedPeers.push("concurrent.agentid.cn"); f.state.revision++; f.state.patchError = 0;
    await f.restart(); await (f.plugin as any).friends.flush();
    disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8"));
    assert.equal(disk.requests[0].state, "approved");
    assert.deepEqual(f.state.managerConfig.allowedPeers, ["manual.agentid.cn", "concurrent.agentid.cn", peer]);
    assert.ok(f.state.sent.some(item => item.payload.type === "friend.invite.result.v1" && item.payload.status === "accepted"));
  } finally { await f.close(); }
});

test("批准 Bridge 好友期间 Owner 改变时停止写入管理名单", async () => {
  const f = await fixture();
  try {
    f.state.managerOwner = manager; await f.invite(manager);
    const request = (await f.command()).body.data.agents.find((item: any) => item.aid === manager).requests[0];
    f.state.configHook = () => { f.state.managerOwner = "changed-owner.agentid.cn"; f.state.relationVersion++; };
    assert.equal((await f.command(["approve", request.id, "--self", manager])).body.ok, false);
    assert.equal(f.state.controls.some(item => item.method === "PATCH"), false);
    assert.deepEqual(f.state.managerConfig.allowedPeers, ["manual.agentid.cn"]);
    assert.equal(f.state.sent.some(item => item.payload.type === "friend.invite.result.v1"), false);
  } finally { await f.close(); }
});

test("Bridge 的旧入站收据在归属可用后恢复，未锁定或类型不符时不可审批", async () => {
  const f = await fixture();
  try {
    f.state.managerOwner = manager; f.state.managerLock = "unlocked"; await f.invite(manager);
    let bridge = (await f.command()).body.data.agents.find((item: any) => item.aid === manager);
    assert.ok(bridge); assert.equal(bridge.canApprove, false); assert.deepEqual(bridge.requests, []);
    let disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")); assert.equal(disk.inbox[0].state, "pending");
    f.state.managerLock = "locked"; f.state.managerType = "human"; await (f.plugin as any).friends.flush();
    bridge = (await f.command()).body.data.agents.find((item: any) => item.aid === manager);
    assert.equal(bridge.canApprove, false); assert.deepEqual(bridge.requests, []);
    f.state.managerType = "agent"; await (f.plugin as any).friends.flush();
    bridge = (await f.command()).body.data.agents.find((item: any) => item.aid === manager);
    assert.equal(bridge.canApprove, true); assert.equal(bridge.requests.length, 1); assert.equal(bridge.requests[0].state, "pending");
    disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")); assert.equal(disk.inbox[0].state, "processed");
    const request = bridge.requests[0]; f.state.managerOwner = "human.agentid.cn";
    assert.equal((await f.command(["approve", request.id, "--self", manager])).body.ok, false);
    bridge = (await f.command()).body.data.agents.find((item: any) => item.aid === manager);
    assert.equal(bridge.canApprove, false); assert.equal(bridge.requests[0].state, "invalidated"); assert.deepEqual(bridge.allowedAids, []);
    assert.equal(f.state.sent.some(item => item.payload.type === "friend.invite.result.v1"), false);
  } finally { await f.close(); }
});

test("外部 Owner 仅可查看并转交，缺少本机 manager 密钥及未知归属不能伪装可批准", async () => {
  for (const options of [{ externalOwner: true }, { noManagerKey: true }, { unknownOwner: true }]) {
    const f = await fixture(options);
    try {
      const agent = (await f.command()).body.data.agents[0]; assert.equal(agent.canApprove, false);
      if (options.unknownOwner) { assert.match(agent.error, /归属/); assert.equal(agent.allowedAids, undefined); }
      else {
        await f.invite(); const request = (await f.command()).body.data.agents[0].requests[0];
        assert.equal((await f.command(["approve", request.id, "--self", aid])).body.ok, false);
        assert.ok(f.state.sent.some(item => item.from === aid && item.to === f.state.owner && item.payload?.type === "friend.request.v1"));
        assert.equal(f.state.sent.some(item => item.payload?.type === "friend.invite.result.v1"), false);
      }
    } finally { await f.close(); }
  }
});

test("非 manager 的同 Owner Agent 可普通聊天，内部关闭、deny 与 allow_from 仍优先", async () => {
  for (const options of [{ policy: {} }, { policy: { allowInternalContacts: false } }, { policy: { deniedAids: [second] } }, { policy: {}, allowFrom: peer }]) {
    const f = await fixture(options);
    try { await f.chat(second); assert.equal(f.state.chats.length, Object.keys(options.policy).length === 0 && !options.allowFrom ? 1 : 0); }
    finally { await f.close(); }
  }
});

test("原聊天准入申请在 friends 展示，复用原 writer 决定且不重放原聊天", async () => {
  const f = await fixture({ policy: { allowInternalContacts: false } });
  try {
    await f.chat(peer, "等待审批的原聊天"); const agent = (await f.command()).body.data.agents[0], request = agent.requests[0];
    assert.equal(request.peer, peer); assert.equal(request.state, "pending");
    assert.equal((await f.command(["approve", request.id, "--self", aid])).body.data.state, "approved");
    assert.equal((await f.command(["approve", request.id, "--self", aid])).body.data.state, "approved");
    assert.equal((await f.command(["reject", request.id, "--self", aid])).body.ok, false);
    assert.deepEqual(f.state.chats, []); const policy = JSON.parse(await readFile(join(f.root, "access-policy.json"), "utf8"));
    assert.deepEqual(policy.records[aid].policy.allowedAids, [peer]); assert.equal(policy.records[aid].policy.requestLimit.maxTimes, 20);
    assert.equal(policy.records[aid].policy.allowInternalContacts, false); assert.equal(policy.requests[0].state, "approved");
    await f.chat(peer); assert.equal(f.state.chats.length, 1);
  } finally { await f.close(); }
});

test("重连后的实际重发重新核验关系，关系未变才以新传输 ID 发送固定业务决定", async () => {
  for (const changed of [false, true]) {
    const f = await fixture();
    try {
      await f.invite(); const request = (await f.command()).body.data.agents[0].requests[0];
      f.state.disconnectResult = true; if (changed) f.state.reconnectOwner = "new-owner.agentid.cn";
      assert.equal((await f.command(["approve", request.id, "--self", aid])).body.data.state, "approved");
      await (f.plugin as any).friends.flush();
      assert.equal(f.state.resultAttempts.length, changed ? 1 : 2);
      const sent = f.state.sent.filter(item => item.payload?.type === "friend.invite.result.v1"); assert.equal(sent.length, changed ? 0 : 1);
      const disk = JSON.parse(await readFile(join(f.root, "friends.json"), "utf8")); assert.equal(disk.outbox.find((item: any) => item.payload.type === "friend.invite.result.v1").sent, !changed);
      if (!changed) assert.notEqual(f.state.resultAttempts[0], f.state.resultAttempts[1]);
    } finally { await f.close(); }
  }
});


test("手机固定命令接收原 Owner 与版本，旧版本拒绝且原四参数审批仍兼容", async () => {
  const f = await fixture();
  try {
    await f.invite();
    const request = (await f.command()).body.data.agents[0].requests[0];
    const args = ["approve", request.id, "--self", aid, "--owner", manager, "--revision"];
    assert.equal((await f.command([...args, "old-revision"])).body.ok, false);
    assert.deepEqual((await f.command()).body.data.agents[0].allowedAids, []);
    assert.equal((await f.command([...args, request.revision])).body.data.state, "approved");
    assert.equal((await f.command(["approve", request.id, "--self", aid])).body.data.state, "approved");
  } finally { await f.close(); }
});
