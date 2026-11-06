// 使用真实 Peer、Owner 和桌面 AID 完成 Ability 发布、发现及逐次确认调用。
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const fs = require("node:fs/promises");

const base = process.env.ABILITY_CONTROL_URL || "http://127.0.0.1:26246";
const peerAid = "devproj.agentid.cn";
const ownerAid = "lihui7.agentid.cn";
const providers = [
  { aid: "doubao246.agentid.cn", plugin: "doubao" },
  { aid: "qw246.agentid.cn", plugin: "qwenwork" },
  { aid: "dshfor246.agentid.cn", plugin: "dsh" },
  { aid: "zcode246.agentid.cn", plugin: "zcode" },
];
const resultPath = process.env.ABILITY_RESULT_PATH || "/tmp/mab-246-ability-calls.json";
const result = { startedAt: new Date().toISOString(), peerAid, ownerAid, mocked: false, providers: [], ok: false };
let cookie;
let client;
let store;
const received = [];

async function save() { await fs.writeFile(resultPath, JSON.stringify(result, null, 2) + "\n"); }
async function request(route, body) {
  const response = await fetch(base + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(45_000),
  });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const value = await response.json();
  assert.equal(response.status, 200, `${route} HTTP ${response.status}: ${JSON.stringify(value)}`);
  return value;
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function poll(find, label, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await find();
    if (value) return value;
    await pause(500);
  }
  throw new Error(`等待超时：${label}`);
}
async function responseFor(providerAid, call) {
  const message = await poll(() => received.find(raw => raw.payload?.call_id === call.call_id && raw.payload?.role === "result"), `${call.ability_path} 加密回包`);
  assert.equal(message.from ?? message.envelope?.from, providerAid);
  assert.equal(message.encrypted, true);
  for (const key of ["type", "call_id", "operation_id", "ability_path"]) assert.equal(message.payload[key], call[key], key);
  return message.payload;
}

async function main() {
  try {
    const plugins = (await request("/api/plugins")).plugins;
    const aun = plugins.find(item => item.id === "aun");
    assert.equal(aun?.version, "1.0.46");
    assert.equal(aun.status, "ready");
    for (const item of providers) {
      const plugin = plugins.find(value => value.id === item.plugin);
      assert.equal(plugin?.status, "ready", `${item.plugin} 未就绪`);
      const health = await request(`/api/plugins/${item.plugin}/health`);
      assert.equal(health.status, "ready", `${item.plugin} health`);
      const entry = { ...item, pluginVersion: plugin.version, stages: [], ok: false };
      result.providers.push(entry);
    }
    const config = await request("/api/plugins/aun/config");
    assert.equal(config.owner_aid, ownerAid);
    for (const item of providers) assert.equal(config.bindings?.[item.aid], item.plugin, `${item.aid} binding`);
    const before = (await request("/api/plugins/aun/abilities")).abilities;
    for (const item of providers) {
      const provider = before[item.aid];
      assert.equal(provider.agent, item.plugin);
      assert.equal(provider.ownerAid, ownerAid);
      assert.ok(provider.definitions.some(value => value.path === "agent/status/readiness"));
      if (!provider.ownerVerified) {
        const challenge = await request("/api/plugins/aun/abilities/owner-challenge", { aid: item.aid, ownerAid });
        result.providers.find(value => value.aid === item.aid).ownerChallengeExpiresAt = challenge.expiresAt;
      }
    }
    await save();
    console.log(JSON.stringify({ stage: "等待真实 Owner 验证", providers: providers.map(value => value.aid), ownerAid }));
    await poll(async () => {
      const current = (await request("/api/plugins/aun/abilities")).abilities;
      return providers.every(item => current[item.aid]?.ownerVerified === true);
    }, "lihui7 对四个真实 Provider 的 Owner 验证", 9 * 60_000);
    const verified = (await request("/api/plugins/aun/abilities")).abilities;
    for (const item of providers) {
      const state = verified[item.aid];
      const paths = [...new Set([...(state.selected || []), "agent/status/readiness"] )];
      await request("/api/plugins/aun/abilities/publish", { aid: item.aid, paths });
      const indexResponse = await fetch(`https://${item.aid}/.well-known/ability/index.json`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
      assert.equal(indexResponse.status, 200, `${item.aid} L1`);
      const index = await indexResponse.json();
      const definition = index.capabilities.find(value => value.path === "agent/status/readiness");
      assert.ok(definition, `${item.aid} L1 readiness`);
      const detailResponse = await fetch(`https://${item.aid}${definition.detail_ref.slice(item.aid.length + 1)}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
      assert.equal(detailResponse.status, 200, `${item.aid} L3`);
      const detail = await detailResponse.json();
      assert.equal(detail.definition_id, definition.definition_id);
      assert.equal(detail.path, definition.path);
      const entry = result.providers.find(value => value.aid === item.aid);
      entry.definitionId = definition.definition_id;
      entry.catalogRevision = index.catalog_revision;
      entry.stages.push("Owner 验证、FS L1/L3 发布通过");
      await save();
    }

    const sdkEntry = join(process.cwd(), "node_modules/@agentunion/fastaun/dist/index.js");
    const sdk = await import(pathToFileURL(sdkEntry).href);
    const aunPath = join(homedir(), ".evolcore");
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: "mab-merged-ability-246-" + randomUUID() });
    const loaded = store.load(peerAid);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.data.aid.isPrivateKeyValid(), true);
    client = new sdk.AUNClient(loaded.data.aid);
    client.on("message.received", raw => {
      if (raw.encrypted === true && raw.payload?.type === "ability") received.push(raw);
    });
    await client.connect();

    for (const item of providers) {
      const entry = result.providers.find(value => value.aid === item.aid);
      const discover = { type: "ability", role: "call", call_id: randomUUID(), operation_id: randomUUID(), ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: 5 }, ttl: 5 };
      await client.call("message.send", { to: item.aid, encrypt: true, payload: discover });
      const discovered = await poll(() => received.find(raw => raw.payload?.call_id === discover.call_id && raw.payload?.role === "result"), `${item.aid} 在线 Discover`);
      assert.equal(discovered.payload.ok, true, JSON.stringify(discovered.payload));
      assert.ok(discovered.payload.result.capabilities.some(value => value.path === "agent/status/readiness" && value.definition_id === entry.definitionId));
      entry.stages.push("真实 Peer Discover 成功");

      const call = { type: "ability", role: "call", call_id: randomUUID(), operation_id: randomUUID(), ability_path: "agent/status/readiness", definition_id: entry.definitionId, params: {}, sent_at: Date.now(), ttl: 120 };
      await client.call("message.send", { to: item.aid, encrypt: true, payload: call });
      const pending = await poll(async () => (await request("/api/plugins/aun/abilities/pending")).operations.find(value => value.operationId === call.operation_id), `${item.aid} 待 Owner 确认`);
      assert.equal(pending.authenticatedCaller, peerAid);
      assert.equal(pending.providerAid, item.aid);
      assert.equal(pending.path, call.ability_path);
      assert.equal(pending.state, "pending_confirmation");
      assert.equal(pending.executionTarget.pluginId, item.plugin);
      assert.equal(pending.executionTarget.ownerAid, ownerAid);
      await request("/api/plugins/aun/abilities/confirm", { key: pending.key, confirmationFingerprint: pending.confirmationFingerprint, approved: true });
      const final = await responseFor(item.aid, call);
      assert.equal(final.ok, true, JSON.stringify(final));
      assert.equal(final.execution_state, "completed");
      assert.deepEqual(final.result, { status: "ready" });
      entry.call = { callId: call.call_id, operationId: call.operation_id, pendingState: pending.state, result: final.result, executionState: final.execution_state, encrypted: true };
      entry.stages.push("Owner 逐次确认后真实调用成功");
      entry.ok = true;
      await save();
      console.log(JSON.stringify({ aid: item.aid, result: final.result, ok: true }));
    }
    result.ok = result.providers.every(item => item.ok);
  } catch (error) {
    result.error = { message: error.message, code: error.code };
    console.error(JSON.stringify({ error: result.error }));
    process.exitCode = 1;
  } finally {
    try { await client?.close(); await store?.close(); }
    catch (error) { result.cleanupError = error.message; result.ok = false; process.exitCode = 1; }
    result.finishedAt = new Date().toISOString();
    await save();
    console.log(JSON.stringify({ resultPath, ok: result.ok }));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
