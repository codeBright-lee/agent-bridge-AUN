import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import type { ChannelMessage } from "../src-ts/channel";

function context(dataDir: string, config: Record<string, unknown>, routes: Array<unknown> = []) {
  return {
    dataDir,
    config,
    logger: { info() {}, warn() {}, error() {} },
    http: { register(route: unknown) { routes.push(route); return () => undefined; }, unregister() {} },
  };
}

test("AUN plugin stays degraded until an AID is configured", async () => {
  const plugin = new AunPlugin({ sdk: fakeSdk() });
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  try {
    await plugin.activate(context(root, {}));
    assert.equal((await plugin.health()).status, "degraded");
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN plugin rejects invalid configuration before creating a store", async () => {
  const plugin = new AunPlugin({ sdk: fakeSdk() });
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  try {
    await assert.rejects(() => plugin.activate(context(root, { verify_ssl: "false" })), /verify_ssl/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AID route registers an identity, persists config, and hides key material", async () => {
  const calls: string[] = [];
  const sdk = fakeSdk(calls);
  const plugin = new AunPlugin({ sdk });
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  const routes: any[] = [];
  try {
    await plugin.activate(context(root, {}, routes));
    const route = routes.find((item) => item.method === "POST" && item.path === "/api/plugins/aun/aid");
    assert.ok(route);
    const response: any[] = [];
    const req = Object.assign((async function* () { yield Buffer.from(JSON.stringify({ aid: "bridge.agentid.pub" })); })(), { headers: { "content-length": "31" } });
    await route.handler(req as never, { end(value: string) { response.push(JSON.parse(value)); }, setHeader() {}, statusCode: 0 } as never);
    assert.equal(response[0].aid, "bridge.agentid.pub");
    assert.equal(response[0].status, "created");
    assert.equal(response[0].connection, "ready");
    assert.equal(JSON.stringify(response).includes("private"), false);
    assert.deepEqual(calls.slice(0, 1), ["register:bridge.agentid.pub:agent:lihui7.agentid.cn"]);
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).aid, "bridge.agentid.pub");
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).owner_aid, "lihui7.agentid.cn");
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AID route does not claim creation while owner confirmation is pending", async () => {
  const sdk = fakeSdk([], "proof_pending");
  const plugin = new AunPlugin({ sdk });
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  const routes: any[] = [];
  try {
    await plugin.activate(context(root, {}, routes));
    const route = routes.find((item) => item.path === "/api/plugins/aun/aid");
    const response: any = { headers: {}, end(value: string) { this.body = JSON.parse(value); }, setHeader(k: string, v: string) { this.headers[k] = v; }, statusCode: 0 };
    const req = (async function* () { yield Buffer.from(JSON.stringify({ aid: "bridge.agentid.pub" })); })();
    await route.handler(req as never, response);
    assert.equal(response.statusCode, 202);
    assert.equal(response.body.status, "owner_confirmation_required");
    assert.equal((await plugin.health()).status, "degraded");
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AID route rejects malformed identities before SDK registration", async () => {
  const calls: string[] = [];
  const plugin = new AunPlugin({ sdk: fakeSdk(calls) });
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  const routes: any[] = [];
  try {
    await plugin.activate(context(root, {}, routes));
    const route = routes.find((item) => item.path === "/api/plugins/aun/aid");
    const response: any = { end(value: string) { this.body = JSON.parse(value); }, setHeader() {}, statusCode: 0 };
    const request = (async function* () { yield Buffer.from('{"aid":"bad.agentid.cn/../x"}'); })();
    await route.handler(request as never, response);
    assert.equal(response.statusCode, 400);
    assert.deepEqual(calls, []);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AID route reports configured identity as existing without re-registering", async () => {
  const calls: string[] = [];
  const plugin = new AunPlugin({ sdk: fakeSdk(calls) });
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  const routes: any[] = [];
  try {
    await plugin.activate(context(root, { aid: "bridge.agentid.pub" }, routes));
    const route = routes.find((item) => item.path === "/api/plugins/aun/aid");
    const response: any = { end(value: string) { this.body = JSON.parse(value); }, setHeader() {}, statusCode: 0 };
    const request = (async function* () { yield Buffer.from('{"aid":"bridge.agentid.pub"}'); })();
    await route.handler(request as never, response);
    assert.equal(response.body.status, "existing");
    assert.equal(calls.some((call) => call.startsWith("register:")), false);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN message handler publishes normalized text and sends encrypted replies", async () => {
  const calls: string[] = [];
  const sdk = fakeSdk(calls);
  const received: ChannelMessage[] = [];
  const plugin = new AunPlugin({ sdk, ingress: { publish: async (message) => { received.push(message); } } });
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  try {
    await plugin.activate(context(root, { aid: "bridge.agentid.pub" }));
    const client = sdk.clients[0];
    client.emit({ from: "alice.agentid.pub", message_id: "m-1", payload: { text: "hello" } });
    assert.equal(received.length, 1);
    await received[0].reply("reply");
    assert.deepEqual(calls.slice(1, 2), ["message.send:true"]);
    await plugin.deactivate("stop");
    assert.deepEqual(calls.slice(-2), ["client.close", "store.close"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN reply does not retry in plaintext after a non-E2EE failure", async () => {
  const sdk = fakeSdk();
  const received: ChannelMessage[] = [];
  const plugin = new AunPlugin({ sdk, ingress: { publish: async (message) => { received.push(message); } } });
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  try {
    await plugin.activate(context(root, { aid: "bridge.agentid.pub" }));
    const client = sdk.clients[0] as FakeClient & { call(method: string, params: { encrypt: boolean }): Promise<void> };
    const attempts: boolean[] = [];
    client.call = async (_method, params) => { attempts.push(params.encrypt); throw new Error("network unavailable"); };
    client.emit({ from: "alice.agentid.pub", message_id: "m-2", payload: { text: "hi" } });
    await assert.rejects(() => received[0].reply("reply"), /network unavailable/);
    assert.deepEqual(attempts, [true]);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

function fakeSdk(calls: string[] = [], ownershipStatus = "active"): AunSdk & { clients: FakeClient[] } {
  const clients: FakeClient[] = [];
  return {
    clients,
    AIDStore: class {
      constructor(public opts: any) {}
      async register(params: { aid: string; type: string; owner: string }) { calls.push(`register:${params.aid}:${params.type}:${params.owner}`); return { ok: true, data: { registered: true, ownership_status: ownershipStatus } }; }
      load(aid: string) { return { ok: true, data: { aid: { aid } } }; }
      close() { calls.push("store.close"); }
    } as any,
    AUNClient: class {
      constructor(_aid: unknown) { const client = this as unknown as FakeClient; client.emit = (payload) => client.handler?.(payload); clients.push(client); }
      on(event: string, handler: (payload: unknown) => void) { (this as any).handler = handler; assert.equal(event, "message.received"); return { unsubscribe() {} }; }
      async connect() { calls.push("client.connect"); }
      async close() { calls.push("client.close"); }
      async call(method: string, params: any) { calls.push(`${method}:${params.encrypt}`); return {}; }
    } as any,
  };
}

type FakeClient = { handler?: (payload: unknown) => void; emit(payload: unknown): void };
