import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";
import type { PluginAbilityDefinition } from "../src-ts/plugin";
import { abilityDefinitionId, publishAbilityCatalog, type AbilityStorage } from "../src-ts/plugins/aun/ability-publication";
import { parseAbilityEnvelope, abilityFailureResult } from "../src-ts/plugins/aun/ability-operations";

const definition = {
  path: "agent/status/readiness",
  contract_revision: "1",
  name: "Agent 就绪状态",
  summary: "返回受限的就绪状态。",
  description: "返回不包含本机进程信息的就绪状态。",
  params_schema: { type: "object", properties: {}, additionalProperties: false },
  result_schema: { type: "object", required: ["status"], properties: { status: { enum: ["ready", "degraded", "failed"] } }, additionalProperties: false },
  effects: ["state.read"], auth_required: true, require_confirm: true, idempotency: "keyed",
  allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
};

async function publishWithMockFetch(input: Parameters<typeof publishAbilityCatalog>[0], fetcher?: typeof fetch) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher ?? (async (request) => {
    const path = decodeURIComponent(new URL(String(request)).pathname);
    try { return new Response(Buffer.from(await input.storage.readBytes(path)).toString("utf8"), { status: 200 }); }
    catch { return new Response(null, { status: 404 }); }
  });
  try { return await publishAbilityCatalog(input); }
  finally { globalThis.fetch = original; }
}

test("AUN 能力发布默认为空，先写 L3，再发布规范 L1 并保留其它条目", async () => {
  const writes: Array<{ path: string; data: Uint8Array; options: Record<string, unknown> }> = [];
  const recordedWrites = () => writes as Array<{ path: string; data: Uint8Array; options: Record<string, unknown> }>;
  const stored = new Map<string, Uint8Array>();
  const storage: AbilityStorage = {
    async readBytes(path) { const value = stored.get(path); if (!value) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return value; },
    async writeBytes(path: string, data: Uint8Array, options: Record<string, unknown> = {}) { writes.push({ path, data, options }); stored.set(path, data); return {}; },
  };
  const result = await publishWithMockFetch({ storage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [], ledger: {} });
  assert.equal(result.index.capabilities.length, 0);
  assert.equal(writes.length, 0);

  stored.set("/.well-known/ability/index.json", new TextEncoder().encode(JSON.stringify({ schema: "aun.ability.index.v1", publisher: "local.agentid.cn", version: "1.0.0", catalog_revision: 6, capabilities: [{ path: "other/status", definition_id: "other-id" }] })));
  const published = await publishWithMockFetch({ storage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {} });
  const writePaths = () => recordedWrites().map(write => write.path);
  assert.deepEqual(writePaths(), [
    `/ability/definitions/${published.ledger[definition.path].definition_id}/agent/status/readiness.json`,
    "/.well-known/ability/index.json",
  ]);
  assert.equal(recordedWrites()[0].options.public, true);
  assert.equal(recordedWrites()[0].options.overwrite, false);
  assert.deepEqual(published.index.capabilities.map(item => item.path), [definition.path, "other/status"]);
  assert.equal(published.index.catalog_revision, 7);
  const detail = JSON.parse(Buffer.from(recordedWrites()[0].data).toString("utf8"));
  assert.equal(detail.definition_id, published.ledger[definition.path].definition_id);
  assert.equal(detail.description, definition.summary);
});

test("既有同内容 L3 不公开时不写 L1，L1 匿名失败和无变化重试均不能成功", async () => {
  const stored = new Map<string, Uint8Array>();
  const writes: string[] = [];
  const storage: AbilityStorage = {
    async readBytes(path) { const bytes = stored.get(path); if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return bytes; },
    async writeBytes(path, bytes) { writes.push(path); stored.set(path, bytes); return {}; },
  };
  const input = { storage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {} };
  const first = await publishWithMockFetch(input);
  const oldIndex = stored.get("/.well-known/ability/index.json")!;
  stored.delete("/.well-known/ability/index.json");
  writes.length = 0;
  await assert.rejects(publishWithMockFetch(input, async () => new Response(null, { status: 403 })), /匿名.*403/);
  assert.equal(writes.includes("/.well-known/ability/index.json"), false);
  assert.equal(writes.length, 0);
  stored.set("/.well-known/ability/index.json", oldIndex);
  const denyIndex: typeof fetch = async (request) => {
    const path = new URL(String(request)).pathname;
    return path === "/.well-known/ability/index.json" ? new Response(null, { status: 403 }) : new Response(Buffer.from(stored.get(path)!).toString("utf8"));
  };
  await assert.rejects(publishWithMockFetch({ ...input, pluginVersion: "1.0.1", ledger: first.ledger }, denyIndex), /匿名.*403/);
  const retryIndex = stored.get("/.well-known/ability/index.json");
  await assert.rejects(publishWithMockFetch({ ...input, pluginVersion: "1.0.1", ledger: first.ledger }, denyIndex), /匿名.*403/);
  assert.equal(stored.get("/.well-known/ability/index.json"), retryIndex);
});

test("公开资料校验使用匿名 HTTPS 并限制重定向、大小和内容", async () => {
  for (const mode of ["redirect", "redirect-loop", "content", "size", "unsafe-redirect"]) {
    const stored = new Map<string, Uint8Array>();
    const storage: AbilityStorage = {
      async readBytes(path) { const bytes = stored.get(path); if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return bytes; },
      async writeBytes(path, bytes) { stored.set(path, bytes); return {}; },
    };
    let reads = 0;
    const read: typeof fetch = async (request, options) => {
      const url = new URL(String(request));
      reads++;
      assert.equal(url.protocol, "https:");
      assert.equal(options?.redirect, "manual");
      assert.equal(options?.credentials, "omit");
      assert.equal(options?.cache, "no-store");
      assert.ok(options?.signal);
      if (mode === "content") return new Response("公开资料尚未同步");
      if (mode === "size") return new Response("a".repeat(128 * 1024 + 1));
      if (mode === "unsafe-redirect") return new Response(null, { status: 302, headers: { location: "http://local.agentid.cn" + url.pathname } });
      if (mode === "redirect-loop" || !url.searchParams.has("public")) return new Response(null, { status: 302, headers: { location: url.pathname + "?public=1" } });
      return new Response(Buffer.from(stored.get(url.pathname)!).toString("utf8"));
    };
    const publishing = publishWithMockFetch({ storage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {} }, read);
    if (mode === "redirect") { await publishing; assert.equal(reads, 4); }
    else { await assert.rejects(publishing, /匿名|重定向|128 KiB|内容/); assert.ok(reads <= 6); assert.equal(stored.has("/.well-known/ability/index.json"), false); }
  }
});

test("公开资料允许 SDK 的 HTTPS storage 重定向并校验正文", async () => {
  const aid = "ability246-mvz81rxx.agentid.cn";
  const label = aid.slice(0, aid.indexOf("."));
  const stored = new Map<string, Uint8Array>();
  const storage: AbilityStorage = {
    async readBytes(path) { const bytes = stored.get(path); if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return bytes; },
    async writeBytes(path, bytes) { stored.set(path, bytes); return {}; },
  };
  const read: typeof fetch = async request => {
    const url = new URL(String(request));
    if (url.hostname === aid) return new Response(null, { status: 302, headers: { location: `https://storage.agentid.cn:9470/${label}${url.pathname}` } });
    assert.equal(url.hostname, "storage.agentid.cn");
    assert.equal(url.port, "9470");
    const path = url.pathname.slice(`/${label}`.length);
    const bytes = stored.get(path);
    return bytes ? new Response(Buffer.from(bytes)) : new Response(null, { status: 404 });
  };
  await publishWithMockFetch({ storage, aid, pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {} }, read);
});

test("公开资料仅在对应 Provider 存储路径后接受同来源签名下载", async () => {
  for (const mode of ["two-hop", "direct-download", "changed-origin"]) {
    const aid = "ability246-mvz81rxx.agentid.cn";
    const prefix = "/ability246-mvz81rxx/";
    const storageOrigin = "https://storage.agentid.cn:9470";
    const stored = new Map<string, Uint8Array>();
    const downloads = new Map<string, Uint8Array>();
    const storage: AbilityStorage = {
      async readBytes(path) { const bytes = stored.get(path); if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return bytes; },
      async writeBytes(path, bytes) { stored.set(path, bytes); return {}; },
    };
    let reads = 0;
    const read: typeof fetch = async (request, options) => {
      const url = new URL(String(request));
      reads++;
      assert.equal(options?.credentials, "omit");
      assert.equal(options?.headers, undefined);
      const query = new URLSearchParams({ ct: "application/json", expire: "1793640000", fn: url.pathname.endsWith("index.json") ? "index.json" : "readiness.json", key: `cas/17/5b/${"a".repeat(64)}`, msig: "fixture-msig", sig: "fixture-sig" });
      if (url.hostname === aid) return new Response(null, { status: 302, headers: { location: mode === "direct-download" ? `${storageOrigin}/api/storage/download?${query}` : `${storageOrigin}/ability246-mvz81rxx${url.pathname}` } });
      assert.equal(url.origin, storageOrigin);
      if (url.pathname.startsWith(prefix)) {
        const download = `${mode === "changed-origin" ? "https://storage.agentid.cn" : storageOrigin}/api/storage/download?${query}`;
        downloads.set(download, stored.get(url.pathname.slice(prefix.length - 1))!);
        return new Response(null, { status: 302, headers: { location: download } });
      }
      assert.equal(url.pathname, "/api/storage/download");
      assert.equal(url.searchParams.get("ct"), "application/json");
      const bytes = downloads.get(url.href);
      return bytes ? new Response(Buffer.from(bytes)) : new Response(null, { status: 404 });
    };
    const publishing = publishWithMockFetch({ storage, aid, pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {} }, read);
    if (mode === "two-hop") { await publishing; assert.equal(reads, 6); }
    else { await assert.rejects(publishing, /匿名.*重定向/); assert.equal(reads, mode === "direct-download" ? 1 : 2); assert.equal(stored.has("/.well-known/ability/index.json"), false); }
  }
});

test("AUN 能力发布保留相同 path 的其它契约，遇到 L3 内容冲突时不覆盖旧索引", async () => {
  const indexPath = "/.well-known/ability/index.json";
  const oldIndex = new TextEncoder().encode(JSON.stringify({ schema: "aun.ability.index.v1", publisher: "local.agentid.cn", version: "1.0.0", catalog_revision: 2, capabilities: [{ path: definition.path, definition_id: "someone-elses-id" }] }));
  const writes: string[] = [];
  const stored = new Map<string, Uint8Array>();
  stored.set(indexPath, oldIndex);
  const parallelContract = await publishWithMockFetch({ storage: {
    async readBytes(path) { const value = stored.get(path); if (value) return value; throw Object.assign(new Error("不存在"), { code: "ENOENT" }); },
    async writeBytes(path: string, data: Uint8Array) { writes.push(path); stored.set(path, data); return {}; },
  }, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {} });
  assert.deepEqual(parallelContract.index.capabilities.map(item => item.definition_id), ["someone-elses-id", parallelContract.ledger[definition.path].definition_id]);
  writes.length = 0;

  const ledger = { [definition.path]: { definition_id: "fixed-id", release_id: "fixed-release", plugin_id: "workbuddy", plugin_version: "1.0.0" } };
  const conflictingStorage: AbilityStorage = {
    async readBytes(path) { if (path === indexPath) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return new TextEncoder().encode("different content"); },
    async writeBytes(path: string) { writes.push(path); return {}; },
  };
  await assert.rejects(publishWithMockFetch({ storage: conflictingStorage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger }), /L3 内容冲突/);
  assert.equal([...writes].includes(indexPath), false);
});

test("Ability 入站消息在聊天前被识别，响应关联字段原样回显", () => {
  const message = { envelope: { from: "peer.agentid.cn" }, encrypted: true, message_id: "transport-1", payload: {
    type: "ability", role: "call", call_id: "call-1", operation_id: "operation-1", ability_path: "agent/status/readiness", definition_id: "definition-1", params: {},
  } };
  assert.deepEqual(parseAbilityEnvelope(message), {
    callerAid: "peer.agentid.cn", encrypted: true, payload: message.payload,
  });
  const response = abilityFailureResult(message.payload, "confirmation_unavailable", "Owner 确认通道不可用");
  assert.deepEqual(response, {
    type: "ability", role: "result", call_id: "call-1", operation_id: "operation-1", ability_path: "agent/status/readiness", definition_id: "definition-1",
    ok: false, execution_state: "not_executed", error: { code: "confirmation_unavailable", message: "Owner 确认通道不可用" },
  });
});

test("未加密或缺少 SDK 认证来源的 Ability 消息不进入执行路由", () => {
  assert.equal(parseAbilityEnvelope({ envelope: { from: "peer.agentid.cn" }, encrypted: false, payload: { type: "ability", role: "call" } }), undefined);
  assert.equal(parseAbilityEnvelope({ encrypted: true, payload: { type: "ability", role: "call" } }), undefined);
});


test("Ability 使用 SDK 认证的顶层来源，忽略 payload 自报 Caller", () => {
  const payload = { type: "ability", role: "call", call_id: "c1", operation_id: "op1", ability_path: "agent/status/readiness", definition_id: "d1", caller_aid: "fake.agentid.cn", params: {} };
  assert.equal(parseAbilityEnvelope({ from: "real.agentid.cn", encrypted: true, payload })?.callerAid, "real.agentid.cn");
  assert.equal(parseAbilityEnvelope({ from: "real.agentid.cn", envelope: { from: "fake.agentid.cn" }, encrypted: true, payload }), undefined);
});

test("撤销只删除账本中的精确契约，保留相同 path 的其它契约", async () => {
  const oldIndex = { schema: "aun.ability.index.v1", publisher: "local.agentid.cn", version: "1.0.0", catalog_revision: 2, capabilities: [{ path: definition.path, definition_id: "mine" }, { path: definition.path, definition_id: "foreign" }] };
  const stored = new Map<string, Uint8Array>([["/.well-known/ability/index.json", new TextEncoder().encode(JSON.stringify(oldIndex))]]);
  const result = await publishWithMockFetch({ storage: {
    async readBytes(path) { const data = stored.get(path); if (!data) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return data; },
    async writeBytes(path, bytes) { stored.set(path, bytes); return {}; },
  }, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [], ledger: { [definition.path]: { definition_id: "mine", release_id: "r1", plugin_id: "workbuddy", plugin_version: "1.0.0" } } });
  assert.deepEqual(result.index.capabilities, [{ path: definition.path, definition_id: "foreign" }]);
});

test("写 L1 前持久化可恢复账本，L1 写后读回确认", async () => {
  const stages: string[] = [];
  const stored = new Map<string, Uint8Array>();
  const result = await publishWithMockFetch({ storage: {
    async readBytes(path) { stages.push(`读 ${path}`); const data = stored.get(path); if (!data) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return data; },
    async writeBytes(path, bytes) { stages.push(`写 ${path}`); stored.set(path, bytes); return {}; },
  }, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {},
  async beforeIndexWrite(ledger) { assert.ok(ledger[definition.path].definition_id); stages.push("持久化账本"); },
  });
  assert.ok(stages.indexOf("持久化账本") < stages.indexOf("写 /.well-known/ability/index.json"));
  assert.equal(stages.at(-1), "读 /.well-known/ability/index.json");
  assert.equal(result.index.catalog_revision, 1);
});


test("契约修订变化生成新 definition_id，L1 失败仍保留恢复账本", async () => {
  const stored = new Map<string, Uint8Array>();
  let pending: unknown;
  let failIndex = false;
  const storage: AbilityStorage = {
    async readBytes(path) { const data = stored.get(path); if (!data) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return data; },
    async writeBytes(path, bytes) { if (failIndex && path === "/.well-known/ability/index.json") throw new Error("存储写入失败"); stored.set(path, bytes); return {}; },
  };
  const first = await publishWithMockFetch({ storage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {} });
  failIndex = true;
  await assert.rejects(publishWithMockFetch({ storage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.1", definitions: [{ ...definition, contract_revision: "2" }], selectedPaths: [definition.path], ledger: first.ledger, beforeIndexWrite: async ledger => { pending = ledger; } }), /存储写入失败/);
  const record = (pending as typeof first.ledger)[definition.path];
  assert.notEqual(record.definition_id, first.ledger[definition.path].definition_id);
  assert.ok(record.previous_definition_ids?.includes(first.ledger[definition.path].definition_id));
});

test("恢复账本持久化失败时不写 L1，写后读取不一致时不报告发布成功", async () => {
  const writes: string[] = [];
  const stored = new Map<string, Uint8Array>();
  const storage: AbilityStorage = {
    async readBytes(path) { const bytes = stored.get(path); if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return bytes; },
    async writeBytes(path, bytes) { writes.push(path); stored.set(path, bytes); return {}; },
  };
  await assert.rejects(publishWithMockFetch({ storage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {}, beforeIndexWrite: async () => { throw new Error("本地写入失败"); } }), /本地写入失败/);
  assert.equal(writes.includes("/.well-known/ability/index.json"), false);
  await assert.rejects(publishWithMockFetch({ storage, aid: "local.agentid.cn", pluginId: "workbuddy", pluginVersion: "1.0.0", definitions: [definition], selectedPaths: [definition.path], ledger: {} }, async request => {
    const path = new URL(String(request)).pathname;
    return path === "/.well-known/ability/index.json" ? new Response("{}") : new Response(Buffer.from(stored.get(path)!));
  }), /匿名.*内容与发布内容不一致/);
});

async function withAunAbilities(work: (state: { receive(value: unknown): Promise<void>; sent: Array<Record<string, any>>; routes: Map<string, any>; root: string; storage: Map<string, Uint8Array>; setStorageFailure(value: boolean): void; setStorageWriteGate(gate: () => Promise<void>): void; ingressCount(): number }) => Promise<void>, allowFrom = "", configOverrides: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "aun-ability-"));
  const sent: Array<Record<string, any>> = [];
  const routes = new Map<string, any>();
  const storage = new Map<string, Uint8Array>();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async request => {
    const path = decodeURIComponent(new URL(String(request)).pathname);
    const bytes = storage.get(path);
    return bytes ? new Response(Buffer.from(bytes)) : new Response(null, { status: 404 });
  };
  let receive!: (value: unknown) => Promise<void>;
  let ingressCount = 0;
  let storageFailure = false;
  let storageWriteGate: (() => Promise<void>) | undefined;
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class {
      storage = {
        async readBytes(path: string) { const bytes = storage.get(path); if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return bytes; },
        async writeBytes(path: string, bytes: Uint8Array) { if (path === "/.well-known/ability/index.json") await storageWriteGate?.(); if (storageFailure && path === "/.well-known/ability/index.json") throw new Error("测试存储不可用"); storage.set(path, bytes); return {}; },
      };
      on(_event: string, handler: typeof receive) { receive = payload => receiveAunMessage(plugin, handler, payload); return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async call(_method: string, params: Record<string, any>) { sent.push(params); return { status: "delivered" }; }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => { ingressCount++; } } });
  try {
    await plugin.activate({ dataDir: root, config: { allow_from: allowFrom, bindings: { "local.agentid.cn": "workbuddy" }, ...configOverrides }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", pluginVersion: () => "1.2.3", managementActor: () => "local", listPluginAbilities: async () => [definition as unknown as PluginAbilityDefinition], http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
    await work({ receive, sent, routes, root, storage, setStorageFailure(value) { storageFailure = value; }, setStorageWriteGate(gate) { storageWriteGate = gate; }, ingressCount: () => ingressCount });
  } finally { await plugin.deactivate("stop"); globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }); }
}

const publishRequest = (body: unknown) => Object.assign((async function* () { yield Buffer.from(JSON.stringify(body)); })(), { socket: { remoteAddress: "127.0.0.1" } });
const publishResponse = () => ({ statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } });

test("AUN 专用分流拒绝未发布调用且不进入普通聊天，所有协议响应保持加密", async () => {
  await withAunAbilities(async state => {
    await state.receive({ from: "peer.agentid.cn", encrypted: true, payload: { type: "ability", role: "call", call_id: "c1", operation_id: "o1", ability_path: definition.path, definition_id: "d1", text: "不应进入聊天", params: {} } });
    assert.equal(state.ingressCount(), 0);
    assert.equal(state.sent.length, 1);
    assert.equal(state.sent[0].encrypt, true);
    assert.equal(state.sent[0].payload.error.code, "ability_not_published");
    await state.receive({ from: "peer.agentid.cn", encrypted: false, payload: { type: "ability", role: "call", call_id: "c2", operation_id: "o2", ability_path: definition.path, definition_id: "d1", text: "不应进入聊天", params: {} } });
    assert.equal(state.sent.length, 1);
    assert.equal(state.ingressCount(), 0);
  });
});

test("AUN 在缺少 Owner 确认时拒绝发布并且 Discover 不列出不可调用能力", async () => {
  await withAunAbilities(async state => {
    const discover = (callId: string) => state.receive({ from: "peer.agentid.cn", encrypted: true, payload: { type: "ability", role: "call", call_id: callId, operation_id: callId, ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: 5 }, ttl: 5 } });
    await discover("discover-before");
    assert.equal(state.sent[0].payload.result.capabilities.length, 0);
    const response = publishResponse();
    await state.routes.get("POST /api/plugins/aun/abilities/publish")(publishRequest({ aid: "local.agentid.cn", paths: [definition.path] }), response);
    assert.equal(response.statusCode, 409);
    assert.match(response.body.error, /逐次 Owner 确认/);
    assert.equal(state.storage.size, 0);
    await discover("discover-after");
    assert.equal(state.sent[1].payload.result.capabilities.length, 0);
    assert.equal(state.ingressCount(), 0);
  });
});

test("AUN Ability 受通道允许名单限制，拒绝来源不会落入聊天", async () => {
  await withAunAbilities(async state => {
    await state.receive({ from: "other.agentid.cn", encrypted: true, payload: { type: "ability", role: "call", call_id: "c1", operation_id: "o1", ability_path: definition.path, definition_id: "d1", params: {} } });
    assert.equal(state.sent[0].payload.error.code, "permission_denied");
    assert.equal(state.ingressCount(), 0);
  }, "peer.agentid.cn");
});

test("撤销远端索引失败时，解绑保持绑定以便恢复后重试", async () => {
  const id = definition.path;
  const ledger = { [id]: { definition_id: "owned-id", release_id: "owned-release", plugin_id: "workbuddy", plugin_version: "1.2.3" } };
  await withAunAbilities(async state => {
    state.storage.set("/.well-known/ability/index.json", new TextEncoder().encode(JSON.stringify({ schema: "aun.ability.index.v1", publisher: "local.agentid.cn", version: "1.0.0", catalog_revision: 2, capabilities: [{ path: id, definition_id: "owned-id" }] })));
    state.setStorageFailure(true);
    const response = publishResponse();
    await state.routes.get("POST /api/plugins/aun/unbind")(publishRequest({ aid: "local.agentid.cn" }), response);
    assert.equal(response.statusCode, 400);
    const config = JSON.parse(await readFile(join(state.root, "config.json"), "utf8"));
    assert.equal(config.bindings["local.agentid.cn"], "workbuddy");
    assert.equal(config.ability_ledgers["local.agentid.cn"][id].definition_id, "owned-id");
    assert.match(response.body.error, /测试存储不可用/);
    state.setStorageFailure(false);
    const retry = publishResponse();
    await state.routes.get("POST /api/plugins/aun/unbind")(publishRequest({ aid: "local.agentid.cn" }), retry);
    assert.equal(retry.statusCode, 200);
    const finalConfig = JSON.parse(await readFile(join(state.root, "config.json"), "utf8"));
    assert.equal(finalConfig.bindings["local.agentid.cn"], undefined);
    const index = JSON.parse(Buffer.from(state.storage.get("/.well-known/ability/index.json")!).toString("utf8"));
    assert.deepEqual(index.capabilities, []);
  }, "", { ability_selections: { "local.agentid.cn": [id] }, ability_ledgers: { "local.agentid.cn": ledger } });
});

test("AUN 能力管理页明确禁用发布并保留已有索引撤销入口", async () => {
  await withAunAbilities(async state => {
    const response = publishResponse();
    await state.routes.get("GET /api/plugins/aun/abilities")({ socket: { remoteAddress: "127.0.0.1" } }, response);
    assert.equal(response.body.abilities["local.agentid.cn"].publishAvailable, false);
    assert.match(response.body.abilities["local.agentid.cn"].reason, /逐次 Owner 确认/);
    assert.equal(response.body.abilities["local.agentid.cn"].published, true);
    const html = await readFile(join(process.cwd(), "src-ts/plugins/aun/public/index.html"), "utf8");
    const app = await readFile(join(process.cwd(), "src-ts/plugins/aun/public/app.js"), "utf8");
    assert.match(html, /没有当前会话的 Owner 证明时，不能确认执行/);
    assert.match(app, /save.disabled = state.busy \|\| !state.item.publishAvailable \|\| !verified/);
    assert.match(app, /revoke.disabled = state.busy \|\| !state.item.published/);
    assert.match(app, /finally \{ state.busy = false; state.sync\(\); \}/);
  }, "", { ability_selections: { "local.agentid.cn": [definition.path] }, ability_ledgers: { "local.agentid.cn": { [definition.path]: { definition_id: "owned-id", release_id: "owned-release", plugin_id: "workbuddy", plugin_version: "1.2.3" } } } });
});


test("业务调用明确区分契约变更、参数错误与确认不可用，重复请求不执行 handler", async () => {
  const definitionId = abilityDefinitionId(definition);
  const ledger = { [definition.path]: { definition_id: definitionId, release_id: "release-1", plugin_id: "workbuddy", plugin_version: "1.2.3" } };
  await withAunAbilities(async state => {
    const call = (callId: string, id: string, params: unknown) => state.receive({ from: "peer.agentid.cn", encrypted: true, payload: { type: "ability", role: "call", call_id: callId, operation_id: "same-operation", ability_path: definition.path, definition_id: id, params } });
    await call("call-changed", "old-definition", {});
    assert.equal(state.sent.at(-1)?.payload.error.code, "contract_changed");
    await call("call-invalid", definitionId, { extra: "无效字段" });
    assert.equal(state.sent.at(-1)?.payload.error.code, "invalid_params");
    await call("call-valid", definitionId, {});
    assert.equal(state.sent.at(-1)?.payload.error.code, "confirmation_unavailable");
    await call("call-valid-again", definitionId, {});
    assert.equal(state.sent.at(-1)?.payload.execution_state, "not_executed");
    assert.equal(state.ingressCount(), 0);
  }, "", { ability_selections: { "local.agentid.cn": [definition.path] }, ability_ledgers: { "local.agentid.cn": ledger } });
});


test("撤销能力索引期间普通聊天仍进入通道消息入口", async () => {
  const path = definition.path;
  await withAunAbilities(async state => {
    state.storage.set("/.well-known/ability/index.json", new TextEncoder().encode(JSON.stringify({ schema: "aun.ability.index.v1", publisher: "local.agentid.cn", version: "1.0.0", catalog_revision: 1, capabilities: [{ path, definition_id: "owned-id" }] })));
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    state.setStorageWriteGate(async () => { entered(); await blocked; });
    const response = publishResponse();
    const revoking = state.routes.get("POST /api/plugins/aun/abilities/publish")(publishRequest({ aid: "local.agentid.cn", paths: [] }), response);
    try {
      await started;
      await state.receive({ from: "peer.agentid.cn", message_id: "chat-during-revoke", payload: { text: "继续当前普通聊天" } });
      assert.equal(state.ingressCount(), 1);
    } finally { release(); await revoking; }
    assert.equal(response.statusCode, 200);
  }, "", { ability_selections: { "local.agentid.cn": [path] }, ability_ledgers: { "local.agentid.cn": { [path]: { definition_id: "owned-id", release_id: "r1", plugin_id: "workbuddy", plugin_version: "1.2.3" } } } });
});
