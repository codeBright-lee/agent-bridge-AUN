import assert from "node:assert/strict";
import test from "node:test";
import { ControlServer } from "../src-ts/control-server";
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
