// .246 真机验收：候选包已独立安装后创建全新 Owner/AID，验证独立目录、加密收发及重载。
// 参数：候选插件目录、验收目录、源码提交；不加载旧身份，不替换在线后台。
const assert = require("node:assert/strict"), fs = require("node:fs/promises"), { existsSync } = require("node:fs");
const { join, resolve } = require("node:path"), { homedir } = require("node:os"), { randomUUID } = require("node:crypto");
const [packagePath, outputPath, sourceCommit] = process.argv.slice(2), root = resolve(outputPath);
assert.equal(process.platform, "win32"); assert.match(sourceCommit, /^[a-f0-9]{40}$/);
const home = join(homedir(), "agent-bridge", "aun"), external = join(homedir(), ".evolcore");
const id = randomUUID().slice(0, 8), ownerAid = `bridge-owner-${id}.agentid.cn`, provider = `bridge-home-${id}.agentid.cn`, httpAid = `bridge-http-${id}.agentid.cn`;
const report = { ok: false, sourceCommit, home, ownerAid, provider, httpAid, checks: [] };
const deadline = setTimeout(() => { console.error("独立目录真机验收超时"); process.exit(1); }, 180000);
let store, owner, plugin, subscription;
const metadata = async path => (await fs.readdir(path).catch(error => { if (error.code === "ENOENT") return []; throw error; })).sort();
async function main() {
  await fs.mkdir(root, { recursive: true });
  const before = await metadata(join(external, "AIDs"));
  const { AunPlugin } = require(join(packagePath, "dist/src-ts/plugins/aun/index.js"));
  const { assertIndependentAunStore } = require(join(packagePath, "dist/src-ts/plugins/aun/identity-paths.js"));
  const { loadAunSdkPackage } = require(join(packagePath, "dist/src-ts/plugins/aun/sdk-loader.js"));
  assertIndependentAunStore(home); process.env.AUN_LOG_INI_DISABLE = "1";
  const sdk = await loadAunSdkPackage(join(packagePath, "node_modules/@agentunion/fastaun"));
  const cert = join(packagePath, "dist/src-ts/plugins/aun/certs/root.crt");
  store = new sdk.AIDStore({ aunPath: home, encryptionSeed: "evol", verifySsl: true, rootCaPath: cert, slotId: `home-owner-${id}` });
  const registered = await store.register(ownerAid, { type: "human" });
  assert.equal(registered.ok, true, JSON.stringify(registered.error));
  const loaded = store.load(ownerAid); assert.equal(loaded.ok, true);
  owner = new sdk.AUNClient(loaded.data.aid);
  const paths = [], routes = new Map(), logs = [];
  class IsolatedStore extends sdk.AIDStore {
    constructor(options) { assert.equal(options.aunPath, home); paths.push(options.aunPath); super({ ...options, slotId: options.slotId || `home-provider-${id}` }); }
  }
  const marker = `独立目录回执-${id}`;
  plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore }, ingress: { async publish(message) { assert.equal(message.agentPlugin, "workbuddy"); await message.reply(marker); } } });
  const dataDir = join(root, "state"); await fs.mkdir(dataDir, { recursive: true });
  const activate = config => plugin.activate({ dataDir, config, managementActor: () => "local", logger: Object.fromEntries(["info", "warn", "error"].map(level => [level, (message, fields) => logs.push({ level, message, fields })])), pluginStatus: () => "ready", callPlugin: async () => ({ text: "" }), http: { register(route) { routes.set(route.path, route.handler); }, unregister() {} } });
  process.env.EVOLCORE_HOME = external;
  delete process.env.AUN_HOME;
  await activate({ aun_path: external, created_aids: before, identities: before, bindings: Object.fromEntries(before.map(aid => [aid, "workbuddy"])) });
  assert.deepEqual((await plugin.health()).details.bindings, {});
  assert.deepEqual((await plugin.identity.list()).evolcore, []);
  const request = async (path, body) => {
    const response = { statusCode: 0, setHeader() {}, end(text) { this.body = JSON.parse(text); } };
    await routes.get(path)((async function* () { yield Buffer.from(JSON.stringify(body)); })(), response);
    return response;
  };
  const cli = await request("/api/plugins/aun/commands", { protocolVersion: 1, argv: ["create", provider, "--owner", ownerAid] });
  assert.equal(cli.statusCode, 200, JSON.stringify(cli.body)); assert.equal(cli.body.data.connection, "ready");
  const http = await request("/api/plugins/aun/aid", { aid: httpAid, ownerAid });
  assert.equal(http.statusCode, 201, JSON.stringify(http.body)); assert.equal(http.body.connection, "ready");
  await plugin.identity.bind("workbuddy", provider, 26107);
  const received = new Promise((done, reject) => {
    const timeout = setTimeout(() => reject(new Error("真实加密回执超时")), 45000);
    subscription = owner.on("message.received", event => { if (event.from === provider && event.payload?.text === marker) { clearTimeout(timeout); done(); } });
  });
  await owner.connect();
  await owner.call("message.send", { to: provider, encrypt: true, payload: { type: "text", text: `目录隔离测试 ${id}` } });
  await received; report.checks.push("真实 AUN 加密请求与回执");
  const saved = JSON.parse(await fs.readFile(join(dataDir, "config.json"), "utf8"));
  assert.equal(saved.aun_path, home); assert.ok(saved.created_aids.every(aid => [provider, httpAid].includes(aid)));
  await plugin.deactivate("reload"); await activate(saved);
  assert.deepEqual((await plugin.health()).details.aids, [provider]);
  for (const aid of [ownerAid, provider, httpAid]) {
    assert.equal(existsSync(join(home, "AIDs", aid, "aun.db")), true);
    assert.equal(existsSync(join(external, "AIDs", aid)), false);
  }
  assert.deepEqual(await metadata(join(external, "AIDs")), before);
  report.checks.push("旧路径切换及旧身份关联清除", "CLI 与 HTTP 创建写入独立目录", "重载恢复独立身份", "旧身份目录名称清单未改变");
  report.storePaths = [...new Set(paths)]; report.pluginVersion = plugin.manifest.version; report.ok = true;
  await fs.writeFile(join(root, "logs.json"), JSON.stringify(logs, null, 2));
}
main().catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  subscription?.unsubscribe();
  try { await plugin?.deactivate("stop"); await owner?.close(); await store?.close(); }
  catch (error) { report.cleanupError = error.message; report.ok = false; process.exitCode = 1; }
  clearTimeout(deadline);
  await fs.mkdir(root, { recursive: true }); await fs.writeFile(join(root, "result.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
});
