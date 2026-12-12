import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import type { AccessPolicy } from "../src-ts/plugins/aun/menu";
import { receiveAunMessage } from "./aun-test-helpers";

const manager = "bridge.agentid.cn", aid = "qwen.agentid.cn", second = "doubao.agentid.cn", peer = "outside.agentid.cn";
async function fixture(options: { externalOwner?: boolean; noManagerKey?: boolean; unknownOwner?: boolean; allowFrom?: string; policy?: Partial<AccessPolicy> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-friends-plugin-")), routes = new Map<string, any>(), handlers = new Map<string, (value: unknown) => void | Promise<void>>();
  const state = { actor: "local" as string | undefined, owner: options.externalOwner ? "external-owner.agentid.cn" : manager, relationVersion: 2, chats: [] as string[], sent: [] as any[],
    disconnectResult: false, reconnectOwner: undefined as string | undefined, resultAttempts: [] as string[] };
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
        const owner = [aid, second].includes(target) ? state.owner : target === manager ? "human.agentid.cn" : "other.agentid.cn";
        return { ok: true, data: { agent_md: { aid: target, content: `---\naid: ${target}\ntype: agent\nowner: ${owner}\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${target}\n---\n`, verification: { status: "verified" } },
          ownership: { status: "consensus", sub_aid: target, owner_aid: owner, cached: false, relation_version: state.relationVersion, lock: "locked" } } };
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
  await plugin.activate({ dataDir: root, config: { created_aids: stored, identities: stored, bindings: { [manager]: "manager", [aid]: "qwen", [second]: "doubao" },
    binding_times: { [aid]: "关联一", [second]: "关联一" }, allow_from: options.allowFrom ?? "" },
    logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "完成" }), managementActor: () => state.actor as any,
    http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
  let serial = 0;
  return { root, plugin, state,
    async command(args = ["list"]) {
      const request = (async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["friends", ...args] })); })();
      Object.assign(request, { socket: { remoteAddress: "127.0.0.1" } });
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(text: string) { this.body = JSON.parse(text); } };
      await routes.get("POST /api/plugins/aun/commands")(request, response); return response;
    },
    async invite() {
      const now = Date.now(), payload = { type: "friend.invite.v1", schema_version: 1, invite_id: `invite-${++serial}`, applicant_aid: peer, target_aid: aid,
        created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: "请允许我联系这个 Agent" };
      const returned = handlers.get(aid)!({ from: peer, to: aid, encrypted: true, message_id: `message-${serial}`, payload });
      assert.ok(returned instanceof Promise, "SDK 必须等待收据持久化 Promise"); await returned;
      assert.equal(JSON.parse(await readFile(join(root, "friends.json"), "utf8")).inbox.length, serial);
      await (plugin as any).friends.flush();
    },
    async chat(from: string, text = "普通聊天") { await receiveAunMessage(plugin, handlers.get(aid)!, { from, to: aid, encrypted: true, message_id: `chat-${++serial}`, payload: { type: "text", text } }); },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); },
  };
}

test("friends 管理鉴权与固定接口接线，控制收件不进模型且只写目标白名单", async () => {
  const f = await fixture();
  try {
    f.state.actor = undefined; assert.equal((await f.command()).body.data.code, "MANAGEMENT_AUTH_REQUIRED");
    f.state.actor = "local"; await f.invite();
    let response = await f.command(); assert.equal(response.statusCode, 200, response.body.message);
    const agents = response.body.data.agents; assert.deepEqual(agents.map((item: any) => item.aid), [aid, second]); assert.equal(agents[0].canApprove, true);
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
