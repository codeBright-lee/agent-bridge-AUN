import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Ajv2020 from "ajv/dist/2020";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";
import { AbilityOperationStore } from "../src-ts/plugins/aun/ability-operation-store";
import { abilityDefinitionId } from "../src-ts/plugins/aun/ability-publication";
import type { PluginAbilityDefinition } from "../src-ts/plugin";
import { createTaskAbility } from "../src-ts/plugins/agent-task-ability";

const providerAid = "local.agentid.cn";
const ownerAid = "owner.agentid.cn";
const callerAid = "peer.agentid.cn";
const definition: PluginAbilityDefinition = {
  contract_revision: "1",
  path: "agent/status/readiness", name: "就绪状态", summary: "只返回就绪状态。",
  params_schema: { type: "object", additionalProperties: false },
  result_schema: { type: "object", required: ["status"], properties: { status: { enum: ["ready", "failed"] } }, additionalProperties: false },
  effects: ["state.read"], auth_required: true, require_confirm: true, idempotency: "keyed",
  allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
};
const definitionId = abilityDefinitionId({ ...definition });

test("AUN 配置 Schema 接受有效 Owner 验证映射并拒绝无效 AID", async () => {
  const schema = JSON.parse(await readFile(join(process.cwd(), "plugins/aun/config.schema.json"), "utf8"));
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  assert.equal(validate({ ability_owners: { [providerAid]: ownerAid }, ability_owner_verifications: { [providerAid]: ownerAid } }), true);
  assert.equal(validate({ ability_owner_verifications: { invalid: ownerAid } }), false);
  assert.equal(validate({ ability_owner_verifications: { [providerAid]: "invalid" } }), false);
});

async function fixture(corruptStore = false, ownerConfigured = true, definitions = [definition], collaborationHost = false) {
  const root = await mkdtemp(join(tmpdir(), "aun-confirmation-"));
  if (corruptStore) await writeFile(join(root, "ability-operations.json"), "账本损坏", "utf8");
  const routes = new Map<string, any>();
  const sent: Array<Record<string, any>> = [];
  const warnings: Array<{ message: string; details: Record<string, unknown> }> = [];
  const storage = new Map<string, Uint8Array>();
  const { contract_revision: _revision, ...publicDefinition } = definition;
  storage.set("/.well-known/ability/index.json", Buffer.from(JSON.stringify({
    schema: "aun.ability.index.v1", publisher: providerAid, version: "1.0.0", catalog_revision: 1,
    capabilities: [{ ...publicDefinition, definition_id: definitionId, release_id: "发布一", plugin_version: "1.0.0", detail_ref: `${providerAid}:/ability/definitions/${definitionId}/${definition.path}.json` }],
  })));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, `https://${providerAid}`);
    const bytes = storage.get(url.pathname);
    return bytes ? new Response(Buffer.from(bytes), { status: 200 }) : new Response("不存在", { status: 404 });
  }) as typeof fetch;
  let receive!: (value: unknown) => Promise<void>;
  let actor = true;
  let sessionId = "管理会话甲";
  let currentOwner = ownerAid;
  let peerOwner = "peer-owner.agentid.cn";
  let executions = 0;
  const invokedCallerAids: Array<string | undefined> = [];
  const invocations: any[] = [];
  let failSend = false;
  let failOwnerNotice = false;
  let ownerNoticeStatus = "delivered";
  let failOwnerNoticePart = 0;
  let ownerNoticeParts = 0;
  const ownerNoticeWaiters: Array<{ part: number; resolve: () => void }> = [];
  let ownerNoticeEntered: Promise<void> | undefined;
  let ownerNoticeGate: Promise<void> | undefined;
  let enteredOwnerNotice!: () => void;
  let releaseOwnerNotice!: () => void;
  let chats = 0;
  let definitionReads = 0;
  let blockingRead = 0;
  let releaseDefinitionRead!: () => void;
  let enteredDefinitionRead!: () => void;
  let definitionReadEntered: Promise<void> | undefined;
  let definitionReadGate: Promise<void> | undefined;
  let hostFailure: Error | undefined;
  let handlerStartEntered: Promise<void> | undefined;
  let handlerStartGate: Promise<void> | undefined;
  let enteredHandlerStart!: () => void;
  let releaseHandlerStart!: () => void;
  let handler: (invocation?: any) => Promise<unknown> = async () => ({ status: "ready" });
  let plugin = new AunPlugin({ sdk: {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: providerAid }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      async resolve(aid: string) { const resolvedOwner = aid === providerAid ? currentOwner : peerOwner; return { ok: true, data: {
        agent_md: { aid, verification: { status: "verified" }, content: `---\naid: ${aid}\ntype: agent\nowner: ${resolvedOwner}\nownership:\n  statement:\n    owner_aid: ${resolvedOwner}\n    sub_aid: ${aid}\n---\n` },
        ownership: { status: "consensus", sub_aid: aid, owner_aid: resolvedOwner, cached: false, lock: "locked" },
      } }; }
      close() {}
    },
    AUNClient: class {
      storage = { async readBytes(path: string) { const bytes = storage.get(path); if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return bytes; }, async writeBytes(path: string, bytes: Uint8Array) { storage.set(path, bytes); return {}; } };
      on(_event: string, listener: typeof receive) { receive = payload => receiveAunMessage(plugin, listener, payload); return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async checkOwnershipConsensus(aid = providerAid) { return { status: "consensus", sub_aid: aid, owner_aid: aid === providerAid ? currentOwner : peerOwner, cached: false }; }
      async call(_method: string, params: Record<string, any>) {
        if (params.to === ownerAid) {
          ownerNoticeParts++;
          for (const waiter of ownerNoticeWaiters) if (ownerNoticeParts >= waiter.part) waiter.resolve();
          if (ownerNoticeGate) { enteredOwnerNotice(); await ownerNoticeGate; }
        }
        if (failSend || failOwnerNotice && params.to === ownerAid || failOwnerNoticePart === ownerNoticeParts && params.to === ownerAid) throw new Error("测试回投失败");
        sent.push(params); return { status: params.to === ownerAid ? ownerNoticeStatus : "delivered" };
      }
    },
  } as unknown as AunSdk, ingress: { publish: async () => { chats++; } } });
  const config = { created_aids: [providerAid], aun_path: join(root, "aun"), bindings: { [providerAid]: "workbuddy" }, ability_owners: ownerConfigured ? { [providerAid]: ownerAid } : {}, ability_selections: { [providerAid]: [definition.path] }, ability_ledgers: { [providerAid]: { [definition.path]: { definition_id: definitionId, release_id: "发布一", plugin_id: "workbuddy", plugin_version: "1.0.0" } } } };
  const activate = async () => {
    let activeConfig = config;
    try { activeConfig = JSON.parse(await readFile(join(root, "config.json"), "utf8")); } catch { /* 首次启动使用测试配置 */ }
    await plugin.activate({
      ...(collaborationHost ? { aunCollaborationVersion: 1, issueAunExecutionContext: (_id: string, input: any) => Object.freeze(structuredClone(input)) } : {}),
      dataDir: root, config: activeConfig, logger: { info() {}, warn(message: string, details: Record<string, unknown>) { warnings.push({ message, details }); }, error() {} }, callPlugin: async () => ({ text: "" }),
      pluginStatus: () => "ready", pluginVersion: () => "1.0.0", managementActor: () => actor ? "local" : undefined,
      managementSession: () => actor ? { id: sessionId, expiresAt: Date.now() + 60_000 } : undefined,
      listPluginAbilities: async () => { definitionReads++; if (definitionReads === blockingRead) { enteredDefinitionRead(); await definitionReadGate; } return definitions; }, callPluginAbility: async (id: string, path: string, params: unknown, invocation: any) => {
        assert.equal(id, "workbuddy"); assert.equal(path, definition.path); assert.deepEqual(params, {}); assert.equal(invocation.providerAid, providerAid);
        if (hostFailure) throw hostFailure;
        if (handlerStartGate) { enteredHandlerStart(); await handlerStartGate; }
        await invocation.beforeStart?.();
        invocations.push(invocation);
        invokedCallerAids.push(invocation.callerAid);
        executions++; return handler(invocation);
      }, http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
    } as any);
  };
  await activate();
  let contactAllowed = true;
  let afterContactAccess: (() => void) | undefined;
  const menu = (plugin as any).menu;
  const bindingAccess = menu.bindingAccess.bind(menu);
  menu.bindingAccess = async (aid: string, peer: string) => {
    const access = await bindingAccess(aid, peer);
    if (aid !== providerAid || peer !== callerAid) return access;
    const result = { ...access, allowed: contactAllowed, blocked: !contactAllowed };
    afterContactAccess?.();
    return result;
  };
  const http = async (method: string, path: string, body?: unknown) => {
    const route = routes.get(`${method} /api/plugins/aun/abilities${path}`);
    assert.ok(route, `缺少 Ability 管理路由：${method} ${path}`);
    const request = Object.assign((async function* () { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); })(), { socket: { remoteAddress: "127.0.0.1" } });
    const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(raw: string) { this.body = JSON.parse(raw); } };
    await route(request, response);
    return response;
  };
  return {
    root, plugin, sent, warnings, storage, http, invokedCallerAids, invocations, executions: () => executions, chats: () => chats,
    call: (operationId = "操作一", callId = operationId, overrides: Record<string, unknown> = {}) => receive({ from: callerAid, encrypted: true, payload: { type: "ability", role: "call", call_id: callId, operation_id: operationId, ability_path: definition.path, definition_id: definitionId, params: {}, sent_at: Date.now(), ttl: 60, ...overrides } }),
    receive: (value: unknown) => receive(value),
    ownerCommand: (text: string, threadId = "", overrides: Record<string, unknown> = {}) => receive({ from: ownerAid, to: providerAid, encrypted: true, payload: { type: "text", text, ...(threadId ? { thread_id: threadId } : {}) }, ...overrides }),
    async menu(payload: Record<string, unknown>, raw: Record<string, unknown> = {}) {
      const id = payload.id ?? `审批菜单-${sent.length}`;
      await receive({ from: ownerAid, to: providerAid, encrypted: true, sender_device_id: "测试手机", payload: { ...payload, id }, ...raw });
      return sent.filter(item => item.payload?.id === id).at(-1)?.payload;
    },
    async proveOwner(threadId?: string) {
      const response = await http("POST", "/owner-challenge", { aid: providerAid, ownerAid });
      assert.equal(response.statusCode, 200); assert.equal(response.body.nonce, undefined);
      if (response.body.alreadyVerified) return http("GET", "");
      const challenge = [...sent].reverse().find(item => item.to === ownerAid);
      assert.match(String(challenge?.payload.text), /直接回复：确认/);
      assert.match(String(challenge?.payload.text), new RegExp(providerAid));
      assert.match(String(challenge?.payload.text), new RegExp(ownerAid));
      assert.match(String(challenge?.payload.text), /用途/);
      assert.doesNotMatch(String(challenge?.payload.text), /\/ability-owner|nonce|token/i);
      assert.equal(challenge?.encrypt, true);
      await receive({ from: ownerAid, encrypted: true, payload: { text: "确认", ...(threadId ? { thread_id: threadId } : {}) } });
      return http("GET", "");
    },
    async pending() { const response = await http("GET", "/pending"); assert.equal(response.statusCode, 200); return response.body.operations as Array<Record<string, any>>; },
    confirm: (entry: Record<string, unknown>, approved = true) => http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved }),
    confirmWithSignal: async (entry: Record<string, unknown>, signal: AbortSignal) => { (plugin as any).context.signal = signal; try { return await http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true }); } finally { (plugin as any).context.signal = undefined; } },
    setActor(value: boolean) { actor = value; }, setSession(value: string) { sessionId = value; },
    setSendFailure(value: boolean) { failSend = value; }, setOwnerNoticeFailure(value: boolean) { failOwnerNotice = value; }, setHandler(value: (invocation?: any) => Promise<unknown>) { handler = value; },
    setOwnerNoticeStatus(value: string) { ownerNoticeStatus = value; },
    setConsensusOwner(value: string) { currentOwner = value; }, setPeerOwner(value: string) { peerOwner = value; }, setContactAllowed(value: boolean) { contactAllowed = value; }, setAfterContactAccess(value: () => void) { afterContactAccess = value; },
    failOwnerPart(part: number) { failOwnerNoticePart = ownerNoticeParts + part; },
    delayOwnerNotice() { ownerNoticeGate = new Promise<void>(resolve => { releaseOwnerNotice = resolve; }); ownerNoticeEntered = new Promise<void>(resolve => { enteredOwnerNotice = resolve; }); },
    waitForOwnerNotice(part = 1) { return part === 1 ? ownerNoticeEntered : ownerNoticeParts >= part ? Promise.resolve() : new Promise<void>(resolve => ownerNoticeWaiters.push({ part, resolve })); }, releaseOwnerNotice() { releaseOwnerNotice?.(); ownerNoticeGate = undefined; },
    delayNextExecutionValidation() { blockingRead = definitionReads + 2; definitionReadGate = new Promise<void>(resolve => { releaseDefinitionRead = resolve; }); definitionReadEntered = new Promise<void>(resolve => { enteredDefinitionRead = resolve; }); },
    waitForExecutionValidation() { return definitionReadEntered; },
    releaseExecutionValidation() { releaseDefinitionRead?.(); },
    setHostFailure(error: Error) { hostFailure = error; },
    delayHandlerStart() { handlerStartGate = new Promise<void>(resolve => { releaseHandlerStart = resolve; }); handlerStartEntered = new Promise<void>(resolve => { enteredHandlerStart = resolve; }); },
    waitForHandlerStart() { return handlerStartEntered; },
    releaseHandlerStart() { releaseHandlerStart?.(); },
    async unbindAndBind() { await plugin.identity.unbind("workbuddy", providerAid, 0); await plugin.identity.bind("workbuddy", providerAid, 0); },
    async restart() { await plugin.deactivate("reload"); await activate(); },
    async close() { try { await plugin.deactivate("stop"); } finally { globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }); } },
  };
}

test("AUN 原生命令无需浏览器会话即可列出、发布和撤销能力", async () => {
  const state = await fixture();
  try {
    state.setActor(false);
    await state.receive({ encrypted: true, envelope: { from: ownerAid, to: providerAid }, payload: "/ability list" });
    assert.match(state.sent.at(-1)?.payload.text ?? "", new RegExp(definition.path));
    assert.match(state.sent.at(-1)?.payload.text ?? "", new RegExp(definitionId));
    await state.receive({ encrypted: true, envelope: { from: ownerAid, to: providerAid }, payload: { type: "text", text: "/ability pending", request_id: "envelope-request" } });
    assert.equal(state.sent.at(-1)?.payload.role, "reply");
    assert.equal(state.sent.at(-1)?.payload.request_id, "envelope-request");
    await state.ownerCommand(`/ability publish ${definition.path}`, "管理线程");
    assert.match(state.sent.at(-1)?.payload.text ?? "", /已发布/);
    assert.equal(state.sent.at(-1)?.payload.thread_id, "管理线程");
    const index = JSON.parse(Buffer.from(state.storage.get("/.well-known/ability/index.json")!).toString());
    assert.equal(index.capabilities[0].definition_id, definitionId);
    await state.ownerCommand("/ability revoke");
    assert.match(state.sent.at(-1)?.payload.text ?? "", /已撤销/);
    assert.equal(JSON.parse(Buffer.from(state.storage.get("/.well-known/ability/index.json")!).toString()).capabilities.length, 0);
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});

test("AUN 原生首次并发管理命令共用已持久完成的 Owner 验证", async () => {
  const state = await fixture();
  try {
    state.setActor(false);
    await Promise.all([state.ownerCommand("/ability help", "帮助话题"), state.ownerCommand("/ability list", "列表话题")]);
    const config = JSON.parse(await readFile(join(state.root, "config.json"), "utf8"));
    assert.equal(config.ability_owner_verifications[providerAid], ownerAid);
    assert.equal(state.sent.some(item => item.payload.thread_id === "帮助话题" && item.payload.text.includes("AUN Ability 管理命令")), true);
    assert.equal(state.sent.some(item => item.payload.thread_id === "列表话题" && item.payload.text.includes(definition.path)), true);
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});

test("AUN 原生明确批准复用账本，重放只回投结果且不依赖管理会话", async () => {
  const state = await fixture();
  try {
    await state.call();
    const [entry] = await state.pending();
    state.setActor(false);
    const command = `/ability approve ${entry.key} ${entry.confirmationFingerprint}`;
    await state.ownerCommand(command, "批准线程");
    assert.equal(state.executions(), 1);
    const result = state.sent.filter(item => item.to === callerAid && item.payload.role === "result").at(-1);
    assert.deepEqual(result?.payload.result, { status: "ready" });
    assert.equal(result?.payload.operation_id, entry.operationId);
    assert.equal(state.sent.at(-1)?.payload.thread_id, "批准线程");
    await state.ownerCommand(command);
    assert.equal(state.executions(), 1);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /succeeded/);
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});

test("AUN 原生单条通知可直接确认，通知含完整参数、目标、指纹及拒绝指令", async () => {
  const state = await fixture();
  try {
    await state.call();
    const [entry] = await state.pending();
    const notice = state.sent.filter(item => item.to === ownerAid).at(-1)?.payload.text ?? "";
    for (const part of [entry.key, entry.confirmationFingerprint, definitionId, "原始参数", "state.read", "workbuddy", "确认", "拒绝"]) assert.ok(notice.includes(part), part);
    state.setActor(false);
    await state.ownerCommand("确认");
    assert.equal(state.executions(), 1);
    assert.equal(state.sent.filter(item => item.to === callerAid).at(-1)?.payload.ok, true);
    await state.ownerCommand("确认");
    assert.equal(state.executions(), 1);
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});

test("AUN 明确授权12小时后新操作自动执行，重载不续期，撤销后再次审批", async () => {
  const state = await fixture();
  try {
    await state.call("授权来源");
    const [entry] = await state.pending();
    await state.proveOwner();
    const approved = await state.http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true, grantDurationMs: 43_200_000 });
    assert.equal(approved.statusCode, 200);
    assert.equal(state.executions(), 1);
    const notices = state.sent.filter(item => item.to === ownerAid).length;
    await state.call("持续调用一");
    assert.equal(state.executions(), 2, "新操作应使用已明确授予的12小时权限");
    assert.equal(state.sent.filter(item => item.to === ownerAid).length, notices, "已授权范围无需重复审批通知");
    const grants = await state.http("GET", "/grants");
    assert.equal(grants.statusCode, 200);
    const grant = grants.body.grants[0];
    assert.equal(grant.expiresAt - grant.createdAt, 43_200_000);
    assert.equal(grant.authenticatedCaller, callerAid);
    await state.restart();
    await state.call("持续调用二");
    assert.equal(state.executions(), 3);
    assert.equal((await state.http("GET", "/grants")).body.grants[0].expiresAt, grant.expiresAt);
    const revoked = await state.http("POST", "/grants/revoke", { aid: providerAid, grantId: grant.id });
    assert.equal(revoked.statusCode, 200);
    await state.call("撤销后调用");
    assert.equal(state.executions(), 3);
    assert.equal((await state.pending()).length, 1);
    await state.call("持续调用一", "重投已完成");
    assert.equal(state.executions(), 3, "授权撤销不重跑已有操作");
  } finally { await state.close(); }
});

test("AUN Owner 可在已展示通知回复允许12小时，其他Peer仍须独立审批", async () => {
  const state = await fixture();
  try {
    await state.call("私聊授权");
    const notice = state.sent.filter(item => item.to === ownerAid).at(-1)?.payload.text ?? "";
    assert.match(notice, /允许12小时/);
    assert.match(notice, /所有合法参数/);
    await state.ownerCommand("允许12小时");
    assert.equal(state.executions(), 1);
    await state.call("私聊后续");
    assert.equal(state.executions(), 2);
    await state.receive({ from: "other.agentid.cn", encrypted: true, payload: { type: "ability", role: "call", call_id: "其他调用", operation_id: "其他操作", ability_path: definition.path, definition_id: definitionId, params: {}, ttl: 60 } });
    assert.equal(state.executions(), 2);
    await state.ownerCommand("/ability grants");
    assert.match(state.sent.at(-1)?.payload.text ?? "", /peer.agentid.cn/);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /revoke-grant/);
  } finally { await state.close(); }
});

test("AUN 永久授权可经管理API保存，重载后继续有效且可以撤销", async () => {
  const state = await fixture();
  try {
    await state.call("永久授权申请"); await state.proveOwner();
    const [entry] = await state.pending();
    const approved = await state.http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true, grantDurationMs: null });
    assert.equal(approved.statusCode, 200);
    assert.equal(approved.body.grant.expiresAt, null);
    await state.restart();
    await state.call("永久授权后续");
    assert.equal(state.executions(), 2);
    await state.ownerCommand("/ability grants");
    assert.match(state.sent.at(-1)?.payload.text ?? "", /永久/);
    await state.ownerCommand(`/ability revoke-grant ${approved.body.grant.id}`);
    await state.call("永久撤销后");
    assert.equal(state.executions(), 2);
    assert.equal((await state.pending()).length, 1);
  } finally { await state.close(); }
});

test("AUN Owner 申请通知提供永久允许，短回复及完整命令均可授权", async () => {
  for (const shortReply of [true, false]) {
    const state = await fixture();
    try {
      await state.call("永久私聊申请");
      const notice = state.sent.filter(item => item.to === ownerAid).at(-1)?.payload.text ?? "";
      assert.match(notice, /永久允许/);
      assert.match(notice, /12小时/);
      const [entry] = await state.pending();
      await state.ownerCommand(shortReply ? "永久允许" : `/ability approve ${entry.key} ${entry.confirmationFingerprint} permanent`);
      assert.equal(state.executions(), 1);
      assert.match(state.sent.at(-1)?.payload.text ?? "", /已永久授权/);
      await state.call("永久私聊后续");
      assert.equal(state.executions(), 2);
      assert.equal((await state.http("GET", "/grants")).body.grants[0].expiresAt, null);
    } finally { await state.close(); }
  }
});

test("AUN 审批 Menu 完整查询并批准单项，重复 action 复用结果且不进入聊天", async () => {
  const state = await fixture();
  try {
    await state.call("手机审批");
    const token = (await state.menu({ type: "menu.token.request" })).data.menu_token;
    const query = { type: "menu.query", name: "ability", menu_token: token, args: { self: providerAid, view: "pending" } };
    const pending = await state.menu(query);
    const [entry] = pending.data.operations;
    assert.deepEqual(entry.params, {});
    assert.equal(entry.authenticatedCaller, callerAid);
    assert.deepEqual(entry.effects, ["state.read"]);
    assert.ok(entry.confirmationFingerprint);
    const action = { type: "menu.action", id: "手机明确批准", name: "ability", action: "decide", menu_token: token,
      args: { self: providerAid, key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true } };
    state.setActor(false);
    const approved = await state.menu(action);
    assert.equal(approved.data.state, "succeeded");
    assert.equal(approved.data.delivered, true);
    assert.deepEqual((await state.menu(action)).data, approved.data);
    assert.equal(state.executions(), 1);
    const operation = await state.menu({ ...query, args: { self: providerAid, view: "operation", key: entry.key } });
    assert.equal(operation.data.operation.state, "succeeded");
    assert.equal((await state.menu(query)).data.operations.length, 0);
    assert.equal(state.chats(), 0);
    assert.ok(state.sent.filter(item => item.payload?.type === "menu.response").every(item => item.encrypt && item.message_class === "control"));
  } finally { await state.close(); }
});

test("AUN 审批 Menu 持续授权可重载查询和撤销，拒绝不执行", async () => {
  for (const grantDurationMs of [43_200_000, null]) {
    const state = await fixture();
    try {
      await state.call("手机持续授权");
      let token = (await state.menu({ type: "menu.token.request" })).data.menu_token;
      const [entry] = await state.pending();
      const approved = await state.menu({ type: "menu.action", name: "ability", action: "decide", menu_token: token,
        args: { self: providerAid, key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true, grantDurationMs } });
      assert.equal(approved.data.state, "succeeded");
      assert.equal(approved.data.grant.expiresAt, grantDurationMs === null ? null : approved.data.grant.createdAt + grantDurationMs);
      await state.restart();
      token = (await state.menu({ type: "menu.token.request" })).data.menu_token;
      const grants = await state.menu({ type: "menu.query", name: "ability", menu_token: token, args: { self: providerAid, view: "grants" } });
      assert.equal(grants.data.grants[0].id, approved.data.grant.id);
      const revoked = await state.menu({ type: "menu.action", name: "ability", action: "revoke-grant", menu_token: token,
        args: { self: providerAid, grantId: approved.data.grant.id } });
      assert.ok(revoked.data.grant.revokedAt);
      await state.call("撤销后手机拒绝");
      const [next] = await state.pending();
      const rejected = await state.menu({ type: "menu.action", name: "ability", action: "decide", menu_token: token,
        args: { self: providerAid, key: next.key, confirmationFingerprint: next.confirmationFingerprint, approved: false } });
      assert.equal(rejected.data.result.error.code, "user_denied");
      assert.equal(state.executions(), 1);
      assert.equal(state.chats(), 0);
    } finally { await state.close(); }
  }
});

test("AUN 审批 Menu 未登录、Owner 已变化或没有明确决定时保留待办", async () => {
  const state = await fixture();
  try {
    await state.call("等待明确决定");
    const query = { type: "menu.query", name: "ability", args: { self: providerAid, view: "pending" } };
    assert.equal((await state.menu(query)).error.code, "MENU_TOKEN_REQUIRED");
    const token = (await state.menu({ type: "menu.token.request" })).data.menu_token;
    const [entry] = await state.pending();
    const action = { type: "menu.action", name: "ability", action: "decide", menu_token: token,
      args: { self: providerAid, key: entry.key, confirmationFingerprint: entry.confirmationFingerprint } };
    assert.equal((await state.menu(action)).error.code, "INVALID_ARGUMENT");
    assert.equal((await state.menu({ ...action, args: { ...action.args, approved: false, grantDurationMs: null } })).error.code, "INVALID_ARGUMENT");
    state.setConsensusOwner("new-owner.agentid.cn");
    assert.equal((await state.menu({ ...action, args: { ...action.args, approved: true } })).error.code, "NOT_ALLOWED");
    assert.equal(state.executions(), 0);
    assert.equal((await state.pending()).length, 1);
  } finally { await state.close(); }
});

test("AUN 审批 Menu 仅查询和操作当前 Provider 的记录", async () => {
  const state = await fixture();
  try {
    await state.call("本端调用");
    const store = (state.plugin as any).abilityOperations as AbilityOperationStore;
    const [entry] = await state.pending();
    const other = await store.draft({ providerAid: "another.agentid.cn", authenticatedCaller: entry.authenticatedCaller, operationId: "另一端调用", callId: "另一端调用", path: entry.path, definitionId: entry.definitionId, params: entry.params, effects: entry.effects, executionTarget: entry.executionTarget, dedupeRetentionSeconds: entry.dedupeRetentionSeconds, expiresAt: entry.expiresAt });
    const token = (await state.menu({ type: "menu.token.request" })).data.menu_token;
    const reply = await state.menu({ type: "menu.query", name: "ability", menu_token: token, args: { self: providerAid, view: "pending" } });
    assert.equal(reply.data.operations.length, 1);
    assert.equal((await state.menu({ type: "menu.query", name: "ability", menu_token: token,
      args: { self: providerAid, view: "operation", key: other.entry.key } })).error.code, "NOT_FOUND");
    assert.equal((await state.menu({ type: "menu.action", name: "ability", action: "decide", menu_token: token,
      args: { self: providerAid, key: other.entry.key, confirmationFingerprint: other.entry.confirmationFingerprint, approved: true } })).error.code, "NOT_FOUND");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("AUN 审批 Menu 批准期间菜单 token 更新后，排队任务不执行", async () => {
  const state = await fixture();
  try {
    await state.call("审批期间更新登录");
    const [entry] = await state.pending();
    const token = (await state.menu({ type: "menu.token.request" })).data.menu_token;
    state.delayHandlerStart();
    const action = state.menu({ type: "menu.action", id: "等待开始的批准", name: "ability", action: "decide", menu_token: token,
      args: { self: providerAid, key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true } });
    await state.waitForHandlerStart();
    await state.menu({ type: "menu.token.request", id: "刷新手机登录" });
    state.releaseHandlerStart();
    const result = await action;
    assert.equal(result.data.result.error.code, "confirmation_unavailable");
    assert.equal(state.executions(), 0);
  } finally { state.releaseHandlerStart(); await state.close(); }
});

test("AUN 单次批准不自动授权未来调用，持续授权参数必须明确且有效", async () => {
  const state = await fixture();
  try {
    await state.call("单次"); await state.proveOwner();
    const [entry] = await state.pending();
    for (const value of [0, -1, 3600000, "43200000"]) {
      assert.equal((await state.http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true, grantDurationMs: value })).statusCode, 400);
    }
    for (const value of [43_200_000, null]) {
      assert.equal((await state.http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: false, grantDurationMs: value })).statusCode, 400);
    }
    await state.confirm(entry);
    await state.call("单次后续");
    assert.equal(state.executions(), 1);
    assert.equal((await state.pending()).length, 1);
  } finally { await state.close(); }
});

test("AUN 通知中的完整授权措辞不会误入桌面对话", async () => {
  const state = await fixture();
  try {
    await state.call("完整措辞申请");
    await state.ownerCommand("永久允许该 Peer 使用此能力");
    assert.equal(state.chats(), 0, "审批不能转发为桌面任务");
    assert.equal(state.executions(), 1);
    assert.equal((await state.http("GET", "/grants")).body.grants[0].expiresAt, null);
  } finally { await state.close(); }
});

test("AUN 缺少固定审批清单时主动重发清单，不隐式批准任何申请", async () => {
  const state = await fixture();
  try {
    await state.call("清单一"); await state.call("清单二");
    await state.ownerCommand("永久允许");
    assert.equal(state.executions(), 0);
    assert.equal(state.chats(), 0);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /待确认 Ability 调用清单/);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /2 项/);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /永久允许/);
    await state.ownerCommand("永久允许");
    assert.equal(state.executions(), 2);
  } finally { await state.close(); }
});

test("AUN 撤销持续授权后已排队但未开始的handler不得执行", async () => {
  const state = await fixture();
  try {
    await state.call("建立授权");
    const [entry] = await state.pending();
    await state.ownerCommand(`/ability approve ${entry.key} ${entry.confirmationFingerprint} 12h`);
    assert.equal(state.executions(), 1);
    const [grant] = (await state.http("GET", "/grants")).body.grants;
    state.delayHandlerStart();
    const queued = state.call("等待handler");
    await state.waitForHandlerStart();
    await state.ownerCommand(`/ability revoke-grant ${grant.id}`);
    state.releaseHandlerStart();
    await queued;
    assert.equal(state.executions(), 1);
    const reply = state.sent.filter(item => item.to === callerAid && item.payload.role === "result").at(-1)?.payload;
    assert.equal(reply.execution_state, "not_executed");
    assert.equal(reply.error.code, "grant_unavailable");
  } finally { state.releaseHandlerStart(); await state.close(); }
});

test("AUN 聊天申请话题展示 Ability 清单后，拒绝优先处理该清单", async () => {
  const state = await fixture();
  try {
    const menu = (state.plugin as any).menu;
    menu.port.owner = async () => ownerAid;
    const request = { id: "12345678-1234-4234-8234-123456789012", aid: providerAid, peer: callerAid, ownerAid,
      target: menu.port.target(providerAid), createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      state: "pending", nextNotifyAt: 0 };
    menu.requests = [request];
    const thread = `access-${request.id}`;
    await state.call("话题内能力申请");
    await state.ownerCommand("/ability pending", thread);
    await state.ownerCommand("拒绝", thread);
    assert.equal((await state.pending()).length, 0);
    assert.equal(menu.requests[0].state, "pending", "Ability 拒绝不能处理聊天申请");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("AUN 原生批量确认只批准已展示清单，未送达的新申请不会加入原清单", async () => {
  const state = await fixture();
  try {
    await state.call("批量一"); await state.call("批量二");
    state.setActor(false);
    await state.ownerCommand("确认", "批量线程");
    assert.equal(state.executions(), 0, "多条通知不能让普通确认隐式批准最新一条");
    await state.ownerCommand("/ability pending", "批量线程");
    const summary = state.sent.at(-1)?.payload.text ?? "";
    assert.match(summary, /批量一/); assert.match(summary, /批量二/);
    state.setOwnerNoticeFailure(true);
    await state.call("未展示三");
    state.setOwnerNoticeFailure(false);
    await state.ownerCommand("确认", "批量线程");
    assert.equal(state.executions(), 2);
    state.setActor(true);
    assert.deepEqual((await state.pending()).map(entry => entry.operationId), ["未展示三"]);
    await state.ownerCommand("拒绝", "批量线程");
    assert.equal(state.executions(), 2);
    assert.equal((await state.pending()).length, 1, "已消费的清单不能套用到新申请");
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});

test("AUN 原生编号回复只批准已展示清单中的选中项", async () => {
  const state = await fixture();
  try {
    await state.call("编号一"); await state.call("编号二"); await state.call("编号三");
    state.setActor(false);
    await state.ownerCommand("/ability pending", "编号线程");
    await state.ownerCommand("1,3", "编号线程");
    assert.equal(state.executions(), 2);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /1（原第 2 项）/);
    state.setActor(true);
    assert.equal((await state.pending()).length, 1);
    state.setActor(false);
    await state.ownerCommand("1", "编号线程");
    assert.equal(state.executions(), 3);
    state.setActor(true);
    assert.equal((await state.pending()).length, 0);
  } finally { await state.close(); }
});

test("AUN 原生编号回复越界时保留待确认清单", async () => {
  const state = await fixture();
  try {
    await state.call("编号越界");
    state.setActor(false);
    await state.ownerCommand("/ability pending", "编号越界线程");
    await state.ownerCommand("2", "编号越界线程");
    assert.equal(state.executions(), 0);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /编号|范围/);
    await state.ownerCommand("1", "编号越界线程");
    assert.equal(state.executions(), 1);
  } finally { await state.close(); }
});

test("AUN 原生连续单条申请均可在通知送达后直接确认", async () => {
  const state = await fixture();
  try {
    for (const operation of ["连续申请一", "连续申请二"]) {
      await state.call(operation);
      await state.ownerCommand("确认");
      assert.equal(state.sent.filter(item => item.to === callerAid).at(-1)?.payload.ok, true);
      assert.equal((await state.pending()).length, 0);
    }
    assert.equal(state.executions(), 2);
  } finally { await state.close(); }
});

test("AUN 原生空待办清单不影响后续单条通知的直接确认", async () => {
  const state = await fixture();
  try {
    await state.ownerCommand("/ability pending");
    assert.match(state.sent.at(-1)?.payload.text ?? "", /当前没有待确认/);
    await state.call("空清单后的申请");
    await state.ownerCommand("确认");
    assert.equal(state.executions(), 1);
    assert.equal((await state.pending()).length, 0);
  } finally { await state.close(); }
});

test("AUN 原生通知失败或插件重载后，旧确认视图不能批准待办", async () => {
  const failed = await fixture();
  try {
    failed.setOwnerNoticeFailure(true);
    await failed.call("通知失败");
    failed.setOwnerNoticeFailure(false);
    failed.setActor(false);
    await failed.ownerCommand("确认");
    assert.equal(failed.executions(), 0);
    failed.setActor(true);
    await failed.confirm((await failed.pending())[0]);
    assert.equal(failed.executions(), 1);
  } finally { await failed.close(); }

  const reloaded = await fixture();
  try {
    await reloaded.call("重载待办");
    reloaded.setActor(false);
    await reloaded.restart();
    await reloaded.ownerCommand("确认");
    assert.equal(reloaded.executions(), 0);
    await reloaded.ownerCommand("/ability pending");
    await reloaded.ownerCommand("确认");
    assert.equal(reloaded.executions(), 1);
  } finally { await reloaded.close(); }
});

test("AUN 原生拒绝及指纹不匹配都不执行，错收件者不会进入模型", async () => {
  const state = await fixture();
  try {
    await state.call(); const [entry] = await state.pending();
    state.setActor(false);
    await state.ownerCommand(`/ability approve ${entry.key} ${"0".repeat(64)}`);
    assert.equal(state.executions(), 0);
    await state.ownerCommand(`/ability approve ${entry.key} ${entry.confirmationFingerprint}`, "", { to: "other.agentid.cn" });
    assert.equal(state.executions(), 0);
    await state.ownerCommand("拒绝");
    assert.equal(state.sent.filter(item => item.to === callerAid).at(-1)?.payload.error.code, "user_denied");
    assert.equal(state.executions(), 0);
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});

test("AUN 原生未配置 Owner 时不能由消息自动认领", async () => {
  const state = await fixture(false, false);
  try {
    await state.ownerCommand(`/ability publish ${definition.path}`);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /尚未配置有效的 Ability Owner.*本机配置/);
    assert.equal(state.sent.at(-1)?.encrypt, true);
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    assert.equal(state.chats(), 0);
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("AUN 原生“确认”只拦截配置 Owner，其他 Peer 的普通确认仍进入聊天", async () => {
  const state = await fixture();
  try {
    await state.ownerCommand("确认", "普通话题", { from: callerAid });
    assert.equal(state.chats(), 1);
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("AUN Ability 管理命令不允许其他 Peer 触发，也不把命令正文交给模型", async () => {
  const state = await fixture();
  try {
    await state.ownerCommand("/ability publish agent/task/run", "", { from: callerAid });
    assert.equal(state.chats(), 0);
    assert.equal(state.executions(), 0);
    assert.equal(state.storage.has("/.well-known/ability/index.json"), true);
  } finally { await state.close(); }
});

test("AUN 原生长通知分段保留全部内容，部分投递失败不能建立可确认视图", async () => {
  const state = await fixture();
  try {
    const store = Reflect.get(state.plugin, "abilityOperations");
    const draft = await store.draft({ providerAid, authenticatedCaller: callerAid, operationId: "长通知", callId: "长通知", path: definition.path, definitionId,
      params: { note: "测试文本🙂".repeat(3000) }, effects: definition.effects, executionTarget: { pluginId: "workbuddy", pluginVersion: "1.0.0", ownerAid }, dedupeRetentionSeconds: 3600, expiresAt: Date.now() + 60000 });
    state.failOwnerPart(2);
    state.setActor(false);
    await state.ownerCommand("/ability pending", "长通知话题");
    assert.equal(state.sent.filter(item => item.to === ownerAid && item.payload.thread_id === "长通知话题").some(item => String(item.payload.text).includes("第 1/")), true);
    await state.ownerCommand("确认", "长通知话题");
    assert.equal((await store.get(draft.entry.key)).state, "pending_confirmation");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("AUN 原生通知没有成功投递状态时，确认不会执行", async () => {
  const state = await fixture();
  try {
    state.setOwnerNoticeStatus("pending");
    await state.call("未确认投递");
    state.setOwnerNoticeStatus("delivered");
    state.setActor(false);
    await state.ownerCommand("确认");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("AUN 通知未完整送达前的确认只补发清单，收全后再次确认才执行", async () => {
  const state = await fixture();
  try {
    state.delayOwnerNotice();
    const calling = state.call("通知发送中");
    await state.waitForOwnerNotice();
    const confirming = state.ownerCommand("确认");
    await state.waitForOwnerNotice(2);
    state.releaseOwnerNotice();
    await Promise.all([calling, confirming]);
    assert.equal(state.executions(), 0);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /待确认 Ability 调用清单/);
    await state.ownerCommand("确认");
    assert.equal(state.executions(), 1);
  } finally { state.releaseOwnerNotice(); await state.close(); }
});

test("Owner 验证成功后在原线程发送加密确认，不调用桌面 Agent", async () => {
  const state = await fixture();
  try {
    assert.equal((await state.proveOwner("验证线程")).body.abilities[providerAid].ownerVerified, true);
    const persisted = JSON.parse(await readFile(join(state.root, "config.json"), "utf8"));
    assert.deepEqual(persisted.ability_owner_verifications, { [providerAid]: ownerAid });
    const reply = state.sent.at(-1);
    assert.equal(reply?.to, ownerAid);
    assert.equal(reply?.encrypt, true);
    assert.equal(reply?.payload.thread_id, "验证线程");
    assert.match(reply?.payload.text, /Owner 控制权验证成功/);
    assert.match(reply?.payload.text, /不会批准任何能力调用/);
    assert.equal(state.chats(), 0);
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("旧 Owner 挑战优先处理字符串正文的确认，不落入 Ability 审批", async () => {
  const state = await fixture();
  try {
    await state.call("字符串挑战待办");
    await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid });
    await state.receive({ from: ownerAid, encrypted: true, payload: "/ability help" });
    await state.receive({ from: ownerAid, encrypted: true, payload: "确认" });
    assert.equal(state.executions(), 0);
    assert.equal(state.sent.at(-1)?.to, ownerAid);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /不会批准任何能力调用/);
  } finally { await state.close(); }
});

test("Owner 验证指令缺少参数或没有有效挑战时给出失败说明", async () => {
  const state = await fixture();
  try {
    await state.receive({ from: ownerAid, encrypted: true, payload: { text: "/ability-owner" } });
    assert.match(state.sent.at(-1)?.payload.text, /Owner 控制权验证失败.*指令格式/);
    await state.receive({ from: ownerAid, encrypted: true, payload: { text: `/ability-owner ${"0".repeat(64)}` } });
    assert.equal(state.sent.at(-1)?.encrypt, true);
    assert.match(state.sent.at(-1)?.payload.text, /Owner 控制权验证失败.*已过期、已使用/);
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});

test("Owner 确认回复发送失败时保留验证结果，并记录回执失败阶段", async () => {
  const state = await fixture();
  try {
    await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid });
    assert.match(String(state.sent.at(-1)?.payload.text), /直接回复：确认/);
    state.setSendFailure(true);
    await assert.doesNotReject(state.receive({ from: ownerAid, encrypted: true, payload: { text: "确认" } }));
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, true);
    const warning = state.warnings.find(item => item.message === "AUN Owner 验证结果回复失败");
    assert.equal(warning?.details.stage, "发送 Owner 验证回执");
    assert.equal(warning?.details.verified, true);
    assert.match(String(warning?.details.error), /测试回投失败/);
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});

test("Owner 确认仅接受配置 Owner 的加密严格回复", async () => {
  const state = await fixture();
  try {
    await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid });
    await state.receive({ from: ownerAid, encrypted: false, payload: { text: "确认" } });
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    await state.receive({ from: callerAid, encrypted: true, payload: { text: "确认" } });
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    await state.receive({ from: ownerAid, encrypted: true, envelope: { from: callerAid }, payload: { text: "确认" } });
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    await state.receive({ from: ownerAid, to: "other.agentid.cn", encrypted: true, payload: { text: "确认" } });
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    await state.receive({ from: ownerAid, encrypted: true, payload: { text: "确认" } });
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, true);
    assert.equal(state.chats(), 0, "待确认通知中的无效确认不应误投给桌面 Agent");
  } finally { await state.close(); }
});

test("持久 Owner 验证仍要求有效管理会话逐次批准，结果持久化且重复操作只回放", async () => {
  const state = await fixture();
  try {
    await state.call();
    assert.equal(state.sent.filter(item => item.payload.type === "ability").at(-1)?.payload.role, "ack");
    assert.equal(state.sent.filter(item => item.payload.type === "ability").at(-1)?.payload.execution_state, "pending");
    const [entry] = await state.pending();
    assert.equal(entry.authenticatedCaller, callerAid); assert.equal(entry.providerAid, providerAid);
    assert.equal(state.executions(), 0);
    assert.equal((await state.confirm(entry)).statusCode, 403);
    const verified = await state.proveOwner();
    assert.equal(verified.body.abilities[providerAid].ownerVerified, true);
    assert.equal(state.executions(), 0);
    state.setSession("管理会话乙");
    assert.equal((await state.confirm(entry)).statusCode, 200);
    assert.equal(state.executions(), 1);
    assert.equal(state.sent.at(-1)?.to, callerAid);
    assert.deepEqual(state.sent.at(-1)?.payload.result, { status: "ready" });
    assert.equal((await state.confirm(entry)).statusCode, 200);
    await state.restart();
    await state.call("操作一", "重投一");
    assert.equal(state.sent.at(-1)?.payload.call_id, "重投一");
    assert.deepEqual(state.sent.at(-1)?.payload.result, { status: "ready" });
    assert.equal(state.executions(), 1);
  } finally { await state.close(); }
});

test("AUN 同 Owner 内部联系人发起的协作 Ability 自动逐次确认，不建立持续授权", async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    await state.proveOwner();
    state.setPeerOwner(ownerAid);
    await state.call("internal-collaboration", "internal-collaboration-call", { agent_bridge_collaboration: collaborationChain() });
    assert.equal(state.executions(), 1);
    assert.deepEqual(await state.pending(), []);
    assert.equal(state.sent.at(-1)?.to, callerAid);
    assert.deepEqual(state.sent.at(-1)?.payload.result, { status: "ready" });
    assert.deepEqual((await state.http("GET", "/grants")).body.grants, []);
    assert.equal(state.sent.some(item => item.to === ownerAid && item.payload?.type === "action_card"), false);
  } finally { await state.close(); }
});

test("AUN 同 Owner 联系人策略拒绝时不自动确认，仍保留原逐次审批", async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    await state.proveOwner();
    state.setPeerOwner(ownerAid);
    state.setContactAllowed(false);
    await state.call("blocked-internal-collaboration", "blocked-internal-collaboration-call", { agent_bridge_collaboration: collaborationChain() });
    assert.equal(state.executions(), 0);
    assert.equal((await state.pending()).length, 1);
    assert.equal(state.sent.some(item => item.to === ownerAid && item.payload?.type === "action_card"), true);
  } finally { await state.close(); }
});

test("AUN 同 Owner 联系人的普通 Ability 调用仍需原逐次审批", async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    await state.proveOwner();
    state.setPeerOwner(ownerAid);
    await state.call("ordinary-internal", "ordinary-internal-call");
    assert.equal(state.executions(), 0);
    assert.equal((await state.pending()).length, 1);
    assert.equal(state.sent.some(item => item.to === ownerAid && item.payload?.type === "action_card"), true);
  } finally { await state.close(); }
});

test("AUN 自动确认协作调用前重新核验 Owner 联系人准入", async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    await state.proveOwner();
    state.setPeerOwner(ownerAid);
    state.setAfterContactAccess(() => state.setContactAllowed(false));
    await state.call("revoked-internal-collaboration", "revoked-internal-call", { agent_bridge_collaboration: collaborationChain() });
    assert.equal(state.executions(), 0);
    assert.deepEqual(await state.pending(), []);
    assert.equal(state.sent.at(-1)?.to, callerAid);
    assert.equal(state.sent.at(-1)?.payload.error.code, "permission_denied");
    assert.equal(state.sent.at(-1)?.payload.execution_state, "not_executed");
    assert.deepEqual((await state.http("GET", "/grants")).body.grants, []);
  } finally { await state.close(); }
});

test("AUN 从认证信封保存调用者，重载后仍向能力传递账本身份", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    await state.receive({ encrypted: true, envelope: { from: callerAid, to: providerAid }, payload: {
      type: "ability", role: "call", call_id: "信封调用", operation_id: "信封操作", ability_path: definition.path,
      definition_id: definitionId, params: {}, sent_at: Date.now(), ttl: 60,
    } });
    const [entry] = await state.pending();
    assert.equal(entry.authenticatedCaller, callerAid);
    await state.restart();
    assert.equal((await state.confirm(entry)).statusCode, 200);
    assert.equal(state.executions(), 1);
    assert.deepEqual(state.invokedCallerAids, [callerAid]);
  } finally { await state.close(); }
});

test("明确拒绝会保存拒绝结果；未认证的管理请求无法读取或批准", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call();
    const [entry] = await state.pending();
    state.setActor(false);
    assert.equal((await state.http("GET", "/pending")).statusCode, 403);
    assert.equal((await state.confirm(entry)).statusCode, 403);
    state.setActor(true);
    assert.equal((await state.confirm(entry, false)).statusCode, 200);
    assert.equal(state.sent.at(-1)?.payload.error.code, "user_denied");
    await state.call("操作一", "重投拒绝");
    assert.equal(state.sent.at(-1)?.payload.error.code, "user_denied");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("回投失败后保留已完成结果，重投只读取账本", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call();
    const [entry] = await state.pending();
    state.setSendFailure(true);
    const response = await state.confirm(entry);
    assert.equal(response.statusCode, 200); assert.equal(response.body.delivered, false);
    const snapshot = JSON.parse(await readFile(join(state.root, "ability-operations.json"), "utf8"));
    assert.equal(snapshot.entries[0].state, "succeeded");
    state.setSendFailure(false);
    await state.call("操作一", "结果补投");
    assert.equal(state.sent.at(-1)?.payload.ok, true); assert.equal(state.executions(), 1);
  } finally { await state.close(); }
});

test("handler 失败保存为终态，不会随重复 operation_id 再次执行", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call();
    const [entry] = await state.pending();
    state.setHandler(async () => { throw new Error("测试 handler 失败"); });
    assert.equal((await state.confirm(entry)).statusCode, 200);
    assert.equal(state.sent.filter(item => item.payload.type === "ability").at(-1)?.payload.execution_state, "failed");
    await state.call("操作一", "失败重投");
    assert.equal(state.sent.filter(item => item.payload.type === "ability").at(-1)?.payload.execution_state, "failed"); assert.equal(state.executions(), 1);
  } finally { await state.close(); }
});

test("Discover 只返回已发布且 handler 当前可用的能力", async () => {
  const state = await fixture();
  try {
    await state.receive({ from: callerAid, encrypted: true, payload: { type: "ability", role: "call", call_id: "发现", operation_id: "发现", ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: 5 }, ttl: 5 } });
    const capabilities = state.sent.at(-1)?.payload.result.capabilities;
    assert.equal(capabilities.length, 1); assert.equal(capabilities[0].path, definition.path); assert.equal(capabilities[0].definition_id, definitionId);
    assert.deepEqual(state.sent.at(-1)?.payload.result.protocol, { spec_version: "aid-ability/2" });
    assert.equal(capabilities[0].release_id, "发布一");
    assert.equal(capabilities[0].detail_ref, `${providerAid}:/ability/definitions/${definitionId}/${definition.path}.json`);
    assert.equal(capabilities[0].plugin_version, "1.0.0");
    assert.equal(capabilities[0].contract_revision, undefined);
    assert.equal(state.sent.some(item => item.to === ownerAid), false);
    assert.deepEqual(await state.pending(), []);
  } finally { await state.close(); }
});

test("AUN 文字任务契约使用共同 Schema 字段，空白任务在申请前仍被拒绝", async () => {
  const task = createTaskAbility(async () => ({ text: "已完成" })).definition;
  const original = structuredClone(task);
  const state = await fixture(false, true, [definition, task]);
  try {
    await state.proveOwner();
    const listed = await state.http("GET", "");
    const wire = listed.body.abilities[providerAid].definitions.find((item: PluginAbilityDefinition) => item.path === task.path);
    assert.equal(wire.params_schema.properties.task.pattern, undefined);
    assert.equal(wire.params_schema.properties.task.minLength, 1);
    assert.equal(wire.params_schema.properties.task.maxLength, 20000);
    assert.deepEqual(task, original, "宿主契约不应被 AUN 适配修改");
    const published = await state.http("POST", "/publish", { aid: providerAid, paths: [task.path] });
    assert.equal(published.statusCode, 200);
    const wireId = abilityDefinitionId(wire);
    const index = JSON.parse(Buffer.from(state.storage.get("/.well-known/ability/index.json")!).toString());
    assert.equal(index.capabilities[0].definition_id, wireId);
    assert.notEqual(wireId, abilityDefinitionId({ ...task }));
    const before = state.sent.length;
    await state.call("空白任务", "空白任务", { ability_path: task.path, definition_id: wireId, params: { task: "  " } });
    assert.equal(state.sent.at(-1)?.payload.error.code, "invalid_params");
    assert.equal(state.sent.slice(before).some(item => item.to === ownerAid), false);
    assert.deepEqual(await state.pending(), []);
    await state.call("有效任务", "有效任务", { ability_path: task.path, definition_id: wireId, params: { task: "只回复测试标记" } });
    assert.equal((await state.pending()).length, 1);
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("新调用先回 pending 再向 Owner 加密发送申请通知，重复投递不重复通知", async () => {
  const state = await fixture();
  try {
    await state.call();
    const [entry] = await state.pending();
    assert.equal(state.sent[0].to, callerAid);
    assert.equal(state.sent[0].payload.execution_state, "pending");
    const notices = state.sent.filter(item => item.to === ownerAid);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].encrypt, true);
    for (const value of [callerAid, providerAid, definition.path, entry.operationId, "12 小时", "/ability pending", "确认", "最晚启动"]) assert.ok(notices[0].payload.text.includes(value), value);
    assert.equal(entry.confirmationExpiresAt - entry.createdAt, 12 * 60 * 60 * 1000);
    await state.restart();
    await state.call("操作一", "重投通知");
    assert.equal(state.sent.filter(item => item.to === ownerAid).length, 1);
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("Owner 通知发送失败不丢失待确认申请，也不阻塞 Peer pending 回执", async () => {
  const state = await fixture();
  try {
    state.setOwnerNoticeFailure(true);
    await assert.doesNotReject(state.call());
    assert.equal(state.sent[0].payload.execution_state, "pending");
    assert.equal((await state.pending()).length, 1);
    assert.equal(state.executions(), 0);
    const warning = state.warnings.find(item => item.details.stage === "Owner 申请通知");
    assert.match(warning?.message ?? "", /失败.*pending/);
    assert.match(String(warning?.details.error), /测试回投失败/);
  } finally { await state.close(); }
});

test("兼容未携带 sent_at 的合法协议调用，仍用接收时刻限制 TTL", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    await state.call("无sent_at", "无sent_at调用", { sent_at: undefined, ttl: 60 });
    assert.equal(state.sent.filter(item => item.payload.type === "ability").at(-1)?.payload.role, "ack");
    assert.equal((await state.pending()).length, 1);
  } finally { await state.close(); }
});

test("执行中重载会保存 unknown，旧 handler 返回和重复调用都不能再次执行", async () => {
  const state = await fixture();
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  try {
    await state.proveOwner(); await state.call();
    const [entry] = await state.pending();
    state.setHandler(async () => { started(); await blocked; return { status: "ready" }; });
    const confirming = state.confirm(entry);
    await entered;
    await state.restart();
    await state.call("操作一", "重载查询");
    assert.equal(state.sent.filter(item => item.payload.type === "ability").at(-1)?.payload.execution_state, "unknown");
    release(); await confirming;
    await state.call("操作一", "旧处理器完成后查询");
    assert.equal(state.sent.filter(item => item.payload.type === "ability").at(-1)?.payload.execution_state, "unknown");
    assert.equal(state.executions(), 1);
  } finally { release?.(); await state.close(); }
});

test("Owner 证明后才能发布，撤销后待确认调用无法执行", async () => {
  const state = await fixture();
  try {
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [definition.path] })).statusCode, 409);
    await state.proveOwner();
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [definition.path] })).statusCode, 200);
    await state.call();
    const [entry] = await state.pending();
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [] })).statusCode, 200);
    const rejected = await state.confirm(entry);
    assert.equal(rejected.statusCode, 200);
    assert.equal(rejected.body.result.error.code, "provider_invalidated");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("pending 与 Owner 验证在重载后保留，仍可按原请求执行", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call();
    const [entry] = await state.pending();
    await state.restart();
    assert.equal((await state.confirm(entry)).statusCode, 200);
    assert.equal((await state.pending()).length, 0);
    assert.equal(state.executions(), 1);
  } finally { await state.close(); }
});

test("Owner 验证在 AUN 插件重载和管理会话变化后仍有效", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    await state.restart();
    state.setSession("管理会话重载后");
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, true);
    assert.equal((await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid })).body.alreadyVerified, true);
    const ownerMessages = state.sent.filter(item => item.to === ownerAid);
    assert.equal(ownerMessages.length, 2, "重载后显式发起验证只返回已验证，不应重发挑战通知");
    assert.match(String(ownerMessages.at(-1)?.payload.text), /Owner 控制权验证成功/);
  } finally { await state.close(); }
});

test("未认证的管理请求看不到 Owner 验证状态", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    state.setActor(false);
    const abilities = await state.http("GET", "");
    assert.equal(abilities.body.abilities[providerAid].ownerVerified, false);
    assert.equal(abilities.body.abilities[providerAid].publishAvailable, false);
  } finally { await state.close(); }
});

test("Owner 配置改变会清除持久验证，不能通过切回旧 Owner 恢复", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    assert.equal((await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid: "other.agentid.cn" })).statusCode, 200);
    let persisted = JSON.parse(await readFile(join(state.root, "config.json"), "utf8"));
    assert.deepEqual(persisted.ability_owner_verifications, {});
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    assert.equal((await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid })).statusCode, 200);
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    persisted = JSON.parse(await readFile(join(state.root, "config.json"), "utf8"));
    assert.deepEqual(persisted.ability_owner_verifications, {});
  } finally { await state.close(); }
});

test("从插件配置文件更换 Owner 后，重载会持久清除旧验证", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    const configPath = join(state.root, "config.json");
    const changed = JSON.parse(await readFile(configPath, "utf8"));
    changed.ability_owners[providerAid] = "other.agentid.cn";
    await writeFile(configPath, JSON.stringify(changed), "utf8");
    await state.restart();
    let persisted = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(persisted.ability_owner_verifications, {});
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
    persisted.ability_owners[providerAid] = ownerAid;
    await writeFile(configPath, JSON.stringify(persisted), "utf8");
    await state.restart();
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, false);
  } finally { await state.close(); }
});

test("旧 nonce 指令仍可完成 Owner 验证并转为持久状态", async () => {
  const state = await fixture();
  try {
    const proof = Reflect.get(state.plugin, "ownerProof") as { start: (...args: any[]) => { nonce: string; expiresAt: number } };
    const start = proof.start.bind(proof);
    let nonce = "";
    proof.start = (...args: any[]) => { const challenge = start(...args); nonce = challenge.nonce; return challenge; };
    await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid });
    assert.ok(nonce, "旧 nonce 接收兼容路径仍由内部一次性挑战保护");
    await state.receive({ from: ownerAid, encrypted: true, payload: { text: `/ability-owner ${nonce}` } });
    assert.equal((await state.http("GET", "")).body.abilities[providerAid].ownerVerified, true);
    assert.deepEqual(JSON.parse(await readFile(join(state.root, "config.json"), "utf8")).ability_owner_verifications, { [providerAid]: ownerAid });
  } finally { await state.close(); }
});

test("12 小时审批窗口不会绕过协议 TTL，批准期间跨过最晚启动时间不得执行", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    await state.call("短时操作", "短时调用", { sent_at: Date.now() - 1000, ttl: 2 });
    const [entry] = await state.pending();
    state.delayNextExecutionValidation();
    const confirming = state.confirm(entry);
    await state.waitForExecutionValidation();
    await new Promise(resolve => setTimeout(resolve, 1050));
    state.releaseExecutionValidation();
    const response = await confirming;
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.state, "failed");
    assert.equal(response.body.result.error.code, "message_expired");
    assert.equal(response.body.result.execution_state, "not_executed");
    assert.equal(state.executions(), 0);
  } finally { state.releaseExecutionValidation(); await state.close(); }
});

test("撤销并用同一 Owner 和插件版本重新发布不会复活旧 pending", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call("撤销后操作");
    const [entry] = await state.pending();
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [] })).statusCode, 200);
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [definition.path] })).statusCode, 200);
    const response = await state.confirm(entry);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.state, "failed");
    assert.equal(response.body.result.error.code, "provider_invalidated");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("Owner policy A→B→A 会持久拒绝旧 pending，重新证明后也不能执行", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call("Owner 切换操作");
    const [entry] = await state.pending();
    assert.equal((await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid: "other.agentid.cn" })).statusCode, 200);
    assert.equal((await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid })).statusCode, 200);
    await state.proveOwner();
    const response = await state.confirm(entry);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.state, "failed");
    assert.equal(response.body.result.error.code, "provider_invalidated");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("解绑再绑定同一插件不会复活旧 pending", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call("解绑操作");
    const [entry] = await state.pending();
    await state.unbindAndBind();
    await state.proveOwner();
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [definition.path] })).statusCode, 200);
    const response = await state.confirm(entry);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.state, "failed");
    assert.equal(response.body.result.error.code, "provider_invalidated");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

test("账本损坏只禁用 Ability，AUN 仍激活并处理普通聊天", async () => {
  const state = await fixture(true);
  try {
    await state.receive({ from: callerAid, encrypted: true, payload: { text: "普通聊天" } });
    assert.equal(state.chats(), 1);
    await state.call("账本不可用调用");
    assert.equal(state.sent.at(-1)?.payload.error.code, "audit_unavailable");
    assert.equal(state.executions(), 0);
    const abilities = await state.http("GET", "");
    assert.equal(abilities.body.abilities[providerAid].publishAvailable, false);
    assert.equal(await readFile(join(state.root, "ability-operations.json"), "utf8"), "账本损坏");
  } finally { await state.close(); }
});

test("执行前异步校验期间撤销后重新发布，也不能沿用旧批准启动 handler", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call("校验中撤销操作");
    const [entry] = await state.pending();
    state.delayNextExecutionValidation();
    const confirming = state.confirm(entry);
    await state.waitForExecutionValidation();
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [] })).statusCode, 200);
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [definition.path] })).statusCode, 200);
    state.releaseExecutionValidation();
    const response = await confirming;
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.state, "failed");
    assert.equal(response.body.result.execution_state, "not_executed");
    assert.equal(state.executions(), 0);
  } finally { state.releaseExecutionValidation(); await state.close(); }
});

test("Owner 变更的拒绝结果无法落盘时停用 Ability，修复磁盘后旧 pending 仍不能获批", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call("失效落盘失败");
    const [entry] = await state.pending();
    const ledgerPath = join(state.root, "ability-operations.json");
    await rm(ledgerPath); await mkdir(ledgerPath);
    assert.equal((await state.http("POST", "/owner-challenge", { aid: providerAid, ownerAid: "other.agentid.cn" })).statusCode, 409);
    await rm(ledgerPath, { recursive: true });
    await state.proveOwner();
    assert.equal((await state.confirm(entry)).statusCode, 503);
    await state.call("失败后新操作");
    assert.equal(state.sent.at(-1)?.payload.error.code, "audit_unavailable");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});

for (const change of ["撤销", "解绑"] as const) test(`宿主启动异步检查期间${change}再发布，handler 启动前同步拒绝旧批准`, async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call(`宿主等待期间${change}`);
    const [entry] = await state.pending();
    state.delayHandlerStart();
    const confirming = state.confirm(entry);
    await state.waitForHandlerStart();
    if (change === "解绑") { await state.unbindAndBind(); await state.proveOwner(); }
    else assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [] })).statusCode, 200);
    assert.equal((await state.http("POST", "/publish", { aid: providerAid, paths: [definition.path] })).statusCode, 200);
    state.releaseHandlerStart();
    const response = await confirming;
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.state, "failed");
    assert.equal(response.body.result.error.code, "provider_invalidated");
    assert.equal(response.body.result.execution_state, "not_executed");
    assert.equal(state.executions(), 0);
    await state.call(entry.operationId, `${change}后重投`);
    assert.equal(state.sent.at(-1)?.payload.error.code, "provider_invalidated");
    assert.equal(state.executions(), 0);
  } finally { state.releaseHandlerStart(); await state.close(); }
});

test("宿主启动异步检查期间管理会话失效，handler 不执行并保存 confirmation_unavailable", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call("宿主等待期间会话失效");
    const [entry] = await state.pending();
    state.delayHandlerStart();
    const confirming = state.confirm(entry);
    await state.waitForHandlerStart();
    state.setActor(false);
    state.releaseHandlerStart();
    const response = await confirming;
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.state, "failed");
    assert.equal(response.body.result.error.code, "confirmation_unavailable");
    assert.equal(response.body.result.execution_state, "not_executed");
    assert.equal(state.executions(), 0);
  } finally { state.releaseHandlerStart(); await state.close(); }
});


test("AUN 升级解除 EvolCore 旧绑定时同时作废持续授权与待确认申请", async () => {
  const state = await fixture();
  try {
    await state.call("旧授权");
    await state.call("旧待审批");
    const entry = (await state.pending()).find(item => item.operationId === "旧授权")!;
    await state.proveOwner();
    const approved = await state.http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true, grantDurationMs: null });
    assert.equal(approved.statusCode, 200);
    const [pending] = await state.pending();
    assert.ok(pending);
    const path = join(state.root, "config.json");
    const config = JSON.parse(await readFile(path, "utf8"));
    config.created_aids = [];
    await writeFile(path, JSON.stringify(config));
    await state.restart();
    assert.deepEqual((await state.plugin.health()).details?.bindings, {});
    assert.deepEqual(await state.pending(), []);
    assert.ok((await state.http("GET", "/grants")).body.grants[0].revokedAt);
    const store = await AbilityOperationStore.open(join(state.root, "ability-operations.json"));
    assert.equal((await store.get(pending.key))?.state, "failed");
    assert.equal(state.executions(), 1);
  } finally { await state.close(); }
});

test("单次调用已完成后回复永久允许仍保存授权，后续调用不再通知Owner", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    await state.call("先单次批准");
    const [entry] = await state.pending();
    await state.http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true });
    assert.equal(state.executions(), 1);
    await state.ownerCommand("永久允许");
    assert.match(state.sent.at(-1)?.payload.text ?? "", /已永久授权/);
    assert.equal(state.executions(), 1);
    const grants = (await state.http("GET", "/grants")).body.grants;
    assert.equal(grants.length, 1);
    assert.equal(grants[0].authenticatedCaller, callerAid);
    const notices = state.sent.filter(item => item.to === ownerAid).length;
    await state.call("补存授权后调用");
    assert.equal(state.executions(), 2);
    assert.equal(state.sent.filter(item => item.to === ownerAid).length, notices);
  } finally { await state.close(); }
});

test("新申请通知替换已完成的自动视图，永久允许绑定最新投递申请", async () => {
  const state = await fixture();
  try {
    await state.proveOwner(); await state.call("旧申请");
    const [old] = await state.pending();
    await state.http("POST", "/confirm", { key: old.key, confirmationFingerprint: old.confirmationFingerprint, approved: true });
    await state.call("新申请");
    const [latest] = await state.pending();
    await state.ownerCommand("永久允许");
    assert.match(state.sent.at(-1)?.payload.text ?? "", new RegExp(latest.key.slice(0, 12)));
    assert.match(state.sent.at(-1)?.payload.text ?? "", /已永久授权/);
    assert.equal(state.executions(), 2);
    assert.equal((await state.pending()).length, 0);
    assert.equal((await state.http("GET", "/grants")).body.grants.length, 1);
  } finally { await state.close(); }
});


test("已完成操作补授权前重新校验当前契约，变更后明确拒绝保存", async () => {
  const current = { ...definition };
  const state = await fixture(false, true, [current]);
  try {
    await state.proveOwner();
    await state.call("契约变更前完成");
    const [entry] = await state.pending();
    await state.confirm(entry);
    current.contract_revision = "2";
    const response = await state.http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true, grantDurationMs: null });
    assert.equal(response.statusCode, 409);
    assert.match(response.body.error, /契约已变更/);
    assert.deepEqual((await state.http("GET", "/grants")).body.grants, []);
    assert.equal(state.executions(), 1);
  } finally { await state.close(); }
});

test("替换自动视图的通知投递失败时不再批准旧申请", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    await state.call("已完成的旧申请");
    await state.confirm((await state.pending())[0]);
    state.setOwnerNoticeFailure(true);
    await state.call("未投递的新申请");
    state.setOwnerNoticeFailure(false);
    await state.ownerCommand("永久允许");
    assert.match(state.sent.at(-1)?.payload.text ?? "", /待确认 Ability 调用清单/);
    assert.equal(state.executions(), 1);
    assert.deepEqual((await state.http("GET", "/grants")).body.grants, []);
  } finally { await state.close(); }
});

test("Ability 申请使用 App 待处理卡片，永久允许按钮按原键审批且不进入模型", async () => {
  const state = await fixture();
  try {
    await state.call("App通知申请");
    const [entry] = await state.pending();
    const notice = state.sent.find(item => item.to === ownerAid)!;
    assert.equal(notice.payload.type, "action_card");
    assert.equal(notice.payload.attention, "required");
    assert.equal(notice.payload.terminal, false);
    assert.equal(notice.payload.expiresAt, entry.confirmationExpiresAt);
    assert.equal(state.sent.some(item => item.to === ownerAid && item.payload.type === "text"), false);
    const button = notice.payload.actions.find((item: any) => item.label === "永久允许");
    assert.equal(button.behavior, "reply");
    assert.equal(button.value, `/ability approve ${entry.key} ${entry.confirmationFingerprint} permanent`);
    await state.receive({ from: ownerAid, to: providerAid, encrypted: true, payload: {
      type: "action_card_reply", card_message_id: "App审批卡片一", ref_message_id: "App审批卡片一",
      action_value: button.value, value: button.value, action_label: button.label, label: button.label, behavior: "reply",
    } });
    assert.equal(state.executions(), 1);
    assert.equal(state.chats(), 0);
    assert.match(state.sent.at(-1)?.payload.text ?? "", /已永久授权.*Peer peer.agentid.cn/);
    const grant = (await state.http("GET", "/grants")).body.grants[0];
    assert.equal(grant.operationKey, entry.key);
    await state.restart();
    const notices = state.sent.filter(item => item.to === ownerAid).length;
    await state.call("App授权后的新调用");
    assert.equal(state.executions(), 2);
    assert.equal(state.sent.filter(item => item.to === ownerAid).length, notices);
  } finally { await state.close(); }
});

test("App 卡片点击不受随后新申请影响，重载后仍按原申请保存未来授权", async () => {
  const state = await fixture();
  try {
    await state.proveOwner();
    await state.call("原卡片申请");
    const [old] = await state.pending();
    await state.confirm(old);
    await state.call("随后不同申请");
    await state.restart();
    await state.receive({ from: ownerAid, to: providerAid, encrypted: true, payload: {
      type: "action_card_reply", card_message_id: "重载前的卡片", action_value: `/ability approve ${old.key} ${old.confirmationFingerprint} permanent`, behavior: "reply",
    } });
    assert.equal(state.executions(), 1);
    assert.equal((await state.pending()).length, 1);
    assert.equal((await state.http("GET", "/grants")).body.grants[0]?.operationKey, old.key);
    assert.equal(state.chats(), 0);
  } finally { await state.close(); }
});


const collaborationChain = (deadlineAt = Date.now() + 60_000) => ({ version: 1, rootRequestId: "root-call", parentRequestId: "upstream-call", ancestors: [callerAid], deadlineAt, maxDepth: 3 });

test("旧宿主不宣告协作且显式拒绝协作扩展", async () => {
  const state = await fixture();
  try {
    await state.call("unsupported", "unsupported-call", { agent_bridge_collaboration: collaborationChain() });
    assert.equal(state.sent.at(-1)?.payload.error.code, "collaboration_unsupported");
    assert.deepEqual(await state.pending(), []);
  } finally { await state.close(); }
});

test("协作请求保存完整调用链，批准转发当前 call_id，终态过期重放不重跑", async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    await state.proveOwner();
    const chain = collaborationChain(Date.now() + 5000);
    await state.call("collaboration-operation", "current-call", { agent_bridge_collaboration: chain });
    const [entry] = await state.pending();
    const saved = JSON.parse(await readFile(join(state.root, "ability-operations.json"), "utf8")).entries[0];
    assert.deepEqual(saved.collaboration, chain);
    await state.confirm(entry);
    assert.deepEqual(state.invocations[0].aunExecution, { providerAid, callerAid, requestId: "current-call", chain });
    assert.equal(state.invocations[0].expiresAt, chain.deadlineAt);
    await state.call("collaboration-operation", "changed-call", { agent_bridge_collaboration: { ...chain, parentRequestId: "changed" } });
    assert.equal(state.sent.at(-1)?.payload.error.code, "idempotency_conflict");
    const originalNow = Date.now;
    Date.now = () => chain.deadlineAt + 1;
    try { await state.call("collaboration-operation", "replay-call", { agent_bridge_collaboration: chain }); }
    finally { Date.now = originalNow; }
    assert.equal(state.sent.at(-1)?.payload.ok, true);
    assert.equal(state.executions(), 1);
    await state.receive({ from: callerAid, encrypted: true, payload: { type: "ability", role: "call", call_id: "discover-chain", operation_id: "discover-chain", ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: 5 }, ttl: 5 } });
    assert.deepEqual(state.sent.at(-1)?.payload.result.protocol.agent_bridge_collaboration, { versions: [1] });
  } finally { await state.close(); }
});

for (const patch of [{ ancestors: ["other.agentid.cn"] }, { ancestors: [providerAid, callerAid] }, { maxDepth: 0 }, { version: 2 }]) test(`协作请求在申请前拒绝无效链 ${JSON.stringify(patch)}`, async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    await state.call("invalid-chain", "invalid-chain", { agent_bridge_collaboration: { ...collaborationChain(), ...patch } });
    assert.equal(state.sent.at(-1)?.payload.execution_state, "not_executed");
    assert.match(state.sent.at(-1)?.payload.error.code, /COLLABORATION_/);
    assert.deepEqual(await state.pending(), []);
  } finally { await state.close(); }
});


test("协作总时限穿透原生桥取消 handler 和等待，终态不自动重发", async () => {
  const state = await fixture(false, true, [definition], true);
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    await state.proveOwner();
    const chain = collaborationChain(Date.now() + 300);
    await state.call("timed-operation", "timed-call", { agent_bridge_collaboration: chain });
    const [entry] = await state.pending();
    let reached: AbortSignal | undefined;
    state.setHandler(invocation => { reached = invocation.signal; return new Promise((_, reject) => invocation.signal.addEventListener("abort", () => reject(invocation.signal.reason), { once: true })); });
    const result = await state.confirm(entry);
    assert.equal(reached?.aborted, true);
    assert.equal(result.body.result.execution_state, "failed");
    await state.call("timed-operation", "timed-replay", { agent_bridge_collaboration: chain });
    assert.equal(state.executions(), 1);
    assert.equal(state.sent.at(-1)?.payload.execution_state, "failed");
  } finally { clearTimeout(keepAlive); await state.close(); }
});

test("协作等待超时在 handler 开始前明确记录未执行", async () => {
  const state = await fixture(false, true, [definition], true);
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    await state.proveOwner();
    await state.call("queued-operation", "queued-call", { agent_bridge_collaboration: collaborationChain(Date.now() + 250) });
    const [entry] = await state.pending();
    state.delayHandlerStart();
    const confirmation = state.confirm(entry);
    await state.waitForHandlerStart();
    const result = await confirmation;
    assert.equal(result.body.result.execution_state, "not_executed");
    assert.equal(result.body.result.error.code, "COLLABORATION_EXPIRED");
    state.releaseHandlerStart();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.executions(), 0);
  } finally { clearTimeout(keepAlive); state.releaseHandlerStart(); await state.close(); }
});

test("持续授权复用范围但每次保留各自协作链和当前请求 ID", async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    await state.proveOwner();
    await state.call("grant-first", "grant-first-call", { agent_bridge_collaboration: collaborationChain() });
    const [entry] = await state.pending();
    await state.http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true, grantDurationMs: 43_200_000 });
    const chain = { ...collaborationChain(), rootRequestId: "another-root", parentRequestId: "another-parent" };
    await state.call("grant-next", "grant-current-call", { agent_bridge_collaboration: chain });
    assert.equal(state.executions(), 2);
    assert.deepEqual(state.invocations[1].aunExecution, { providerAid, callerAid, requestId: "grant-current-call", chain });
    const grant = (await state.http("GET", "/grants")).body.grants[0];
    assert.equal(Object.hasOwn(grant, "collaboration"), false);
  } finally { await state.close(); }
});


test("重启形成未知状态的协作操作过期后仅回投原记录", async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    const chain = collaborationChain(Date.now() + 5000);
    await state.call("unknown-operation", "unknown-call", { agent_bridge_collaboration: chain });
    const file = join(state.root, "ability-operations.json");
    const snapshot = JSON.parse(await readFile(file, "utf8"));
    snapshot.entries[0].state = "executing";
    await writeFile(file, JSON.stringify(snapshot));
    const originalNow = Date.now;
    Date.now = () => chain.deadlineAt + 1;
    try {
      await state.restart();
      await state.call("unknown-operation", "unknown-replay", { agent_bridge_collaboration: chain });
    } finally { Date.now = originalNow; }
    assert.equal(state.sent.at(-1)?.payload.execution_state, "unknown");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});


test("宿主在 handler 之前拒绝调用时记录未执行", async () => {
  const state = await fixture(false, true, [definition], true);
  try {
    await state.proveOwner();
    await state.call("host-rejected", "host-rejected-call", { agent_bridge_collaboration: collaborationChain() });
    const [entry] = await state.pending();
    state.setHostFailure(new Error("宿主目标已不可用"));
    const result = await state.confirm(entry);
    assert.equal(result.body.result.execution_state, "not_executed");
    assert.equal(state.executions(), 0);
  } finally { await state.close(); }
});


test("AUN Ability 正常 handler 完成后释放 deadline 计时器和上游监听", async t => {
  const state = await fixture(false, true, [definition], true);
  const originalSet = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let created = 0;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const timer = originalSet(callback, ms, ...args); if (ms && ms >= 60_000 - 10_000 && ms <= 60_000) { timers.add(timer); created++; } return timer;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => { timers.delete(timer); originalClear(timer); }) as typeof clearTimeout);
  try {
    await state.proveOwner();
    const chain = collaborationChain(Date.now() + 60_000);
    await state.call("dispose-deadline", "dispose-call", { agent_bridge_collaboration: chain });
    const [entry] = await state.pending();
    const upstream = new AbortController();
    const listeners = getEventListeners(upstream.signal, "abort").length;
    await state.confirmWithSignal(entry, upstream.signal);
    assert.ok(created > 0, "必须实际创建过截止计时器");
    assert.equal(timers.size, 0);
    assert.equal(getEventListeners(upstream.signal, "abort").length, listeners);
    assert.equal(upstream.signal.aborted, false);
  } finally { for (const timer of timers) originalClear(timer); await state.close(); }
});
