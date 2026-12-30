import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { PluginManager } from "../src-ts/plugin-manager";
import { satisfiesVersion, VersionManager } from "../src-ts/version-manager";
import { ChannelSessions } from "../src-ts/channel-sessions";

async function withMappedNpmPackage(run: (root: string, source: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mab-package-id-"));
  const source = join(root, "source"); const bin = join(root, "bin");
  const previousPath = process.env.PATH;
  await mkdir(source); await mkdir(bin);
  await writeFile(join(source, "package.json"), JSON.stringify({ name: "agent-bridge-pa", version: "1.0.1", agentBridge: { id: "personal-assistant", plugin: "./plugin.json", type: "agent" } }));
  await writeFile(join(source, "plugin.json"), JSON.stringify({ id: "personal-assistant", version: "1.0.1", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
  await writeFile(join(source, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'完成'})};");
  await writeFile(join(bin, "npm"), `#!${process.execPath}\nconst fs=require('node:fs');const path=require('node:path');const args=process.argv.slice(2);if(args[0]==='install'){if(!args.includes('--registry=https://registry.npmjs.org'))throw Error('必须从已核验的 npmjs 下载');const prefix=args[args.indexOf('--prefix')+1];fs.mkdirSync(path.join(prefix,'node_modules'),{recursive:true});fs.cpSync(${JSON.stringify(source)},path.join(prefix,'node_modules','agent-bridge-pa'),{recursive:true});}`);
  await chmod(join(bin, "npm"), 0o755);
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  try { await run(root, source); }
  finally { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; await rm(root, { recursive: true, force: true }); }
}

test("目录迁移等待任务和维护结束，迁移期间拒绝新调用并可恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "aba-migration-gate-"));
  const pluginDir = join(root, "plugins", "demo");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  let entered!: () => void, finish!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  (globalThis as any).__abaMigrationWork = async () => { entered(); await new Promise<void>(resolve => { finish = resolve; }); return { text: "完成" }; };
  try {
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(pluginDir, "index.js"), `module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:()=>globalThis.__abaMigrationWork()};`);
    await manager.discover(); await manager.start("demo");
    assert.equal(manager.beginMaintenance(), true);
    assert.equal(manager.beginDataMigration(), false);
    manager.endMaintenance();
    const task = manager.handle("demo", { task: "处理当前任务" });
    await running;
    assert.equal(manager.beginDataMigration(), false);
    finish(); await task;
    assert.equal(manager.beginDataMigration(), true);
    assert.equal(manager.beginMaintenance(), false);
    await assert.rejects(manager.start("demo"), /迁移目录/);
    await assert.rejects(manager.handle("demo", { task: "不能开始" }), /迁移目录/);
    await assert.rejects(manager.saveConfig("demo", {}), /迁移目录/);
    manager.endDataMigration();
    assert.equal(manager.isIdleForDataMigration(), true);
  } finally {
    finish?.(); manager.endDataMigration();
    await manager.stop("demo").catch(() => undefined);
    delete (globalThis as any).__abaMigrationWork;
    await manager.logs.flush(); manager.desktopLayouts.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("停止进行中的插件启动会取消启动并等待实例清理", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-stop-starting-"));
  const pluginsDir = join(root, "plugins");
  const pluginDir = join(pluginsDir, "demo");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
  await writeFile(join(pluginDir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async context=>{globalThis.__mabStartingSignal=context.signal;globalThis.__mabStartingEntered();await new Promise((resolve,reject)=>context.signal.addEventListener('abort',()=>reject(context.signal.reason),{once:true}))},deactivate:async reason=>{globalThis.__mabStartingStopped=reason},health:async()=>({status:'ready'}),handle:async()=>({text:''})};`);
  const manager = new PluginManager({ pluginsDir, stateDir: join(root, "state") });
  let signal!: AbortSignal;
  let stoppedReason: string | undefined;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  (globalThis as any).__mabStartingEntered = entered;
  Object.defineProperty(globalThis, "__mabStartingSignal", { configurable: true, get: () => signal, set: value => { signal = value; } });
  Object.defineProperty(globalThis, "__mabStartingStopped", { configurable: true, set: value => { stoppedReason = value; } });
  try {
    await manager.discover();
    const starting = manager.start("demo");
    void starting.catch(() => undefined);
    await started;
    await manager.stop("demo");
    await assert.rejects(starting);
    assert.equal(signal.aborted, true);
    assert.equal(stoppedReason, "stop");
    assert.equal(manager.get("demo")?.instance, undefined);
    assert.equal(manager.get("demo")?.record.status, "disabled");
  } finally {
    delete (globalThis as any).__mabStartingEntered;
    delete (globalThis as any).__mabStartingSignal;
    delete (globalThis as any).__mabStartingStopped;
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("初始启动停止桌面后跳过后续桌面，保留通道和CLI且显式启动仍可恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-stop-before-start-"));
  const pluginsDir = join(root, "plugins");
  for (const id of ["workbuddy", "doubao", "feishu", "claude-cli"]) {
    const pluginDir = join(pluginsDir, id);
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", type: id === "feishu" ? "channel" : "agent", capabilities: id === "feishu" ? ["channel"] : ["chat"] }));
    await writeFile(join(pluginDir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async()=>{globalThis.__mabAutomaticStarts++},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})};`);
  }
  const manager = new PluginManager({ pluginsDir, stateDir: join(root, "state") });
  (globalThis as any).__mabAutomaticStarts = 0;
  try {
    await manager.discover();
    manager.beginInitialStartup();
    await manager.stop("workbuddy");
    await manager.start("doubao", { automatic: true });
    assert.equal((globalThis as any).__mabAutomaticStarts, 0);
    assert.equal(manager.get("doubao")?.record.status, "disabled");
    await manager.start("feishu", { automatic: true });
    await manager.start("claude-cli", { automatic: true });
    assert.equal((globalThis as any).__mabAutomaticStarts, 2);
    manager.endInitialStartup();
    await manager.start("doubao");
    assert.equal((globalThis as any).__mabAutomaticStarts, 3);
    assert.equal(manager.get("doubao")?.record.status, "ready");
    for (const id of ["doubao", "feishu", "claude-cli"]) await manager.stop(id);
  } finally {
    delete (globalThis as any).__mabAutomaticStarts;
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("桌面停止失败保留实例和具体错误，允许再次停止", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-stop-failure-"));
  const dir = join(root, "plugins", "doubao");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "doubao", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
  await writeFile(join(dir, "index.js"), "let failed=false;module.exports={activate:async()=>{},deactivate:async()=>{if(!failed){failed=true;throw Error('taskkill EACCES')}},health:async()=>({status:'ready'}),handle:async()=>({text:''})};");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    await manager.discover(); await manager.start("doubao");
    await assert.rejects(manager.stop("doubao"), /taskkill EACCES/);
    assert.equal(manager.get("doubao")?.record.status, "failed");
    assert.match(manager.get("doubao")!.record.error!, /插件停止失败.*taskkill EACCES/);
    assert.ok(manager.get("doubao")?.instance);
    await manager.stop("doubao");
    assert.equal(manager.get("doubao")?.record.status, "disabled");
    assert.equal(manager.get("doubao")?.instance, undefined);
  } finally {
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("插件重载后停止仍能结束宿主保留的托管进程", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-stop-reloaded-"));
  const dir = join(root, "plugins", "doubao");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const key = `__mabOwned${child.pid}`;
  (globalThis as any)[key] = { child, first: true };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "doubao", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
  await writeFile(join(dir, "index.js"), `module.exports=class {async activate(c){const s=globalThis['${key}'];if(s.first){s.first=false;c.registerDesktopProcess(s.child)}}async deactivate(){}async health(){return {status:'ready'}}};`);
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    await manager.discover(); await manager.start("doubao");
    await manager.reload("doubao");
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    await manager.stop("doubao");
    await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error("重载后停止未退出托管进程")), 2_000).unref())]);
    assert.equal(manager.get("doubao")?.record.status, "disabled");
  } finally {
    child.kill(); await exited;
    delete (globalThis as any)[key];
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("受信任提供者的新插件自动安装启动且重复检查不覆盖", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async root => {
    let searches = 0;
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui", catalogResolver: async (provider: string) => {
      assert.equal(provider, "m2lihui"); searches++;
      return [{ name: "agent-bridge-pa", id: "personal-assistant", version: "1.0.1", description: "", type: "agent" }];
    } } as any);
    try {
      await manager.discover();
      await manager.savePluginTrust({ providers: { m2lihui: "allow" }, plugins: { "personal-assistant": "allow" } });
      await (manager as any).discoverTrustedPackages();
      assert.equal(manager.list()[0]?.id, "personal-assistant");
      assert.equal(manager.list()[0]?.status, "ready");
      const instance = manager.get("personal-assistant")?.instance;
      await (manager as any).discoverTrustedPackages();
      assert.equal(manager.get("personal-assistant")?.instance, instance);
      assert.equal(searches, 2);
    } finally { if (manager.get("personal-assistant")?.instance) await manager.stop("personal-assistant"); await manager.logs.flush(); }
  });
});

test("自动发现遵守手动、仅下载、提供者拒绝及插件拒绝", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async root => {
    let searches = 0;
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui", catalogResolver: async () => {
      searches++;
      return [{ name: "agent-bridge-pa", id: "personal-assistant", version: "1.0.1", description: "", type: "agent" }];
    } } as any);
    try {
      await manager.discover();
      await manager.saveUpdatePolicy({ mode: "manual" }); await (manager as any).discoverTrustedPackages();
      assert.equal(searches, 0);
      await manager.saveUpdatePolicy({ mode: "auto-install" });
      await manager.savePluginTrust({ providers: { m2lihui: "deny" }, plugins: {} }); await (manager as any).discoverTrustedPackages();
      assert.equal(searches, 0);
      await manager.savePluginTrust({ providers: { m2lihui: "allow" }, plugins: { "personal-assistant": "deny" } }); await (manager as any).discoverTrustedPackages();
      assert.equal(manager.list().length, 0);
      await manager.savePluginTrust({ providers: { m2lihui: "allow" }, plugins: { "personal-assistant": "allow" } });
      await manager.saveUpdatePolicy({ mode: "download-only" }); await (manager as any).discoverTrustedPackages();
      assert.equal(manager.list().length, 0);
      assert.ok(await manager.cachedPackage("agent-bridge-pa", "1.0.1"));
    } finally { await manager.logs.flush(); }
  });
});

test("自动发现查询失败或发布者不符时保留现有插件", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async root => {
    let failing = false;
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "other", catalogResolver: async () => {
      if (failing) throw new Error("registry 暂不可用");
      return [{ name: "agent-bridge-pa", id: "personal-assistant", version: "1.0.1", description: "", type: "agent" }];
    } } as any);
    try {
      await manager.discover(); await (manager as any).discoverTrustedPackages();
      assert.equal(manager.list().length, 0);
      await manager.installPackage("agent-bridge-pa@1.0.1");
      const before = manager.list(); failing = true; await (manager as any).discoverTrustedPackages();
      assert.deepEqual(manager.list(), before);
    } finally { await manager.logs.flush(); }
  });
});

test("自动发现目录查询期间修改策略立即生效", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async root => {
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui", catalogResolver: async () => {
      await manager.saveUpdatePolicy({ mode: "manual" });
      return [{ name: "agent-bridge-pa", id: "personal-assistant", version: "1.0.1", description: "", type: "agent" }];
    } });
    try {
      await manager.discover(); await manager.discoverTrustedPackages();
      assert.equal(manager.list().length, 0);
      assert.equal(await manager.cachedPackage("agent-bridge-pa", "1.0.1"), undefined);
    } finally { await manager.logs.flush(); }
  });
});

test("自动安装完成后新增拒绝不会启动插件", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async root => {
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui", catalogResolver: async () => [{ name: "agent-bridge-pa", id: "personal-assistant", version: "1.0.1", description: "", type: "agent" }] });
    const install = manager.installPackage.bind(manager);
    manager.installPackage = async name => { const record = await install(name); await manager.savePluginTrust({ providers: { m2lihui: "allow" }, plugins: { "personal-assistant": "deny" } }); return record; };
    try {
      await manager.discover(); await manager.savePluginTrust({ providers: { m2lihui: "allow" }, plugins: { "personal-assistant": "allow" } }); await manager.discoverTrustedPackages();
      assert.equal(manager.list()[0]?.status, "discovered");
      assert.equal(manager.get("personal-assistant")?.instance, undefined);
    } finally { if (manager.get("personal-assistant")?.instance) await manager.stop("personal-assistant"); await manager.logs.flush(); }
  });
});

test("插件安装与更新下载均记录实际 npm 命令和目标目录", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async root => {
    const stateDir = join(root, "有空格的 state");
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir, publisherResolver: async () => "m2lihui" });
    try {
      await manager.downloadPackage("agent-bridge-pa", "1.0.1");
      await manager.installPackage("agent-bridge-pa@1.0.1");
      const { logs } = await manager.logs.page(1, 100);
      const commands = logs.map(entry => entry.fields?.command).filter((value): value is string => typeof value === "string");
      assert.equal(commands.length, 2);
      for (const directory of [join(stateDir, "downloads", "agent-bridge-pa", "1.0.1"), join(stateDir, "npm", "agent-bridge-pa")]) {
        assert.ok(commands.some(command => command.includes(`--prefix "${directory}"`)), directory);
      }
      for (const command of commands) {
        assert.match(command, /^npm install /);
        assert.match(command, /--registry=https:\/\/registry.npmjs.org/);
        assert.match(command, /agent-bridge-pa@1\.0\.1/);
        assert.doesNotMatch(command, / install -g /);
      }
    } finally { await manager.logs.flush(); manager.desktopLayouts.close(); }
  });
});

test("npm 显式 ID 支持下载、安装和默认升级且配置归属不变", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async (root) => {
    const stateDir = join(root, "state");
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir, publisherResolver: async () => "m2lihui", versions: new VersionManager({ stateDir, npm: async () => '"1.0.2"' }) });
    await mkdir(join(stateDir, "personal-assistant"), { recursive: true });
    await writeFile(join(stateDir, "personal-assistant", "config.json"), JSON.stringify({ aid: "existing.agentid.cn" }));
    try {
      const downloaded = await manager.downloadPackage("agent-bridge-pa", "1.0.1");
      assert.equal(await manager.cachedPackage("agent-bridge-pa", "1.0.1"), downloaded);
      assert.equal((await manager.installPackage("agent-bridge-pa@1.0.1")).id, "personal-assistant");
      assert.deepEqual(await manager.config("personal-assistant"), { aid: "existing.agentid.cn" });
      const restarted = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir, publisherResolver: async () => "m2lihui" });
      assert.deepEqual((await restarted.discover()).map(({ id, packageName }) => [id, packageName]), [["personal-assistant", "agent-bridge-pa"]]);
      const candidate = join(root, "upgrade", "node_modules", "agent-bridge-pa"); await mkdir(candidate, { recursive: true });
      await writeFile(join(candidate, "package.json"), JSON.stringify({ name: "agent-bridge-pa", version: "1.0.2", agentBridge: { id: "personal-assistant", plugin: "./plugin.json" } }));
      await writeFile(join(candidate, "plugin.json"), JSON.stringify({ id: "personal-assistant", version: "1.0.2", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
      await writeFile(join(candidate, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'})};");
      (manager as any).downloadPackage = async (name: string) => { assert.equal(name, "agent-bridge-pa"); return join(root, "upgrade"); };
      assert.equal((await manager.upgradePackage("personal-assistant", undefined, "1.0.2")).version, "1.0.2");
      assert.deepEqual(await manager.config("personal-assistant"), { aid: "existing.agentid.cn" });
    } finally { if (manager.get("personal-assistant")?.instance) await manager.stop("personal-assistant"); await manager.logs.flush(); }
  });
});

test("npm 安装按解析后的 ID 拒绝不同来源覆盖并清理失败下载", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async (root) => {
    const directory = join(root, "plugins", "personal-assistant"); await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "agent-bridge-personal-assistant", version: "1.0.0", agentBridge: { plugin: "./plugin.json" } }));
    await writeFile(join(directory, "plugin.json"), JSON.stringify({ id: "personal-assistant", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui" });
    try {
      await manager.discover();
      await assert.rejects(manager.installPackage("agent-bridge-pa"), /插件已经存在|来源冲突/);
      assert.equal(manager.list()[0].packageName, "agent-bridge-personal-assistant");
      assert.equal(manager.list()[0].path, directory);
      await assert.rejects(readFile(join(root, "state", "npm", "agent-bridge-pa", "node_modules", "agent-bridge-pa", "package.json")), /ENOENT/);
    } finally { await manager.logs.flush(); }
  });
});

test("npm 显式 ID、清单和请求版本必须匹配", { skip: process.platform === "win32" }, async () => {
  await withMappedNpmPackage(async (root, source) => {
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui" });
    try {
      for (const id of ["other", "", null, 12]) {
        await writeFile(join(source, "package.json"), JSON.stringify({ name: "agent-bridge-pa", version: "1.0.1", agentBridge: { id, plugin: "./plugin.json" } }));
        await assert.rejects(manager.downloadPackage("agent-bridge-pa", "1.0.1"), /ID|清单/);
        await assert.rejects(manager.installPackage("agent-bridge-pa@1.0.1"), /ID|清单/);
      }
      await writeFile(join(source, "package.json"), JSON.stringify({ name: "agent-bridge-pa", version: "1.0.1", agentBridge: { id: "personal-assistant", plugin: "./plugin.json" } }));
      await assert.rejects(manager.installPackage("agent-bridge-pa@1.0.2"), /版本/);
    } finally { await manager.logs.flush(); }
  });
});

test("通道调度记录 Agent 生命周期且不记录任务正文", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-agent-lifecycle-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    const aunDir = join(root, "plugins", "aun");
    const agentDir = join(root, "plugins", "agent");
    await mkdir(aunDir, { recursive: true }); await mkdir(agentDir, { recursive: true });
    const manifest = (id: string, type: string) => ({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", type, capabilities: type === "channel" ? ["channel"] : ["chat"] });
    await writeFile(join(aunDir, "plugin.json"), JSON.stringify(manifest("aun", "channel")));
    await writeFile(join(agentDir, "plugin.json"), JSON.stringify(manifest("agent", "agent")));
    await writeFile(join(aunDir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async c=>{globalThis.__mabTestIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})};`);
    await writeFile(join(agentDir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'完成'})};`);
    await manager.discover(); await manager.start("agent"); await manager.start("aun");
    const message = { channel: "aun", recipientId: "self", peerId: "peer", messageId: "msg-1", text: "秘密任务", agentPlugin: "agent", reply: async () => {} };
    await (globalThis as any).__mabTestIngress.publish(message);
    const agent = manager.get("agent")!.instance!;
    const prior = agent.handle;
    let execution: any;
    agent.handle = async request => { execution = request.aunExecution; return { text: "收到" }; };
    await (globalThis as any).__mabTestIngress.publish({ ...message, recipientId: "desktop.agentid.cn", peerId: "caller.agentid.cn", messageId: "ordinary-call" });
    assert.deepEqual(execution, { providerAid: "desktop.agentid.cn", callerAid: "caller.agentid.cn", requestId: "ordinary-call" });
    assert.equal(Object.isFrozen(execution), true);
    await assert.rejects(manager.handle("agent", { task: "原请求已结束", aunExecution: execution as any }), /执行上下文无效/);
    agent.handle = prior;

    await manager.logs.flush();
    const logs = (await manager.logs.page()).logs;
    assert.ok(logs.some(entry => entry.message === "Agent 调用开始" && entry.fields?.messageId === "msg-1"));
    assert.ok(logs.some(entry => entry.message === "Agent 调用完成" && entry.fields?.messageId === "msg-1"));
    assert.ok(!logs.some(entry => JSON.stringify(entry).includes("秘密任务")));
  } finally { await manager.logs.flush(); await rm(root, { recursive: true, force: true }); }
});

test("AUN 只能读取并调用已绑定 Agent 的 Ability，旧插件返回空列表", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "mab-plugin-ability-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    for (const [id, type, entry] of [
      ["aun", "channel", "module.exports={manifest:require('./plugin.json'),activate:async c=>{globalThis.__mabAbilityContext=c},deactivate:async()=>{},health:async()=>({status:'ready'})};"],
      ["sample", "agent", `const definition={contract_revision:'1',path:'agent/status/readiness',name:'就绪状态',summary:'读取 Agent 就绪状态',params_schema:{type:'object',properties:{wait:{type:'boolean'},callerAid:{type:'string'}},additionalProperties:false},result_schema:{type:'object'},effects:['state.read'],auth_required:true,require_confirm:true,idempotency:'keyed',allowed_modes:['explicit'],aggregation:'none',dedupe_retention_seconds:86400};module.exports={manifest:require('./plugin.json'),abilities:[{definition,handler:async(params,context)=>params.wait?await new Promise((resolve,reject)=>{globalThis.__mabAbilityStarted=true;context.signal.addEventListener('abort',()=>reject(context.signal.reason),{once:true})}):({status:'ready',params,providerAid:context.providerAid,callerAid:context.callerAid})}],activate:async c=>{globalThis.__mabSampleContext=c},deactivate:async()=>{},health:async()=>{if(globalThis.__mabHealthGate){globalThis.__mabHealthStarted=true;await globalThis.__mabHealthGate}return {status:globalThis.__mabSampleHealth??'ready'}},handle:async()=>({text:'ok'})};`],
      ["legacy", "agent", "module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};"],
    ] as const) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: type === "channel" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), entry);
    }
    await manager.discover(); await manager.start("sample"); await manager.start("legacy"); await manager.start("aun");
    await manager.saveConfig("aun", { bindings: { "owner.agentid.cn": "sample", "other.agentid.cn": "legacy" } });
    const context = (globalThis as any).__mabAbilityContext;
    const sampleContext = (globalThis as any).__mabSampleContext;
    await assert.rejects(sampleContext.listPluginAbilities("sample", "owner.agentid.cn"), /只能由 AUN/);
    await t.test("宿主拒绝伪造执行上下文并保留签发对象，协作时限取消实际 handler", async () => {
      const input = { providerAid: "owner.agentid.cn", callerAid: "peer.agentid.cn", requestId: "issued-call" };
      await assert.rejects(manager.handle("sample", { task: "伪造", aunExecution: input } as any), /执行上下文无效/);
      await assert.rejects(sampleContext.callPlugin("sample", { task: "伪造", aunExecution: input }), /执行上下文无效|不能调用自身/);
      await assert.rejects(context.callPluginAbility("sample", "agent/status/readiness", {}, { ...input, aunExecution: input }), /执行上下文无效/);
      assert.equal(context.aunCollaborationVersion, 1);
      assert.equal(sampleContext.issueAunExecutionContext, undefined);
      const issued = context.issueAunExecutionContext("sample", input);
      assert.equal(Object.isFrozen(issued), true);
      const ability = (manager.get("sample")!.instance as any).abilities[0];
      const original = ability.handler;
      let captured: any;
      ability.handler = async (_params: any, invocation: any) => { captured = invocation; return { status: "ready" }; };
      await context.callPluginAbility("sample", "agent/status/readiness", {}, { ...input, aunExecution: issued });
      assert.equal(captured.aunExecution, issued);
      const originalSet = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
      const timers = new Set<ReturnType<typeof setTimeout>>();
      let created = 0;
      t.mock.method(globalThis, "setTimeout", ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
        const timer = originalSet(callback, ms, ...args); if (ms && ms >= 60_000 - 10_000 && ms <= 60_000) { timers.add(timer); created++; } return timer;
      }) as typeof setTimeout);
      t.mock.method(globalThis, "clearTimeout", ((timer: ReturnType<typeof setTimeout>) => { timers.delete(timer); originalClear(timer); }) as typeof clearTimeout);
      const parentChain = { version: 1, rootRequestId: "root-success", parentRequestId: "parent-success", ancestors: [input.callerAid], deadlineAt: Date.now() + 60_000, maxDepth: 3 };
      const successExecution = context.issueAunExecutionContext("sample", { ...input, requestId: "success-dispose", chain: parentChain });
      const upstream = new AbortController();
      const listenerCount = getEventListeners(upstream.signal, "abort").length;
      await context.callPluginAbility("sample", "agent/status/readiness", {}, { ...input, signal: upstream.signal, aunExecution: successExecution });
      assert.ok(created > 0, "必须实际创建过截止计时器");
      assert.equal(timers.size, 0);
      assert.equal(getEventListeners(upstream.signal, "abort").length, listenerCount);
      assert.equal(upstream.signal.aborted, false);
      await assert.rejects(manager.handle("sample", { task: "已结束", aunExecution: issued } as any), /执行上下文无效/);
      const chain = { version: 1, rootRequestId: "root", parentRequestId: "parent", ancestors: [input.callerAid], deadlineAt: Date.now() + 200, maxDepth: 3 };
      const timed = context.issueAunExecutionContext("sample", { ...input, chain });
      let observed: AbortSignal | undefined;
      ability.handler = async (_params: any, invocation: any) => { observed = invocation.signal; return new Promise((_, reject) => invocation.signal.addEventListener("abort", () => reject(invocation.signal.reason), { once: true })); };
      const keepAlive = setTimeout(() => {}, 1000);
      try { await assert.rejects(context.callPluginAbility("sample", "agent/status/readiness", {}, { ...input, aunExecution: timed }), /总时限/); }
      finally { clearTimeout(keepAlive); ability.handler = original; for (const timer of timers) originalClear(timer); }
      assert.equal(observed?.aborted, true);
      const rejected = context.issueAunExecutionContext("sample", { ...input, requestId: "invalid-params" });
      await assert.rejects(context.callPluginAbility("sample", "agent/status/readiness", { unknown: true }, { ...input, aunExecution: rejected }), /参数无效/);
      await assert.rejects(manager.handle("sample", { task: "不能复用执行前失败对象", aunExecution: rejected } as any), /执行上下文无效/);
      const fresh = context.issueAunExecutionContext("sample", { ...input, requestId: "cross-target" });
      await assert.rejects(sampleContext.callPlugin("legacy", { task: "跨插件转交", aunExecution: fresh }), /插件间调用不能传递 AUN 执行上下文/);

    });

    assert.equal(context.pluginVersion("sample"), "1.0.0");
    assert.equal(context.pluginVersion("missing"), undefined);
    const abilities = await context.listPluginAbilities("sample", "owner.agentid.cn");
    assert.equal(abilities[0].path, "agent/status/readiness");
    assert.equal(abilities[0].contract_revision, "1");
    abilities[0].name = "已篡改";
    assert.equal((await context.listPluginAbilities("sample", "owner.agentid.cn"))[0].name, "就绪状态");
    assert.deepEqual(await context.listPluginAbilities("legacy", "other.agentid.cn"), []);
    await t.test("同一生命周期的高频 Ability 轮询不持续创建组合取消信号", async () => {
      const originalAny = AbortSignal.any;
      let combinations = 0;
      const spy = t.mock.method(AbortSignal, "any", (signals: AbortSignal[]) => { combinations++; return originalAny(signals); });
      try {
        for (let i = 0; i < 100; i++) {
          assert.equal((await context.listPluginAbilities("sample", "owner.agentid.cn"))[0].path, "agent/status/readiness");
          assert.equal((await context.callPluginAbility("sample", "agent/status/readiness", {}, { providerAid: "owner.agentid.cn" })).status, "ready");
        }
        assert.ok(combinations <= 6, `同一生命周期只需固定数量的组合信号，实际创建 ${combinations} 个`);
      } finally { spy.mock.restore(); }
    });
    assert.deepEqual(await context.callPluginAbility("sample", "agent/status/readiness", {}, { providerAid: "owner.agentid.cn" }), { status: "ready", params: {}, providerAid: "owner.agentid.cn", callerAid: undefined });
    for (const callerAid of [undefined, "peer-one.agentid.cn", "peer-two.agentid.cn"]) {
      const params = { callerAid: "parameter.agentid.cn" };
      assert.deepEqual(await context.callPluginAbility("sample", "agent/status/readiness", params, { providerAid: "owner.agentid.cn", callerAid }),
        { status: "ready", params, providerAid: "owner.agentid.cn", callerAid }, "调用者身份只能来自宿主上下文，不能读取业务参数");
    }
    await assert.rejects(context.callPluginAbility("sample", "agent/status/readiness", {}, { providerAid: "other.agentid.cn" }), /未绑定|关联/);
    await assert.rejects(context.callPluginAbility("sample", "unknown/path", {} , { providerAid: "owner.agentid.cn" }), /未声明|不存在/);
    const ability = (manager.get("sample")!.instance as any).abilities[0];
    const originalHandler = ability.handler;
    let lateMessage: ((text: string, options?: { delta?: boolean }) => Promise<void>) | undefined;
    const chunks: string[] = [];
    ability.handler = async (_params: unknown, invocation: any) => {
      lateMessage = invocation.onMessage;
      await invocation.onMessage("实际正文", { delta: true });
      return { status: "ready" };
    };
    await context.callPluginAbility("sample", "agent/status/readiness", {}, {
      providerAid: "owner.agentid.cn", callerAid: "peer-one.agentid.cn",
      onMessage: async (text: string) => { chunks.push(text); },
    });
    assert.deepEqual(chunks, ["实际正文"], "能力调用必须在结束前转发正文");
    await assert.rejects(lateMessage!("迟到正文"), /调用已结束|实例已失效/);
    assert.deepEqual(chunks, ["实际正文"]);
    await assert.rejects(context.callPluginAbility("sample", "agent/status/readiness", {}, {
      providerAid: "owner.agentid.cn", callerAid: "peer-one.agentid.cn",
      onMessage: async () => { throw new Error("AUN 发送失败"); },
    }), /AUN 发送失败/);
    ability.handler = originalHandler;
    (globalThis as any).__mabSampleHealth = "degraded";
    assert.deepEqual(await context.listPluginAbilities("sample", "owner.agentid.cn"), [], "record.ready 时 health.degraded 不能进入在线能力列表");
    (globalThis as any).__mabSampleHealth = "ready";
    const sampleInstance = manager.get("sample")!.instance!;
    const originalHealth = sampleInstance.health;
    sampleInstance.health = async () => { throw new Error("健康状态暂不可读"); };
    assert.deepEqual(await context.listPluginAbilities("sample", "owner.agentid.cn"), []);
    sampleInstance.health = originalHealth;
    ability.definition.contract_revision = "";
    await assert.rejects(context.listPluginAbilities("sample", "owner.agentid.cn"), /contract_revision/);
    ability.definition.contract_revision = "1";
    ability.definition.path = "agent/example_read";
    assert.equal((await context.listPluginAbilities("sample", "owner.agentid.cn"))[0].path, "agent/example_read", "协议允许的下划线路径必须可加载");
    ability.definition.path = "agent/status/readiness";
    const pending = context.callPluginAbility("sample", "agent/status/readiness", { wait: true }, { providerAid: "owner.agentid.cn" });
    pending.catch(() => undefined);
    const startDeadline = Date.now() + 1_000;
    while (!(globalThis as any).__mabAbilityStarted && Date.now() < startDeadline) await new Promise(resolve => setImmediate(resolve));
    assert.equal((globalThis as any).__mabAbilityStarted, true, "Ability handler 应已启动");
    await manager.reload("aun");
    await assert.rejects(pending, /Ability 上下文已撤销/);
    await assert.rejects(context.listPluginAbilities("sample", "owner.agentid.cn"), /Ability 上下文已撤销/);
    const originalConfig = manager.config.bind(manager);
    let releaseConfig!: () => void;
    const configGate = new Promise<void>(resolve => { releaseConfig = resolve; });
    let configStarted!: () => void;
    const configEntered = new Promise<void>(resolve => { configStarted = resolve; });
    manager.config = async id => { if (id === "aun") { configStarted(); await configGate; } return originalConfig(id); };
    try {
      const newContext = (globalThis as any).__mabAbilityContext;
      const reading = newContext.listPluginAbilities("sample", "owner.agentid.cn");
      reading.catch(() => undefined);
      await configEntered;
      await manager.reload("sample");
      releaseConfig();
      await assert.rejects(reading, /插件实例已改变/);
    } finally { manager.config = originalConfig; releaseConfig(); }
    let releaseHealth!: () => void;
    (globalThis as any).__mabHealthGate = new Promise<void>(resolve => { releaseHealth = resolve; });
    const currentAunContext = (globalThis as any).__mabAbilityContext;
    const healthRead = currentAunContext.listPluginAbilities("sample", "owner.agentid.cn");
    healthRead.catch(() => undefined);
    const healthDeadline = Date.now() + 1_000;
    while (!(globalThis as any).__mabHealthStarted && Date.now() < healthDeadline) await new Promise(resolve => setImmediate(resolve));
    assert.equal((globalThis as any).__mabHealthStarted, true, "health 检查应已开始");
    await manager.reload("sample");
    releaseHealth();
    await assert.rejects(healthRead, /Ability 上下文已撤销/);
    let handlerCalls = 0;
    (manager.get("sample")!.instance!.abilities![0] as any).handler = async () => { handlerCalls++; return { status: "ready" }; };
    let authorized = true;
    const revoked = Object.assign(new Error("Ability 发布授权已撤销"), { code: "publication_changed" });
    let releaseAuthorizationConfig!: () => void;
    const authorizationConfigGate = new Promise<void>(resolve => { releaseAuthorizationConfig = resolve; });
    let authorizationConfigStarted!: () => void;
    const authorizationConfigEntered = new Promise<void>(resolve => { authorizationConfigStarted = resolve; });
    manager.config = async id => { if (id === "aun") { authorizationConfigStarted(); await authorizationConfigGate; } return originalConfig(id); };
    try {
      const revokedCall = currentAunContext.callPluginAbility("sample", "agent/status/readiness", {}, {
        providerAid: "owner.agentid.cn",
        beforeStart: () => { if (!authorized) throw revoked; },
      });
      revokedCall.catch(() => undefined);
      await authorizationConfigEntered;
      authorized = false;
      releaseAuthorizationConfig();
      await assert.rejects(revokedCall, error => error === revoked);
      assert.equal(handlerCalls, 0, "前置异步检查期间撤销授权后不能执行 handler");
    } finally { manager.config = originalConfig; releaseAuthorizationConfig(); }
    let releaseBeforeStart!: () => void, enterBeforeStart!: () => void;
    const beforeStartGate = new Promise<void>(resolve => { releaseBeforeStart = resolve; });
    const beforeStartEntered = new Promise<void>(resolve => { enterBeforeStart = resolve; });
    try {
      const guardedCall = currentAunContext.callPluginAbility("sample", "agent/status/readiness", {}, {
        providerAid: "owner.agentid.cn", beforeStart: async () => { enterBeforeStart(); await beforeStartGate; },
      });
      guardedCall.catch(() => undefined);
      await beforeStartEntered;
      assert.equal(handlerCalls, 0, "异步启动前校验完成前不能执行 handler");
      releaseBeforeStart();
      await guardedCall;
      assert.equal(handlerCalls, 1);
      handlerCalls = 0;
    } finally { releaseBeforeStart(); }
    const expiresAt = Date.now() + 1_000;
    let clock = expiresAt - 500;
    t.mock.method(Date, "now", () => clock);
    let releaseDeadlineConfig!: () => void;
    const deadlineConfigGate = new Promise<void>(resolve => { releaseDeadlineConfig = resolve; });
    let deadlineConfigStarted!: () => void;
    const deadlineConfigEntered = new Promise<void>(resolve => { deadlineConfigStarted = resolve; });
    manager.config = async id => { if (id === "aun") { deadlineConfigStarted(); await deadlineConfigGate; } return originalConfig(id); };
    try {
      const expiredCall = currentAunContext.callPluginAbility("sample", "agent/status/readiness", {}, { providerAid: "owner.agentid.cn", expiresAt });
      expiredCall.catch(() => undefined);
      await deadlineConfigEntered;
      clock = expiresAt + 1;
      releaseDeadlineConfig();
      await assert.rejects(expiredCall, (error: any) => error.code === "message_expired");
      assert.equal(handlerCalls, 0, "跨过截止时间后不能执行 handler");
    } finally { manager.config = originalConfig; releaseDeadlineConfig(); }
  } finally {
    for (const id of ["aun", "sample", "legacy"]) if (manager.get(id)?.instance) await manager.stop(id);
    delete (globalThis as any).__mabAbilityContext;
    delete (globalThis as any).__mabSampleContext;
    delete (globalThis as any).__mabAbilityStarted;
    delete (globalThis as any).__mabSampleHealth;
    delete (globalThis as any).__mabHealthGate;
    delete (globalThis as any).__mabHealthStarted;
    await manager.logs.flush(); await rm(root, { recursive: true, force: true });
  }
});

test("个人助理通过核心只读转发读取 AUN 文件，其他插件不能调用该入口", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-aun-file-reader-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    for (const [id, type, entry] of [
      ["aun", "channel", "module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),readAunFile:async(aid,path,options)=>JSON.stringify({aid,path,options})};"],
      ["personal-assistant", "agent", "module.exports={manifest:require('./plugin.json'),activate:async c=>{globalThis.__mabPaFsContext=c},deactivate:async()=>{},health:async()=>({status:'ready'})};"],
      ["other", "agent", "module.exports={manifest:require('./plugin.json'),activate:async c=>{globalThis.__mabOtherFsContext=c},deactivate:async()=>{},health:async()=>({status:'ready'})};"],
    ] as const) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: type === "channel" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), entry);
    }
    await manager.discover(); await manager.start("aun"); await manager.start("personal-assistant"); await manager.start("other");
    let context = (globalThis as any).__mabPaFsContext;
    assert.deepEqual(JSON.parse(await context.readAunFile("provider.agentid.cn", "/ability/index.json", { maxBytes: 128 * 1024, sourceAid: "self.agentid.cn" })), {
      aid: "provider.agentid.cn", path: "/ability/index.json", options: { maxBytes: 128 * 1024, timeoutMs: 15_000, sourceAid: "self.agentid.cn" },
    });
    await assert.rejects((globalThis as any).__mabOtherFsContext.readAunFile("provider.agentid.cn", "/ability/index.json"), /仅个人助理/);
    await assert.rejects(context.readAunFile("bad aid", "/ability/index.json"), /AID/);
    await assert.rejects(context.readAunFile("provider.agentid.cn", "ability/index.json"), /路径/);
    await assert.rejects(context.readAunFile("provider.agentid.cn", "/ability/index.json", { maxBytes: 0 }), /限制/);
    const aun = manager.get("aun")!.instance!;
    (aun as any).readAunFile = async () => 123;
    await assert.rejects(context.readAunFile("provider.agentid.cn", "/ability/index.json"), /内容无效/);
    for (const action of ["stop", "reload"] as const) {
      let release!: (value: string) => void;
      let reading!: () => void;
      const started = new Promise<void>(resolve => { reading = resolve; });
      (aun as any).readAunFile = () => { reading(); return new Promise<string>(resolve => { release = resolve; }); };
      const pending = context.readAunFile("provider.agentid.cn", "/ability/index.json");
      await started;
      await manager[action]("personal-assistant");
      const rejected = assert.rejects(pending, /旧调用已失效/);
      release("旧实例的读取结果");
      await rejected;
      if (action === "stop") await manager.start("personal-assistant");
      context = (globalThis as any).__mabPaFsContext;
    }
    await manager.stop("aun");
    await assert.rejects(context.readAunFile("provider.agentid.cn", "/ability/index.json"), /未就绪/);
    await manager.stop("personal-assistant");
    await assert.rejects(context.readAunFile("provider.agentid.cn", "/ability/index.json"));
  } finally {
    for (const id of ["other", "personal-assistant", "aun"]) if (manager.get(id)?.instance) await manager.stop(id);
    delete (globalThis as any).__mabPaFsContext;
    delete (globalThis as any).__mabOtherFsContext;
    await manager.logs.flush(); await rm(root, { recursive: true, force: true });
  }
});

test("目录发现校验显式 ID 并保留不同来源的现有插件", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-package-source-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state"), publisherResolver: async () => "m2lihui" });
  try {
    for (const [folder, name, version, id] of [["aa", "agent-bridge-personal-assistant", "1.0.0", undefined], ["bb", "agent-bridge-pa", "2.0.0", "personal-assistant"]]) {
      const directory = join(root, folder!); await mkdir(directory);
      await writeFile(join(directory, "package.json"), JSON.stringify({ name, version, agentBridge: { id, plugin: "./plugin.json" } }));
      await writeFile(join(directory, "plugin.json"), JSON.stringify({ id: "personal-assistant", version, entry: "index.js", apiVersion: "1", capabilities: [] }));
    }
    await manager.discover();
    assert.equal(manager.list()[0].packageName, "agent-bridge-personal-assistant");
    await manager.logs.flush();
    assert.ok((await manager.logs.page()).logs.some(entry => entry.level === "warn" && entry.message.includes("来源冲突")));
    await writeFile(join(root, "bb", "package.json"), JSON.stringify({ name: "agent-bridge-pa", version: "2.0.0", agentBridge: { id: "other", plugin: "./plugin.json" } }));
    await assert.rejects(manager.discover(), /ID|清单/);
  } finally { await manager.logs.flush(); await rm(root, { recursive: true, force: true }); }
});

test("模型来源只列出显式声明者并且只能调用已就绪的独立入口", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-model-provider-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    for (const [id, capabilities, provider] of [
      ["model-agent", ["chat", "model-provider"], "({complete:async request=>({text:JSON.stringify({keys:Object.keys(request),prompt:request.prompt})})})"],
      ["ordinary-agent", ["chat"], "undefined"],
    ] as const) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities }));
      await writeFile(join(dir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'task'}),modelProvider:${provider}};`);
    }
    await manager.discover();
    assert.deepEqual(manager.listModelProviders().map(item => item.id), ["model-agent"]);
    assert.equal(manager.listModelProviders()[0].available, false);
    await assert.rejects(() => manager.completeModelProvider("model-agent", { prompt: "hello", sessionId: "private-session", timeoutMs: 1000, signal: new AbortController().signal }), /未就绪/);
    await manager.start("model-agent");
    await manager.start("ordinary-agent");
    assert.equal(manager.listModelProviders()[0].available, true);
    const input = { prompt: "hello", sessionId: "private-session", timeoutMs: 1000, signal: new AbortController().signal, management: {}, onMessage: () => {}, attachments: [] };
    const result = await manager.completeModelProvider("model-agent", input);
    assert.deepEqual(JSON.parse(result.text), { keys: ["prompt", "sessionId", "timeoutMs", "signal"], prompt: "hello" });
    await assert.rejects(manager.completeModelProvider("ordinary-agent", input), /未声明模型来源/);
  } finally {
    for (const id of ["model-agent", "ordinary-agent"]) if (manager.get(id)?.instance) await manager.stop(id);
    await rm(root, { recursive: true, force: true });
  }
});

test("启动按钮恢复已退出的桌面 Agent，健康实例和依赖保持运行", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-desktop-start-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const ids = ["doubao", "qwenwork", "workbuddy", "chatgpt", "dsh"];
  try {
    for (const id of ids) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type: "agent", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [], ...(id === "dsh" ? { dependencies: { doubao: ">=1.0.0" } } : {}) }));
      await writeFile(join(dir, "index.js"), "module.exports=class{connected=false;stops=0;async activate(){this.connected=true}async deactivate(){this.stops++}async health(){return {status:this.connected?'ready':'degraded',message:this.connected?'':'桌面已退出'}}};");
    }
    await manager.discover();
    for (const id of ids) {
      await manager.start(id);
      const first = manager.get(id)!.instance as any;
      await manager.start(id);
      assert.equal(manager.get(id)!.instance, first, `${id} 仍连接时不能重载`);
      first.connected = false;
      await manager.start(id);
      assert.notEqual(manager.get(id)!.instance, first, `${id} 断开后必须重新激活`);
      assert.equal(first.stops, 1);
      assert.equal((await manager.health(id)).status, "ready");
    }
    const dependency = manager.get("doubao")!.instance as any;
    dependency.connected = false;
    await manager.reload("dsh");
    assert.equal(manager.get("doubao")!.instance, dependency, "启动依赖不能探测或重启其它桌面");
  } finally {
    for (const id of ids) if (manager.get(id)?.instance) await manager.stop(id);
    await rm(root, { recursive: true, force: true });
  }
});

test("AUN 托管包优先于旧内置副本，旧托管包更新目标使用 auncore", async () => {
  for (const [bundled, managed] of [["1.0.31", "1.0.29"], ["1.0.31", "1.0.32"], ["1.0.31", "1.0.31"], ["1.0.10", "1.0.9"], ["1.0.9", "1.0.10"]] as const) {
    const root = await mkdtemp(join(tmpdir(), "mab-plugin-precedence-"));
    const bundledDir = join(root, "plugins", "aun");
    const managedDir = join(root, "state", "npm", "agent-bridge-aun", "node_modules", "agent-bridge-aun");
    try {
      for (const [dir, version] of [[bundledDir, bundled], [managedDir, managed]]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "package.json"), JSON.stringify({ name: dir === bundledDir ? "agent-bridge-auncore" : "agent-bridge-aun", version, agentBridge: { id: "aun", plugin: "./plugin.json" } }));
        await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "aun", version, entry: "index.js", apiVersion: "1", capabilities: [] }));
        await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'})};");
      }
      const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui" });
      await manager.discover();
      assert.equal(manager.list()[0].path, managedDir);
      assert.equal(manager.list()[0].version, managed);
      assert.equal(manager.packageInfo("aun").managed, true);
      assert.equal(manager.packageInfo("aun").packageName, "agent-bridge-auncore");
      (manager as any).downloadPackage = async (name: string) => { assert.equal(name, "agent-bridge-auncore"); throw new Error("下载探针"); };
      await assert.rejects(manager.upgradePackage("aun"), /下载探针/);
      await manager.start("aun");
      const instance = manager.get("aun")!.instance;
      await manager.discover();
      assert.equal(manager.get("aun")!.instance, instance);
      assert.equal(manager.get("aun")!.record.status, "ready");
      await manager.stop("aun", "stop");
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("同版新旧 AUN 托管包并存时重启选择 auncore", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-aun-rename-"));
  const stateDir = join(root, "state");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir, publisherResolver: async () => "m2lihui" });
  try {
    for (const name of ["agent-bridge-aun", "agent-bridge-auncore"]) {
      const directory = join(stateDir, "npm", name, "node_modules", name);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "package.json"), JSON.stringify({ name, version: "1.0.0", agentBridge: { ...(name.endsWith("auncore") ? { id: "aun" } : {}), plugin: "./plugin.json" } }));
      await writeFile(join(directory, "plugin.json"), JSON.stringify({ id: "aun", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    }
    await manager.discover();
    assert.equal(manager.get("aun")!.record.path, join(stateDir, "npm", "agent-bridge-auncore", "node_modules", "agent-bridge-auncore"));
    assert.equal(manager.packageInfo("aun").packageName, "agent-bridge-auncore");
  } finally { await manager.logs.flush(); await rm(root, { recursive: true, force: true }); }
});

test("后台只在桌面归属明确且任务空闲时重启原实例", async t => {
  const root = await mkdtemp(join(tmpdir(), "mab-desktop-restart-"));
  const desktop = require("../src-ts/plugins/desktop-launch");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const calls: string[] = [];
  const executable = join(root, "WorkBuddyAI.exe");
  const aid = "workbuddy.agentid.cn";
  const health = { status: "ready", details: { port: 9231, transport: "cdp" } };
  let busy = true;
  let pending = false;
  const loaded = { record: { id: "workbuddy", status: "ready" }, tasks: new Set(), instance: {
    health: async () => health,
    desktopLayoutAdapter: { inspect: async () => busy ? { state: "busy" } : { state: "idle", controls: { input: {} } } },
  } };
  (manager as any).plugins.set("workbuddy", loaded);
  (manager as any).plugins.set("aun", { instance: { waitForPendingMessages: async () => { if (pending) throw new Error("原 AUN 请求未结束"); } } });
  (manager as any).config = async (id: string) => id === "aun" ? { bindings: { [aid]: "workbuddy" } } : { transport: "cdp", executablePath: executable };
  (manager as any).stopImpl = async () => { calls.push("停止插件"); };
  (manager as any).startPlugin = async () => { calls.push("启动插件"); };
  t.mock.method(desktop, "isWindowsExecutableRunning", async () => true);
  t.mock.method(desktop, "windowsDesktopEndpointIdentity", async () => "123:456");
  t.mock.method(desktop, "terminateWindowsDesktop", async (_file: string, _port: number, _platform: string, _run: unknown, identity: string) => {
    assert.equal(identity, "123:456"); calls.push("结束已核验进程"); return [123];
  });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await writeFile(executable, "");
    await assert.rejects(manager.restartDesktop("dsh-chrome", { aid }), /不支持桌面重启/);
    await assert.rejects(manager.restartDesktop("workbuddy", { aid: "another.agentid.cn" }), /关联缺失、已变化或不唯一/);
    await assert.rejects(manager.restartDesktop("workbuddy"), /桌面未确认空闲/);
    busy = false;
    pending = true;
    await assert.rejects(manager.restartDesktop("workbuddy", { aid, executable }), /原 AUN 请求未结束/);
    assert.deepEqual(calls, []);
    pending = false;
    assert.deepEqual(await manager.restartDesktop("workbuddy", { aid, executable }), { executable, processIds: [123], health });
    assert.deepEqual(calls, ["结束已核验进程", "停止插件", "启动插件"]);
  } finally {
    Object.defineProperty(process, "platform", platform);
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("尚未关联 AID 的桌面可以首次恢复，已有绑定时必须明确传入原 AID", async t => {
  const root = await mkdtemp(join(tmpdir(), "mab-first-desktop-restart-"));
  const desktop = require("../src-ts/plugins/desktop-launch");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const executable = join(root, "QwenWorkCN.exe");
  const aid = "qwenwork.agentid.cn";
  const health = { status: "ready", details: { port: 9228 } };
  const calls: string[] = [];
  let bindings: Record<string, string> = {};
  const loaded = { record: { id: "qwenwork", status: "ready" }, tasks: new Set(), instance: {
    health: async () => health,
    desktopLayoutAdapter: { inspect: async () => ({ state: "idle", controls: { input: {} } }) },
  } };
  (manager as any).plugins.set("qwenwork", loaded);
  (manager as any).plugins.set("aun", { instance: {
    waitForPendingMessages: async () => {},
    aunManagement: { list: async () => ({ bindings }) },
  } });
  (manager as any).config = async (id: string) => id === "aun" ? { bindings, binding_times: { [aid]: "binding-1" } } : { executablePath: executable };
  (manager as any).stopImpl = async () => { calls.push("停止插件"); };
  (manager as any).startPlugin = async () => { calls.push("启动插件"); };
  t.mock.method(desktop, "isWindowsExecutableRunning", async () => true);
  t.mock.method(desktop, "windowsDesktopEndpointIdentity", async () => "123:456");
  t.mock.method(desktop, "terminateWindowsDesktop", async () => { calls.push("结束已核验进程"); return [123]; });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await writeFile(executable, "");
    assert.deepEqual(await manager.restartDesktop("qwenwork", { executable }), { executable, processIds: [123], health });
    bindings = { [aid]: "qwenwork" };
    await assert.rejects(manager.restartDesktop("qwenwork", { executable }), /关联缺失、已变化或不唯一/);
    await assert.rejects(manager.restartDesktop("qwenwork", { aid: "other.agentid.cn", executable }), /关联缺失、已变化或不唯一/);
    assert.deepEqual(await manager.restartDesktop("qwenwork", { aid, executable }), { executable, processIds: [123], health });
    assert.deepEqual(calls, ["结束已核验进程", "停止插件", "启动插件", "结束已核验进程", "停止插件", "启动插件"]);
  } finally {
    Object.defineProperty(process, "platform", platform);
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("插件重载同时刷新内部依赖，其他插件的缓存保持不变", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-reload-dependency-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    for (const id of ["demo", "other"]) {
      const dir = join(root, "plugins", id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
      await writeFile(join(dir, "client.js"), "module.exports = { text: '旧版' };");
      await writeFile(join(dir, "index.js"), "const client=require('./client');module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:client.text})};");
    }
    await manager.discover();
    await manager.start("demo");
    await manager.start("other");
    assert.equal((await manager.handle("demo", { task: "请求" })).text, "旧版");
    for (const id of ["demo", "other"]) await writeFile(join(root, "plugins", id, "client.js"), "module.exports = { text: '新版' };");
    await manager.reload("demo");
    assert.equal((await manager.handle("demo", { task: "请求" })).text, "新版");
    assert.equal((await manager.handle("other", { task: "请求" })).text, "旧版");
  } finally {
    for (const id of ["demo", "other"]) if (manager.get(id)?.instance) await manager.stop(id);
    await rm(root, { recursive: true, force: true });
  }
});

test("相同插件版本的并发升级只下载和重载一次", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-concurrent-update-"));
  const name = "agent-bridge-demo";
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"),
    versions: new VersionManager({ stateDir: join(root, "state"), npm: async () => '"1.0.1"' }), publisherResolver: async () => "m2lihui" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let downloads = 0;
  let results: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    for (const [dir, version] of [[join(root, "plugins", "demo"), "1.0.0"], [join(root, "download", "node_modules", name), "1.0.1"]]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, version, agentBridge: { plugin: "./plugin.json" } }));
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "demo", version, entry: "index.js", apiVersion: "1", capabilities: [] }));
      await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'})};");
    }
    await manager.discover(); await manager.start("demo");
    (manager as any).downloadPackage = async () => { downloads++; await gate; return join(root, "download"); };
    results = Promise.allSettled([manager.upgradePackage("demo", name, "1.0.1"), manager.upgradePackage("demo", name, "1.0.1")]);
    for (let i = 0; i < 100 && downloads === 0; i++) await new Promise(resolve => setTimeout(resolve, 1));
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(downloads, 1);
    release();
    assert.ok((await results).every(result => result.status === "fulfilled"));
  } finally {
    release(); await results;
    if (manager.get("demo")?.instance) await manager.stop("demo");
    await rm(root, { recursive: true, force: true });
  }
});

for (const duringUpgrade of [false, true]) test(`${duringUpgrade ? "升级中手动停止" : "已停止插件升级"}只更新包且不会重新启动`, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-stopped-update-"));
  const name = "agent-bridge-doubao";
  const stateDir = join(root, "state");
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir,
    versions: new VersionManager({ stateDir, npm: async () => '"1.0.1"' }), publisherResolver: async () => "m2lihui" });
  let entered!: () => void;
  let release!: () => void;
  const downloading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    for (const [dir, version] of [[join(root, "plugins", "doubao"), "1.0.0"], [join(root, "download", "node_modules", name), "1.0.1"]]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, version, agentBridge: { plugin: "./plugin.json" } }));
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "doubao", version, entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
      await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})};");
    }
    await manager.discover(); await manager.start("doubao");
    (manager as any).downloadPackage = async () => { entered(); if (duringUpgrade) await gate; return join(root, "download"); };
    if (!duringUpgrade) await manager.stop("doubao");
    const upgrading = manager.upgradePackage("doubao", name, "1.0.1");
    await downloading;
    const stopping = duringUpgrade ? manager.stop("doubao") : Promise.resolve();
    release();
    await Promise.all([upgrading, stopping]);
    assert.equal(manager.get("doubao")?.record.version, "1.0.1");
    assert.equal(manager.get("doubao")?.record.status, "disabled");
    assert.equal(manager.get("doubao")?.instance, undefined);
    await manager.start("doubao");
    assert.equal(manager.get("doubao")?.record.status, "ready");
  } finally {
    release();
    if (manager.get("doubao")?.instance) await manager.stop("doubao");
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("随包插件检查独立 npm 更新，升级后重启仍选新副本，失败恢复内置版本", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-bundled-update-"));
  const stateDir = join(root, "state"); const pluginsDir = join(root, "plugins");
  const packageName = "agent-bridge-demo";
  const writePlugin = async (dir: string, version: string, failed = false) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: packageName, version, agentBridge: { plugin: "./plugin.json" } }));
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "demo", version, entry: "index.js", apiVersion: "1", capabilities: [] }));
    await writeFile(join(dir, "index.js"), `let config; module.exports = { activate: async(context)=>{config=context.config;${failed ? 'throw new Error("升级测试失败")' : ''}}, deactivate: async()=>{}, health: async()=>({status:"ready",details:config}) };`);
  };
  try {
    await writePlugin(join(pluginsDir, "demo"), "1.0.0");
    const versions = new VersionManager({ stateDir, npm: async () => JSON.stringify({ version: "1.0.1" }) });
    const options = { pluginsDir, stateDir, versions, publisherResolver: async () => "m2lihui" };
    const manager = new PluginManager(options); await manager.discover(); await manager.start("demo");
    const config = { executablePath: "C:\\Programs\\QwenWorkCN\\1.2.5\\QwenWorkCN.exe", aid: "existing.agentid.cn", cdpPort: 9228 };
    await manager.saveConfig("demo", config);
    assert.equal((await manager.checkPackageUpdates()).find((item) => item.packageName === packageName)?.state, "update-available");
    assert.equal(manager.list()[0].autoUpdate, true);
    const downloaded = join(root, "downloaded");
    await writePlugin(join(downloaded, "node_modules", packageName), "1.0.1", true);
    (manager as any).downloadPackage = async () => downloaded;
    await assert.rejects(manager.upgradePackage("demo", packageName, "1.0.1"), /升级测试失败/);
    assert.equal(manager.list()[0].version, "1.0.0"); assert.equal(manager.list()[0].status, "ready");
    assert.deepEqual((await manager.health("demo") as { details?: unknown }).details, config);
    await writePlugin(join(downloaded, "node_modules", packageName), "1.0.1");
    assert.equal((await manager.upgradePackage("demo", packageName, "1.0.1")).version, "1.0.1");
    assert.deepEqual((await manager.health("demo") as { details?: unknown }).details, config);
    await manager.stop("demo");
    const restarted = new PluginManager(options); await restarted.discover();
    assert.equal(restarted.list()[0].version, "1.0.1");
    assert.equal(restarted.packageInfo("demo").managed, true);
    await restarted.start("demo");
    assert.deepEqual((await restarted.health("demo") as { details?: unknown }).details, config);
    await restarted.stop("demo");
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const managed of [false, true]) test(`${managed ? "托管" : "内置"}插件缺少桌面程序时保留新版，补装程序后无需再次升级`, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-upgrade-without-desktop-"));
  const stateDir = join(root, "state"); const pluginsDir = join(root, "plugins");
  const packageName = "agent-bridge-demo";
  const prefix = join(stateDir, "npm", packageName);
  const downloaded = join(root, "downloaded");
  const options = { pluginsDir, stateDir, publisherResolver: async () => "m2lihui", versions: new VersionManager({ stateDir, npm: async () => '"1.0.1"' }) };
  const manager = new PluginManager(options);
  const restarted = new PluginManager(options);
  const message = "未找到测试桌面.exe，请安装桌面程序或配置 executablePath";
  const writePlugin = async (directory: string, version: string) => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: packageName, version, agentBridge: { plugin: "./plugin.json" } }));
    await writeFile(join(directory, "plugin.json"), JSON.stringify({ id: "demo", type: "agent", version, entry: "index.js", apiVersion: "1", capabilities: [] }));
    await writeFile(join(directory, "index.js"), `module.exports={activate:async c=>{if(!require('node:fs').existsSync(c.config.executablePath))throw Object.assign(new Error(${JSON.stringify(message)}),{code:'DESKTOP_EXECUTABLE_NOT_FOUND'})},deactivate:async()=>{},health:async()=>({status:'ready'})};`);
  };
  try {
    await writePlugin(managed ? join(prefix, "node_modules", packageName) : join(pluginsDir, "demo"), "1.0.0");
    await manager.discover();
    const config = { executablePath: join(root, "desktop.exe"), aid: "existing.agentid.cn" };
    await manager.saveConfig("demo", config);
    const sessions = join(stateDir, "demo", "sessions.json");
    await writeFile(sessions, '{"peer":"existing-session"}');
    await assert.rejects(manager.start("demo"), { code: "DESKTOP_EXECUTABLE_NOT_FOUND" });
    await writePlugin(join(downloaded, "node_modules", packageName), "1.0.1");
    let downloads = 0;
    (manager as any).downloadPackage = async () => { downloads++; return downloaded; };
    const record = await manager.upgradePackage("demo", packageName, "1.0.1");
    assert.equal(record.version, "1.0.1");
    assert.equal(record.status, "failed");
    assert.equal(record.error, message);
    assert.equal(manager.packageInfo("demo").managed, true);
    assert.equal((await manager.checkPackageUpdates()).find(item => item.packageName === packageName)?.state, "latest");
    assert.deepEqual(await manager.config("demo"), config);
    assert.equal(await readFile(sessions, "utf8"), '{"peer":"existing-session"}');
    await manager.logs.flush();
    const logs = (await manager.logs.page()).logs;
    assert.ok(logs.some(entry => entry.message === "插件包已更新，桌面程序尚未安装：demo"));
    assert.ok(!logs.some(entry => entry.message.includes("升级失败并已回滚")));
    await restarted.discover();
    assert.equal(restarted.get("demo")?.record.version, "1.0.1");
    await assert.rejects(restarted.start("demo"), { code: "DESKTOP_EXECUTABLE_NOT_FOUND" });
    await writeFile(config.executablePath, "模拟后续安装桌面程序");
    await restarted.start("demo");
    assert.equal(restarted.get("demo")?.record.status, "ready");
    assert.equal(restarted.get("demo")?.record.version, "1.0.1");
    assert.equal(downloads, 1);
  } finally {
    for (const current of [manager, restarted]) {
      if (current.get("demo")?.instance) await current.stop("demo");
      await current.logs.flush();
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("升级前预加载候选入口，缺少运行依赖时保留当前插件", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-upgrade-missing-dependency-"));
  const stateDir = join(root, "state"); const pluginsDir = join(root, "plugins");
  const packageName = "agent-bridge-demo";
  const oldPlugin = join(pluginsDir, "demo");
  const downloaded = join(root, "downloaded");
  const candidate = join(downloaded, "node_modules", packageName);
  let deactivated = 0;
  try {
    await mkdir(oldPlugin, { recursive: true });
    await writeFile(join(oldPlugin, "package.json"), JSON.stringify({ name: packageName, version: "1.0.0", agentBridge: { plugin: "./plugin.json" } }));
    await writeFile(join(oldPlugin, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    await writeFile(join(oldPlugin, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{globalThis.__mabUpgradePreflightDeactivated++},health:async()=>({status:'ready'})};");
    (globalThis as any).__mabUpgradePreflightDeactivated = 0;

    await mkdir(candidate, { recursive: true });
    await writeFile(join(candidate, "package.json"), JSON.stringify({ name: packageName, version: "1.0.1", agentBridge: { plugin: "./plugin.json" } }));
    await writeFile(join(candidate, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.1", entry: "index.js", apiVersion: "1", capabilities: [] }));
    await writeFile(join(candidate, "index.js"), "require('missing-upgrade-runtime-dependency'); module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'})};");

    const manager = new PluginManager({ pluginsDir, stateDir, publisherResolver: async () => undefined });
    await manager.discover(); await manager.start("demo");
    (manager as any).downloadPackage = async () => downloaded;
    await assert.rejects(manager.upgradePackage("demo", packageName, "1.0.1"), /Cannot find module|MODULE_NOT_FOUND/);
    assert.equal((globalThis as any).__mabUpgradePreflightDeactivated, deactivated);
    assert.equal(manager.get("demo")?.record.version, "1.0.0");
    assert.equal(manager.get("demo")?.record.status, "ready");
    await manager.stop("demo");
    await manager.logs.flush();
  } finally {
    delete (globalThis as any).__mabUpgradePreflightDeactivated;
    await rm(root, { recursive: true, force: true });
  }
});

for (const nested of [true, false]) test(`托管插件升级后清理旧依赖${nested ? "嵌套" : "平铺"}路径缓存`, async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-upgrade-path-cache-"));
  const stateDir = join(root, "state");
  const pluginsDir = join(root, "plugins");
  const name = "agent-bridge-demo";
  const prefix = join(stateDir, "npm", name);
  const oldPlugin = join(prefix, "node_modules", name);
  const downloaded = join(root, "download");
  const newPlugin = join(downloaded, "node_modules", name);
  const writePlugin = async (directory: string, version: string, depPath: string) => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, version, agentBridge: { plugin: "./plugin.json" } }));
    await writeFile(join(directory, "plugin.json"), JSON.stringify({ id: "demo", version, entry: "index.js", apiVersion: "1", capabilities: [] }));
    await writeFile(join(directory, "index.js"), `const dep=require(${JSON.stringify(depPath)});module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready',details:{dependency:dep.version}})};`);
  };
  try {
    await writePlugin(oldPlugin, "1.0.0", "legacy-dependency");
    const oldDependency = nested ? join(oldPlugin, "node_modules", "legacy-dependency") : join(prefix, "node_modules", "legacy-dependency");
    await mkdir(oldDependency, { recursive: true });
    await writeFile(join(oldDependency, "index.js"), "module.exports = {version:'旧版'};\n");
    await writePlugin(newPlugin, "1.0.1", "legacy-dependency");
    await mkdir(join(downloaded, "node_modules", "legacy-dependency"), { recursive: true });
    await writeFile(join(downloaded, "node_modules", "legacy-dependency", "index.js"), "module.exports = {version:'新版'};\n");
    const manager = new PluginManager({ pluginsDir, stateDir, publisherResolver: async () => undefined });
    await manager.discover();
    await manager.start("demo");
    (manager as any).downloadPackage = async () => downloaded;
    assert.equal((await manager.upgradePackage("demo", name, "1.0.1")).version, "1.0.1");
    assert.equal(manager.get("demo")?.record.status, "ready");
    const health = await manager.health("demo");
    assert.equal("details" in health ? health.details?.dependency : undefined, "新版");
    await manager.stop("demo");
    await manager.logs.flush();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("通道会话隔离、续接和重启恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-sessions-"));
  try {
    const store = new ChannelSessions(root); const seen: string[] = [];
    const message: any = { channel: "feishu", recipientId: "cli_1", chatId: "group", peerId: "peer", text: "消息" };
    const call = async (sessionId: string) => { seen.push(sessionId); return { text: "回复", sessionId: "agent-session" }; };
    await store.run(message, "dsh", call); await store.run(message, "dsh", call);
    assert.equal(seen[1], "agent-session");
    assert.notEqual(seen[0], "agent-session");
    const resumed = new ChannelSessions(root);
    await resumed.run(message, "dsh", call); assert.equal(seen[2], "agent-session");
    await resumed.run({ ...message, recipientId: "cli_2" }, "dsh", call); assert.notEqual(seen[3], seen[0]);
    await resumed.run({ ...message, channel: "aun" }, "dsh", call); assert.notEqual(seen[4], seen[0]);
    await resumed.run(message, "doubao", call); assert.notEqual(seen[5], "agent-session");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("插件运行时控制地址可注入且默认不设置", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-plugin-runtime-"));
  try {
    const dir = join(root, "plugins", "demo", "1.0.0");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    await writeFile(join(dir, "index.js"), "module.exports={activate:async(context)=>{globalThis.runtimeUrls??=[];globalThis.runtimeUrls.push(context.runtime?.controlUrl)},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};");
    (globalThis as any).runtimeUrls = [];
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
    await manager.discover();
    await manager.start("demo");
    manager.setControlUrl("http://127.0.0.1:43210");
    await manager.reload("demo");
    assert.deepEqual((globalThis as any).runtimeUrls, [undefined, "http://127.0.0.1:43210"]);
    await manager.stop("demo");
    delete (globalThis as any).runtimeUrls;
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("同一来源排队续接，失败不污染会话且不同来源可并发", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-session-queue-"));
  try {
    const store = new ChannelSessions(root); const message: any = { channel: "aun", recipientId: "local", peerId: "peer" };
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); const events: string[] = [];
    const first = store.run(message, "dsh", async () => { events.push("first"); await gate; return { text: "一", sessionId: "saved" }; });
    const second = store.run(message, "dsh", async (id) => { events.push(id); return { text: "二" }; });
    await store.run({ ...message, peerId: "other" }, "dsh", async () => ({ text: "其它" }));
    assert.deepEqual(events, ["first"]); release(); await Promise.all([first, second]);
    assert.deepEqual(events, ["first", "saved"]);
    await assert.rejects(store.run(message, "dsh", async () => { throw new Error("失败"); }), /失败/);
    await store.run(message, "dsh", async (id) => { assert.equal(id, "saved"); return { text: "恢复" }; });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("插件版本约束支持常用比较符", () => {
  assert.equal(satisfiesVersion("1.2.0", ">=1.0.0 <2.0.0"), true);
  assert.equal(satisfiesVersion("2.0.0", ">=1.0.0 <2.0.0"), false);
  assert.equal(satisfiesVersion("1.0.0", "=1.0.0"), true);
});

test("候选包依赖接受范围内预发布版本并保留上下界", () => {
  assert.equal(satisfiesVersion("1.0.102-test.20261120.1", ">=1.0.85 <1.1.0"), true);
  assert.equal(satisfiesVersion("1.0.84-test.20261120.1", ">=1.0.85"), false);
  assert.equal(satisfiesVersion("1.0.102-test.20261120.1", "<1.0.100"), false);
  assert.equal(satisfiesVersion("1.0.102-test.20261120.1", "=1.0.102"), false);
});

test("npm 提供者信任默认允许 m2lihui 并拒绝未知提供者", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-plugin-trust-default-"));
  const previous = process.env.AGENT_BRIDGE_TRUSTED_PACKAGES;
  try {
    process.env.AGENT_BRIDGE_TRUSTED_PACKAGES = "";
    for (const [id, publisher] of [["personal", "m2lihui"], ["thirdparty", "someone-else"]]) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: `agent-bridge-${id}`, version: "1.0.0", _npmUser: { name: publisher } }));
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    }
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async (name) => name.endsWith("thirdparty") ? "someone-else" : "m2lihui" });
    await manager.discover();
    assert.equal(manager.list().find((item) => item.id === "personal")?.autoUpdate, true);
    assert.equal(manager.list().find((item) => item.id === "thirdparty")?.autoUpdate, false);
  } finally {
    if (previous === undefined) delete process.env.AGENT_BRIDGE_TRUSTED_PACKAGES; else process.env.AGENT_BRIDGE_TRUSTED_PACKAGES = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("插件信任设置按插件优先于提供者并在重启后保留", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-plugin-trust-persist-"));
  const previous = process.env.AGENT_BRIDGE_TRUSTED_PACKAGES;
  try {
    process.env.AGENT_BRIDGE_TRUSTED_PACKAGES = "";
    for (const id of ["allow-one", "deny-one"]) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: `agent-bridge-${id}`, version: "1.0.0", _npmUser: { name: "m2lihui" } }));
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    }
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async (name) => name.endsWith("thirdparty") ? "someone-else" : "m2lihui" });
    await manager.discover();
    await manager.savePluginTrust({ providers: { m2lihui: "deny" }, plugins: { "allow-one": "allow" } });
    assert.equal(manager.list().find((item) => item.id === "allow-one")?.autoUpdate, true);
    assert.equal(manager.list().find((item) => item.id === "deny-one")?.autoUpdate, false);
    await manager.savePluginTrust({ providers: { m2lihui: "allow" }, plugins: { "deny-one": "deny" } });
    assert.equal(manager.list().find((item) => item.id === "deny-one")?.autoUpdate, false);

    const restarted = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async (name) => name.endsWith("thirdparty") ? "someone-else" : "m2lihui" });
    await restarted.discover();
    assert.equal(restarted.list().find((item) => item.id === "deny-one")?.autoUpdate, false);
    assert.equal(restarted.list().find((item) => item.id === "allow-one")?.autoUpdate, true);
  } finally {
    if (previous === undefined) delete process.env.AGENT_BRIDGE_TRUSTED_PACKAGES; else process.env.AGENT_BRIDGE_TRUSTED_PACKAGES = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("npm 提供者查询失败不阻塞发现且默认拒绝自动升级", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-plugin-trust-registry-error-"));
  try {
    const dir = join(root, "plugins", "unknown"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "agent-bridge-unknown", version: "1.0.0" }));
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "unknown", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => { throw new Error("registry unavailable"); } });
    const plugins = await manager.discover();
    assert.equal(plugins[0].status, "discovered");
    assert.equal(plugins[0].autoUpdate, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("旧包名可信名单仍然有效且明确的提供者拒绝优先", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-plugin-trust-legacy-"));
  const previous = process.env.AGENT_BRIDGE_TRUSTED_PACKAGES;
  try {
    process.env.AGENT_BRIDGE_TRUSTED_PACKAGES = "agent-bridge-legacy,agent-bridge-denied";
    for (const id of ["legacy", "denied"]) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: `agent-bridge-${id}`, version: "1.0.0" }));
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    }
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "outside" });
    await manager.discover();
    assert.equal(manager.list().find((item) => item.id === "legacy")?.autoUpdate, true);
    await manager.savePluginTrust({ providers: { outside: "deny" }, plugins: {} });
    assert.equal(manager.list().find((item) => item.id === "denied")?.autoUpdate, false);
  } finally {
    if (previous === undefined) delete process.env.AGENT_BRIDGE_TRUSTED_PACKAGES; else process.env.AGENT_BRIDGE_TRUSTED_PACKAGES = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("插件清单伪造的发布者不会绕过 registry 信任判断", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-plugin-trust-forged-publisher-"));
  try {
    const dir = join(root, "plugins", "forged"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "agent-bridge-forged", version: "1.0.0", _npmUser: { name: "m2lihui" } }));
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "forged", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "outside" });
    await manager.discover();
    assert.equal(manager.list()[0].publisher, "outside");
    assert.equal(manager.list()[0].autoUpdate, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("从没有 package.json 的计划任务目录启动插件", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-task-cwd-"));
  const previous = process.cwd();
  try {
    const dir = join(root, "plugins", "sample"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "sample", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};");
    process.chdir(root);
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
    await manager.discover(); await manager.start("sample");
    assert.equal(manager.list()[0].status, "ready");
    await manager.stop("sample");
  } finally { process.chdir(previous); await rm(root, { recursive: true, force: true }); }
});

test("插件启动失败时返回插件名称、目标进程和原始原因", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-readable-plugin-error-"));
  try {
    const dir = join(root, "qwenwork"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "qwenwork", version: "1.0.0", displayName: "千问办公", entry: "index.js", apiVersion: "1", process: "in-process", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), "module.exports={manifest:require('./plugin.json'),activate:async()=>{throw new Error('CDP 9228 ECONNREFUSED')},deactivate:async()=>{},health:async()=>({status:'failed'}),handle:async()=>({text:''})};");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover();
    await assert.rejects(() => manager.start("qwenwork"), /CDP 9228 ECONNREFUSED/);
    await assert.rejects(() => manager.handle("qwenwork", { task: "你好" }), /千问办公.*QwenWorkCN\.exe.*CDP 9228 ECONNREFUSED/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("插件启动前拒绝缺失依赖", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-dependency-"));
  try {
    const dir = join(root, "needs", "1.0.0"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "needs", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [], dependencies: { aun: ">=1.0.0" } }));
    await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") }); await manager.discover();
    await assert.rejects(() => manager.start("needs"), /缺少插件依赖/);
    assert.equal(manager.list()[0].status, "failed");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("插件整体默认配置用于启动并保留用户显式限制", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-config-defaults-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    for (const id of ["with-defaults", "without-defaults"]) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", configSchema: "config.schema.json", apiVersion: "1", capabilities: ["chat"] }));
      await writeFile(join(dir, "config.schema.json"), JSON.stringify({ type: "object", properties: { allowedPeers: { type: "array", items: { type: "string" }, default: ["*"] }, allowedAgents: { type: "array", items: { type: "string" } }, aid: { type: "string" } }, ...(id === "with-defaults" ? { default: { allowedPeers: ["*"], allowedAgents: ["workbuddy"] } } : {}) }));
      await writeFile(join(dir, "index.js"), "module.exports=class{async activate(c){this.config=c.config}async deactivate(){}async health(){return {status:'ready'}}async handle(){return {text:JSON.stringify(this.config)}}};");
    }
    await manager.discover();
    const defaults = { allowedPeers: ["*"], allowedAgents: ["workbuddy"] };
    assert.deepEqual(await manager.config("with-defaults"), defaults);
    await manager.start("with-defaults");
    assert.deepEqual(JSON.parse((await manager.handle("with-defaults", { task: "查看配置" })).text), defaults);
    await manager.saveConfig("with-defaults", { aid: "assistant.agentid.cn" });
    assert.deepEqual(await manager.config("with-defaults"), { ...defaults, aid: "assistant.agentid.cn" });
    await manager.saveConfig("with-defaults", { allowedPeers: [], allowedAgents: [] });
    assert.deepEqual(await manager.config("with-defaults"), { allowedPeers: [], allowedAgents: [], aid: "assistant.agentid.cn" });
    await manager.reload("with-defaults");
    assert.deepEqual(JSON.parse((await manager.handle("with-defaults", { task: "查看限制" })).text).allowedPeers, []);
    assert.deepEqual(await manager.config("without-defaults"), {});
    for (const value of ["{损坏", "null", "[]", '"无效配置"']) {
      await writeFile(join(root, "state", "with-defaults", "config.json"), value);
      await assert.rejects(manager.config("with-defaults"), /配置.*无法读取|配置.*无效/);
    }
  } finally {
    if (manager.get("with-defaults")?.instance) await manager.stop("with-defaults");
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("插件配置按 schema 重载并拒绝无效值", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-config-"));
  try {
    const dir = join(root, "configurable", "1.0.0"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "configurable", version: "1.0.0", entry: "index.js", configSchema: "config.schema.json", apiVersion: "1", capabilities: [] }));
    await writeFile(join(dir, "config.schema.json"), JSON.stringify({ type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false, "x-agent-bridge": { reload: "reload" } }));
    await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{globalThis.activations=(globalThis.activations||0)+1},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") }); await manager.discover(); await manager.start("configurable");
    assert.deepEqual(await manager.saveConfig("configurable", { value: "ok" }), { action: "reload", restartRequired: false });
    await assert.rejects(() => manager.saveConfig("configurable", { value: 1 } as any), /配置无效/);
    assert.deepEqual(await manager.config("configurable"), { value: "ok" });
  } finally { delete (globalThis as any).activations; await rm(root, { recursive: true, force: true }); }
});

test("依赖插件不能直接卸载并显示诊断", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-dependency-protection-"));
  try {
    for (const [id, dependencies] of [["base", undefined], ["consumer", { base: ">=1.0.0" }]] as const) {
      const dir = join(root, id, "1.0.0"); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [], ...(dependencies ? { dependencies } : {}) }));
      await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};");
    }
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") }); await manager.discover();
    assert.deepEqual(manager.list().find((item) => item.id === "consumer")?.dependencyStatus, []);
    await assert.rejects(() => manager.uninstall("base"), /仍被依赖/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("依赖循环会出现在诊断中", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-cycle-"));
  try {
    for (const [id, dependency] of [["first", "second"], ["second", "first"]] as const) { const dir = join(root, id, "1.0.0"); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [], dependencies: { [dependency]: ">=1.0.0" } })); await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};"); }
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") }); await manager.discover(); assert.ok(manager.list().every((item) => item.dependencyStatus?.includes("存在循环依赖")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("现有六个插件配置兼容且局部更新保留旧字段", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-existing-schema-"));
  try {
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
    await manager.discover();
    for (const id of ["abweb", "aun", "doubao", "dsh", "qwenwork", "workbuddy"]) {
      await manager.install(join(process.cwd(), "plugins", id));
      const config = id === "abweb" ? { publicPath: "/abweb" } : id === "qwenwork"
        ? { aid: "existing.agentid.cn", executablePath: "C:\\Programs\\QwenWorkCN\\1.2.5\\QwenWorkCN.exe", autoStart: true, startupTimeoutMs: 30000 }
        : { aid: "existing.agentid.cn" };
      await manager.saveConfig(id, config);
      await manager.saveConfig(id, {});
      assert.deepEqual(await manager.config(id), config, id);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("依赖会先启动且循环依赖无法启动", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-dependency-start-"));
  try {
    for (const [id, dependencies] of [["consumer", { provider: ">=1.0.0" }], ["provider", {}], ["cyclea", { cycleb: ">=1.0.0" }], ["cycleb", { cyclea: ">=1.0.0" }]] as const) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [], dependencies }));
      await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};");
    }
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") }); await manager.discover();
    await manager.start("consumer");
    assert.equal(manager.get("provider")?.record.status, "ready");
    await assert.rejects(() => manager.start("cyclea"), /循环依赖/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("不兼容的缓存升级不会停用原插件", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-upgrade-compat-"));
  const name = "agent-bridge-sample";
  try {
    for (const [folder, version, requires] of [["npm", "1.0.0", undefined], ["downloads", "2.0.0", { "mu-agent-bridge": ">=999.0.0" }]] as const) {
      const dir = folder === "npm" ? join(root, "state", "npm", name, "node_modules", name) : join(root, "state", "downloads", name, version, "node_modules", name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, version, agentBridge: { plugin: "./plugin.json", ...(requires ? { requires } : {}) } }));
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "sample", version, entry: "index.js", apiVersion: "1", capabilities: [] }));
      await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'ok'})};");
    }
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
    await manager.discover(); await manager.start("sample");
    await assert.rejects(() => manager.upgradePackage("sample", name, "2.0.0"), /核心版本/);
    assert.equal(manager.get("sample")?.record.version, "1.0.0");
    assert.equal(manager.get("sample")?.record.status, "ready");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("已安装插件核心版本不兼容时仍显示在列表中", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-incompatible-installed-"));
  try {
    const name = "agent-bridge-newer"; const dir = join(root, "state", "npm", name, "node_modules", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", agentBridge: { plugin: "./plugin.json", requires: { "mu-agent-bridge": ">=999.0.0" } } }));
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "newer", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
    assert.equal((await manager.discover()).find((record) => record.id === "newer")?.status, "failed");
    assert.match(manager.list().find((record) => record.id === "newer")?.error ?? "", /核心版本/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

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

test("插件上下文只允许调用已就绪的其他插件", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-call-plugin-"));
  try {
    for (const [id, text] of [["source", "source"], ["target", "target"]] as const) {
      const dir = join(root, id, "1.0.0");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", process: "in-process", capabilities: ["chat"] }));
      await writeFile(join(dir, "index.js"), `module.exports = { manifest: require('./plugin.json'), activate: async(context)=>{ if ('${id}' === 'source') { globalThis.callPlugin = context.callPlugin; } }, deactivate: async()=>{}, health: async()=>({status:'ready'}), handle: async(request)=>({text:'${text}:'+request.task}) };\n`);
    }
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover();
    await manager.start("target");
    await manager.start("source");
    const callPlugin = (globalThis as { callPlugin?: (id: string, request: { task: string }) => Promise<{ text: string }> }).callPlugin;
    assert.ok(callPlugin);
    assert.deepEqual(await callPlugin("target", { task: "你好" }), { text: "target:你好" });
    await assert.rejects(() => callPlugin("target", { task: "推理", modelResponseSchema: { type: "object" } } as any), /无工具模型/);
    await assert.rejects(() => callPlugin("source", { task: "loop" }), /自身|self/);
    await manager.stop("target");
    await assert.rejects(() => callPlugin("target", { task: "offline" }), /未就绪|not ready/);
  } finally { delete (globalThis as { callPlugin?: unknown }).callPlugin; await rm(root, { recursive: true, force: true }); }
});

test("管理能力只由 AUN ingress 签发并逐次校验白名单，重载后旧能力失效", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-request-management-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  try {
    const writePlugin = async (id: string, type: string, capabilities: string[], code: string) => {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type, entry: "index.js", apiVersion: "1", capabilities }));
      await writeFile(join(dir, "index.js"), code);
    };
    await writePlugin("personal-assistant", "agent", ["chat", "management"], "module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async(r)=>{globalThis.managementRequest=r;if(r.management){globalThis.managementAbilities=await r.management.listAgents();await r.management.summarizeToday();if(globalThis.managementPause){globalThis.managementReady();await new Promise(resolve=>globalThis.managementContinue=resolve)}if(!globalThis.managementPause)globalThis.managementCall=await r.management.callAgent('target','任务');try{await r.management.callAgent(globalThis.managementPause?'target':'unlisted','任务')}catch(e){globalThis.managementDenied=e.message}}return {text:r.management?'trusted':'untrusted'}}};");
    await writePlugin("target", "agent", ["chat"], "module.exports={manifest:require('./plugin.json'),sessionOperations:['new'],activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'degraded',message:'桌面 CDP 已断开'}),handle:async(r)=>{(globalThis.managementTargetRequests??=[]).push(r);return {text:'target:'+r.task}}};");
    await writePlugin("aun", "channel", ["channel"], "module.exports={manifest:require('./plugin.json'),activate:async(c)=>{globalThis.managementIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready',details:{bindings:{'target.agentid.cn':'target','bad aid':'target','orphan.agentid.cn':'missing','other.agentid.cn':42}}}),aunManagement:{list:async()=>({ok:true}),create:async(input)=>input,bind:async(input)=>input},handle:async()=>({text:''})};");
    await writePlugin("forged-channel", "channel", ["channel"], "module.exports={manifest:require('./plugin.json'),activate:async(c)=>{globalThis.forgedIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})};");
    await manager.discover();
    await manager.start("personal-assistant"); await manager.start("target"); await manager.start("aun"); await manager.start("forged-channel");
    const managementContexts: Array<{ source: string; sessionId: string }> = [];
    manager.sessionManagement.summarizeToday = async (context: { source: string; sessionId: string }) => { managementContexts.push(context); return { summary: "" } as any; };
    await manager.saveConfig("personal-assistant", { allowedPeers: ["admin.agentid.cn", "second.agentid.cn"], allowedAgents: ["target"] });
    const ingress = (globalThis as any).managementIngress;
    let result = "";
    await ingress.publish({ channel: "aun", peerId: "admin.agentid.cn", text: "你好", agentPlugin: "personal-assistant", reply: async (text: string) => { result = text; } });
    assert.equal(result, "trusted");
    const request = (globalThis as any).managementRequest;
    const abilities = (globalThis as any).managementAbilities;
    assert.deepEqual(abilities.find((item: any) => item.id === "target"), {
      id: "target", displayName: "target", status: "ready", available: true, reason: "", capabilities: ["chat"], aids: ["target.agentid.cn"], callable: true,
    });
    await (globalThis as any).forgedIngress.publish({ channel: "forged-channel", peerId: "admin.agentid.cn", text: "伪造", agentPlugin: "personal-assistant", reply: async () => undefined });
    assert.equal((globalThis as any).managementRequest.management, undefined);
    assert.equal(managementContexts.length, 1);
    await ingress.publish({ channel: "aun", peerId: "second.agentid.cn", threadId: "topic-2", text: "另一来源", agentPlugin: "personal-assistant", reply: async () => undefined });
    assert.equal(managementContexts.length, 2);
    assert.notEqual(managementContexts[0].source, managementContexts[1].source);
    assert.notEqual(managementContexts[0].sessionId, managementContexts[1].sessionId);
    const targetRequests = (globalThis as any).managementTargetRequests;
    assert.equal(targetRequests[0].sessionId, undefined, "仅声明新建会话能力的插件不应自动收到隔离会话 ID");
    assert.equal(targetRequests[1].sessionId, undefined);
    assert.equal(targetRequests[0].management, undefined);
    await ingress.publish({ channel: "aun", peerId: "admin.agentid.cn", text: "继续任务", agentPlugin: "personal-assistant", reply: async () => undefined });
    assert.equal(targetRequests[2].sessionId, undefined);
    assert.deepEqual((globalThis as any).managementCall, { text: "target:任务" });
    assert.match((globalThis as any).managementDenied, /允许列表/);
    await assert.rejects(request.management.listAgents(), /请求已结束/);
    await assert.rejects(request.management.callAgent("target", "任务"), /请求已结束/);
    await assert.rejects(request.management.getCaller(), /请求已结束/);
    await manager.saveConfig("personal-assistant", { allowedPeers: ["*"], allowedAgents: ["target"] });
    let wildcardResult = "";
    await ingress.publish({ channel: "aun", peerId: "any-peer.agentid.cn", text: "通配来源", agentPlugin: "personal-assistant", reply: async (text: string) => { wildcardResult = text; } });
    assert.equal(wildcardResult, "trusted");
    assert.match((globalThis as any).managementDenied, /允许列表/);
    await (globalThis as any).forgedIngress.publish({ channel: "forged-channel", peerId: "any-peer.agentid.cn", text: "通配不授权伪造通道", agentPlugin: "personal-assistant", reply: async () => undefined });
    assert.equal((globalThis as any).managementRequest.management, undefined);
    let ready!: () => void;
    (globalThis as any).managementPause = true;
    (globalThis as any).managementReady = () => ready();
    const managementReady = new Promise<void>(resolve => { ready = resolve; });
    const pendingRequest = ingress.publish({ channel: "aun", peerId: "admin.agentid.cn", text: "撤权竞态", agentPlugin: "personal-assistant", reply: async () => undefined });
    await managementReady;
    // 直接更新配置以验证逐次授权检查，不依赖配置保存触发的插件重载。
    await writeFile(join(root, "state", "personal-assistant", "config.json"), JSON.stringify({ allowedPeers: ["other.agentid.cn"], allowedAgents: ["target"] }));
    try {
      await assert.rejects((globalThis as any).managementRequest.management.getCaller(), /无权/);
    } finally { (globalThis as any).managementContinue(); }
    await pendingRequest;
    assert.match((globalThis as any).managementDenied, /无权/);
    delete (globalThis as any).managementPause;
    await manager.saveConfig("personal-assistant", { allowedPeers: ["other.agentid.cn"], allowedAgents: ["target"] });
    let unauthorizedReply = "";
    await ingress.publish({ channel: "aun", peerId: "admin.agentid.cn", text: "再次请求", agentPlugin: "personal-assistant", reply: async (text: string) => { unauthorizedReply = text; } });
    assert.equal(unauthorizedReply, "untrusted");
    await assert.rejects(manager.handle("personal-assistant", { task: "伪造", management: {} as any }), /无效或已撤销/);
    await assert.rejects(manager.handle("target", { task: "转交", management: request.management }), /无效或已撤销/);
    await manager.saveConfig("personal-assistant", { allowedPeers: ["admin.agentid.cn", "second.agentid.cn"], allowedAgents: ["target"] });
    let reloadReady!: () => void;
    (globalThis as any).managementPause = true;
    (globalThis as any).managementReady = () => reloadReady();
    const reloadBarrier = new Promise<void>(resolve => { reloadReady = resolve; });
    const inFlight = ingress.publish({ channel: "aun", peerId: "admin.agentid.cn", text: "重载竞态", agentPlugin: "personal-assistant", reply: async () => undefined });
    await reloadBarrier;
    await manager.reload("personal-assistant");
    try {
      await assert.rejects((globalThis as any).managementRequest.management.getCaller(), /请求已结束或已撤销/);
    } finally { (globalThis as any).managementContinue(); }
    await inFlight;
    assert.match((globalThis as any).managementDenied, /请求已结束或已撤销/);
    delete (globalThis as any).managementPause;
    await assert.rejects(manager.handle("personal-assistant", { task: "旧对象", management: request.management }), /无效或已撤销/);
    let cancelReady!: () => void;
    (globalThis as any).managementPause = true;
    (globalThis as any).managementReady = () => cancelReady();
    const cancelBarrier = new Promise<void>(resolve => { cancelReady = resolve; });
    const cancelledRequest = ingress.publish({ channel: "aun", peerId: "admin.agentid.cn", text: "取消请求", agentPlugin: "personal-assistant", reply: async () => undefined });
    const cancellation = assert.rejects(cancelledRequest, /请求已取消/);
    await cancelBarrier;
    manager.get("aun")!.cancellation!.abort(new Error("请求已取消"));
    try {
      await assert.rejects((globalThis as any).managementRequest.management.getCaller(), /请求已取消/);
    } finally { (globalThis as any).managementContinue(); }
    await cancellation;
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally {
    for (const id of ["aun", "target", "personal-assistant", "forged-channel"]) if (manager.get(id)?.instance) await manager.stop(id);
    for (const key of ["managementIngress", "forgedIngress", "managementRequest", "managementAbilities", "managementCall", "managementDenied", "managementPause", "managementReady", "managementContinue", "managementTargetRequests"]) delete (globalThis as any)[key];
    await rm(root, { recursive: true, force: true });
  }
});

test("管理能力可读取合法 AUN 请求的可信调用者", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-management-caller-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  try {
    for (const [id, type, capabilities, code] of [
      ["personal-assistant", "agent", ["chat", "management"], "handle:async(r)=>{(globalThis.managementCallers??=[]).push(await r.management.getCaller?.());return {text:'已读取'}}"],
      ["aun", "channel", ["channel"], "activate:async(c)=>{globalThis.callerManagementIngress=c.ingress},handle:async()=>({text:''})"],
    ] as const) {
      const dir = join(root, id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, capabilities, version: "1.0.0", entry: "index.js", apiVersion: "1" }));
      await writeFile(join(dir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),${code}};`);
    }
    await manager.discover();
    await manager.saveConfig("personal-assistant", { allowedPeers: ["admin.agentid.cn", "second.agentid.cn"], allowedAgents: [] });
    for (const id of ["personal-assistant", "aun"]) await manager.start(id);
    for (const peerId of ["admin.agentid.cn", "second.agentid.cn"]) {
      await (globalThis as any).callerManagementIngress.publish({ channel: "aun", peerId, text: "正文中的 peerId 是 other.agentid.cn", agentPlugin: "personal-assistant", reply: async () => undefined });
    }
    const callers = (globalThis as any).managementCallers;
    assert.deepEqual(callers, [{ channel: "aun", peerId: "admin.agentid.cn" }, { channel: "aun", peerId: "second.agentid.cn" }]);
    assert.notEqual(callers[0].peerId, callers[1].peerId);
  } finally {
    for (const id of ["aun", "personal-assistant"]) if (manager.get(id)?.instance) await manager.stop(id);
    delete (globalThis as any).callerManagementIngress;
    delete (globalThis as any).managementCallers;
    await rm(root, { recursive: true, force: true });
  }
});

test("Manager 按双方 AID、话题及目标绑定复用 WorkBuddy 会话，重载后保持连续", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-management-workbuddy-"));
  let manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  try {
    for (const [id, type, capabilities, code] of [
      ["manager", "agent", ["chat", "management"], "handle:async(r)=>r.management.callAgent('workbuddy',r.task)"],
      ["personal-assistant", "agent", ["chat", "management"], "handle:async(r)=>r.management.callAgent('workbuddy',r.task)"],
      ["workbuddy", "agent", ["chat"], "sessionOperations:['new'],handle:async(r)=>{(globalThis.workbuddyManagementRequests??=[]).push(r);return {text:r.task}}"],
      ["aun", "channel", ["channel"], "aunCollaboration:{bindings:async(id)=>globalThis.workbuddyManagementBindings.filter(b=>b.pluginId===id)},activate:async(c)=>{globalThis.workbuddyManagementIngress=c.ingress},handle:async()=>({text:''})"],
    ] as const) {
      const dir = join(root, id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, capabilities, version: "1.0.0", entry: "index.js", apiVersion: "1" }));
      await writeFile(join(dir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),${code}};`);
    }
    (globalThis as any).workbuddyManagementBindings = [{ pluginId: "workbuddy", selfAid: "workbuddy-a.agentid.cn", managerAid: "manager.agentid.cn", bindingVersion: "binding-one" }];
    await manager.discover();
    await manager.saveConfig("workbuddy", { executablePath: process.execPath });
    await manager.saveConfig("manager", { aid: "manager.agentid.cn", allowedPeers: ["admin.agentid.cn", "second.agentid.cn"], allowedAgents: ["workbuddy"] });
    await manager.saveConfig("personal-assistant", { allowedPeers: ["admin.agentid.cn", "second.agentid.cn"], allowedAgents: ["workbuddy"] });
    for (const id of ["workbuddy", "personal-assistant", "manager", "aun"]) await manager.start(id);
    let ingress = (globalThis as any).workbuddyManagementIngress;
    for (const peerId of ["admin.agentid.cn", "second.agentid.cn", "admin.agentid.cn"]) {
      await ingress.publish({ channel: "aun", peerId, text: "任务", agentPlugin: "personal-assistant", reply: async () => undefined });
    }
    const requests = (globalThis as any).workbuddyManagementRequests;
    assert.equal(requests.length, 3);
    assert.match(requests[0].sessionId, /^management-[a-f0-9]{64}$/);
    assert.notEqual(requests[0].sessionId, requests[1].sessionId);
    assert.equal(requests[0].sessionId, requests[2].sessionId);
    assert.ok(requests.every((request: any) => request.management === undefined));
    const managerReplies: string[] = [];
    const call = async (peerId = "admin.agentid.cn", threadId = "weather", recipientId = "manager.agentid.cn") => {
      await ingress.publish({ channel: "aun", peerId, recipientId, threadId, text: "任务", agentPlugin: "manager", reply: async (text: string) => { managerReplies.push(text); } });
      return (globalThis as any).workbuddyManagementRequests.at(-1).sessionId;
    };
    const first = await call();
    assert.equal(await call(), first, "相同身份和话题的第二句必须沿用第一句会话");
    assert.notEqual(await call("admin.agentid.cn", "travel"), first, "不同话题不能串会话");
    assert.notEqual(await call("second.agentid.cn"), first, "不同对端不能串会话");
    const bindings = (globalThis as any).workbuddyManagementBindings;
    bindings[0].selfAid = "workbuddy-b.agentid.cn";
    const changedSelf = await call();
    assert.notEqual(changedSelf, first, "目标子 AID 改变时不能恢复旧原生会话");
    assert.equal(await call(), changedSelf);
    bindings[0].bindingVersion = "binding-two";
    const rebound = await call();
    assert.notEqual(rebound, changedSelf, "同 AID 重绑后不能复用旧身份代次");
    assert.equal(await call(), rebound);
    for (const id of ["aun", "manager", "workbuddy", "personal-assistant"]) await manager.stop(id);
    manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover();
    for (const id of ["workbuddy", "personal-assistant", "manager", "aun"]) await manager.start(id);
    ingress = (globalThis as any).workbuddyManagementIngress;
    assert.equal(await call(), rebound, "宿主重启后必须由持久话题映射恢复同一目标会话");
    bindings[0].managerAid = "manager-new.agentid.cn";
    await manager.saveConfig("manager", { aid: "manager-new.agentid.cn", allowedPeers: ["admin.agentid.cn"], allowedAgents: ["workbuddy"] });
    const changedManager = await call("admin.agentid.cn", "weather", "manager-new.agentid.cn");
    assert.notEqual(changedManager, rebound, "桥接接收 AID 改变时不能串会话");
    assert.equal(await call("admin.agentid.cn", "weather", "manager-new.agentid.cn"), changedManager);
    const count = (globalThis as any).workbuddyManagementRequests.length;
    bindings.push({ ...bindings[0], selfAid: "ambiguous.agentid.cn" });
    await assert.rejects(call("admin.agentid.cn", "weather", "manager-new.agentid.cn"), /身份绑定缺失或不唯一/);
    assert.equal((globalThis as any).workbuddyManagementRequests.length, count, "身份不唯一时应在派发前拒绝");
    bindings.length = 0;
    await assert.rejects(call("admin.agentid.cn", "weather", "manager-new.agentid.cn"), /身份绑定缺失或不唯一/);
    assert.equal((globalThis as any).workbuddyManagementRequests.length, count, "身份缺失时不能回退旧会话");
    assert.ok(managerReplies.every(text => text === "任务"));

  } finally {
    for (const id of ["aun", "manager", "workbuddy", "personal-assistant"]) if (manager.get(id)?.instance) await manager.stop(id);
    delete (globalThis as any).workbuddyManagementBindings;
    delete (globalThis as any).workbuddyManagementIngress;
    delete (globalThis as any).workbuddyManagementRequests;
    await rm(root, { recursive: true, force: true });
  }
});

test("通道消息调用指定 Agent 并通过原消息回复", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-channel-ingress-"));
  try {
    for (const [id, source] of [["qwenwork", false], ["aun", true]] as const) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: source ? "channel" : "agent", entry: "index.js", apiVersion: "1", capabilities: source ? ["channel"] : ["chat"] }));
      const code = source
        ? "module.exports={manifest:require('./plugin.json'),activate:async(c)=>{globalThis.testIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})};"
        : "module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async(r)=>{if(r.task==='中间消息'){await r.onMessage('请补充视频时长');await r.onMessage('请补充视频时长');return {text:'已完成'}}return {text:'回复:'+r.task,...(r.task==='画猫'?{images:[{data:Buffer.from([137,80,78,71,13,10,26,10]),filename:'cat.png',contentType:'image/png'}]}:{})}}};";
      await writeFile(join(dir, "index.js"), code);
    }
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover(); await manager.start("qwenwork"); await manager.start("aun");
    let reply = "";
    const ingress = (globalThis as any).testIngress;
    await assert.rejects(ingress.publish({ channel: "aun", peerId: "peer.agentid.pub", text: "无目标", reply: async () => {} }), /必须明确关联 Agent/);
    await ingress.publish({ channel: "aun", agentPlugin: "qwenwork", peerId: "peer.agentid.pub", text: "你好", reply: async (text: string) => { reply = text; } });
    assert.equal(reply, "回复:你好");
    const forwarded: string[] = [];
    await ingress.publish({ channel: "aun", agentPlugin: "qwenwork", peerId: "peer.agentid.pub", text: "中间消息", reply: async (text: string) => { forwarded.push(text); } });
    assert.deepEqual(forwarded, ["请补充视频时长", "已完成"]);
    const images: any[] = [];
    await ingress.publish({ channel: "aun", agentPlugin: "qwenwork", peerId: "peer.agentid.pub", text: "画猫", reply: async () => { assert.fail("图片不应作为纯文本丢弃"); }, replyAttachments: async (files: any[], text: string) => { images.push(...files); assert.equal(text, "回复:画猫"); } });
    assert.equal(images[0].filename, "cat.png"); assert.deepEqual([...images[0].data], [137, 80, 78, 71, 13, 10, 26, 10]);
    await assert.rejects(ingress.publish({ channel: "aun", agentPlugin: "qwenwork", peerId: "peer", text: "画猫", reply: async (text: string) => { assert.match(text, /不支持附件回传/); } }), /不支持附件回传/);
    await manager.stop("aun"); await manager.stop("qwenwork");
  } finally { delete (globalThis as any).testIngress; await rm(root, { recursive: true, force: true }); }
});

test("直接调用不支持附件的插件时在执行前明确拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-attachment-capability-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  try {
    const dir = join(root, "legacy"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "legacy", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>{throw new Error('不应执行')}};");
    await manager.discover(); await manager.start("legacy");
    await assert.rejects(() => manager.handle("legacy", { task: "处理", attachments: [{ kind: "file", data: new Uint8Array([1]), filename: "a.txt", contentType: "text/plain" }] }), /不支持接收附件/);
  } finally { if (manager.get("legacy")?.instance) await manager.stop("legacy"); await rm(root, { recursive: true, force: true }); }
});

test("通道完整转发附件并兼容旧 images，缺少回复能力时明确反馈", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-attachment-forward-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  try {
    for (const id of ["source", "agent"]) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: id === "agent" ? ["chat"] : ["channel"] }));
      await writeFile(join(dir, "index.js"), id === "source"
        ? "module.exports={activate:async(c)=>{globalThis.attachmentIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'})};"
        : "module.exports={attachmentInput:true,activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async(r)=>{globalThis.attachmentRequest=r;return globalThis.attachmentResponse}};");
    }
    await manager.discover(); await manager.start("agent"); await manager.start("source");
    const item = { kind: "file" as const, data: new Uint8Array([1]), filename: "资料.txt", contentType: "text/plain" };
    const png = { data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "图.png", contentType: "image/png" };
    (globalThis as any).attachmentResponse = { text: "生成结果", images: [png] };
    let received: unknown;
    const message = { channel: "source", peerId: "peer", text: "原文", attachments: [item], agentPlugin: "agent", reply: async () => { throw new Error("不应退回纯文本"); }, replyAttachments: async (items: unknown, text?: string) => { received = { items, text }; } };
    await (globalThis as any).attachmentIngress.publish(message);
    assert.equal((globalThis as any).attachmentRequest.task, "原文");
    assert.deepEqual((globalThis as any).attachmentRequest.attachments, [item]);
    assert.equal((globalThis as any).attachmentRequest.attachmentOutput, true);
    assert.deepEqual(received, { items: [{ ...png, kind: "image" }], text: "生成结果" });
    let failureText = "";
    await assert.rejects(() => (globalThis as any).attachmentIngress.publish({ ...message, replyAttachments: undefined, reply: async (text: string) => { failureText = text; } }), /不支持附件回传/);
    assert.equal((globalThis as any).attachmentRequest.attachmentOutput, undefined);
    assert.match(failureText, /不支持附件回传/);
  } finally {
    for (const id of ["source", "agent"]) if (manager.get(id)?.instance) await manager.stop(id);
    for (const name of ["attachmentIngress", "attachmentRequest", "attachmentResponse"]) delete (globalThis as any)[name];
    await rm(root, { recursive: true, force: true });
  }
});

test("通道 /new 调用插件控制协议且旧插件明确不支持", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-channel-new-"));
  try {
    const dir = join(root, "agent"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "agent", version: "1.0.0", type: "agent", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), `module.exports={manifest:require('./plugin.json'),sessionOperations:['new'],activate:async(c)=>{globalThis.newIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async(r)=>({text:'任务:'+r.task,sessionId:r.sessionId}),controlSession:async(r)=>({text:'已新建:'+r.name,sessionId:r.sessionId})};`);
    const source = join(root, "source"); await mkdir(source, { recursive: true });
    await writeFile(join(source, "plugin.json"), JSON.stringify({ id: "source", version: "1.0.0", type: "channel", entry: "index.js", apiVersion: "1", capabilities: ["channel"] }));
    await writeFile(join(source, "index.js"), "module.exports={manifest:require('./plugin.json'),activate:async(c)=>{globalThis.newIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})};");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover(); await manager.start("agent"); await manager.start("source");
    const ingress = (globalThis as any).newIngress;
    const replies: string[] = [];
    const message = (text: string) => ({ channel: "source", peerId: "peer", text, agentPlugin: "agent", reply: async (value: string) => { replies.push(value); } });
    await ingress.publish(message("hello"));
    await ingress.publish(message("/new 新会话"));
    await ingress.publish(message("again"));
    assert.equal(replies[1], "已新建:新会话");
    assert.match(replies[2], /^任务:again/);
    assert.notEqual((await manager.sessions.list())[0].sessionId, "");

    const legacy = join(root, "legacy"); await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "plugin.json"), JSON.stringify({ id: "legacy", version: "1.0.0", type: "agent", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(legacy, "index.js"), "module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async(r)=>({text:'收到:'+r.task,sessionId:r.sessionId})};");
    await manager.discover(); await manager.start("legacy");
    await ingress.publish({ ...message("/new"), agentPlugin: "legacy" });
    assert.match(replies.at(-1)!, /不支持.*新建会话/);
    assert.equal((await manager.sessions.list()).find((entry) => entry.agentPlugin === "legacy"), undefined);
    await manager.stop("source"); await manager.stop("agent"); await manager.stop("legacy");
  } finally { delete (globalThis as any).newIngress; await rm(root, { recursive: true, force: true }); }
});

test("DSH 式插件由通用层创建新会话并把后续消息绑定到新逻辑 ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-generic-new-"));
  try {
    const agent = join(root, "dsh"); await mkdir(agent, { recursive: true });
    await writeFile(join(agent, "plugin.json"), JSON.stringify({ id: "dsh", version: "1.0.0", type: "agent", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(agent, "index.js"), `let count=0;const known=new Set();module.exports={manifest:require('./plugin.json'),sessionOperations:['new'],activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async(r)=>{const id=r.newSession?'backend-'+(++count):r.sessionId;if(!r.newSession&&!known.has(id))throw Error('后端会话不存在');known.add(id);return {text:id,sessionId:id}}};`);
    const channel = join(root, "aun"); await mkdir(channel, { recursive: true });
    await writeFile(join(channel, "plugin.json"), JSON.stringify({ id: "aun", version: "1.0.0", type: "channel", entry: "index.js", apiVersion: "1", capabilities: ["channel"] }));
    await writeFile(join(channel, "index.js"), "module.exports={manifest:require('./plugin.json'),activate:async(c)=>{globalThis.genericNewIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:''})};");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover(); await manager.start("dsh"); await manager.start("aun");
    const replies: string[] = [];
    const ingress = (globalThis as any).genericNewIngress;
    const message = (text: string) => ({ channel: "aun", peerId: "peer", text, agentPlugin: "dsh", reply: async (value: string) => { replies.push(value); } });
    await ingress.publish(message("before"));
    const previous = replies[0];
    await ingress.publish(message("/new"));
    await ingress.publish(message("after"));
    assert.equal(replies[1], "dsh 已创建新会话");
    assert.notEqual(replies[2], previous);
    assert.equal(replies[2], (await manager.sessions.list())[0].sessionId);
    await manager.stop("aun"); await manager.stop("dsh");
  } finally { delete (globalThis as any).genericNewIngress; await rm(root, { recursive: true, force: true }); }
});

test("插件控制协议拒绝非字符串或空白的新会话标识", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-invalid-new-"));
  try {
    const dir = join(root, "agent"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "agent", version: "1.0.0", type: "agent", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), "module.exports={manifest:require('./plugin.json'),sessionOperations:['new'],activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),controlSession:async(r)=>({text:'已新建',sessionId:JSON.parse(r.name)})};");
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover(); await manager.start("agent");
    for (const sessionId of [123, "   "]) {
      await assert.rejects(manager.controlSession("agent", { operation: "new", sessionId: "requested", name: JSON.stringify(sessionId) }), /会话标识/);
    }
    await manager.stop("agent");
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

test("plugin manager discovers an npm package declared by agentBridge metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-bridge-npm-plugin-"));
  const packageRoot = join(root, "package");
  const previous = process.env.AGENT_BRIDGE_PLUGIN_PACKAGES;
  try {
    await mkdir(packageRoot, { recursive: true });
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "fixture-plugin", agentBridge: { plugin: "./plugin.json" } }));
    await writeFile(join(packageRoot, "plugin.json"), JSON.stringify({ id: "fixture", version: "1.0.0", entry: "index.js", apiVersion: "1", process: "in-process", capabilities: [] }));
    await writeFile(join(packageRoot, "index.js"), "module.exports = { manifest: require('./plugin.json'), activate: async()=>{}, deactivate: async()=>{}, health: async()=>({status:'ready'}), handle: async()=>({text:'ok'}) };\n");
    process.env.AGENT_BRIDGE_PLUGIN_PACKAGES = packageRoot;
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
    assert.deepEqual((await manager.discover()).map((record) => record.id), ["fixture"]);
    await manager.start("fixture");
    assert.equal((await manager.health("fixture")).status, "ready");
  } finally {
    if (previous === undefined) delete process.env.AGENT_BRIDGE_PLUGIN_PACKAGES;
    else process.env.AGENT_BRIDGE_PLUGIN_PACKAGES = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("manager limits recent messages and rejects arbitrary npm package names", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-messages-"));
  try {
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
    for (let index = 0; index < 205; index++) manager.recordMessage("qwenwork", "request", String(index));
    assert.equal(manager.recentMessages().length, 200);
    assert.equal(manager.recentMessages()[0].text, "204");
    manager.recordMessage("qwenwork", "error", "连接超时", "peer.agentid.cn", "qwenbg.agentid.cn");
    assert.deepEqual({ peer: manager.recentMessages()[0].peer, agentAid: manager.recentMessages()[0].agentAid, direction: manager.recentMessages()[0].direction }, { peer: "peer.agentid.cn", agentAid: "qwenbg.agentid.cn", direction: "error" });
    manager.recordMessage("qwenwork", "error", "千问生成接口不可用，已触发后台恢复", "peer.agentid.cn", "qwenbg.agentid.cn");
    assert.equal(manager.recentMessages()[0].text, "连接超时");
    await assert.rejects(() => manager.installPackage("left-pad"), /agent-bridge/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("manager discovers and removes only managed npm plugin directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-managed-"));
  try {
    const name = "agent-bridge-sample";
    const dir = join(root, "state", "npm", name, "node_modules", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name, agentBridge: { plugin: "./plugin.json" } }));
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "sample", version: "1.0.0", entry: "index.js", apiVersion: "1", process: "in-process", capabilities: [] }));
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
    assert.equal((await manager.discover())[0].id, "sample");
    await manager.uninstall("sample");
    assert.deepEqual(manager.list(), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("插件清单可声明客户端下载地址且校验为 http(s)", async () => {
  const { validateManifest } = await import("../src-ts/plugin-manifest");
  const manifest = validateManifest({ id: "demo", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"], clientDownloadUrl: "https://tongyi.aliyun.com/" });
  assert.equal(manifest.clientDownloadUrl, "https://tongyi.aliyun.com/");
  assert.throws(() => validateManifest({ id: "demo", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"], clientDownloadUrl: "file:///C:/QwenWorkCN.exe" }), /客户端下载地址/);
});

test("启动失败清理实例和路由，再次启动及重载可以恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-recovery-"));
  try {
    const dir = join(root, "recover"); await mkdir(dir);
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "recover", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: [] }));
    await writeFile(join(dir, "index.js"), `module.exports = class {
      async activate(ctx) { this.ctx = ctx; ctx.http.register('GET','/partial',(_,res)=>res.end('ok')); if(globalThis.recoveryFail) throw new Error('桌面连接失败'); }
      async deactivate() { globalThis.recoveryCleaned = (globalThis.recoveryCleaned || 0) + 1; }
      async health() { return {status: globalThis.recoveryOffline ? 'failed' : 'ready'}; }
    }`);
    const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
    await manager.discover();
    (globalThis as any).recoveryFail = true;
    await assert.rejects(manager.start("recover"), /桌面连接失败/);
    assert.equal(manager.list()[0].status, "failed");
    assert.equal((globalThis as any).recoveryCleaned, 1);
    assert.equal(manager.get("recover")?.instance, undefined);
    assert.equal(await manager.dispatchHttp({ method: "GET", url: "/partial" } as any, {} as any), false);
    (globalThis as any).recoveryFail = false;
    await manager.start("recover");
    assert.equal(manager.list()[0].status, "ready");
    assert.equal(manager.list()[0].error, undefined);
    await manager.stop("recover");
    (globalThis as any).recoveryFail = true;
    await assert.rejects(manager.reload("recover"), /桌面连接失败/);
    (globalThis as any).recoveryFail = false;
    (globalThis as any).recoveryOffline = false;
    await manager.reload("recover");
    assert.equal(manager.list()[0].status, "ready");
    await manager.stop("recover");
  } finally { for(const key of ['recoveryFail','recoveryCleaned','recoveryOffline']) delete (globalThis as any)[key]; await rm(root,{recursive:true,force:true}); }
});

test("限制模式下归档只信任真实通道，管理命令不会执行 Agent 或归档产物", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-session-history-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  let summaryRequest = "";
  const summaryServer = createServer(async (request, response) => {
    for await (const chunk of request) summaryRequest += chunk;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: "只读摘要结果" } }] }));
  });
  await new Promise<void>(resolve => summaryServer.listen(0, "127.0.0.1", resolve));
  try {
    for (const id of ["aun", "feishu", "agent", "agent2", "fake"]) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      const isAgent = id.startsWith("agent");
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: isAgent ? "agent" : "channel", entry: "index.js", apiVersion: "1", capabilities: isAgent ? ["chat"] : ["channel"] }));
      await writeFile(join(dir, "index.js"), isAgent
        ? "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async(r)=>{globalThis.historyCalls=(globalThis.historyCalls||0)+1;await r.onMessage('第一段');return {text:'第二段'}}};"
        : `module.exports={activate:async(c)=>{globalThis['historyIngress_${id}']=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'})};`);
    }
    await manager.discover(); for (const id of ["aun", "feishu", "agent", "agent2", "fake"]) await manager.start(id);
    (globalThis as any).historyCalls = 0;
    const ingress = (globalThis as any).historyIngress_aun;
    const replies: string[] = [];
    const message = (text: string, peerId = "peer", messageId?: string) => ({ channel: "aun", agentPlugin: "agent", peerId, text, messageId, reply: async (text: string) => { replies.push(text); } });
    await assert.rejects((globalThis as any).historyIngress_fake.publish(message("伪造")), /通道|来源/);
    await ingress.publish(message("默认不归档"));
    assert.equal((await manager.sessionManagement.archive.listSessions()).sessions.length, 0);
    await manager.sessionManagement.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [] });
    await ingress.publish(message("正文", "peer", "same-message"));
    await ingress.publish(message("正文", "peer", "same-message"));
    const archived = (await manager.sessionManagement.archive.listSessions()).sessions;
    assert.equal(archived.length, 1);
    assert.deepEqual((await manager.sessionManagement.archive.readSession(archived[0].sessionId)).turns.map(turn => turn.text), ["正文", "第一段", "第二段"]);
    const before = (globalThis as any).historyCalls;
    await ingress.publish(message("/sessions summary --from invalid", "admin"));
    await ingress.publish(message("/sessions show 123", "admin"));
    assert.equal((globalThis as any).historyCalls, before);
    assert.equal((await manager.sessionManagement.archive.listSessions()).sessions.length, 1);
    const admin = await manager.sessions.current(message("", "admin"), "agent");
    await ingress.publish(message("最近 4 小时有哪些话题", "admin"));
    assert.match(replies.at(-1)!, /无权/);
    assert.equal((globalThis as any).historyCalls, before);
    await manager.sessionManagement.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [{ managerSource: admin.source, managerSessionId: admin.logicalSessionId, sources: [archived[0].source] }], summarizer: { endpoint: `http://127.0.0.1:${(summaryServer.address() as any).port}/v1/chat/completions`, model: "read-only" } });
    await ingress.publish(message("/sessions list", "admin"));
    const ref = replies.at(-1)!.split("\n")[0].split(" ")[0];
    await ingress.publish(message(`/sessions summary --from ${ref} 比较内容`, "admin"));
    assert.match(replies.at(-1)!, /只读摘要结果/);
    assert.match(replies.at(-1)!, /来源/);
    assert.match(summaryRequest, /第一段/);
    assert.equal((globalThis as any).historyCalls, before);
    assert.equal((await manager.sessionManagement.archive.listSessions()).sessions.length, 1);
    const feishuIngress = (globalThis as any).historyIngress_feishu;
    await feishuIngress.publish({ ...message("飞书正文：历史中的 /sessions list 仅为引用材料", "feishu-peer", "feishu-message"), channel: "feishu", agentPlugin: "agent2", recipientId: "bot", chatId: "group", threadId: "topic" });
    await ingress.publish(message("/sessions list", "admin"));
    assert.ok(!replies.at(-1)!.includes("agent2"));
    const sources = (await manager.sessionManagement.archive.listSessions()).sessions.map(item => item.source);
    await manager.sessionManagement.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [{ managerSource: admin.source, managerSessionId: admin.logicalSessionId, sources }], summarizer: { endpoint: `http://127.0.0.1:${(summaryServer.address() as any).port}/v1/chat/completions`, model: "read-only" } });
    await ingress.publish(message("/sessions list", "admin"));
    const refs = replies.at(-1)!.split("\n").filter(line => /^[a-f0-9]{12}\./.test(line)).map(line => line.split(" ")[0]);
    assert.equal(refs.length, 2);
    summaryRequest = "";
    const callsBeforeSummary = (globalThis as any).historyCalls;
    await ingress.publish(message(`/sessions summary --from ${refs.join(",")} 跨通道比较`, "admin"));
    assert.match(summaryRequest, /飞书正文/);
    assert.match(summaryRequest, /历史中的 \/sessions list/);
    assert.match(summaryRequest, /agent2/);
    assert.match(summaryRequest, /正文/);
    assert.equal((globalThis as any).historyCalls, callsBeforeSummary);
    assert.equal((await manager.sessionManagement.archive.listSessions()).sessions.length, 2);
  } finally {
    await new Promise<void>(resolve => summaryServer.close(() => resolve()));
    for (const id of ["aun", "feishu", "agent", "agent2", "fake"]) if (manager.get(id)?.instance) await manager.stop(id);
    for (const key of ["historyCalls", "historyIngress_aun", "historyIngress_feishu", "historyIngress_fake"]) delete (globalThis as any)[key];
    await rm(root, { recursive: true, force: true });
  }
});

test("原生provider从已加载实例发现，失败命令不回退Agent且重载使旧编号失效", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-native-history-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  const ids = ["aun", "native"];
  try {
    for (const id of ids) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: id === "aun" ? "channel" : "agent", entry: "index.js", apiVersion: "1", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), id === "aun"
        ? "module.exports={activate:async(c)=>{globalThis.nativeIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'})};"
        : `module.exports={sessionHistory:{scope:'native:local',mode:'current',limitation:'仅当前会话',listSessions:async()=>{if(globalThis.nativeFailure)throw new Error('secret');return {supported:true,sessions:[{id:'one',title:'原生标题'}],complete:false,missingReasons:['仅当前会话'],readAt:new Date().toISOString()}},readSession:async()=>({supported:true,session:{id:'one',title:'原生标题'},turns:[{role:'user',text:'原生正文'}],complete:false,missingReasons:['时间未知'],readAt:new Date().toISOString()}),activateSession:async({sessionId,bindingId})=>({supported:true,session:{id:sessionId,title:'原生标题'},turns:[{role:'user',text:'切回历史问题'},{role:'assistant',text:'切回历史回答'}],complete:false,missingReasons:['仅显示可见内容'],readAt:new Date().toISOString()})},activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async(request)=>{globalThis.nativeHandleCalls=(globalThis.nativeHandleCalls||0)+1;globalThis.nativeLastSessionId=request.sessionId;return {text:'普通回复'}}};`);
    }
    await manager.discover(); for (const id of ids) await manager.start(id);
    assert.deepEqual(manager.sessionManagement.providers(), [{ pluginId: "native", scope: "native:local", mode: "current", limitation: "仅当前会话", status: "ready" }]);
    const replies: string[] = [];
    const message = (text: string) => ({ channel: "aun", agentPlugin: "native", peerId: "admin", text, reply: async (text: string) => { replies.push(text); } });
    const current = await manager.sessions.current(message(""), "native");
    await manager.sessionManagement.saveConfig({ enabled: false, grants: [], nativeGrants: [{ managerSource: current.source, managerSessionId: current.logicalSessionId, providers: [{ pluginId: "native", scope: "native:local" }] }] });
    const ingress = (globalThis as any).nativeIngress;
    await ingress.publish(message("/sessions native-list native"));
    const ref = replies.at(-1)!.match(/[a-f0-9]{12}\.1/)![0];
    await ingress.publish(message(`/sessions native-show ${ref}`));
    assert.match(replies.at(-1)!, /原生正文/);
    await ingress.publish(message("/session switch 1"));
    assert.match(replies.at(-1)!, /切换成功/);
    assert.match(replies.at(-1)!, /切回历史问题/);
    assert.match(replies.at(-1)!, /切回历史回答/);
    const switched = await manager.sessions.current(message(""), "native");
    assert.notEqual(switched.logicalSessionId, current.logicalSessionId);
    assert.equal((await manager.sessions.list()).length, 2);
    await ingress.publish(message("继续历史任务"));
    assert.equal((globalThis as any).nativeLastSessionId, switched.sessionId);
    await manager.reload("native");
    await ingress.publish(message(`/sessions native-show ${ref}`));
    assert.match(replies.at(-1)!, /编号失效/);
    (globalThis as any).nativeFailure = true;
    await ingress.publish(message("/sessions native-list native"));
    assert.ok(!replies.at(-1)!.includes("secret"));
    assert.equal((globalThis as any).nativeHandleCalls, 1);
    assert.equal((await manager.sessionManagement.archive.listSessions()).sessions.length, 0);
  } finally {
    for (const id of ids) if (manager.get(id)?.instance) await manager.stop(id);
    for (const key of ["nativeIngress", "nativeFailure", "nativeHandleCalls", "nativeLastSessionId"]) delete (globalThis as any)[key];
    await rm(root, { recursive: true, force: true });
  }
});

test("按来源删除归档后，在途通道响应不会把旧轮次写回", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-archive-delete-race-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    for (const id of ["aun", "agent"]) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: id === "aun" ? "channel" : "agent", entry: "index.js", apiVersion: "1", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), id === "aun"
        ? "module.exports={activate:async(c)=>{globalThis.deleteRaceIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'})};"
        : "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>{globalThis.deleteRaceEntered();await globalThis.deleteRaceGate;return {text:'响应完成'}}};");
    }
    await manager.discover(); await manager.start("aun"); await manager.start("agent");
    (globalThis as any).deleteRaceEntered = entered; (globalThis as any).deleteRaceGate = gate;
    await manager.sessionManagement.saveConfig({ enabled: true, grants: [] });
    const replies: string[] = [];
    const message = { channel: "aun", agentPlugin: "agent", peerId: "peer", text: "在途消息", reply: async (text: string) => { replies.push(text); } };
    const ingress = (globalThis as any).deleteRaceIngress;
    const task = ingress.publish(message);
    await started;
    const binding = await manager.sessions.current(message, "agent");
    await manager.sessionManagement.deleteSource(binding.source);
    release(); await task;
    assert.deepEqual((await manager.sessionManagement.archive.listSessions()).sessions, []);
    assert.deepEqual(replies, ["响应完成"]);
  } finally {
    release();
    for (const id of ["aun", "agent"]) if (manager.get(id)?.instance) await manager.stop(id);
    for (const key of ["deleteRaceIngress", "deleteRaceEntered", "deleteRaceGate"]) delete (globalThis as any)[key];
    await rm(root, { recursive: true, force: true });
  }
});

test("清空归档后，在途通道响应不会重新写入", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-archive-clear-race-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    for (const id of ["aun", "agent"]) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: id === "aun" ? "channel" : "agent", entry: "index.js", apiVersion: "1", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), id === "aun"
        ? "module.exports={activate:async(c)=>{globalThis.clearRaceIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'})};"
        : "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>{globalThis.clearRaceEntered();await globalThis.clearRaceGate;return {text:'完成'}}};");
    }
    await manager.discover(); await manager.start("aun"); await manager.start("agent");
    (globalThis as any).clearRaceEntered = entered; (globalThis as any).clearRaceGate = gate;
    await manager.sessionManagement.saveConfig({ enabled: true, grants: [] });
    const message = { channel: "aun", agentPlugin: "agent", peerId: "peer", text: "在途", reply: async () => {} };
    const task = (globalThis as any).clearRaceIngress.publish(message);
    await started; await manager.sessionManagement.clear(); release(); await task;
    assert.deepEqual((await manager.sessionManagement.archive.listSessions()).sessions, []);
  } finally {
    release(); for (const id of ["aun", "agent"]) if (manager.get(id)?.instance) await manager.stop(id);
    for (const key of ["clearRaceIngress", "clearRaceEntered", "clearRaceGate"]) delete (globalThis as any)[key];
    await rm(root, { recursive: true, force: true });
  }
});

test("删除单个会话归档后，在途通道响应不会重建该会话", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-archive-session-delete-race-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    for (const id of ["aun", "agent"]) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version: "1.0.0", type: id === "aun" ? "channel" : "agent", entry: "index.js", apiVersion: "1", capabilities: id === "aun" ? ["channel"] : ["chat"] }));
      await writeFile(join(dir, "index.js"), id === "aun"
        ? "module.exports={activate:async(c)=>{globalThis.sessionDeleteRaceIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready'})};"
        : "module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>{globalThis.sessionDeleteRaceEntered();await globalThis.sessionDeleteRaceGate;return {text:'完成'}}};");
    }
    await manager.discover(); await manager.start("aun"); await manager.start("agent");
    (globalThis as any).sessionDeleteRaceEntered = entered; (globalThis as any).sessionDeleteRaceGate = gate;
    await manager.sessionManagement.saveConfig({ enabled: true, grants: [] });
    const message = { channel: "aun", agentPlugin: "agent", peerId: "peer", text: "删除前收到的消息", reply: async () => {} };
    const task = (globalThis as any).sessionDeleteRaceIngress.publish(message);
    await started;
    const binding = await manager.sessions.current(message, "agent");
    await manager.sessionManagement.deleteSession(binding.logicalSessionId);
    release(); await task;
    assert.deepEqual((await manager.sessionManagement.archive.listSessions()).sessions, []);
  } finally {
    release(); for (const id of ["aun", "agent"]) if (manager.get(id)?.instance) await manager.stop(id);
    for (const key of ["sessionDeleteRaceIngress", "sessionDeleteRaceEntered", "sessionDeleteRaceGate"]) delete (globalThis as any)[key];
    await rm(root, { recursive: true, force: true });
  }
});

test("不兼容的新托管候选不遮蔽可用内置插件", async () => {
  for (const managedFirst of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), "mab-compatible-choice-"));
    const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui" });
    try {
      const bundled = join(root, "plugins", "demo");
      const managed = join(root, "state", "npm", "agent-bridge-demo", "node_modules", "agent-bridge-demo");
      for (const [dir, version, requires] of [[bundled, "1.0.0", "*"], [managed, "2.0.0", ">=999.0.0"]]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "demo", version, entry: "index.js", apiVersion: "1", capabilities: [] }));
        await writeFile(join(dir, "package.json"), JSON.stringify({ name: "agent-bridge-demo", agentBridge: { requires: { "mu-agent-bridge": requires } } }));
      }
      for (const dir of managedFirst ? [managed, bundled] : [bundled, managed]) await (manager as any).discoverDirectory(dir, "demo");
      assert.equal(manager.get("demo")!.record.path, bundled);
      assert.equal(manager.get("demo")!.record.status, "discovered");
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});


test("个人助理兼容旧 AUN 的只读身份查询，保留绑定并转交附件回传能力", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-pa-legacy-aun-"));
  const manager = new PluginManager({ pluginsDir: root, stateDir: join(root, "state") });
  try {
    for (const [id, type, capabilities, code] of [
      ["aun", "channel", ["channel"], "activate:async(c)=>{globalThis.legacyPaIngress=c.ingress},identity:{list:async()=>({evolcore:['worker.agentid.cn'],muAgentBridge:['pa.agentid.cn'],localMuAgentBridge:['local.agentid.cn']})},health:async()=>({status:'ready',details:{bindings:{'worker.agentid.cn':'workbuddy'}}})"],
      ["personal-assistant", "agent", ["chat","management"], "handle:async(r)=>{globalThis.legacyPaIdentities=await r.management.listAunIdentities();return r.management.callAgent('workbuddy',r.task)}"],
      ["workbuddy", "agent", ["chat"], "sessionOperations:['new'],handle:async(r)=>{globalThis.legacyPaTarget=r;await r.onMessage('执行中');return {text:'完成'}}"],
    ] as const) {
      const dir = join(root, id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, capabilities, version: "1.0.0", entry: "index.js", apiVersion: "1" }));
      await writeFile(join(dir, "index.js"), `module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),${code}};`);
    }
    await manager.discover();
    await manager.saveConfig("workbuddy", { executablePath: process.execPath });
    await manager.saveConfig("personal-assistant", { allowedPeers: ["*"], allowedAgents: ["workbuddy"] });
    for (const id of ["workbuddy", "personal-assistant", "aun"]) await manager.start(id);
    const replies: string[] = [];
    await (globalThis as any).legacyPaIngress.publish({ channel: "aun", peerId: "owner.agentid.cn", agentPlugin: "personal-assistant", text: "生成图片", reply: async (s: string) => { replies.push(s); }, replyAttachments: async () => {} });
    assert.deepEqual((globalThis as any).legacyPaIdentities, { aids: ["local.agentid.cn", "pa.agentid.cn", "worker.agentid.cn"], bindings: { "worker.agentid.cn": "workbuddy" } });
    assert.equal((globalThis as any).legacyPaTarget.attachmentOutput, true);
    assert.equal((globalThis as any).legacyPaTarget.management, undefined);
    assert.deepEqual(replies, ["执行中", "完成"]);
  } finally {
    for (const id of ["aun", "personal-assistant", "workbuddy"]) if (manager.get(id)?.instance) await manager.stop(id);
    for (const key of ["legacyPaIngress", "legacyPaIdentities", "legacyPaTarget"]) delete (globalThis as any)[key];
    await rm(root, { recursive: true, force: true });
  }
});

test("并发启动同一插件只激活一次并保留唯一 HTTP 路由", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-start-once-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    const dir = join(root, "plugins", "demo"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id: "demo", version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), `module.exports=class{async activate(c){await new Promise(r=>setImmediate(r));this.dispose=c.http.register('GET','/demo/start',(_q,r)=>r.end('正常'))}async deactivate(){this.dispose?.()}async health(){return {status:'ready'}}async handle(){return {text:'完成'}}};`);
    await manager.discover();
    await Promise.all([manager.start("demo"), manager.start("demo")]);
    let text = "";
    assert.equal(await manager.dispatchHttp({ method: "GET", url: "/demo/start" } as any, { end: (value: string) => { text = value; } } as any), true);
    assert.equal(text, "正常");
    assert.equal(manager.list()[0].status, "ready");
  } finally { if (manager.get("demo")?.instance) await manager.stop("demo"); await manager.logs.flush(); await rm(root, { recursive: true, force: true }); }
});

test("插件安装和下载拒绝已改作总包的 AUN 旧名称", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-core-name-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  try {
    await assert.rejects(manager.installPackage("agent-bridge-aun@1.0.84"), /是总包/);
    await assert.rejects(manager.downloadPackage("agent-bridge-aun", "1.0.84"), /是总包/);
  } finally { await manager.logs.flush(); await rm(root, { recursive: true, force: true }); }
});

 test("提供者信任不会自动下载未选择的插件或不存在的桌面客户端", async () => {
  assert.ok(process.env.TMPDIR);
  const root = await mkdtemp(join(process.env.TMPDIR, "minimal-discovery-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state"), publisherResolver: async () => "m2lihui", catalogResolver: async () => [{ name: "agent-bridge-pa", id: "personal-assistant", version: "1.0.1", description: "", type: "agent" }] });
  let downloads = 0;
  manager.installPackage = async () => { downloads++; throw new Error("不应下载"); };
  try { await manager.discover(); await manager.discoverTrustedPackages(); assert.equal(downloads, 0); }
  finally { await manager.logs.flush(); await rm(root, { recursive: true, force: true }); }
});
