import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginManager } from "../src-ts/plugin-manager";

test("桌面可用性读取真实健康状态，检查失败不影响其它 Agent 且不阻断按需恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-readiness-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const ids = ["qwenwork", "dsh", "workbuddy", "doubao", "hermes", "feishu-desktop"];
  try {
    const executable = join(root, "desktop.exe");
    await writeFile(executable, "测试程序");
    for (const id of ids) {
      const dir = join(root, "plugins", id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", type: "agent", capabilities: ["chat"] }));
      await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'已按需恢复并回复'})};");
    }
    await manager.discover();
    for (const id of ids) {
      await manager.saveConfig(id, { executablePath: executable });
      await manager.start(id);
    }
    manager.get("qwenwork")!.instance!.health = async () => ({ status: "degraded", message: "千问 CDP 已断开" });
    manager.get("dsh")!.instance!.health = async () => ({ status: "degraded" });
    manager.get("workbuddy")!.instance!.health = async () => { throw new Error("CDP 状态读取失败"); };
    for (const id of ["hermes", "feishu-desktop"]) {
      manager.get(id)!.instance!.health = async () => { throw new Error("目录列举不得触发 Gateway 或 UIA 探测"); };
    }
    const agents = await manager.availableAgents();
    assert.equal(agents.find(agent => agent.id === "qwenwork")!.available, false);
    assert.match(agents.find(agent => agent.id === "qwenwork")!.reason, /千问 CDP 已断开/);
    assert.equal(agents.find(agent => agent.id === "dsh")!.available, false);
    assert.ok(agents.find(agent => agent.id === "dsh")!.reason);
    assert.equal(agents.find(agent => agent.id === "workbuddy")!.available, false);
    assert.match(agents.find(agent => agent.id === "workbuddy")!.reason, /健康|CDP/);
    assert.equal(agents.find(agent => agent.id === "doubao")!.available, true);
    assert.equal(agents.find(agent => agent.id === "hermes")!.available, true);
    assert.equal(agents.find(agent => agent.id === "feishu-desktop")!.available, true);
    assert.equal(manager.get("qwenwork")!.record.status, "ready", "离线不能销毁插件生命周期，后续消息仍交由插件恢复");
    assert.equal((await manager.handle("qwenwork", { task: "恢复连接" })).text, "已按需恢复并回复");
    manager.get("qwenwork")!.instance!.health = async () => ({ status: "ready" });
    assert.equal((await manager.availableAgents()).find(agent => agent.id === "qwenwork")!.available, true);
  } finally {
    await Promise.all(ids.map(id => manager.stop(id).catch(() => {})));
    manager.desktopLayouts.close();
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});
