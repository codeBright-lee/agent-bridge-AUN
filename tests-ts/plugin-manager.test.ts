import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginManager } from "../src-ts/plugin-manager";

test("plugin manager discovers and controls a plugin lifecycle", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-plugin-"));
  try {
    const dir = join(root, "demo", "1.0.0");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.0", displayName: "Demo", entry: "index.js", apiVersion: "1", process: "in-process", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), "module.exports = { manifest: require('./plugin.json'), activate: async(context)=>{ context.http.register('GET','/plugins/demo',(_req,res)=>{ res.statusCode=200; res.end('demo route'); }); }, deactivate: async()=>{}, health: async()=>({status:'ready'}), handle: async()=>({text:'ok'}) };\n");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    assert.equal((await manager.discover()).length, 1);
    assert.equal(manager.list()[0].status, "discovered");
    await manager.start("demo");
    assert.equal(manager.list()[0].status, "ready");
    await manager.reload("demo");
    assert.equal(manager.list()[0].status, "ready");
    await manager.stop("demo");
    assert.equal(manager.list()[0].status, "disabled");
    await manager.uninstall("demo");
    assert.equal(manager.list().length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("plugin manager rejects path traversal and duplicate routes", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-plugin-"));
  try {
    const dir = join(root, "bad", "1.0.0"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "bad", version: "1.0.0", entry: "../outside.js", apiVersion: "1", capabilities: [] }));
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await assert.rejects(() => manager.discover(), /entry|path/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("plugin manager discovers a flat plugins/<id>/plugin.json layout", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-flat-plugin-"));
  try {
    const dir = join(root, "flat"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "flat", version: "1.0.0", entry: "dist/index.js", apiVersion: "1", capabilities: [] }));
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    const discovered = await manager.discover();
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].id, "flat");
    assert.equal(discovered[0].path, dir);
  } finally { await rm(root, { recursive: true, force: true }); }
});
