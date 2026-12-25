import assert from "node:assert/strict";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginManager } from "../src-ts/plugin-manager";
import { VersionManager } from "../src-ts/version-manager";

async function plugin(directory: string, version: string) {
  await mkdir(join(directory, "dist"), { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "agent-bridge-auncore", version, agentBridge: { id: "aun", plugin: "./plugin.json" } }));
  await writeFile(join(directory, "plugin.json"), JSON.stringify({ id: "aun", version, entry: "dist/index.js", apiVersion: "1", capabilities: [] }));
  await writeFile(join(directory, "dist", "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'})};");
}

for (const mode of ["migrate", "managed", "offline", "broken"]) {
  test(`旧内置插件迁移：${mode}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "independent-plugins-")), stateDir = join(root, "state");
    const legacy = join(root, "legacy"), old = join(legacy, "aun");
    const managed = join(stateDir, "npm", "agent-bridge-auncore", "node_modules", "agent-bridge-auncore");
    const manager = new PluginManager({ pluginsDir: legacy, stateDir, publisherResolver: async () => "m2lihui", versions: new VersionManager({ stateDir, npm: async () => '"1.0.2"' }) });
    try {
      await plugin(old, "1.0.2");
      await mkdir(join(old, "custom"));
      await writeFile(join(old, "custom", "keep"), "保留未登记文件");
      await mkdir(join(stateDir, "aun"), { recursive: true });
      await writeFile(join(stateDir, "aun", "config.json"), '{"identity":"保留原身份"}');
      if (mode === "managed") await plugin(managed, "1.0.1");
      const downloads: unknown[] = [];
      manager.downloadPackage = async (name, version) => {
        downloads.push([name, version]);
        if (mode === "offline") throw new Error("网络不可用");
        const staging = join(root, "download");
        const candidate = join(staging, "node_modules", name);
        await cp(old, candidate, { recursive: true });
        if (mode === "broken") await writeFile(join(candidate, "dist", "index.js"), "throw new Error('入口损坏');");
        return staging;
      };
      await manager.discover();
      await (manager as any).migrateBundledPlugins(legacy);
      const record = manager.get("aun")!.record;
      if (["offline", "broken"].includes(mode)) {
        assert.equal(record.path, old);
        await access(join(old, "plugin.json"));
        await manager.start("aun");
      } else {
        assert.equal(record.path, managed);
        assert.equal(record.version, mode === "managed" ? "1.0.1" : "1.0.2");
        assert.equal(record.status, "ready");
        await assert.rejects(access(join(old, "plugin.json")), { code: "ENOENT" });
        assert.equal(await readFile(join(old, "custom", "keep"), "utf8"), "保留未登记文件");
        assert.deepEqual(downloads, mode === "managed" ? [] : [["agent-bridge-auncore", "1.0.2"]]);
        await manager.uninstall("aun");
        const restarted = new PluginManager({ pluginsDir: legacy, stateDir, publisherResolver: async () => "m2lihui" });
        try {
          await restarted.discover();
          await (restarted as any).migrateBundledPlugins(legacy);
          assert.equal(restarted.get("aun"), undefined, "卸载后不得从旧副本复活");
        } finally { await restarted.logs.flush(); }
      }
      assert.deepEqual(JSON.parse(await readFile(join(stateDir, "aun", "config.json"), "utf8")), { identity: "保留原身份" });
    } finally {
      if (manager.get("aun")?.instance) await manager.stop("aun");
      await manager.logs.flush(); await rm(root, { recursive: true, force: true });
    }
  });
}

for (const mode of ["incompatible", "broken"]) {
  test(`既有托管插件不可用时保留包并回退旧副本：${mode}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "independent-fallback-")), stateDir = join(root, "state");
    const legacy = join(root, "plugins"), old = join(legacy, "aun");
    const managed = join(stateDir, "npm", "agent-bridge-auncore", "node_modules", "agent-bridge-auncore");
    const manager = new PluginManager({ pluginsDir: legacy, stateDir, publisherResolver: async () => "m2lihui" });
    try {
      await plugin(old, "1.0.2");
      await plugin(managed, "9.0.0");
      if (mode === "incompatible") {
        const metadata = JSON.parse(await readFile(join(managed, "package.json"), "utf8"));
        metadata.agentBridge.requires = { "agent-bridge-aun": ">=99.0.0" };
        await writeFile(join(managed, "package.json"), JSON.stringify(metadata));
      } else await writeFile(join(managed, "dist", "index.js"), "throw new Error('托管入口损坏');");
      const original = await readFile(join(managed, "package.json"), "utf8");
      manager.downloadPackage = async () => { throw new Error("不应覆盖已有托管包"); };
      await manager.discover();
      await manager.migrateBundledPlugins();
      assert.equal(manager.get("aun")!.record.path, old);
      await manager.start("aun");
      assert.equal(manager.get("aun")!.record.status, "ready");
      assert.equal(await readFile(join(managed, "package.json"), "utf8"), original);
      await access(join(old, "plugin.json"));
      await assert.rejects(manager.installPackage("agent-bridge-auncore"), /未覆盖/);
      assert.equal(await readFile(join(managed, "package.json"), "utf8"), original);
    } finally {
      if (manager.get("aun")?.instance) await manager.stop("aun");
      await manager.logs.flush(); await rm(root, { recursive: true, force: true });
    }
  });
}

test("独立默认插件安装可续装，保留现有版本，并验证就绪", async () => {
  const { ensureDefaultPlugins } = require("../installer/node/plugin-packages");
  const plugins: any[] = [{ id: "aun", packageName: "agent-bridge-auncore", version: "9.0.0", managed: true, status: "ready" }];
  const calls: unknown[] = [];
  const api = { async request(path: string, method?: string, body?: any) {
    calls.push([path, method, body]);
    if (path === "/api/plugins") return { plugins };
    if (path === "/api/plugins/install") { const id = body.packageName.replace("agent-bridge-", ""); const record = { id, packageName: body.packageName, version: "1.0.0", managed: true, status: "discovered" }; plugins.push(record); return record; }
    const id = path.split("/")[3];
    if (path.endsWith("/start")) plugins.find(p => p.id === id).status = "ready";
    return {};
  } };
  await ensureDefaultPlugins(api, { status() {} });
  assert.deepEqual(plugins.map(p => p.id), ["aun", "abweb", "manager"]);
  assert.equal(plugins[0].version, "9.0.0");
  const before = calls.length;
  await ensureDefaultPlugins(api, { status() {} });
  assert.equal(calls.slice(before).some(([, method]: any) => method === "POST"), false);
  plugins.find(p => p.id === "manager").status = "failed";
  api.request = async (path: string) => path === "/api/plugins" ? { plugins } : {};
  await assert.rejects(ensureDefaultPlugins(api, { status() {} }), /manager.*未就绪/);
});

test("默认插件从旧路径接管时保留版本，不覆盖不同 npm 来源", async () => {
  const { ensureDefaultPlugins } = require("../installer/node/plugin-packages");
  const plugins = [
    { id: "aun", packageName: "agent-bridge-auncore", version: "1.0.90", managed: false, status: "ready" },
    ...["abweb", "manager"].map(id => ({ id, packageName: `agent-bridge-${id}`, version: "1.0.0", managed: true, status: "ready" })),
  ];
  const calls: unknown[] = [];
  const api = { async request(path: string, method?: string, body?: any) {
    if (path === "/api/plugins") return { plugins };
    if (path.startsWith("/api/logs?")) { assert.equal(method, "GET"); return { logs: [] }; }
    calls.push([path, method, body]);
    if (path === "/api/plugins/install") plugins[0].managed = true;
    return {};
  } };
  await ensureDefaultPlugins(api, { status() {} });
  assert.deepEqual(calls, [["/api/plugins/install", "POST", { packageName: "agent-bridge-auncore" }]]);
  plugins[0].packageName = "agent-bridge-other";
  await assert.rejects(ensureDefaultPlugins(api, { status() {} }), /来源/);
});

test("在线安装兼容尚未返回托管标记的正式后台，保留已就绪默认插件", async () => {
  const { ensureDefaultPlugins } = require("../installer/node/plugin-packages");
  const plugins = ["aun", "abweb", "manager"].map(id => ({ id, packageName: id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`, status: "ready" }));
  const api = { async request(path: string, method?: string) {
    assert.equal(path, "/api/plugins"); assert.equal(method, undefined);
    return { plugins };
  } };
  await ensureDefaultPlugins(api, { status() {} });
});

test("重装补回原绑定插件后重新连接 AUN，保留旧身份且不触发聊天", async () => {
  const { restoreBoundPlugins } = require("../installer/node/plugin-packages");
  const bindings = { "bridge-abc123.agentid.cn": "manager", "wb80648.agentid.cn": "workbuddy", "doubao-abc123.agentid.cn": "doubao" };
  const plugins: any[] = ["aun", "abweb", "manager"].map(id => ({ id, packageName: id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`, status: "ready" }));
  let connected: string[] = [], restarted = false;
  const installed: string[] = [];
  const api = { async request(path: string, method?: string, body?: any) {
    if (path === "/api/plugins/aun/identities") return { bindings };
    if (path === "/api/plugins") return { plugins };
    assert.equal(method, "POST");
    if (path === "/api/plugins/install") {
      installed.push(body.packageName);
      plugins.push({ id: body.packageName.slice("agent-bridge-".length), packageName: body.packageName, status: "discovered" });
    } else if (path === "/api/plugins/aun/stop") restarted = true;
    else if (path === "/api/plugins/aun/start") {
      assert.equal(restarted, true);
      connected = Object.entries(bindings).filter(([, id]) => plugins.some(p => p.id === id && p.status === "ready")).map(([aid]) => aid);
    } else if (path.endsWith("/start")) plugins.find(p => p.id === path.split("/")[3]).status = "ready";
    else assert.fail("不应新建身份、初始化桌面或发送聊天：" + path);
    return {};
  } };
  await restoreBoundPlugins(api, { status() {} });
  assert.deepEqual(installed.sort(), ["agent-bridge-doubao", "agent-bridge-workbuddy"]);
  assert.deepEqual(connected.sort(), Object.keys(bindings).sort());
});

test("安装身份准备恢复旧插件文件但不启动未确认的桌面客户端", async () => {
  const { restoreBoundPlugins } = require("../installer/node/plugin-packages");
  const plugins: any[] = [{ id: "workbuddy", packageName: "agent-bridge-workbuddy", status: "failed" }];
  const calls: string[] = [];
  const api = { async request(path: string, method?: string, body?: any) {
    calls.push(path);
    if (path === "/api/plugins/aun/identities") return { bindings: { "workbuddy-abc123.agentid.cn": "workbuddy", "doubao-def456.agentid.cn": "doubao" } };
    if (path === "/api/plugins") return { plugins };
    if (path === "/api/plugins/install") {
      plugins.push({ id: "doubao", packageName: body.packageName, status: "discovered", managed: true });
      return {};
    }
    if (/^\/api\/plugins\/aun\/(?:start|stop)$/.test(path)) return {};
    assert.fail("用户未选择，不应启动桌面插件：" + path);
  } };
  await restoreBoundPlugins(api, { status() {} }, true);
  assert.equal(plugins.length, 2);
  assert.equal(calls.filter(path => path === "/api/plugins/install").length, 1);
  assert.equal(calls.some(path => /\/(?:workbuddy|doubao)\/(?:start|stop)$/.test(path)), false);
});

test("恢复关联插件失败或来源不符时停止维护，不重新注册旧身份", async () => {
  const { restoreBoundPlugins } = require("../installer/node/plugin-packages");
  for (const mode of ["failed", "source"]) {
    const plugin = { id: "workbuddy", packageName: mode === "source" ? "other-workbuddy" : "agent-bridge-workbuddy", status: "failed" };
    const api = { async request(path: string) {
      if (path === "/api/plugins/aun/identities") return { bindings: { "wb80648.agentid.cn": "workbuddy" } };
      if (path === "/api/plugins") return { plugins: [plugin] };
      assert.equal(path, "/api/plugins/workbuddy/start");
      return {};
    } };
    await assert.rejects(restoreBoundPlugins(api, { status() {} }), /来源|未就绪/);
  }
});

test("没有原关联时不重启 AUN，未知关联插件保留绑定并继续安装", async () => {
  const { restoreBoundPlugins } = require("../installer/node/plugin-packages");
  const api = { async request(path: string) {
    assert.equal(path, "/api/plugins/aun/identities");
    return { bindings: {} };
  } };
  await restoreBoundPlugins(api, { status() {} });
  const calls: string[] = [], messages: string[] = [];
  api.request = async path => {
    calls.push(path);
    if (path === "/api/plugins/aun/identities") return { bindings: { "codex-cli.agentid.cn": "codex-cli" } };
    if (path === "/api/plugins") return { plugins: [] } as any;
    return {};
  };
  await restoreBoundPlugins(api, { status: (message: string) => messages.push(message) });
  assert.deepEqual(calls, ["/api/plugins/aun/identities", "/api/plugins", "/api/plugins/aun/stop", "/api/plugins/aun/start"]);
  assert.match(messages.join("\n"), /codex-cli.*保留.*继续/);
});

test("默认插件卸载先检查依赖，成功后保留配置且可重复执行", async () => {
  const { uninstallDefaultPlugins } = require("../installer/node/plugin-packages");
  let plugins: any[] = ["aun", "abweb", "manager"].map(id => ({ id, packageName: id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`, managed: true, manifest: {} }));
  const removed: string[] = [];
  const api = { async request(path: string, method?: string) {
    if (path === "/api/plugins") return { plugins };
    assert.equal(method, "DELETE");
    const id = path.split("/")[3]; removed.push(id); plugins = plugins.filter(plugin => plugin.id !== id); return {};
  } };
  plugins.push({ id: "custom", manifest: { dependencies: { aun: ">=1.0.0" } } });
  await assert.rejects(uninstallDefaultPlugins(api, { status() {} }), /仍被依赖/);
  assert.deepEqual(removed, []);
  plugins.pop();
  await uninstallDefaultPlugins(api, { status() {} });
  await uninstallDefaultPlugins(api, { status() {} });
  assert.deepEqual(removed, ["manager", "abweb", "aun"]);
});

test("独立安装工具可脱离工程与 npm 包目录运行", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execute = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), "standalone-install-tools-"));
  try {
    await cp("dist/agent-bridge-install", root, { recursive: true });
    for (const entry of ["install.cjs", "uninstall.cjs", "plugins.cjs"]) {
      const { stdout } = await execute(process.execPath, [join(root, entry), "--help"], { cwd: root });
      assert.match(stdout, /用法/);
    }
    await access(join(root, "node", "plugin-packages.js"));
    await access(join(root, "uninstall.ps1"));
    await access(join(root, "install-source.json"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
