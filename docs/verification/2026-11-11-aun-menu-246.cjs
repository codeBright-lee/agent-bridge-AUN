// 在 .246 隔离加载已提交候选，通过真实 AUN E2EE 验证 Owner 菜单；不修改在用 daemon 配置。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { homedir } = require("node:os");
const { randomUUID } = require("node:crypto");
const { Module } = require("node:module");
const root = resolve(process.argv[2]);
const sourceCommit = process.argv[3];
assert.match(sourceCommit || "", /^[a-f0-9]{40}$/);
const candidate = join(root, "node_modules", "agent-bridge-aun");
const installedAun = process.env.MAB_INSTALLED_AUN;
assert.ok(installedAun, "需要指定 .246 当前 AUN 安装目录以复用已安装依赖");
process.env.NODE_PATH = join(installedAun, "node_modules");
Module._initPaths();
const self = "sdk31-246-100932.agentid.cn", owner = "209530905.agentid.cn";
const result = { sourceCommit, self, owner, startedAt: new Date().toISOString(), checks: [] };
let plugin, client, store, subscription;
const replies = new Map();
const warnings = [];
let chats = 0;
async function request(payload) {
  const id = payload.id || randomUUID();
  let timer;
  const pending = new Promise((resolve, reject) => {
    timer = setTimeout(() => { replies.delete(id); reject(new Error(`菜单响应超时：${payload.type}`)); }, 30000);
    replies.set(id, resolve);
  });
  try {
    await client.call("message.send", { to: self, payload: { ...payload, id }, encrypt: true, message_class: "control", ttl: 60, protected_headers: { sdk_version: "0.5.31" } });
    const response = await pending;
    assert.equal(response.from, self); assert.equal(response.encrypted, true);
    assert.equal(response.payload.type, "menu.response"); assert.equal(response.payload.id, id);
    if (payload.name) assert.equal(response.payload.name, payload.name);
    return response.payload;
  } finally { clearTimeout(timer); replies.delete(id); pending.catch(() => {}); }
}
async function main() {
  try {
    const { loadAunSdkPackage } = require(join(candidate, "dist/src-ts/plugins/aun/sdk-loader.js"));
    const sdk = await loadAunSdkPackage(join(installedAun, "node_modules/@agentunion/fastaun"));
    const { AunPlugin } = require(join(candidate, "dist/src-ts/plugins/aun/index.js"));
    const aunPath = join(homedir(), ".evolcore");
    const options = { aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt") };
    store = new sdk.AIDStore({ ...options, slotId: `menu-owner-${sourceCommit.slice(0, 8)}` });
    const loaded = store.load(owner);
    assert.equal(loaded.ok, true); assert.equal(loaded.data.aid.isPrivateKeyValid(), true);
    client = new sdk.AUNClient(loaded.data.aid);
    subscription = client.on("message.received", raw => {
      if (raw.from === self && raw.encrypted === true && raw.payload?.type === "menu.response") replies.get(raw.payload.id)?.(raw);
    });
    await client.connect({ connection_kind: "short", background_sync: false });
    const { readAunOwnership } = require(join(candidate, "dist/src-ts/plugins/aun/ownership.js"));
    const verified = await readAunOwnership(store, client, self);
    assert.equal(verified.ownership.status, "consensus"); assert.equal(verified.ownership.owner_aid, owner);
    result.ownership = { status: verified.ownership.status, owner_aid: verified.ownership.owner_aid, cached: verified.ownership.cached };
    const IsolatedStore = class extends sdk.AIDStore {
      constructor(settings) { super({ ...settings, slotId: `menu-provider-${sourceCommit.slice(0, 8)}` }); }
    };
    plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore }, ingress: { async publish() { chats++; } } });
    const dataDir = join(root, "isolated-data"); await fs.mkdir(dataDir, { recursive: true });
    assert.equal(await fs.stat(join(dataDir, "access-policy.json")).then(() => true, () => false), false, "测试目录必须没有旧策略");
    await plugin.activate({ dataDir, config: { aun_path: aunPath, bindings: { [self]: "workbuddy" } },
      logger: { info() {}, warn(message) { warnings.push(message); }, error(message) { warnings.push(message); } },
      pluginStatus: () => "ready", callPlugin: async () => { throw new Error("菜单不应调用桌面 Agent"); },
      http: { register() {}, unregister() {} } });
    assert.equal((await plugin.health()).status, "ready");
    const issued = await request({ type: "menu.token.request" });
    assert.ok(issued.data?.menu_token); assert.ok(issued.data.idle_timeout > 0); result.checks.push("真实加密 token 签发");
    const token = issued.data.menu_token;
    const query = () => request({ type: "menu.query", name: "connect", menu_token: token, args: { self, view: "access" } });
    const initial = await query(); assert.ok(initial.data?.accessRevision); result.initial = initial.data;
    const mutate = (revision, resource, value) => ({ type: "menu.update", name: "connect", menu_token: token, value: JSON.stringify(value), args: { self, resource, expectedAccessRevision: revision } });
    let current = initial.data;
    for (const resource of ["allowAllContacts", "allowInternalContacts", "allowExternalContacts"]) {
      const update = mutate(current.accessRevision, resource, !current.policy[resource]); update.id = randomUUID();
      const changed = await request(update);
      assert.equal(changed.data?.resource, resource); assert.equal(changed.data.changed, true);
      assert.equal(changed.data.policy[resource], !current.policy[resource]);
      const repeated = await request(update); assert.deepEqual(repeated.data, changed.data);
      const conflicted = await request(mutate(current.accessRevision, resource, current.policy[resource]));
      assert.equal(conflicted.error?.code, "CONFLICT");
      current = (await query()).data; assert.equal(current.accessRevision, changed.data.accessRevision);
      const restored = await request(mutate(current.accessRevision, resource, initial.data.policy[resource]));
      current = restored.data; result.checks.push(`${resource} 更新/查询/重复/冲突/恢复`);
    }
    assert.deepEqual(current.policy, initial.data.policy); result.restored = current;
    const unsupported = await request({ type: "menu.action", name: "session", action: "new", menu_token: token });
    assert.equal(unsupported.error?.code, "NOT_SUPPORTED");
    assert.equal(chats, 0); result.checks.push("不支持菜单隔离且未进入桌面任务");
    result.ok = true;
  } catch (error) { result.ok = false; result.error = { code: error.code, message: error.message }; process.exitCode = 1; }
  finally {
    subscription?.unsubscribe();
    try { await plugin?.deactivate("stop"); await client?.close(); await store?.close(); }
    catch (error) { result.ok = false; result.cleanupError = error.message; process.exitCode = 1; }
    result.warnings = warnings; result.finishedAt = new Date().toISOString();
    await fs.writeFile(join(root, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
