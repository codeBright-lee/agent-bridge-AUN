// 真实 Peer 经 AUN 调用已发布的只读能力，通过本机管理接口明确批准并清理测试授权。
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const fs = require("node:fs/promises");

const base = process.env.ABILITY_CONTROL_URL || "http://127.0.0.1:19107";
const resultPath = process.env.ABILITY_RESULT_PATH || "/tmp/mab-peer-grant-real-246.json";
const providers = process.env.ABILITY_PROVIDER_AID
  ? [{ aid: process.env.ABILITY_PROVIDER_AID, grantDurationMs: 43200000 }, { aid: process.env.ABILITY_PROVIDER_AID, grantDurationMs: null }]
  : [{ aid: "dshfor246.agentid.cn", grantDurationMs: 43200000 }, { aid: "doubao246.agentid.cn", grantDurationMs: null }];
const peerAid = "devproj.agentid.cn";
const received = [];
const cleanup = [];
const result = { startedAt: new Date().toISOString(), peerAid, mocked: false, approval: "本机管理会话明确批准测试只读能力", providers: [], ok: false };
let cookie, client, store;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(route, body) {
  const response = await fetch(base + route, { method: body ? "POST" : "GET", headers: { ...(cookie ? { cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(45000) });
  if (response.headers.get("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0];
  const value = await response.json();
  assert.equal(response.status, 200, `${route}: ${JSON.stringify(value)}`);
  return value;
}
async function poll(find, label) {
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    const value = await find();
    if (value) return value;
    await pause(500);
  }
  throw new Error(`等待超时：${label}`);
}
async function responseFor(aid, call, role = "result") {
  const raw = await poll(() => received.find(item => item.payload?.call_id === call.call_id && item.payload.role === role), `${aid} ${role}`);
  assert.equal(raw.from ?? raw.envelope?.from, aid);
  assert.equal(raw.encrypted, true);
  for (const key of ["type", "call_id", "operation_id", "ability_path", "definition_id"]) assert.equal(raw.payload[key], call[key], key);
  return raw.payload;
}
async function send(aid, call) { await client.call("message.send", { to: aid, encrypt: true, payload: call }); }
function newCall(definition) {
  return { type: "ability", role: "call", call_id: randomUUID(), operation_id: randomUUID(), ability_path: definition.path, definition_id: definition.definition_id, params: {}, sent_at: Date.now(), ttl: 300 };
}
async function pendingFor(call) {
  return poll(async () => (await request("/api/plugins/aun/abilities/pending")).operations.find(item => item.operationId === call.operation_id), "待确认记录");
}
function completed(value) {
  assert.equal(value.ok, true, JSON.stringify(value));
  assert.equal(value.execution_state, "completed");
  assert.deepEqual(value.result, { status: "ready" });
}

async function main() {
  try {
    const plugins = (await request("/api/plugins")).plugins;
    result.aunVersion = plugins.find(item => item.id === "aun").version;
    assert.equal(plugins.find(item => item.id === "aun").status, "ready");
    const abilities = (await request("/api/plugins/aun/abilities")).abilities;
    const sdk = await import(pathToFileURL(join(process.cwd(), "node_modules/@agentunion/fastaun/dist/index.js")).href);
    const aunPath = join(homedir(), ".evolcore");
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: "mab-peer-grant-" + randomUUID() });
    const loaded = store.load(peerAid);
    assert.equal(loaded.ok, true, "无法加载真实 Peer");
    assert.equal(loaded.data.aid.isPrivateKeyValid(), true);
    client = new sdk.AUNClient(loaded.data.aid);
    client.on("message.received", raw => { if (raw.encrypted === true && raw.payload?.type === "ability") received.push(raw); });
    await client.connect();
    for (const provider of providers) {
      const ability = abilities[provider.aid];
      assert.equal(ability.ownerVerified, true, `${provider.aid} Owner 未验证`);
      assert.equal(ability.published, true);
      assert.equal(plugins.find(item => item.id === ability.agent).status, "ready");
      const active = (await request("/api/plugins/aun/abilities/grants")).grants.filter(item => item.providerAid === provider.aid && item.authenticatedCaller === peerAid && item.path === "agent/status/readiness" && item.revokedAt === undefined && (item.expiresAt === null || item.expiresAt > Date.now()));
      assert.equal(active.length, 0, "保留已有授权，不覆盖现有配置");
      const entry = { ...provider, plugin: ability.agent, pluginVersion: plugins.find(item => item.id === ability.agent).version, calls: [], ok: false };
      result.providers.push(entry);
      const discover = { type: "ability", role: "call", call_id: randomUUID(), operation_id: randomUUID(), ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: 5 }, ttl: 5 };
      await send(provider.aid, discover);
      const discovered = await responseFor(provider.aid, discover);
      assert.equal(discovered.ok, true, JSON.stringify(discovered));
      const definition = discovered.result.capabilities.find(item => item.path === "agent/status/readiness");
      assert.ok(definition?.definition_id);
      const first = newCall(definition);
      await send(provider.aid, first);
      assert.equal((await responseFor(provider.aid, first, "ack")).execution_state, "pending");
      const pending = await pendingFor(first);
      cleanup.push({ aid: provider.aid, pending });
      assert.equal(pending.authenticatedCaller, peerAid);
      const approved = await request("/api/plugins/aun/abilities/confirm", { key: pending.key, confirmationFingerprint: pending.confirmationFingerprint, approved: true, grantDurationMs: provider.grantDurationMs });
      assert.equal(approved.state, "succeeded", JSON.stringify(approved));
      assert.ok(approved.grant?.id);
      cleanup.at(-1).grantId = approved.grant.id;
      entry.grant = approved.grant;
      assert.equal(approved.grant.expiresAt, provider.grantDurationMs === null ? null : approved.grant.createdAt + provider.grantDurationMs);
      completed(await responseFor(provider.aid, first));
      entry.calls.push({ stage: "首次批准", operationId: first.operation_id, completed: true });
      for (let i = 0; i < 2; i++) {
        const call = newCall(definition);
        await send(provider.aid, call);
        assert.equal((await responseFor(provider.aid, call, "ack")).execution_state, "executing");
        completed(await responseFor(provider.aid, call));
        assert.equal((await request("/api/plugins/aun/abilities/pending")).operations.some(item => item.operationId === call.operation_id), false);
        entry.calls.push({ stage: "持续授权自动执行", operationId: call.operation_id, completed: true });
      }
      const saved = (await request("/api/plugins/aun/abilities/grants")).grants.find(item => item.id === approved.grant.id);
      assert.equal(saved.expiresAt, approved.grant.expiresAt, "连续使用不能续期");
      await request("/api/plugins/aun/abilities/grants/revoke", { aid: provider.aid, grantId: approved.grant.id });
      const revokedCall = newCall(definition);
      await send(provider.aid, revokedCall);
      assert.equal((await responseFor(provider.aid, revokedCall, "ack")).execution_state, "pending");
      const after = await pendingFor(revokedCall);
      cleanup.push({ aid: provider.aid, pending: after });
      await request("/api/plugins/aun/abilities/confirm", { key: after.key, confirmationFingerprint: after.confirmationFingerprint, approved: false });
      const denied = await responseFor(provider.aid, revokedCall);
      assert.equal(denied.execution_state, "not_executed");
      assert.equal(denied.error.code, "user_denied");
      entry.calls.push({ stage: "撤销后重新审批并拒绝清理", operationId: revokedCall.operation_id, notExecuted: true });
      const replay = { ...first, call_id: randomUUID() };
      await send(provider.aid, replay);
      completed(await responseFor(provider.aid, replay));
      entry.replayCompleted = true;
      entry.ok = true;
      console.log(JSON.stringify({ aid: provider.aid, grantDurationMs: provider.grantDurationMs, ok: true }));
    }
    result.ok = true;
  } catch (error) {
    result.error = { message: error.message, code: error.code };
    process.exitCode = 1;
  } finally {
    result.cleanupErrors = [];
    for (const item of cleanup) {
      try {
        if (item.grantId) await request("/api/plugins/aun/abilities/grants/revoke", { aid: item.aid, grantId: item.grantId });
        if (item.pending) await request("/api/plugins/aun/abilities/confirm", { key: item.pending.key, confirmationFingerprint: item.pending.confirmationFingerprint, approved: false });
      } catch (error) { result.cleanupErrors.push(error.message); }
    }
    try { await client?.close(); await store?.close(); } catch (error) { result.cleanupErrors.push(error.message); }
    if (result.cleanupErrors.length) { result.ok = false; process.exitCode = 1; }
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify({ resultPath, ok: result.ok, error: result.error, cleanupErrors: result.cleanupErrors }));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
