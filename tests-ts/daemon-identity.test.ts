import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PluginManager } from "../src-ts/plugin-manager";

test("后台和管理员名称、入口与内置清单一致，个人助理显示 AI管家", async () => {
  const core = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(core.name, "agent-bridge-aun");
  assert.deepEqual(Object.keys(core.bin).sort(), ["aba", "agent-bridge"]);
  const aun = JSON.parse(await readFile("packages/aun/package.json", "utf8"));
  assert.equal(aun.name, "agent-bridge-auncore");
  assert.equal(aun.agentBridge.id, "aun");
  for (const id of ["manager", "personal-assistant"]) {
    const meta = JSON.parse(await readFile(`packages/${id}/package.json`, "utf8"));
    const manifest = JSON.parse(await readFile(`packages/${id}/plugin.json`, "utf8"));
    const bundled = JSON.parse(await readFile(`plugins/${id}/plugin.json`, "utf8"));
    const Plugin = require(`../src-ts/plugins/${id}`).default;
    assert.equal(manifest.displayName, id === "manager" ? "桌面 Agent 管理员" : "AI管家");
    assert.equal(new Plugin().manifest.displayName, manifest.displayName);
    assert.equal(meta.name, id === "manager" ? "agent-bridge-manager" : "agent-bridge-pa");
    assert.equal(manifest.version, meta.version);
    assert.deepEqual(manifest, bundled);
  }
});

test("宿主兼容旧依赖键，双键约束不能忽略新旧任一条件", async () => {
  const root = await mkdtemp(join(tmpdir(), "daemon-dependency-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    for (const [id, requires, expected] of [
      ["current", { "agent-bridge-aun": ">=999.0.0" }, "failed"],
      ["current-ok", { "agent-bridge-aun": ">=1.0.0" }, "discovered"],
      ["mixed", { "agent-bridge-aun": ">=999.0.0", "mu-agent-daemon": ">=1.0.0" }, "failed"],
      ["legacy", { "mu-agent-bridge": ">=1.0.0" }, "discovered"],
      ["modern", { "mu-agent-daemon": ">=999.0.0" }, "failed"],
      ["both-old", { "mu-agent-bridge": ">=999.0.0", "mu-agent-daemon": ">=1.0.0" }, "failed"],
      ["both-new", { "mu-agent-bridge": ">=1.0.0", "mu-agent-daemon": ">=999.0.0" }, "failed"],
    ] as const) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: "agent", capabilities: ["chat"], apiVersion: "1", entry: "index.js" }));
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: `agent-bridge-${id}`, agentBridge: { requires } }));
      await manager.discover();
      assert.equal(manager.list().find(item => item.id === id)?.status, expected, id);
    }
  } finally { await manager.logs.flush(); await rm(root, { recursive: true, force: true }); }
});
