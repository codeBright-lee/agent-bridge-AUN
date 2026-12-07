// .246 上的真实加密 Menu 验收；仅操作独立测试身份的隔离账本，不调用桌面任务。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { homedir } = require("node:os");
const { randomUUID } = require("node:crypto");
const root = resolve(process.argv[2]);
const installed = resolve(process.argv[3]);
const sourceCommit = process.argv[4];
assert.match(sourceCommit ?? "", /^[a-f0-9]{40}$/);
const provider = "sdk31-246-100932.agentid.cn", owner = "209530905.agentid.cn";
const result = { sourceCommit, provider, owner, checks: [], startedAt: new Date().toISOString() };
let plugin, client, store, subscription, chats = 0;
const inboundTypes = new Map();
const chatTypes = [];
const replies = new Map();
async function request(payload) {
  const id = payload.id ?? randomUUID();
  let timer;
  const pending = new Promise((resolve, reject) => {
    timer = setTimeout(() => { replies.delete(id); reject(new Error(`审批菜单响应超时：${payload.type}`)); }, 45000);
    replies.set(id, resolve);
  });
  pending.catch(() => {});
  try {
    await client.call("message.send", { to: provider, payload: { ...payload, id }, encrypt: true,
      message_class: "control", ttl: 60, protected_headers: { sdk_version: "0.5.31" } });
    const raw = await pending;
    assert.equal(raw.encrypted, true);
    assert.equal(raw.from, provider);
    return raw.payload;
  } finally { clearTimeout(timer); replies.delete(id); }
}
async function main() {
  try {
    await fs.mkdir(root, { recursive: true });
    const { loadAunSdkPackage } = require(join(installed, "dist/src-ts/plugins/aun/sdk-loader.js"));
    const sdk = await loadAunSdkPackage(join(installed, "node_modules/@agentunion/fastaun"));
    const { AunPlugin } = require(join(installed, "dist/src-ts/plugins/aun/index.js"));
    const aunPath = join(homedir(), "agent-bridge", "aun");
    require(require("node:path").join(installed, "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true,
      rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `approval-owner-${sourceCommit.slice(0, 8)}` });
    const loaded = store.load(owner);
    assert.equal(loaded.ok, true);
    client = new sdk.AUNClient(loaded.data.aid);
    subscription = client.on("message.received", raw => {
      if (raw.from === provider && raw.encrypted === true && raw.payload?.type === "menu.response") replies.get(raw.payload.id)?.(raw);
    });
    await client.connect();
    const IsolatedStore = class extends sdk.AIDStore {
      constructor(options) { super({ ...options, slotId: `approval-provider-${sourceCommit.slice(0, 8)}` }); }
    };
    const ObservedClient = class extends sdk.AUNClient {
      on(event, handler) {
        return super.on(event, event === "message.received" ? raw => {
          inboundTypes.set(raw.message_id, raw.payload?.type ?? "text");
          return handler(raw);
        } : handler);
      }
    };
    plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore, AUNClient: ObservedClient }, ingress: { async publish(message) {
      chats++;
      chatTypes.push(inboundTypes.get(message.messageId) ?? "unknown");
    } } });
    const dataDir = join(root, "isolated-data");
    await fs.mkdir(dataDir, { recursive: true });
    assert.equal(await fs.stat(join(dataDir, "ability-operations.json")).then(() => true, () => false), false, "请使用新的隔离验收目录");
    await plugin.activate({ dataDir, config: { aun_path: aunPath, created_aids: [provider], bindings: { [provider]: "approval-test" }, ability_owners: { [provider]: owner } },
      logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", pluginVersion: () => "1.0.0",
      callPlugin: async () => { throw new Error("审批验收不得调用桌面任务"); }, http: { register() {}, unregister() {} } });
    assert.equal((await plugin.health()).status, "ready");
    const tokenResponse = await request({ type: "menu.token.request" });
    const token = tokenResponse.data?.menu_token;
    assert.ok(token, JSON.stringify(tokenResponse.error));
    result.checks.push("真实 Owner 共识、加密 token 与设备响应");
    // 测试待办仅写入隔离账本；不发布能力，不向 Owner 发送普通审批聊天。
    const ledger = plugin.abilityOperations;
    const draft = await ledger.draft({ providerAid: provider, authenticatedCaller: owner, operationId: randomUUID(), callId: randomUUID(),
      path: "agent/status/readiness", definitionId: "隔离验收契约", params: {}, effects: ["state.read"],
      executionTarget: { ownerAid: owner, pluginId: "approval-test", pluginVersion: "1.0.0" }, dedupeRetentionSeconds: 3600, expiresAt: Date.now() + 300000 });
    const query = view => request({ type: "menu.query", name: "ability", menu_token: token, args: { self: provider, view } });
    const pending = await query("pending");
    assert.equal(pending.data.operations[0].key, draft.entry.key);
    result.checks.push("真实 AUN 待办查询返回隔离记录");
    const action = { type: "menu.action", id: randomUUID(), name: "ability", action: "decide", menu_token: token,
      args: { self: provider, key: draft.entry.key, confirmationFingerprint: draft.entry.confirmationFingerprint, approved: false } };
    const denied = await request(action);
    assert.equal(denied.data?.result?.error?.code, "user_denied", JSON.stringify(denied.error));
    assert.deepEqual((await request(action)).data, denied.data);
    const terminal = await request({ type: "menu.query", name: "ability", menu_token: token, args: { self: provider, view: "operation", key: draft.entry.key } });
    assert.equal(terminal.data.operation.state, "failed");
    assert.equal((await query("pending")).data.operations.length, 0);
    result.checks.push("真实拒绝、重复动作幂等与原键终态查询");
    const grantDraft = await ledger.draft({ ...draft.entry, operationId: randomUUID(), callId: randomUUID() });
    const approved = await ledger.approve(grantDraft.entry.key, grantDraft.entry.confirmationFingerprint, { grantDurationMs: 43200000 });
    await ledger.finish(grantDraft.entry.key, "succeeded", { ok: true, result: { status: "ready" } });
    const grants = await query("grants");
    assert.equal(grants.data.grants[0].id, approved.grant.id);
    const revoked = await request({ type: "menu.action", name: "ability", action: "revoke-grant", menu_token: token,
      args: { self: provider, grantId: approved.grant.id } });
    assert.ok(revoked.data?.grant?.revokedAt, JSON.stringify(revoked.error));
    assert.ok((await query("grants")).data.grants[0].revokedAt);
    result.checks.push("隔离授权经真实 Menu 查询及撤销");
    assert.ok(chatTypes.every(type => !type.startsWith("menu.")), "Menu 请求不能进入普通聊天");
    result.checks.push("本轮 Menu 请求未进入普通聊天；其他收件仅计数且不执行桌面任务");
    result.ok = true;
  } catch (error) { result.ok = false; result.error = { code: error.code, message: error.message }; process.exitCode = 1; }
  finally {
    subscription?.unsubscribe();
    try { await plugin?.deactivate("stop"); await client?.close(); await store?.close(); }
    catch (error) { result.ok = false; result.cleanupError = error.message; process.exitCode = 1; }
    result.finishedAt = new Date().toISOString();
    result.chats = chats;
    result.chatTypes = chatTypes;
    await fs.writeFile(join(root, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
