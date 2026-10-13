import assert from "node:assert/strict";
import test from "node:test";
import { ControlServer, createBridgeAid, bridgeAidStatus } from "../src-ts/control-server";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginManager } from "../src-ts/plugin-manager";

test("control server exposes health and plugin list", async () => {
  const manager = { list: () => [{ id: "demo", version: "1.0.0", displayName: "Demo", status: "ready", capabilities: [] }] } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const health = await fetch(`http://${address.host}:${address.port}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "ok");
    const plugins = await fetch(`http://${address.host}:${address.port}/api/plugins`);
    assert.deepEqual(await plugins.json(), { ok: true, plugins: manager.list() });
  } finally { await server.stop(); }
});

test("bridge AID creation uses one-shot initialization and reports only usable agents as ready", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]) => { calls.push(args); return { ok: true, complete: true, usable: true, lifecycle: "active" }; };
  const result = await createBridgeAid("new.agentid.cn", "lihui7.agentid.cn", run);
  assert.equal(result.status, "ready");
  assert.deepEqual(calls[0].slice(0, 4), ["agent", "new", "new.agentid.cn", "--initialize"]);
  assert.equal(calls[0][calls[0].indexOf("--description") + 1], "由 Agent Bridge 创建的 AUN 通信助手。");
  assert.deepEqual(JSON.parse(calls[0][calls[0].indexOf("--tags") + 1]), ["bridge", "aun", "assistant"]);
  assert.equal(calls[0][calls[0].indexOf("--owner") + 1], "lihui7.agentid.cn");
  assert.equal(calls[0].includes("--non-interactive"), false);
  const pending = await createBridgeAid("next.agentid.cn", "lihui7.agentid.cn", async () => ({ ok: false, code: "INITIALIZE_PENDING", accepted: true, complete: false, lifecycle: "bootstrapping", operationId: "init-1" }));
  assert.equal(pending.status, "pending");
});

test("bridge AID status stays pending until initialization is complete and usable", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]) => { calls.push(args); return { ok: true, lifecycle: "active", initialization: { status: "complete", complete: true }, connection: { status: "connected" } }; };
  assert.equal((await bridgeAidStatus("new.agentid.cn", run)).status, "ready");
  assert.deepEqual(calls[0], ["agent", "show", "new.agentid.cn", "--format", "json"]);
  const pending = await bridgeAidStatus("new.agentid.cn", async () => ({ ok: true, lifecycle: "bootstrapping", initialization: { status: "in_progress" } }));
  assert.equal(pending.status, "pending");
});

test("AID creation API rejects invalid names before starting EvolCore", async () => {
  const manager = { list: () => [] } as any;
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const response = await fetch(`http://${address.host}:${address.port}/api/aids`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ aid: "bad.agentid.cn/../../x", ownerAid: "lihui7.agentid.cn" }),
    });
    assert.equal(response.status, 400);
  } finally { await server.stop(); }
});

test("control server dispatches plugin HTTP routes and unregisters them on stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-http-plugin-"));
  try {
    const dir = join(root, "demo", "1.0.0");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.0", displayName: "Demo", entry: "index.js", apiVersion: "1", process: "in-process", capabilities: ["web"] }));
    await writeFile(join(dir, "index.js"), "module.exports = { manifest: require('./plugin.json'), activate: async(context)=>{ context.http.register({method:'GET',path:'/plugins/demo',handler:(_req,res)=>{ res.statusCode=200; res.end('demo route'); }}); context.http.registerRoute('/plugins/legacy',async()=>({status:200,headers:{'x-plugin':'demo'},body:'legacy route'})); }, deactivate: async()=>{}, health: async()=>({status:'ready'}), handle: async()=>({text:'ok'}) };\n");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover(); await manager.start("demo");
    const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
    const address = await server.start();
    try {
      const active = await fetch(`http://${address.host}:${address.port}/plugins/demo`);
      assert.equal(active.status, 200);
      assert.equal(await active.text(), "demo route");
      const legacy = await fetch(`http://${address.host}:${address.port}/plugins/legacy`);
      assert.equal(legacy.status, 200);
      assert.equal(legacy.headers.get("x-plugin"), "demo");
      assert.equal(await legacy.text(), "legacy route");
      await manager.stop("demo");
      const inactive = await fetch(`http://${address.host}:${address.port}/plugins/demo`);
      assert.equal(inactive.status, 404);
    } finally { await server.stop(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
