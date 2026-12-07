import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PluginAbilityDefinition, PluginAbilityInvocation, PluginContext } from "../src-ts/plugin";
import { PluginManager } from "../src-ts/plugin-manager";
import { setManagementActor } from "../src-ts/plugin-http-auth";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";

type Json = Record<string, any>;
const ownerAid = "owner.agentid.cn", abilityPath = "agent/status/readiness";
const definition: PluginAbilityDefinition = {
  path: abilityPath, name: "协作就绪检查", summary: "通过受控桌面任务返回文字结果。", contract_revision: "1",
  params_schema: { type: "object", additionalProperties: false },
  result_schema: { type: "object", required: ["text"], properties: { text: { type: "string" } }, additionalProperties: false },
  effects: ["state.read"], auth_required: true, require_confirm: true, idempotency: "keyed",
  allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600,
};

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "aun-collaboration-integration-"));
  const receivers = new Map<string, (value: unknown) => Promise<void>>(), storage = new Map<string, Uint8Array>();
  const sent: Json[] = [], hosts: Array<{ manager: PluginManager; key: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const bytes = storage.get(`${url.hostname}:${url.pathname}`);
    return bytes ? new Response(Buffer.from(bytes)) : new Response("不存在", { status: 404 });
  }) as typeof fetch;
  async function host(label: string, pluginId: "workbuddy" | "qwenwork") {
    const selfAid = `agent-${label}.agentid.cn`, managerAid = `manager-${label}.agentid.cn`;
    const directory = join(root, label), key = `collaboration-${randomUUID()}`;
    let context!: PluginContext;
    const invocations: PluginAbilityInvocation[] = [];
    let handler: (invocation: PluginAbilityInvocation) => Promise<{ text: string }> = async () => ({ text: "C 已完成" });
    const plugin = new AunPlugin({ sdk: {
      AIDStore: class {
        list() { return { ok: true, data: { identities: [selfAid, managerAid].map(aid => ({ aid })) } }; }
        load(aid: string) { return { ok: true, data: { aid } }; }
        async resolve(aid: string) { return { ok: true, data: {
          agent_md: { aid, verification: { status: "verified" }, content: `---\naid: ${aid}\ntype: agent\nowner: ${ownerAid}\nownership:\n  statement:\n    owner_aid: ${ownerAid}\n    sub_aid: ${aid}\n---\n` },
          ownership: { status: "consensus", sub_aid: aid, owner_aid: ownerAid, cached: false },
        } }; }
        close() {}
      },
      AUNClient: class {
        constructor(readonly aid: string) {}
        storage = {
          readBytes: async (path: string, options: Json = {}) => {
            const bytes = storage.get(`${options.owner ?? this.aid}:${path}`);
            if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" });
            return bytes.slice(options.offset ?? 0, options.limit === undefined ? undefined : (options.offset ?? 0) + options.limit);
          },
          writeBytes: async (path: string, bytes: Uint8Array) => { storage.set(`${this.aid}:${path}`, bytes); return {}; },
          stat: async (path: string, options: Json = {}) => {
            const bytes = storage.get(`${options.owner ?? this.aid}:${path}`);
            if (!bytes) throw Object.assign(new Error("不存在"), { code: "ENOENT" });
            return { type: "file", size: bytes.byteLength };
          },
        };
        on(event: string, listener: (value: unknown) => void | Promise<void>) {
          if (event === "message.received") receivers.set(this.aid, value => receiveAunMessage(plugin, listener, value));
          return { unsubscribe() {} };
        }
        async connect() {} async close() {}
        async checkOwnershipConsensus(aid = this.aid) { return { status: "consensus", sub_aid: aid, owner_aid: ownerAid, cached: false }; }
        async call(method: string, params: Json) {
          assert.equal(method, "message.send"); assert.equal(params.encrypt, true);
          assert.ok(!params.device_id || params.device_id === `device-${params.to}`);
          sent.push({ from: this.aid, ...structuredClone(params) });
          await receivers.get(params.to)?.({ from: this.aid, to: params.to, encrypted: true, sender_device_id: `device-${this.aid}`, payload: params.payload });
          return { status: "delivered" };
        }
      },
    } as unknown as AunSdk });
    const state = { aun: plugin, desktop: {
      async activate(value: PluginContext) { context = value; }, async deactivate() {}, async health() { return { status: "ready" }; },
      abilities: [{ definition, async handler(_params: unknown, invocation: PluginAbilityInvocation) { invocations.push(invocation); return handler(invocation); } }],
    }, manager: { async activate() {}, async deactivate() {}, async health() { return { status: "ready" }; } } };
    (globalThis as any)[key] = state;
    for (const id of ["aun", pluginId, "manager"]) {
      const dir = join(directory, "plugins", id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", type: id === "aun" ? "channel" : "agent", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), `module.exports=globalThis[${JSON.stringify(key)}][${JSON.stringify(id === pluginId ? "desktop" : id)}];`);
    }
    await mkdir(join(directory, "state", "aun"), { recursive: true });
    await writeFile(join(directory, "state", "aun", "config.json"), JSON.stringify({
      created_aids: [selfAid, managerAid], aun_path: join(directory, "aun"), root_ca_path: join(process.cwd(), "src-ts/plugins/aun/certs/root.crt"),
      bindings: { [selfAid]: pluginId, [managerAid]: "manager" }, ability_owners: { [selfAid]: ownerAid },
    }));
    const manager = new PluginManager({ pluginsDir: join(directory, "plugins"), stateDir: join(directory, "state") });
    hosts.push({ manager, key });
    await manager.discover();
    for (const id of [pluginId, "manager", "aun"]) await manager.start(id);
    const http = async (method: string, path: string, body?: unknown) => {
      const request = Object.assign((async function* () { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); })(), {
        method, url: `/api/plugins/aun/abilities${path}`, socket: { remoteAddress: "127.0.0.1" },
      }) as unknown as IncomingMessage;
      setManagementActor(request, "local", { id: `management-${label}`, expiresAt: Date.now() + 60_000 });
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(raw: string) { this.body = JSON.parse(raw); } };
      assert.equal(await manager.dispatchHttp(request, response as unknown as ServerResponse), true);
      assert.equal(response.statusCode, 200, JSON.stringify(response.body));
      return response.body;
    };
    await http("POST", "/owner-challenge", { aid: selfAid, ownerAid });
    await receivers.get(selfAid)!({ from: ownerAid, to: selfAid, encrypted: true, payload: { type: "text", text: "确认" } });
    await http("POST", "/publish", { aid: selfAid, paths: [abilityPath] });
    return { selfAid, managerAid, plugin, context: () => context, invocations, http,
      setHandler(value: typeof handler) { handler = value; },
      async approve() {
        const { operations } = await http("GET", "/pending");
        assert.equal(operations.length, 1);
        assert.equal(operations[0].state, "pending_confirmation");
        return http("POST", "/confirm", { key: operations[0].key, confirmationFingerprint: operations[0].confirmationFingerprint, approved: true });
      },
    };
  }
  return { host, sent, async close() {
    for (const { manager, key } of hosts.reverse()) {
      for (const id of manager.list().map(record => record.id)) if (manager.get(id)?.instance) await manager.stop(id);
      await manager.logs.flush(); delete (globalThis as any)[key];
    }
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  } };
}

test("真实宿主与 AUN 完成 A→B→C→B→A，每跳保留认证身份和父链且原请求查询不重跑", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const a = await f.host("a", "qwenwork"), b = await f.host("b", "workbuddy"), c = await f.host("c", "qwenwork");
    const evidenceA = { nativeSessionId: "native-a", toolCallId: "tool-a" }, evidenceB = { nativeSessionId: "native-b", toolCallId: "tool-b" };
    const portA = a.context().desktopCollaboration!, portB = b.context().desktopCollaboration!;
    await portA.bind(evidenceA.nativeSessionId);
    const own: any = await portA.execute(evidenceA, { action: "self" });
    assert.equal(own.data.selfAid, a.selfAid); assert.equal(own.data.managerAid, a.managerAid);
    const invoke = async (port: typeof portA, evidence: typeof evidenceA, providerAid: string) => {
      const discovery: any = await port.execute(evidence, { action: "discover", providerAid, abilityPath, windowSeconds: 1 });
      assert.equal(discovery.ok, true, JSON.stringify(discovery));
      const discoveryId = discovery.data.discovery_id;
      const devices: any = await port.execute(evidence, { action: "devices", providerAid, abilityPath, discoveryId });
      assert.equal(devices.ok, true); assert.equal(devices.data.devices[0].device_id, `device-${providerAid}`);
      return port.execute(evidence, { action: "call", providerAid, abilityPath, discoveryId, deviceId: `device-${providerAid}`, params: {}, timeoutSeconds: 20 }) as Promise<Json>;
    };
    let requestC!: string, enteredC!: () => void;
    const calledC = new Promise<void>(resolve => { enteredC = resolve; });
    b.setHandler(async invocation => {
      await portB.bind(evidenceB.nativeSessionId, invocation.aunExecution);
      const ownB: any = await portB.execute(evidenceB, { action: "self" });
      assert.equal(ownB.data.selfAid, b.selfAid);
      const called = await invoke(portB, evidenceB, c.selfAid);
      assert.equal(called.data.execution_state, "pending");
      requestC = called.data.request_id; enteredC();
      const result: any = await portB.execute(evidenceB, { action: "result", requestId: requestC, waitSeconds: 5 });
      assert.equal(result.ok, true, JSON.stringify(result));
      return { text: `B 收到：${result.data.result.text}` };
    });
    const initial = await invoke(portA, evidenceA, b.selfAid), requestB = initial.data.request_id;
    assert.equal(initial.data.execution_state, "pending");
    assert.equal(b.invocations.length, 0); assert.equal(c.invocations.length, 0);
    const approvalB = b.approve();
    void approvalB.catch(() => undefined);
    await Promise.race([calledC, approvalB.then(() => { throw new Error("B 未发出对子任务 C 的调用"); })]);
    assert.equal(b.invocations.length, 1); assert.equal(c.invocations.length, 0);
    await c.approve(); await approvalB;
    const completed: any = await portA.execute(evidenceA, { action: "result", requestId: requestB });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.deepEqual(completed.data.result, { text: "B 收到：C 已完成" });

    const calls = f.sent.filter(item => item.payload.type === "ability" && item.payload.role === "call" && item.payload.ability_path === abilityPath);
    assert.equal(calls.length, 2);
    for (const [index, provider, caller, request] of [[0, b, a, requestB], [1, c, b, requestC]] as const) {
      const wire = calls[index], invocation = provider.invocations[0], execution = invocation.aunExecution!;
      assert.equal(wire.from, caller.selfAid); assert.equal(wire.to, provider.selfAid);
      assert.equal(wire.device_id, `device-${provider.selfAid}`); assert.deepEqual(wire.payload.params, {});
      assert.equal(invocation.callerAid, caller.selfAid); assert.equal(invocation.providerAid, provider.selfAid);
      assert.equal(execution.callerAid, caller.selfAid); assert.equal(execution.providerAid, provider.selfAid); assert.equal(execution.requestId, request);
      assert.deepEqual(execution.chain, wire.payload.agent_bridge_collaboration);
      assert.equal(execution.chain!.rootRequestId, requestB); assert.equal(execution.chain!.parentRequestId, requestB);
      assert.deepEqual(execution.chain!.ancestors, index === 0 ? [a.selfAid] : [a.selfAid, b.selfAid]);
      assert.equal(execution.chain!.maxDepth, 3); assert.ok(execution.chain!.deadlineAt > Date.now());
      assert.equal(execution.chain!.deadlineAt, calls[0].payload.agent_bridge_collaboration.deadlineAt);
      assert.ok(execution.chain!.deadlineAt <= calls[0].payload.sent_at + 600_000);
    }
    const results = f.sent.filter(item => item.payload.type === "ability" && item.payload.role === "result" && item.payload.ability_path === abilityPath);
    assert.deepEqual(results.map(item => [item.from, item.to, item.payload.call_id]), [[c.selfAid, b.selfAid, requestC], [b.selfAid, a.selfAid, requestB]]);
    const sendsBeforeQuery = f.sent.length;
    assert.equal((await portA.execute(evidenceA, { action: "result", requestId: requestB }) as Json).ok, true);
    assert.equal((await portB.execute(evidenceB, { action: "result", requestId: requestC }) as Json).ok, true);
    const otherSession = { nativeSessionId: "native-a-other", toolCallId: "tool-a-other" };
    await portA.bind(otherSession.nativeSessionId);
    assert.equal((await portA.execute(otherSession, { action: "result", requestId: requestB }) as Json).ok, false);
    assert.equal(f.sent.length, sendsBeforeQuery); assert.equal(b.invocations.length, 1); assert.equal(c.invocations.length, 1);
  } finally { await f.close(); }
});
