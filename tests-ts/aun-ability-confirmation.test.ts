import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Ajv2020 from "ajv/dist/2020";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";
import { abilityDefinitionId } from "../src-ts/plugins/aun/ability-publication";
import type { PluginAbilityDefinition } from "../src-ts/plugin";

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

async function fixture(corruptStore = false) {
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
  let executions = 0;
  let failSend = false;
  let failOwnerNotice = false;
  let chats = 0;
  let definitionReads = 0;
  let blockingRead = 0;
  let releaseDefinitionRead!: () => void;
  let enteredDefinitionRead!: () => void;
  let definitionReadEntered: Promise<void> | undefined;
  let definitionReadGate: Promise<void> | undefined;
  let handlerStartEntered: Promise<void> | undefined;
  let handlerStartGate: Promise<void> | undefined;
  let enteredHandlerStart!: () => void;
  let releaseHandlerStart!: () => void;
  let handler: () => Promise<unknown> = async () => ({ status: "ready" });
  let plugin = new AunPlugin({ sdk: {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: providerAid }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class {
      storage = { async readBytes(path: string) { const bytes = storage.get(path); if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return bytes; }, async writeBytes(path: string, bytes: Uint8Array) { storage.set(path, bytes); return {}; } };
      on(_event: string, listener: typeof receive) { receive = payload => receiveAunMessage(plugin, listener, payload); return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async call(_method: string, params: Record<string, any>) { if (failSend || failOwnerNotice && params.to === ownerAid) throw new Error("测试回投失败"); sent.push(params); return { status: "delivered" }; }
    },
  } as unknown as AunSdk, ingress: { publish: async () => { chats++; } } });
  const config = { aun_path: join(root, "aun"), bindings: { [providerAid]: "workbuddy" }, ability_owners: { [providerAid]: ownerAid }, ability_selections: { [providerAid]: [definition.path] }, ability_ledgers: { [providerAid]: { [definition.path]: { definition_id: definitionId, release_id: "发布一", plugin_id: "workbuddy", plugin_version: "1.0.0" } } } };
  const activate = async () => {
    let activeConfig = config;
    try { activeConfig = JSON.parse(await readFile(join(root, "config.json"), "utf8")); } catch { /* 首次启动使用测试配置 */ }
    await plugin.activate({
      dataDir: root, config: activeConfig, logger: { info() {}, warn(message: string, details: Record<string, unknown>) { warnings.push({ message, details }); }, error() {} }, callPlugin: async () => ({ text: "" }),
      pluginStatus: () => "ready", pluginVersion: () => "1.0.0", managementActor: () => actor ? "local" : undefined,
      managementSession: () => actor ? { id: sessionId, expiresAt: Date.now() + 60_000 } : undefined,
      listPluginAbilities: async () => { definitionReads++; if (definitionReads === blockingRead) { enteredDefinitionRead(); await definitionReadGate; } return [definition]; }, callPluginAbility: async (id: string, path: string, params: unknown, invocation: any) => {
        assert.equal(id, "workbuddy"); assert.equal(path, definition.path); assert.deepEqual(params, {}); assert.equal(invocation.providerAid, providerAid);
        if (handlerStartGate) { enteredHandlerStart(); await handlerStartGate; }
        invocation.beforeStart?.();
        executions++; return handler();
      }, http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
    } as any);
  };
  await activate();
  const http = async (method: string, path: string, body?: unknown) => {
    const route = routes.get(`${method} /api/plugins/aun/abilities${path}`);
    assert.ok(route, `缺少 Ability 管理路由：${method} ${path}`);
    const request = Object.assign((async function* () { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); })(), { socket: { remoteAddress: "127.0.0.1" } });
    const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(raw: string) { this.body = JSON.parse(raw); } };
    await route(request, response);
    return response;
  };
  return {
    root, plugin, sent, warnings, http, executions: () => executions, chats: () => chats,
    call: (operationId = "操作一", callId = operationId, overrides: Record<string, unknown> = {}) => receive({ from: callerAid, encrypted: true, payload: { type: "ability", role: "call", call_id: callId, operation_id: operationId, ability_path: definition.path, definition_id: definitionId, params: {}, sent_at: Date.now(), ttl: 60, ...overrides } }),
    receive: (value: unknown) => receive(value),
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
    setActor(value: boolean) { actor = value; }, setSession(value: string) { sessionId = value; },
    setSendFailure(value: boolean) { failSend = value; }, setOwnerNoticeFailure(value: boolean) { failOwnerNotice = value; }, setHandler(value: () => Promise<unknown>) { handler = value; },
    delayNextExecutionValidation() { blockingRead = definitionReads + 2; definitionReadGate = new Promise<void>(resolve => { releaseDefinitionRead = resolve; }); definitionReadEntered = new Promise<void>(resolve => { enteredDefinitionRead = resolve; }); },
    waitForExecutionValidation() { return definitionReadEntered; },
    releaseExecutionValidation() { releaseDefinitionRead?.(); },
    delayHandlerStart() { handlerStartGate = new Promise<void>(resolve => { releaseHandlerStart = resolve; }); handlerStartEntered = new Promise<void>(resolve => { enteredHandlerStart = resolve; }); },
    waitForHandlerStart() { return handlerStartEntered; },
    releaseHandlerStart() { releaseHandlerStart?.(); },
    async unbindAndBind() { await plugin.identity.unbind("workbuddy", providerAid, 0); await plugin.identity.bind("workbuddy", providerAid, 0); },
    async restart() { await plugin.deactivate("reload"); await activate(); },
    async close() { try { await plugin.deactivate("stop"); } finally { globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }); } },
  };
}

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
    assert.equal(capabilities[0].contract_revision, undefined);
    assert.equal(state.sent.some(item => item.to === ownerAid), false);
    assert.deepEqual(await state.pending(), []);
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
    for (const value of [callerAid, providerAid, definition.path, entry.operationId, "12 小时", "ABWeb", "待确认能力调用", "最晚启动"]) assert.ok(notices[0].payload.text.includes(value), value);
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
    assert.match(warning?.message ?? "", /失败.*ABWeb/);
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
