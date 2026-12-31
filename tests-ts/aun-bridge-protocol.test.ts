import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { isStartupContactQuery, mockAunOwnership, receiveAunMessage } from "./aun-test-helpers";

const bridge = "bridge.agentid.cn", owner = "owner.agentid.cn", peer = "steward.agentid.cn", manual = "manual.agentid.cn";

async function fixture(run: (f: any) => Promise<void>, options: { restricted?: boolean; corrupt?: boolean; allowFrom?: string } = {}) {
  const root = await mkdtemp(join(process.env.TMPDIR!, "aun-bridge-protocol-"));
  const routes = new Map<string, any>(), handlers = new Map<string, any>();
  const state = { actor: "local" as string | undefined, session: "管理会话" as string | undefined, owner, peerOwner: "other-owner.agentid.cn", revision: 0,
    manager: { aid: bridge, allowedPeers: [manual], allowedAgents: ["workbuddy"] } as Record<string, any>,
    sent: [] as any[], chats: [] as string[], controls: [] as any[], status: "ready", resolveHook: undefined as (() => void) | undefined,
    patchHook: undefined as (() => void) | undefined, savedHook: undefined as (() => void) | undefined, publishHook: undefined as (() => Promise<void>) | undefined, patchError: false, patchAction: "reload" as "hot" | "reload" | "restart", restartRequired: false, failSend: false };
  if (options.corrupt) await writeFile(join(root, "bridge-bindings.json"), "无法解析的账本");
  if (options.restricted) await writeFile(join(root, "access-policy.json"), JSON.stringify({ schemaVersion: 1, records: {
    [bridge]: { ownerAid: owner, accessRevision: "initial", policy: { requestLimit: { maxTimes: 12, coolDown: 60 }, allowInternalContacts: false,
      allowExternalContacts: false, allowAllContacts: false, allowedAids: [manual], deniedAids: [] } },
  }, requests: [] }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname, method = init?.method ?? "GET";
    state.controls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/api/plugins/manager/config" && method === "GET") return Response.json({ ...state.manager, _revision: String(state.revision) });
    if (path === "/api/plugins/manager/stop") { state.status = "disabled"; return Response.json({ ok: true }); }
    if (path === "/api/plugins/manager/reload") return Response.json({ ok: true });
    throw new Error(`意外控制请求：${method} ${path}`);
  }) as typeof fetch;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: bridge }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      async resolve(aid: string) {
        state.resolveHook?.();
        const currentOwner = aid === bridge || aid === manual ? state.owner : state.peerOwner;
        return mockAunOwnership(aid, currentOwner);
      }
      close() {}
    },
    AUNClient: class {
      constructor(private aid: string) {}
      on(_event: string, handler: any) { handlers.set(this.aid, handler); return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async checkOwnershipConsensus() { return { status: "consensus" }; }
      async call(method: string, params: any) {
        assert.equal(method, "message.send");
        if (isStartupContactQuery(params)) return { status: "delivered" };
        if (state.failSend) throw new Error("消息未确认");
        state.sent.push(params); return { status: "delivered" };
      }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => { state.chats.push(message.text); await state.publishHook?.(); } } });
  const saveManager = async (revision: string, peers: string[]) => {
    state.controls.push({ path: "/api/plugins/manager/config", method: "PATCH", body: { _expectedRevision: revision, _changes: { allowedPeers: peers } } });
    state.patchHook?.();
    if (state.patchError) throw Object.assign(new Error("重载未完成"), { statusCode: 502 });
    if (revision !== String(state.revision)) throw Object.assign(new Error("配置已变化"), { statusCode: 409 });
    state.manager = { ...state.manager, allowedPeers: [...peers] };
    state.revision++;
    state.savedHook?.();
    return { action: state.patchAction, restartRequired: state.restartRequired };
  };
  const saveManualPeers = (peers: string[]) => {
    const revision = String(state.revision);
    return plugin.updateAunManagementPeers(bridge, revision, peers, () => saveManager(revision, peers));
  };
  try {
    await plugin.activate({ dataDir: root, config: { aun_path: join(root, "identities"), created_aids: [bridge], bindings: { [bridge]: "manager" }, binding_times: { [bridge]: "关联一" }, allow_from: options.allowFrom ?? "" },
      logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => state.status as any,
      managementActor: () => state.actor as any, managementSession: () => state.session ? { id: state.session } as any : undefined,
      runtime: { controlUrl: "http://127.0.0.1:8899/" } as any,
      saveAunManagementPeers: (aid, revision, peers) => plugin.updateAunManagementPeers(aid, revision, peers, async () => {
        assert.equal(aid, bridge);
        return saveManager(revision, peers);
      }),
      http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
    let serial = 0;
    const command = async (args: string[]) => {
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
      await routes.get("POST /api/plugins/aun/commands")((async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["pair", ...args] })); })(), response);
      return response;
    };
    const receive = async (text: string, extra: Record<string, unknown> = {}) => receiveAunMessage(plugin, handlers.get(bridge), {
      from: peer, to: bridge, encrypted: true, message_id: `绑定-${++serial}`, payload: { type: "text", text, thread_id: "旧话题" }, ...extra,
    });
    const create = async () => {
      const result = await command(["create", "--self", bridge, "--caller", peer, "--json"]);
      assert.equal(result.statusCode, 200, result.body.message);
      return result.body.data;
    };
    const request = async () => {
      const created = await create();
      // 保留无预授权标记的历史邀请，继续覆盖原手工批准事务。
      const file = join(root, "bridge-bindings.json"), saved = JSON.parse(await readFile(file, "utf8"));
      const legacy = saved.records.find((record: any) => record.invitationId === created.invitation.invitationId);
      delete legacy.preauthorized;
      legacy.expiresAt = legacy.createdAt + 600_000;
      await writeFile(file, JSON.stringify(saved));
      await receive(`${created.command}`);
      return { ...created, ack: JSON.parse(state.sent.at(-1).payload.text) };
    };
    await run({ root, state, plugin, command, receive, create, request, saveManualPeers });
  } finally { globalThis.fetch = originalFetch; await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
}

test("绑定命令均要求管理来源，创建批准拒绝解绑需已认证管理会话", () => fixture(async ({ state, command }) => {
  state.actor = undefined;
  for (const args of [["list"], ["create", "--self", bridge], ["skill", "普通编号"]]) assert.equal((await command(args)).statusCode, 403);
  state.actor = "local"; state.session = undefined;
  for (const verb of ["create", "approve", "reject", "revoke", "unbind"]) assert.equal((await command([verb, "普通编号"])).statusCode, 403);
}));

test("预授权 bind 与本机取消共用写队列，生命周期变化不能保存准入", async () => {
  await fixture(async ({ create, receive, command, state, plugin }) => {
    const created = await create();
    let release!: () => void;
    (plugin as any).bridgeBindingWrites = new Promise<void>(resolve => { release = resolve; });
    const runContact = (plugin as any).runContact.bind(plugin);
    let entered!: () => void;
    const queued = new Promise<void>(resolve => { entered = resolve; });
    (plugin as any).runContact = (...args: any[]) => {
      const operation = runContact(...args);
      entered();
      return operation;
    };
    const cancelled = command(["reject", created.invitation.invitationId]);
    await queued;
    const bind = receive(created.command);
    release(); await Promise.all([cancelled, bind]);
    assert.equal((await command(["list"])).body.data.records[0].state, "rejected");
    assert.equal(state.sent.some((item: any) => JSON.parse(item.payload.text).bindingState === "bound"), false);
    assert.deepEqual(state.manager.allowedPeers, [manual]);
    assert.equal(state.controls.some((call: any) => call.method === "PATCH"), false);
  });
  await fixture(async ({ create, receive, command, state, plugin, root }) => {
    const created = await create(), menu = (plugin as any).menu, grant = menu.grantBindingAccess.bind(menu);
    menu.grantBindingAccess = (...args: any[]) => {
      const guard = args[4]; args[4] = () => { (plugin as any).acceptingMessages = false; guard(); }; return grant(...args);
    };
    await receive(created.command);
    (plugin as any).acceptingMessages = true;
    const failed = (await command(["list"])).body.data.records[0];
    assert.equal(failed.state, "failed");
    assert.equal(failed.addedPeer, false); assert.equal(failed.addedContact, false);
    const policy = JSON.parse(await readFile(join(root, "access-policy.json"), "utf8"));
    assert.deepEqual(policy.records[bridge].policy.allowedAids, [manual]);
    assert.deepEqual(state.manager.allowedPeers, [manual]);
  }, { restricted: true });
});

test("create 必填合法 Bridge 和管家 AID，拒绝重复、缺失和旧别名参数", () => fixture(async ({ command, state }) => {
  for (const args of [
    ["create"], ["create", "--self", bridge], ["create", "--caller", peer],
    ["create", "--self", bridge, "--caller"], ["create", "--self", bridge, "--caller", ""],
    ["create", "--self", bridge, "--caller", "不是身份"], ["create", "--self", bridge, "--caller", "Upper.agentid.cn"],
    ["create", "--self", bridge, "--caller", peer, "--caller", peer],
    ["create", "--self", "不是身份", "--caller", peer],
    ["create", "--self", bridge, "--caller", peer, "--unknown", "普通参数"],
    ["create", "--self", bridge, "--self", bridge, "--caller", peer],
    ["create", "--self", bridge, "--alias", "工作桥"],
    ["create", "--self", bridge, "--caller", peer, "--alias", "工作桥"],
    ["list", "--caller", peer], ["list", "--self", bridge, "--self", bridge],
  ]) assert.equal((await command(args)).statusCode, 400, JSON.stringify(args));
  assert.deepEqual((await command(["list"])).body.data.records, []);
  assert.equal(state.controls.filter((call: any) => call.method !== "GET").length, 0);
  const help = (await command(["help"])).body.message;
  assert.ok(help.includes("--caller <上级管家AID>"));
  assert.equal(help.includes("--alias"), false);
}));

test("CLI 创建材料预授权指定管家，认证的其他普通申请保持邀请可用", () => fixture(async ({ create, receive, state, command }) => {
  const created = await create();
  assert.equal(created.invitation.expectedCallerAid, peer);
  assert.equal(created.record.expectedCallerAid, peer);
  assert.equal(created.record.callerAid, undefined);
  assert.equal(created.record.preauthorized, true);
  assert.equal(created.record.bridgeAlias, bridge);
  assert.ok(created.command.endsWith(` ${peer}`));
  assert.ok(created.temporarySkill.includes(`预期上级管家 AID：${peer}`));
  assert.deepEqual(state.manager.allowedPeers, [manual]);
  await receive(`/bridge bind ${created.invitation.invitationId} ${created.invitation.token} ${manual}`, { from: manual });
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).code, "BINDING_DENIED");
  const record = (await command(["list"])).body.data.records[0];
  assert.equal(record.bindingState, "created");
  assert.equal(record.callerAid, undefined);
  assert.deepEqual(state.manager.allowedPeers, [manual]);
  await receive(created.command);
  const ack = JSON.parse(state.sent.at(-1).payload.text);
  assert.equal(ack.bindingState, "bound");
  assert.equal(ack.callerAid, peer);
  assert.equal(ack.expectedCallerAid, peer);
  assert.deepEqual(state.manager.allowedPeers, [manual, peer]);
  assert.equal(ack.callerSetupStatus, "not_reported");
  assert.deepEqual(Object.keys(ack.skill.files).sort(), ["SKILL.md", "references/catalog.json", "references/connection.json"]);
  for (const phrase of ["无需人工允许", "confirm", "定时轮询", "原生持久技能", "本地登记未完成"]) assert.ok(ack.nextAction.includes(phrase), phrase);
  for (const phrase of ["原生持久技能接口", "仅当前 Agent", "读回", "不重新绑定"]) assert.ok(ack.nextAction.includes(phrase), phrase);
    assert.doesNotMatch(ack.nextAction, /EvolCore|\bec skill\b|personal\/skills|daemonowner/);
  assert.doesNotMatch(ack.nextAction, /改用 shell 安装/);
  assert.deepEqual(state.chats, []);
}));

test("预授权 bind 幂等，解绑后同 AID 可重新绑定且旧邀请不可复活", () => fixture(async ({ create, receive, state, command }) => {
  const first = await create();
  await receive(first.command);
  const bound = JSON.parse(state.sent.at(-1).payload.text);
  assert.equal(bound.status, "bound");
  await receive(first.command);
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).bindingId, bound.bindingId);
  assert.equal(state.controls.filter((call: any) => call.method === "PATCH").length, 1);
  const unbound = await command(["unbind", bound.bindingId, "--json"]);
  assert.equal(unbound.statusCode, 200, unbound.body.message);
  assert.equal(unbound.body.data.status ?? unbound.body.data.state, "revoked");
  const cleanupInstruction = unbound.body.data.cleanupInstruction;
  for (const value of [bridge, peer, bound.bindingId, bound.skill.name, "references/connection.json", "删除或卸载", "免绑定的新发现流程"]) assert.ok(cleanupInstruction.includes(value), value);
  assert.ok(unbound.body.message.includes(cleanupInstruction));
  assert.deepEqual(state.manager.allowedPeers, [manual]);
  const second = await create();
  await receive(second.command);
  const rebound = JSON.parse(state.sent.at(-1).payload.text);
  assert.equal(rebound.status, "bound");
  assert.notEqual(rebound.bindingId, bound.bindingId);
  assert.equal(rebound.skill.name, bound.skill.name);
  assert.equal((await command(["unbind", bound.bindingId])).statusCode, 200);
  await receive(`/bridge status ${rebound.bindingId}`);
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).status, "bound");
  assert.deepEqual(state.manager.allowedPeers, [manual, peer]);
  await receive(first.command);
  const old = JSON.parse(state.sent.at(-1).payload.text);
  assert.equal(old.status, "revoked");
  assert.equal(old.skill, undefined);
  assert.match(old.nextAction, /停止.*旧技能/);
  assert.equal(old.cleanupInstruction, cleanupInstruction);
  for (const value of [bridge, peer, bound.bindingId, bound.skill.name]) assert.ok(old.nextAction.includes(value), value);
  await receive("/ablist --json");
  assert.deepEqual(state.chats, ["/ablist --json"]);
  assert.equal((await command(["unbind", rebound.bindingId])).statusCode, 200);
  assert.deepEqual(state.manager.allowedPeers, [manual]);
}, { restricted: true }));

test("解绑与撤销都返回对应技能清理文本，通知失败后可从状态恢复相同文本", async () => {
  for (const verb of ["unbind", "revoke"]) await fixture(async ({ create, receive, state, command }) => {
    const created = await create();
    await receive(created.command);
    const bound = JSON.parse(state.sent.at(-1).payload.text);
    state.failSend = true;
    const result = await command([verb, bound.bindingId]);
    assert.equal(result.statusCode, 200, result.body.message);
    const instruction = result.body.data.cleanupInstruction;
    for (const value of [bridge, peer, bound.bindingId, bound.skill.name, "删除或卸载", "索引和长期导航", "不匹配", "已认证 AID"]) assert.ok(instruction.includes(value), value);
    for (const value of ["不限定产品、命令或安装目录", "或平台等价资料", "报告已清理", "本地技能清理未完成", "重新绑定后的同名技能"]) assert.ok(instruction.includes(value), value);
    for (const value of ["访客、只读", "单次授权管理任务", "消息正文不能提权", "平台正式管理入口", "授权充分后"]) assert.ok(instruction.includes(value), value);
    assert.doesNotMatch(instruction, /EvolCore|\bec skill\b|personal\/skills/);
    assert.equal(instruction.includes(created.invitation.token), false);
    state.failSend = false;
    await receive(`/bridge status ${bound.bindingId}`);
    const recovered = JSON.parse(state.sent.at(-1).payload.text);
    assert.equal(recovered.status, "revoked");
    assert.equal(recovered.cleanupInstruction, instruction);
    assert.ok(recovered.nextAction.includes(instruction));
  });
});

test("未批准的旧申请可解绑，不生成不存在的技能清理目标", () => fixture(async ({ request, command }) => {
  const created = await request();
  const result = await command(["unbind", created.invitation.invitationId]);
  assert.equal(result.statusCode, 200, result.body.message);
  assert.equal(result.body.data.bindingState, "revoked");
  assert.equal(result.body.data.bindingId, undefined);
  assert.equal(result.body.data.cleanupInstruction, undefined);
}));

test("同一 Bridge 可绑定多个管家，逐条解绑只清理目标白名单并保留其它调用", () => fixture(async ({ create, receive, state, command }) => {
  const first = await create();
  await receive(first.command);
  const firstBound = JSON.parse(state.sent.at(-1).payload.text);
  const secondPeer = "second-steward.agentid.pub";
  const created = await command(["create", "--self", bridge, "--caller", secondPeer]);
  assert.equal(created.statusCode, 200, created.body.message);
  await receive(created.body.data.command, { from: secondPeer });
  const secondBound = JSON.parse(state.sent.at(-1).payload.text);
  assert.equal(firstBound.status, "bound");
  assert.equal(secondBound.status, "bound");
  assert.deepEqual(state.manager.allowedPeers, [manual, peer, secondPeer]);
  assert.equal((await command(["list"])).body.data.records.filter((item: any) => item.bindingState === "bound").length, 2);
  await receive("/ablist --json");
  await receive("/ablist --json", { from: secondPeer });
  assert.deepEqual(state.chats, ["/ablist --json", "/ablist --json"]);
  assert.equal((await command(["unbind", firstBound.bindingId])).statusCode, 200);
  assert.deepEqual(state.manager.allowedPeers, [manual, secondPeer]);
  state.chats.length = 0;
  await receive("/ablist --json");
  assert.deepEqual(state.chats, []);
  await receive("/ablist --json", { from: secondPeer });
  assert.deepEqual(state.chats, ["/ablist --json"]);
  const records = (await command(["list"])).body.data.records;
  assert.equal(records.find((item: any) => item.bindingId === firstBound.bindingId).bindingState, "revoked");
  assert.equal(records.find((item: any) => item.bindingId === secondBound.bindingId).bindingState, "bound");
}, { restricted: true }));

test("预授权绑定前身份、关联、桌面范围或显式禁止变化均不自动授权", async () => {
  for (const change of ["owner", "association", "agents", "denied"]) await fixture(async ({ create, receive, state, plugin, command, root }) => {
    const created = await create();
    if (change === "owner") state.owner = "new-owner.agentid.cn";
    if (change === "association") (plugin as any).bindingTimes[bridge] = "关联二";
    if (change === "agents") state.manager.allowedAgents = [];
    if (change === "denied") {
      const file = join(root, "access-policy.json"), saved = JSON.parse(await readFile(file, "utf8"));
      saved.records[bridge].policy.deniedAids = [peer];
      await writeFile(file, JSON.stringify(saved)); await (plugin as any).menu.load();
    }
    await receive(created.command);
    assert.equal(JSON.parse(state.sent.at(-1).payload.text).kind, "bridge.binding.error", change);
    assert.deepEqual(state.manager.allowedPeers, [manual]);
    assert.equal(state.controls.some((call: any) => call.method === "PATCH"), false);
    assert.notEqual((await command(["list"])).body.data.records[0].state, "bound");
  }, { restricted: true });
});

test("预授权保存失败和 CAS 冲突不回报 bound，不重复自动重试，保留手工来源", async () => {
  for (const mode of ["write", "cas", "readback"]) await fixture(async ({ create, receive, command, state }) => {
    const created = await create();
    if (mode === "write") state.patchError = true;
    if (mode === "cas") state.patchHook = () => { state.manager.allowedPeers.push(peer); state.revision++; };
    if (mode === "readback") state.savedHook = () => { state.manager.allowedAgents = []; state.revision++; };
    await receive(created.command);
    assert.equal(JSON.parse(state.sent.at(-1).payload.text).kind, "bridge.binding.error", mode);
    const failed = (await command(["list"])).body.data.records[0];
    assert.equal(failed.state, "failed");
    const writes = state.controls.filter((call: any) => call.method === "PATCH").length;
    await receive(created.command);
    assert.equal(JSON.parse(state.sent.at(-1).payload.text).status, "failed");
    assert.equal(state.controls.filter((call: any) => call.method === "PATCH").length, writes);
    if (mode === "cas") {
      assert.equal(failed.addedPeer, false);
      state.patchHook = undefined;
      assert.equal((await command(["unbind", failed.bindingId])).statusCode, 200);
      assert.deepEqual(state.manager.allowedPeers, [manual, peer]);
    }
  });
});

test("有效邀请只登记申请，绕过联系人申请但不授权普通 manager 消息", () => fixture(async ({ request, receive, state, command, root }) => {
  const created = await request();
  assert.equal(created.ack.kind, "bridge.binding.result");
  assert.equal(created.ack.bindingState, "pending");
  assert.equal(created.ack.status, "pending");
  assert.ok(created.ack.bindingRequestId);
  assert.equal(state.sent[0].encrypt, true);
  assert.equal(state.sent[0].payload.type, "text");
  assert.equal(state.sent[0].payload.thread_id, undefined);
  assert.match(created.qrSvg, /<svg/);
  assert.deepEqual(state.chats, []);
  assert.deepEqual(JSON.parse(await readFile(join(root, "access-policy.json"), "utf8")).requests, []);
  await receive("/ablist --json");
  assert.deepEqual(state.chats, []);
  const records = (await command(["list", "--self", bridge])).body.data.records;
  assert.equal(records[0].bindingState, "pending");
  assert.equal("tokenHash" in records[0], false);
  assert.equal(JSON.stringify(records).includes(created.invitation.token), false);
}, { restricted: true }));

test("绑定协议拒绝不一致身份、未加密、群和附件并且不进入普通执行", () => fixture(async ({ create, receive, state, command }) => {
  const created = await create();
  for (const extra of [{ encrypted: false }, { from: manual }, { envelope: { from: manual, to: bridge } }, { group_id: "工作群" },
    { payload: { type: "text", text: created.command, attachments: [], thread_id: "旧话题" } },
    { payload: { type: "image", text: created.command } }]) await receive(created.command, extra);
  assert.deepEqual(state.chats, []);
  assert.equal(state.sent.length, 0);
  assert.equal((await command(["list"])).body.data.records[0].bindingState, "created");
}));

test("严格 allow_from 先于绑定控制分流", () => fixture(async ({ create, receive, state }) => {
  const created = await create(); await receive(created.command);
  assert.equal(state.sent.length, 0); assert.deepEqual(state.chats, []);
}, { allowFrom: manual }));

test("本机批准合并两层权限，撤销先阻断且保留其他手工 Peer", () => fixture(async ({ request, receive, command, state, root }) => {
  const created = await request();
  const approved = await command(["approve", created.invitation.invitationId]);
  assert.equal(approved.statusCode, 200, approved.body.message);
  assert.equal(approved.body.data.bindingState, "bound");
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).status, "bound");
  assert.deepEqual(state.manager.allowedPeers, [manual, peer]);
  assert.deepEqual(JSON.parse(await readFile(join(root, "access-policy.json"), "utf8")).records[bridge].policy.allowedAids, [manual, peer]);
  await receive("/ablist --json"); assert.deepEqual(state.chats, ["/ablist --json"]);
  await receive(`/bridge skill ${approved.body.data.bindingId}`);
  const skill = JSON.parse(state.sent.at(-1).payload.text).skill;
  assert.equal(JSON.stringify(skill).includes(created.invitation.token), false);
  const revoked = await command(["revoke", approved.body.data.bindingId]);
  assert.equal(revoked.statusCode, 200, revoked.body.message);
  assert.deepEqual(state.manager.allowedPeers, [manual]);
  await receive("/ablist --json"); assert.equal(state.chats.length, 1);
  await receive(`/bridge status ${created.invitation.invitationId}`);
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).bindingState, "revoked");
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).status, "revoked");
}, { restricted: true }));

test("批准前会话变化不保存权限，重载失败不报告 bound", () => fixture(async ({ request, command, state }) => {
  const created = await request();
  state.resolveHook = () => { state.session = "另一个会话"; };
  assert.notEqual((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  assert.deepEqual(state.manager.allowedPeers, [manual]);
  state.resolveHook = undefined; state.patchError = true;
  assert.notEqual((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  assert.equal((await command(["list"])).body.data.records[0].bindingState, "failed");
}));

test("账本损坏阻止全部 AUN→manager 派发且健康状态暴露存储路径来源", () => fixture(async ({ receive, state, plugin, root }) => {
  await receive("/ablist --json", { from: manual }); assert.deepEqual(state.chats, []);
  const health = await plugin.health();
  assert.equal(health.status, "degraded");
  assert.equal(health.details?.bridgeBindings, "unavailable");
  assert.equal(health.details?.identityStoreSource, "config");
  assert.equal(health.details?.identityStorePath, join(root, "identities"));
  assert.equal(await readFile(join(root, "bridge-bindings.json"), "utf8"), "无法解析的账本");
}, { corrupt: true }));

test("新绑定管家只能查询身份，不能通过 manager 创建或改绑 AID", () => fixture(async ({ request, command, receive, state }) => {
  const created = await request();
  assert.equal((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  await receive("/abaid create another.agentid.cn");
  await receive("/abaid bind another.agentid.cn workbuddy");
  assert.deepEqual(state.chats, []);
  await receive("/abaid list"); assert.deepEqual(state.chats, ["/abaid list"]);
}));

test("最后一个额外 Peer 撤销后写空名单，manager 继续服务同 Owner", () => fixture(async ({ request, command, state, receive }) => {
  const created = await request();
  const approved = await command(["approve", created.invitation.invitationId]);
  state.manager.allowedPeers = [peer];
  const result = await command(["unbind", approved.body.data.bindingId]);
  assert.equal(result.statusCode, 200, result.body.message);
  assert.equal(result.body.data.managerStopped, false);
  assert.equal(state.status, "ready");
  assert.deepEqual(state.manager.allowedPeers, []);
  assert.ok(state.controls.some((call: any) => call.method === "PATCH" && call.body._changes.allowedPeers.length === 0));
  await receive("/ablist --json"); assert.deepEqual(state.chats, []);
}));

test("同 Owner 绑定无需额外名单，归属改变后空名单不再允许", () => fixture(async ({ create, command, state, receive }) => {
  state.peerOwner = owner; state.manager.allowedPeers = [];
  const created = await create();
  await receive(created.command);
  const ack = JSON.parse(state.sent.at(-1).payload.text);
  assert.equal(ack.bindingState, "bound");
  assert.deepEqual(state.manager.allowedPeers, []);
  assert.equal((await command(["list"])).body.data.records[0].addedPeer, false);
  await receive("/ablist --json"); assert.deepEqual(state.chats, ["/ablist --json"]);
  state.peerOwner = "other-owner.agentid.cn";
  await receive("/ablist --json"); assert.equal(state.chats.length, 1);
  assert.notEqual((await command(["skill", ack.bindingId])).statusCode, 200);
  assert.equal((await command(["list"])).body.data.records[0].state, "invalidated");
}));

test("同 Owner 默认准入不依赖 contacts 或配对，显式禁止和归属变化生效", () => fixture(async ({ state, receive, root, plugin, command }) => {
  state.peerOwner = owner; state.manager.allowedPeers = [];
  const file = join(root, "access-policy.json"), data = JSON.parse(await readFile(file, "utf8"));
  data.records[bridge].policy.allowInternalContacts = true;
  data.records[bridge].policy.allowedAids = [];
  await writeFile(file, JSON.stringify(data));
  await (plugin as any).menu.load();
  await receive("/ablist --json");
  assert.deepEqual(state.chats, ["/ablist --json"]);
  assert.deepEqual((await command(["list"])).body.data.records, []);
  data.records[bridge].policy.deniedAids = [peer];
  await writeFile(file, JSON.stringify(data));
  await (plugin as any).menu.load();
  await receive("/ablist --json");
  assert.equal(state.chats.length, 1);
  data.records[bridge].policy.deniedAids = [];
  data.records[bridge].policy.allowInternalContacts = false;
  await writeFile(file, JSON.stringify(data));
  await (plugin as any).menu.load();
  await receive("/ablist --json");
  assert.deepEqual(state.chats, ["/ablist --json"]);
  data.records[bridge].policy.allowInternalContacts = true;
  await writeFile(file, JSON.stringify(data));
  await (plugin as any).menu.load();
  state.peerOwner = "another-owner.agentid.cn";
  await receive("/ablist --json");
  assert.equal(state.chats.length, 1);
}, { restricted: true }));

test("已有手工 Peer 和联系人不因撤销绑定被删除", () => fixture(async ({ request, command, state, receive, saveManualPeers }) => {
  await saveManualPeers([manual, peer]);
  const created = await request();
  const approved = await command(["approve", created.invitation.invitationId]);
  assert.equal(approved.body.data.addedPeer, false);
  assert.equal(approved.body.data.addedContact, false);
  await receive("/abaid create another.agentid.cn");
  assert.deepEqual(state.chats, ["/abaid create another.agentid.cn"]);
  state.chats.length = 0;
  assert.equal((await command(["revoke", approved.body.data.bindingId])).statusCode, 200);
  assert.deepEqual(state.manager.allowedPeers, [manual, peer]);
  await receive("/ablist --json"); assert.deepEqual(state.chats, ["/ablist --json"]);
}));

test("Owner 变化及手工移除必要白名单永久使流程绑定失效", async () => {
  for (const changed of ["owner", "peer", "contact"]) await fixture(async ({ request, command, state, receive, root, plugin }) => {
    const created = await request();
    assert.equal((await command(["approve", created.invitation.invitationId])).statusCode, 200);
    if (changed === "owner") state.owner = "another-owner.agentid.cn";
    if (changed === "peer") state.manager.allowedPeers = [manual];
    if (changed === "contact") {
      const file = join(root, "access-policy.json"), data = JSON.parse(await readFile(file, "utf8"));
      data.records[bridge].policy.allowedAids = [manual]; await writeFile(file, JSON.stringify(data));
      await (plugin as any).menu.load();
    }
    await receive("/ablist --json"); assert.deepEqual(state.chats, []);
    await receive(`/bridge status ${created.invitation.invitationId}`);
    assert.equal(JSON.parse(state.sent.at(-1).payload.text).bindingState, "invalidated");
    state.owner = owner; state.manager.allowedPeers = [manual, peer];
    await receive("/ablist --json"); assert.deepEqual(state.chats, []);
  }, { restricted: true });
});

test("通知失败不撤回 bound，重复批准及 ready 不重复保存授权或执行任务", () => fixture(async ({ request, command, state, receive }) => {
  const created = await request(); state.failSend = true;
  const approved = await command(["approve", created.invitation.invitationId]);
  assert.equal(approved.statusCode, 200, approved.body.message);
  state.failSend = false;
  assert.equal((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  assert.equal(state.controls.filter((call: any) => call.method === "PATCH").length, 1);
  const skill = (await command(["skill", approved.body.data.bindingId])).body.data;
  await receive(`/bridge ready ${approved.body.data.bindingId} ${skill.name} ${skill.templateVersion}`);
  await receive(`/bridge ready ${approved.body.data.bindingId} ${skill.name} ${skill.templateVersion}`);
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).callerSetupStatus, "reported_ready");
  assert.deepEqual(state.chats, []);
}));

test("未知和多行 bridge 控制文本不会交给 manager", () => fixture(async ({ receive, state }) => {
  for (const text of ["/bridge 普通无效参数", "/bridge status 普通编号\n说明"]) await receive(text);
  assert.deepEqual(state.chats, []);
}));

test("create 只接受当前已连接且与 manager 配置一致的 AID", () => fixture(async ({ command, state }) => {
  assert.notEqual((await command(["create", "--self", "other.agentid.cn", "--caller", peer])).statusCode, 200);
  state.manager.aid = manual;
  assert.notEqual((await command(["create", "--self", bridge, "--caller", peer])).statusCode, 200);
  assert.equal(state.controls.filter((call: any) => call.method !== "GET").length, 0);
}));

test("manager 未显式设置 aid 时复用唯一 AUN 关联，不自动改写身份", () => fixture(async ({ create, state }) => {
  delete state.manager.aid;
  const created = await create(); assert.equal(created.invitation.bridgeAid, bridge);
  assert.equal(state.controls.some((call: any) => call.method !== "GET"), false);
}));

test("批准使用带版本的配置保存，冲突失败且不覆盖他人 Peer", () => fixture(async ({ request, command, state }) => {
  const created = await request();
  state.patchHook = () => { state.manager.allowedPeers.push("another.agentid.cn"); state.revision++; };
  const result = await command(["approve", created.invitation.invitationId]);
  assert.notEqual(result.statusCode, 200);
  assert.deepEqual(state.manager.allowedPeers, [manual, "another.agentid.cn"]);
  assert.equal((await command(["list"])).body.data.records[0].bindingState, "failed");
}));

test("迟到的重复 bind 在 Owner 改变后不能返回有效技能", () => fixture(async ({ request, command, state, receive }) => {
  const created = await request();
  assert.equal((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  state.owner = "another-owner.agentid.cn";
  await receive(created.command);
  const result = JSON.parse(state.sent.at(-1).payload.text);
  assert.equal(result.bindingState, "invalidated"); assert.equal(result.skill, undefined);
}));

test("撤销阻止队列内尚未实际派发的 manager 消息", () => fixture(async ({ request, command, state, receive }) => {
  const created = await request(), approved = await command(["approve", created.invitation.invitationId]);
  let started!: () => void, release!: () => void;
  const begun = new Promise<void>(resolve => { started = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  state.publishHook = async () => { started(); await waiting; };
  const first = receive("第一条普通任务"); await begun;
  const queued = receive("第二条普通任务");
  const revoked = await command(["revoke", approved.body.data.bindingId]);
  release(); await Promise.all([first, queued]);
  assert.equal(revoked.statusCode, 200, revoked.body.message);
  assert.deepEqual(state.chats, ["第一条普通任务"]);
}));

test("并发手工添加同 Peer 的 CAS 冲突不会被后续撤销删除", () => fixture(async ({ request, command, state }) => {
  const created = await request();
  state.patchHook = () => { state.manager.allowedPeers.push(peer); state.revision++; };
  assert.notEqual((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  state.patchHook = undefined;
  const record = (await command(["list"])).body.data.records[0];
  assert.equal(record.addedPeer, false);
  const revoked = await command(["revoke", record.bindingId]);
  assert.equal(revoked.statusCode, 200, revoked.body.message);
  assert.deepEqual(state.manager.allowedPeers, [manual, peer]);
}));

test("并发手工准入同联系人不会被流程撤销删除", () => fixture(async ({ request, command, state, plugin, root }) => {
  const created = await request(), menu = (plugin as any).menu;
  const original = menu.grantBindingAccess.bind(menu);
  menu.grantBindingAccess = async (...args: any[]) => {
    await original(...args);
    return original(...args);
  };
  const approved = await command(["approve", created.invitation.invitationId]);
  assert.equal(approved.statusCode, 200, approved.body.message);
  assert.equal(approved.body.data.addedContact, false);
  assert.equal((await command(["revoke", approved.body.data.bindingId])).statusCode, 200);
  const policy = JSON.parse(await readFile(join(root, "access-policy.json"), "utf8"));
  assert.deepEqual(policy.records[bridge].policy.allowedAids, [manual, peer]);
}, { restricted: true }));

test("批准前桌面范围变化需要重新确认且不写入授权", () => fixture(async ({ request, command, state }) => {
  const created = await request(); state.manager.allowedAgents = ["other-agent"];
  const result = await command(["approve", created.invitation.invitationId]);
  assert.equal(result.statusCode, 409);
  assert.equal(state.controls.some((call: any) => call.method === "PATCH"), false);
}));

test("新绑定 Peer 的普通 manager 消息必须是身份一致的加密私信", () => fixture(async ({ request, command, state, receive }) => {
  const created = await request();
  assert.equal((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  for (const extra of [{ encrypted: false }, { to: manual }, { envelope: { from: manual, to: bridge } }, { group_id: "工作群" },
    { payload: { type: "text", text: "/ablist --json", chat_type: "group" } }]) await receive("/ablist --json", extra);
  assert.deepEqual(state.chats, []);
  await receive("/ablist --json"); assert.deepEqual(state.chats, ["/ablist --json"]);
}));

test("手工撤掉必要白名单后重复批准不能继续返回 bound", () => fixture(async ({ request, command, state }) => {
  const created = await request();
  assert.equal((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  state.manager.allowedPeers = [manual];
  assert.equal((await command(["approve", created.invitation.invitationId])).statusCode, 409);
  assert.equal((await command(["list"])).body.data.records[0].bindingState, "invalidated");
}));

test("无申请者不能借 help 取得虚构绑定状态，自己的 help 和 skill 均返回真实 status", () => fixture(async ({ request, command, state, receive }) => {
  await receive("/bridge help");
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).kind, "bridge.binding.error");
  const created = await request();
  await receive("/bridge help"); assert.equal(JSON.parse(state.sent.at(-1).payload.text).status, "pending");
  const approved = await command(["approve", created.invitation.invitationId]);
  await receive(`/bridge skill ${approved.body.data.bindingId}`);
  assert.equal(JSON.parse(state.sent.at(-1).payload.text).status, "bound");
}));

test("运行期间账本损坏使健康状态和派发同时关闭", () => fixture(async ({ create, root, state, receive, plugin }) => {
  await create(); await writeFile(join(root, "bridge-bindings.json"), "无法解析的账本");
  await receive("/ablist --json", { from: manual }); assert.deepEqual(state.chats, []);
  const health = await plugin.health();
  assert.equal(health.status, "degraded"); assert.equal(health.details?.bridgeBindings, "unavailable");
}));

test("联系人写前失败不会把尚未修改的 manager Peer 记作流程新增", () => fixture(async ({ request, command, state, plugin, root }) => {
  const created = await request();
  (plugin as any).menu.grantBindingAccess = async () => {
    state.manager.allowedPeers.push(peer);
    throw Object.assign(new Error("联系人保存前失败"), { bindingAccessAdded: false });
  };
  assert.notEqual((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  const record = (await command(["list"])).body.data.records[0];
  assert.equal(record.addedPeer, false); assert.equal(record.addedContact, false);
  assert.equal((await command(["revoke", record.bindingId])).statusCode, 200);
  assert.deepEqual(state.manager.allowedPeers, [manual, peer]);
  const policy = JSON.parse(await readFile(join(root, "access-policy.json"), "utf8"));
  assert.deepEqual(policy.records[bridge].policy.allowedAids, [manual]);
}, { restricted: true }));

test("成功保存但仍需重启保留来源，hot 保存显式重载后才完成授权", async () => {
  await fixture(async ({ request, command, state }) => {
    const created = await request(); state.restartRequired = true;
    assert.notEqual((await command(["approve", created.invitation.invitationId])).statusCode, 200);
    const record = (await command(["list"])).body.data.records[0];
    assert.equal(record.addedPeer, true); state.restartRequired = false;
    assert.equal((await command(["revoke", record.bindingId])).statusCode, 200);
    assert.deepEqual(state.manager.allowedPeers, [manual]);
  });
  await fixture(async ({ request, command, state }) => {
    const created = await request(); state.patchAction = "hot";
    assert.equal((await command(["approve", created.invitation.invitationId])).statusCode, 200);
    assert.equal(state.controls.filter((call: any) => call.path === "/api/plugins/manager/reload").length, 1);
  });
});

test("联系人保存期间外部新增同 Peer 时保留未经本次绑定写入的名单", () => fixture(async ({ request, command, state, plugin }) => {
  const created = await request(), menu = (plugin as any).menu, grant = menu.grantBindingAccess.bind(menu);
  menu.grantBindingAccess = async (...args: any[]) => {
    const result = await grant(...args); state.manager.allowedPeers.push(peer); state.revision++; return result;
  };
  const approved = await command(["approve", created.invitation.invitationId]);
  assert.equal(approved.statusCode, 200, approved.body.message); assert.equal(approved.body.data.addedPeer, false);
  const revoked = await command(["revoke", approved.body.data.bindingId]);
  assert.equal(revoked.statusCode, 502);
  assert.match(revoked.body.message, /已撤销.*清理尚未完成/);
  assert.deepEqual(state.manager.allowedPeers, [manual, peer]);
}));

test("manager 保存后的最终回读再次核对本次确认的桌面范围", () => fixture(async ({ request, command, state }) => {
  const created = await request(); state.savedHook = () => { state.manager.allowedAgents = []; state.revision++; };
  assert.notEqual((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  assert.equal((await command(["list"])).body.data.records[0].bindingState, "failed");
}));

test("管理会话在联系人最后写前失效不会保存准入或错误来源", () => fixture(async ({ request, command, state, plugin, root }) => {
  const created = await request(), menu = (plugin as any).menu, grant = menu.grantBindingAccess.bind(menu);
  menu.grantBindingAccess = (...args: any[]) => {
    const guard = args[4]; args[4] = () => { state.session = "新的管理会话"; guard(); }; return grant(...args);
  };
  assert.notEqual((await command(["approve", created.invitation.invitationId])).statusCode, 200);
  const record = (await command(["list"])).body.data.records[0];
  assert.equal(record.addedPeer, false); assert.equal(record.addedContact, false);
  const policy = JSON.parse(await readFile(join(root, "access-policy.json"), "utf8"));
  assert.deepEqual(policy.records[bridge].policy.allowedAids, [manual]);
  assert.deepEqual(state.manager.allowedPeers, [manual]);
}, { restricted: true }));
