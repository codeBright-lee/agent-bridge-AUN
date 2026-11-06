// 在 .246 使用真实 Peer 调用，只等待人工逐次批准，不代替 Owner 确认。
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const fs = require("node:fs/promises");

const base = process.env.ABILITY_CONTROL_URL || "http://127.0.0.1:26107";
const resultPath = process.env.ABILITY_RESULT_PATH || join(__dirname, "approval-peer-result.json");
const peerAid = "devproj.agentid.cn";
const ownerAid = "lihui7.agentid.cn";
const providers = [{ aid: "doubao246.agentid.cn", plugin: "doubao" }, { aid: "dshfor246.agentid.cn", plugin: "dsh" }];
const result = { startedAt: new Date().toISOString(), peerAid, ownerAid, mocked: false, approval: "人工逐次批准", providers: [], ok: false };
let cookie, client, store;
const received = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const save = () => fs.writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");

async function request(route) {
  const response = await fetch(base + route, { headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(30_000) });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const body = await response.json();
  assert.equal(response.status, 200, `${route}: ${JSON.stringify(body)}`);
  return body;
}
async function poll(find, label, timeout = 45_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await find();
    if (value) return value;
    await pause(1000);
  }
  throw new Error(`等待超时：${label}`);
}
async function responseFor(provider, call, role = "result", timeout) {
  const raw = await poll(() => received.find(item => item.payload?.call_id === call.call_id && item.payload?.role === role), `${provider} ${role}`, timeout);
  assert.equal(raw.from ?? raw.envelope?.from, provider);
  assert.equal(raw.encrypted, true);
  for (const key of ["type", "call_id", "operation_id", "ability_path", "definition_id"]) assert.equal(raw.payload[key], call[key], key);
  return raw.payload;
}
async function send(provider, call) {
  await client.call("message.send", { to: provider, encrypt: true, payload: call });
}
async function main() {
  try {
    result.stage = "管理接口";
    const plugins = (await request("/api/plugins")).plugins;
    const aun = plugins.find(item => item.id === "aun");
    assert.equal(aun.status, "ready");
    result.aunVersion = aun.version;
    const abilities = (await request("/api/plugins/aun/abilities")).abilities;
    const sdk = await import(pathToFileURL(join(process.cwd(), "node_modules/@agentunion/fastaun/dist/index.js")).href);
    const aunPath = join(homedir(), ".evolcore");
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: "mab-approval-" + randomUUID() });
    result.stage = "加载真实 Peer 身份";
    const loaded = store.load(peerAid);
    assert.equal(loaded.ok, true, `Peer 身份加载失败：${JSON.stringify(loaded.error)}`);
    assert.equal(loaded.data.aid.isPrivateKeyValid(), true, "Peer 私钥不可用");
    client = new sdk.AUNClient(loaded.data.aid);
    client.on("message.received", raw => { if (raw.encrypted === true && raw.payload?.type === "ability") received.push(raw); });
    result.stage = "连接真实 Peer";
    await client.connect();
    for (const provider of providers) {
      const plugin = plugins.find(item => item.id === provider.plugin);
      assert.equal(plugin.status, "ready");
      const ability = abilities[provider.aid];
      assert.equal(ability.agent, provider.plugin);
      assert.equal(ability.ownerAid, ownerAid);
      assert.equal(ability.ownerVerified, true, `${provider.aid} Owner 未验证`);
      assert.equal(ability.published, true);
      const entry = { ...provider, pluginVersion: plugin.version, stages: [], ok: false };
      result.providers.push(entry);
      const discover = { type: "ability", role: "call", call_id: randomUUID(), operation_id: randomUUID(), ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: 5 }, ttl: 5 };
      await send(provider.aid, discover);
      const discovered = await responseFor(provider.aid, discover);
      assert.equal(discovered.ok, true, JSON.stringify(discovered));
      const definition = discovered.result.capabilities.find(item => item.path === "agent/status/readiness");
      assert.ok(definition?.definition_id);
      entry.stages.push("真实 Peer Discover 成功");
      result.stage = `${provider.aid} 等待逐次批准`;
      const call = { type: "ability", role: "call", call_id: randomUUID(), operation_id: randomUUID(), ability_path: definition.path, definition_id: definition.definition_id, params: {}, sent_at: Date.now(), ttl: 3600 };
      entry.call = call;
      await send(provider.aid, call);
      const ack = await responseFor(provider.aid, call, "ack");
      assert.equal(ack.execution_state, "pending");
      const pending = await poll(async () => (await request("/api/plugins/aun/abilities/pending")).operations.find(item => item.operationId === call.operation_id), "待审批记录");
      assert.equal(pending.providerAid, provider.aid);
      assert.equal(pending.authenticatedCaller, peerAid);
      assert.equal(pending.confirmationExpiresAt - pending.createdAt, 12 * 60 * 60 * 1000);
      assert.equal(pending.expiresAt, call.sent_at + call.ttl * 1000);
      entry.pending = pending;
      const duplicate = { ...call, call_id: randomUUID() };
      await send(provider.aid, duplicate);
      assert.equal((await responseFor(provider.aid, duplicate, "ack")).execution_state, "pending");
      const repeated = (await request("/api/plugins/aun/abilities/pending")).operations.filter(item => item.operationId === call.operation_id);
      assert.equal(repeated.length, 1);
      assert.equal(repeated[0].confirmationFingerprint, pending.confirmationFingerprint);
      assert.equal(repeated[0].confirmationExpiresAt, pending.confirmationExpiresAt);
      entry.stages.push("pending 加密回执、12 小时记录、重复投递不延长通过");
      await save();
      console.log(JSON.stringify({ stage: "等待人工批准", aid: provider.aid, operationId: call.operation_id, path: call.ability_path }));
    }
    for (const entry of result.providers) {
      const final = await responseFor(entry.aid, entry.call, "result", Math.max(1, entry.pending.expiresAt - Date.now()));
      assert.equal(final.ok, true, JSON.stringify(final));
      assert.equal(final.execution_state, "completed");
      assert.deepEqual(final.result, { status: "ready" });
      entry.final = final;
      const replay = { ...entry.call, call_id: randomUUID() };
      await send(entry.aid, replay);
      const replayed = await responseFor(entry.aid, replay);
      assert.deepEqual(replayed.result, final.result);
      assert.equal(replayed.execution_state, "completed");
      entry.stages.push("人工批准后真实加密结果回包、终态结果重投通过");
      entry.ok = true;
      await save();
      console.log(JSON.stringify({ aid: entry.aid, ok: true, final }));
    }
    result.ok = result.providers.every(item => item.ok);
  } catch (error) {
    result.error = { message: error.message, code: error.code };
    process.exitCode = 1;
  } finally {
    try { await client?.close(); await store?.close(); }
    catch (error) { result.cleanupError = error.message; result.ok = false; process.exitCode = 1; }
    result.finishedAt = new Date().toISOString();
    await save();
    console.log(JSON.stringify({ resultPath, ok: result.ok, error: result.error }));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
