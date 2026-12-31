import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PluginManager } from "../src-ts/plugin-manager";
import { VersionManager } from "../src-ts/version-manager";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(run: (f: { root: string; stateDir: string; add: (dir: string, id: string, version: string) => Promise<void> }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "mab-publisher-isolation-"));
  const stateDir = join(root, "state");
  await mkdir(join(stateDir, "npm"), { recursive: true });
  const add = async (dir: string, id: string, version: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`, version, agentBridge: { id, plugin: "./plugin.json" } }));
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, version, entry: "index.js", apiVersion: "1", capabilities: ["chat"] }));
    await writeFile(join(dir, "index.js"), "module.exports=class{async activate(){}async deactivate(){}async health(){return {status:'ready'}}async handle(){return {text:'完成'}}};");
  };
  try { await run({ root, stateDir, add }); } finally { await rm(root, { recursive: true, force: true }); }
}

test("升级目标不扫描或等待无关托管包的提供者", async () => fixture(async ({ root, stateDir, add }) => {
  const unrelated = deferred<string>();
  const lookups: string[] = [];
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir,
    versions: new VersionManager({ stateDir, npm: async () => '"1.0.1"' }),
    publisherResolver: async name => { lookups.push(name); return name === "agent-bridge-doubao" ? unrelated.promise : "m2lihui"; } });
  await add(join(root, "plugins", "aun"), "aun", "1.0.0");
  await add(join(root, "plugins", "codex-tunnel"), "codex-tunnel", "1.0.0");
  await manager.discover(); await manager.start("aun"); await manager.start("codex-tunnel");
  const tunnel = manager.get("codex-tunnel")!.instance;
  await add(join(stateDir, "npm", "agent-bridge-doubao", "node_modules", "agent-bridge-doubao"), "doubao", "1.0.0");
  await add(join(stateDir, "downloads", "agent-bridge-auncore", "1.0.1", "node_modules", "agent-bridge-auncore"), "aun", "1.0.1");
  const task = manager.upgradePackage("aun", "agent-bridge-auncore", "1.0.1");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const record = await Promise.race([task, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("无关包的提供者查询阻塞了 AUN 升级")), 1000); })]);
    assert.equal(record.version, "1.0.1"); assert.equal(record.status, "ready");
    assert.equal(record.publisher, "m2lihui"); assert.equal(record.autoUpdate, true);
    assert.equal(lookups.includes("agent-bridge-doubao"), false);
    assert.equal(manager.get("codex-tunnel")!.instance, tunnel);
  } finally {
    clearTimeout(timer); unrelated.resolve("outside"); await task.catch(() => undefined);
    await manager.stop("aun"); await manager.stop("codex-tunnel"); await manager.logs.flush();
  }
}));

test("提供者查询超时释放发现与缓存，迟到结果不能覆盖重试结果", async t => fixture(async ({ root, stateDir, add }) => {
  const late = deferred<string>(); let calls = 0;
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir,
    versions: new VersionManager({ stateDir, npm: async () => '"1.0.0"' }),
    publisherResolver: async () => ++calls === 1 ? late.promise : "outside" });
  await add(join(root, "plugins", "demo"), "demo", "1.0.0");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let complete = false;
  const discovery = manager.discover().then(value => { complete = true; return value; });
  try {
    const deadline = performance.now() + 10_000;
    while (!calls && performance.now() < deadline) await flush();
    assert.equal(calls, 1); t.mock.timers.tick(5000);
    for (let i = 0; i < 100 && !complete; i++) await flush();
    assert.equal(complete, true, "五秒后仍被提供者查询阻塞");
    assert.equal((await discovery)[0].autoUpdate, false);
    await manager.checkPackageUpdates();
    assert.equal(calls, 2); assert.equal(manager.get("demo")!.record.publisher, "outside");
    late.resolve("m2lihui"); await flush();
    assert.equal(manager.get("demo")!.record.publisher, "outside");
    assert.equal(manager.get("demo")!.record.autoUpdate, false);
    await manager.logs.flush();
    assert.ok((await manager.logs.page()).logs.some(row => String(row.fields?.error).includes("PLUGIN_PUBLISHER_LOOKUP_TIMEOUT")));
  } finally { late.resolve("outside"); await discovery; t.mock.timers.reset(); await manager.logs.flush(); }
}));

test("升级目标提供者查询失败时保留旧实例并允许重试", async () => fixture(async ({ root, stateDir, add }) => {
  let fail = true;
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir,
    versions: new VersionManager({ stateDir, npm: async () => '"1.0.1"' }),
    publisherResolver: async (_name, version) => { if (version === "1.0.1" && fail) throw new Error("目标 npm 查询失败"); return "m2lihui"; } });
  await add(join(root, "plugins", "aun"), "aun", "1.0.0");
  await add(join(stateDir, "downloads", "agent-bridge-auncore", "1.0.1", "node_modules", "agent-bridge-auncore"), "aun", "1.0.1");
  await manager.discover(); await manager.start("aun"); const original = manager.get("aun")!.instance;
  try {
    await assert.rejects(manager.upgradePackage("aun", "agent-bridge-auncore", "1.0.1"), /目标 npm 查询失败/);
    assert.equal(manager.get("aun")!.instance, original);
    assert.equal(manager.get("aun")!.record.status, "ready");
    assert.equal(manager.get("aun")!.record.version, "1.0.0");
    fail = false;
    await add(join(stateDir, "downloads", "agent-bridge-auncore", "1.0.1", "node_modules", "agent-bridge-auncore"), "aun", "1.0.1");
    assert.equal((await manager.upgradePackage("aun", "agent-bridge-auncore", "1.0.1")).status, "ready");
  } finally { await manager.stop("aun"); await manager.logs.flush(); }
}));


test("registry 响应正文挂起也受完整查询上限约束", async t => fixture(async ({ root, stateDir, add }) => {
  const body = deferred<unknown>();
  let requested = false;
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: () => { requested = true; return body.promise; } }));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir });
  await add(join(root, "plugins", "demo"), "demo", "1.0.0");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let completed = false;
  const task = manager.discover().then(value => { completed = true; return value; });
  try {
    const deadline = performance.now() + 10_000;
    while (!requested && performance.now() < deadline) await flush();
    assert.equal(requested, true); t.mock.timers.tick(5000);
    // 模拟超时触发后，磁盘回读仍需要真实调度时间。
    const completionDeadline = performance.now() + 10_000;
    while (!completed && performance.now() < completionDeadline) await flush();
    assert.equal(completed, true, "HTTP 正文读取不应永久挂起发现");
    assert.equal((await task)[0].autoUpdate, false);
  } finally { body.resolve({}); await task; t.mock.timers.reset(); await manager.logs.flush(); }
}));
