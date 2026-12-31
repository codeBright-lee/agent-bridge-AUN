import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";
import { connectWindowsSocket } from "../src-ts/plugins/codex-tunnel/windows-socket";
import type { PluginContext } from "../src-ts/plugin";
import { PluginManager } from "../src-ts/plugin-manager";

test("Windows 缺少控制目录时保留结构化错误，不被 PowerShell 内置变量错误覆盖", { skip: process.platform !== "win32" }, async t => {
  const directory = await mkdtemp(join(homedir(), ".abct-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(connectWindowsSocket(join(directory, "missing/control.sock")), /CODEX_SOCKET_DIRECTORY_MISSING/);
});

async function fixture(t: any, config: Record<string, unknown> = {}, connectOnly = false) {
  const dataDir = await mkdtemp(join(tmpdir(), "codex-start-")), plugin = new CodexTunnelPlugin();
  t.after(async () => { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); });
  let running = false, starts = 0;
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => { if (!running) throw Object.assign(new Error("服务未启动"), { code: "ECONNREFUSED" }); });
  t.mock.method(CodexAppServerClient.prototype, "connected", () => running);
  t.mock.method(CodexAppServerClient.prototype, "startThread", async () => { throw new Error("已进入原生任务入口"); });
  const context = { dataDir, config: { terminalIdleTimeoutMs: 0, ...config }, logger: { info() {}, warn() {}, error() {} },
    ...(connectOnly ? { desktopStartup: "connect-only" } : {}), desktop: { ensureEndpoint: async (request: any) => {
      starts++; assert.equal(request.endpoint, join(homedir(), ".codex/app-server-control/app-server-control.sock"));
      assert.equal(request.executable, process.execPath); assert.ok(request.args[0].endsWith("daemon-start.js"));
      running = true; return request.connect();
    } } } as unknown as PluginContext;
  return { plugin, context, get starts() { return starts; } };
}

test("默认 Codex 服务缺失时通过后台共享运行层启动", async t => {
  const f = await fixture(t);
  await f.plugin.activate(f.context);
  assert.equal(f.starts, 1); assert.equal((await f.plugin.health()).status, "ready");
});

test("清空旧 socket 和固定 PID 后使用默认原生恢复", async t => {
  const f = await fixture(t, { socketPath: "", terminalPid: null });
  await f.plugin.activate(f.context);
  assert.equal(f.starts, 1);
});

test("自动激活和健康检查不启动 Codex，真实新任务才恢复", async t => {
  const f = await fixture(t, {}, true);
  await f.plugin.activate(f.context);
  assert.equal((await f.plugin.health()).status, "degraded"); assert.equal(f.starts, 0);
  const create = f.plugin.abilities.find(item => item.definition.path === "agent/task/new")!;
  await assert.rejects(create.handler({}, { path: create.definition.path, providerAid: "codex.agentid.cn", callerAid: "owner.agentid.cn", signal: new AbortController().signal }), /已进入原生任务入口/);
  assert.equal(f.starts, 1);
});

test("后台自动激活断线 Codex 后仍向绑定 AUN 提供恢复能力", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-host-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  t.after(async () => { for (const id of ["aun", "codex-tunnel"]) await manager.stop(id); manager.desktopLayouts.close(); await manager.logs.flush(); await rm(root, { recursive: true, force: true }); });
  t.mock.method(CodexAppServerClient.prototype, "connect", async () => { throw Object.assign(new Error("服务未启动"), { code: "ECONNREFUSED" }); });
  for (const [id, type, code] of [
    ["aun", "channel", "module.exports=class{async activate(c){this.context=c}async deactivate(){}async health(){return {status:'ready'}}}"],
    ["codex-tunnel", "agent", `module.exports=require(${JSON.stringify(require.resolve("../src-ts/plugins/codex-tunnel"))}).CodexTunnelPlugin`],
  ]) {
    const directory = join(root, "plugins", id); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [type === "agent" ? "chat" : "channel"] }));
    await writeFile(join(directory, "index.js"), code);
  }
  await manager.discover(); await manager.saveConfig("codex-tunnel", { terminalIdleTimeoutMs: 0 });
  await manager.saveConfig("aun", { bindings: { "codex.agentid.cn": "codex-tunnel" } });
  await manager.start("codex-tunnel", { automatic: true }); await manager.start("aun");
  assert.equal((await manager.health("codex-tunnel")).status, "degraded");
  const definitions = await (manager.get("aun")!.instance as any).context.listPluginAbilities("codex-tunnel", "codex.agentid.cn");
  assert.ok(definitions.some((item: any) => item.path === "agent/session/recover"));
  assert.ok(definitions.some((item: any) => item.path === "agent/task/new"));
});

for (const config of [{ socketPath: "/old-test/control.sock" }, { terminalPid: 16136 }, { autoStart: false }]) {
  test(`显式连接限制失效时不启动或猜测其它目标：${JSON.stringify(config)}`, async t => {
    const f = await fixture(t, config);
    await assert.rejects(f.plugin.activate(f.context), /CODEX_EXISTING_PROCESS_UNAVAILABLE/);
    assert.equal(f.starts, 0);
  });
}
