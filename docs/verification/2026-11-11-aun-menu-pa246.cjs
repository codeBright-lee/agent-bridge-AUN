// 对在线 pa246 发送手机同形加密菜单请求；不加载隔离插件，不输出菜单 token。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join } = require("node:path");
const { homedir } = require("node:os");
const { randomUUID } = require("node:crypto");
const installed = process.env.MAB_INSTALLED_AUN;
const output = process.argv[2], sourceCommit = process.argv[3];
assert.ok(installed && output); assert.match(sourceCommit || "", /^[a-f0-9]{40}$/);
const self = "pa246.agentid.cn", owner = process.argv[4];
assert.ok(typeof owner === "string" && owner.split(".").length >= 3
  && owner.split(".").every(label => /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label)), "必须显式传入已确认的 Owner AID");
const result = { self, owner, sourceCommit, startedAt: new Date().toISOString(), checks: [], requests: [] };
let client, store, subscription, token, initial, current;
const replies = new Map();
async function request(payload, sdkVersion = "0.5.31") {
  const id = payload.id || `pa246-menu-${randomUUID()}`;
  let timer;
  const pending = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`菜单响应超时：${payload.type}/${payload.name || "token"}`)), 30000);
    replies.set(id, resolve);
  });
  pending.catch(() => {});
  try {
    const sent = await client.call("message.send", { to: self, payload: { ...payload, id }, encrypt: true,
      message_class: "control", ttl: 60, protected_headers: { sdk_version: sdkVersion } });
    const raw = await pending;
    assert.equal(raw.from, self); assert.equal(raw.encrypted, true);
    assert.equal(raw.payload.type, "menu.response"); assert.equal(raw.payload.id, id);
    if (payload.name) assert.equal(raw.payload.name, payload.name);
    result.requests.push({ id, type: payload.type, name: payload.name, sdkVersion,
      sendStatus: sent?.status, responseCode: raw.payload.error?.code || "OK", processing_ms: raw.payload.processing_ms });
    return raw.payload;
  } finally { clearTimeout(timer); replies.delete(id); }
}
const query = () => request({ type: "menu.query", name: "connect", menu_token: token, args: { self, view: "access" } });
const mutation = (revision, resource, value) => ({ type: "menu.update", name: "connect", menu_token: token,
  value: JSON.stringify(value), args: { self, resource, expectedAccessRevision: revision } });
async function main() {
  try {
    const { loadAunSdkPackage } = require(join(installed, "dist/src-ts/plugins/aun/sdk-loader.js"));
    const sdk = await loadAunSdkPackage(join(installed, "node_modules/@agentunion/fastaun"));
    const aunPath = join(homedir(), ".evolcore");
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true,
      rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `pa246-menu-owner-${sourceCommit.slice(0, 8)}` });
    const loaded = store.load(owner); assert.equal(loaded.ok, true); assert.equal(loaded.data.aid.isPrivateKeyValid(), true);
    client = new sdk.AUNClient(loaded.data.aid);
    subscription = client.on("message.received", raw => {
      if (raw.from === self && raw.encrypted === true && raw.payload?.type === "menu.response") replies.get(raw.payload.id)?.(raw);
    });
    await client.connect();
    const { readAunOwnership } = require(join(installed, "dist/src-ts/plugins/aun/ownership.js"));
    const relation = await readAunOwnership(store, client, self);
    assert.equal(relation.ownership.status, "consensus"); assert.equal(relation.ownership.owner_aid, owner);
    result.ownership = { status: relation.ownership.status, owner_aid: relation.ownership.owner_aid, cached: relation.ownership.cached };
    token = (await request({ type: "menu.token.request" })).data?.menu_token; assert.ok(token);
    const base = await request({ type: "menu.query", name: "baseagent", menu_token: token });
    assert.equal(base.data?.baseagent, "personal-assistant"); result.checks.push("在线真实绑定 baseagent");
    const agent = await request({ type: "menu.query", name: "agent", menu_token: token, args: { aid: self } });
    assert.equal(agent.data?.aid, self); assert.deepEqual(agent.data.config.owners, [owner]);
    result.checks.push("手机前置 agent/Owner 查询");
    initial = (await query()).data; assert.ok(initial?.accessRevision); current = initial; result.initial = initial;
    const values = { allowInternalContacts: false, allowExternalContacts: false, allowAllContacts: false,
      allowedAids: [...new Set([...initial.policy.allowedAids, owner])], deniedAids: initial.policy.deniedAids,
      requestLimit: { maxTimes: 10, coolDown: 30 } };
    for (const [resource, value] of Object.entries(values)) {
      const update = mutation(current.accessRevision, resource, value);
      const changed = await request(update); assert.ok(changed.data, JSON.stringify(changed.error));
      assert.equal(changed.data.resource, resource); assert.deepEqual(changed.data.policy[resource], value);
      const previousRevision = current.accessRevision; current = changed.data;
      const repeated = await request({ ...update, id: result.requests.at(-1).id }); assert.deepEqual(repeated.data, changed.data);
      if (current.accessRevision !== previousRevision) {
        const conflict = await request(mutation(previousRevision, resource, value)); assert.equal(conflict.error?.code, "CONFLICT");
      }
      const read = (await query()).data; assert.equal(read.accessRevision, current.accessRevision);
      result.checks.push(`${resource} 更新/回放/回读`);
    }
    token = (await request({ type: "menu.token.request" }, "0.5.16")).data?.menu_token; assert.ok(token);
    assert.ok((await query()).data); result.checks.push("旧版 SDK 传输兼容回复");
    result.ok = true;
  } catch (error) { result.ok = false; result.error = { code: error.code, message: error.message }; process.exitCode = 1; }
  finally {
    if (initial) {
      try {
        token = (await request({ type: "menu.token.request" })).data?.menu_token; assert.ok(token, "恢复前重新申请授权失败");
        const latest = (await query()).data;
        assert.equal(latest?.accessRevision, current?.accessRevision, "策略被其它请求改动，停止恢复以免覆盖");
        for (const [resource, value] of Object.entries(initial.policy)) {
          const restored = await request(mutation(current.accessRevision, resource, value));
          assert.ok(restored.data, JSON.stringify(restored.error)); current = restored.data;
        }
        assert.deepEqual(current.policy, initial.policy); result.restored = current;
        result.checks.push("恢复原策略所有资源");
      } catch (error) { result.ok = false; result.restoreError = error.message; process.exitCode = 1; }
    }
    subscription?.unsubscribe();
    try { await client?.close(); await store?.close(); }
    catch (error) { result.ok = false; result.cleanupError = error.message; process.exitCode = 1; }
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(output, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
