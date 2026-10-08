import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import type { ChannelMessage } from "../src-ts/channel";

test("AUN 插件注册 AID 并将加密回复发回来源 Peer", async () => {
  const calls: string[] = [];
  const clients: Array<{ handler?: (payload: unknown) => void; emit(payload: unknown): void }> = [];
  const sdk = {
    AIDStore: class {
      async register(input: { aid: string; type: string; owner: string }) { calls.push(`register:${input.aid}:${input.owner}`); return { ok: true, data: { ownership_status: "active" } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() { calls.push("store.close"); }
    },
    AUNClient: class {
      constructor() { const current = this as unknown as (typeof clients)[number]; current.emit = (payload) => current.handler?.(payload); clients.push(current); }
      on(_event: string, handler: (payload: unknown) => void) { (this as any).handler = handler; return { unsubscribe() {} }; }
      async connect() { calls.push("client.connect"); }
      async close() { calls.push("client.close"); }
      async call(method: string, params: { to: string; encrypt: boolean }) { calls.push(`${method}:${params.to}:${params.encrypt}`); }
    },
  } as unknown as AunSdk;
  const received: ChannelMessage[] = [];
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  const routes: any[] = [];
  const plugin = new AunPlugin({ sdk, ingress: { publish: async (message) => { received.push(message); } } });
  try {
    await plugin.activate({
      dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready",
      http: { register(route: unknown) { routes.push(route); return () => undefined; }, unregister() {} },
    });
    const route = routes[0];
    const response: any = { end(value: string) { this.body = JSON.parse(value); }, setHeader() {}, statusCode: 0 };
    const request = (async function* () { yield Buffer.from('{"aid":"bridge.agentid.pub","owner_aid":"owner.agentid.pub"}'); })();
    await route.handler(request, response);
    assert.equal(response.statusCode, 201);
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).aid, "bridge.agentid.pub");
    clients[0].emit({ from: "peer.agentid.pub", message_id: "m1", payload: { text: "你好" } });
    assert.equal(received[0].agentPlugin, "qwenwork");
    await received[0].reply("收到");
    assert.ok(calls.includes("message.send:peer.agentid.pub:true"));
    await plugin.deactivate("stop");
    assert.deepEqual(calls.slice(-2), ["client.close", "store.close"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
