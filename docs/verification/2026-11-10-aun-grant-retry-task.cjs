// 依据用户已明确选择的单项永久授权，保存未来授权并以新操作验证真实任务回包。
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const fs = require("node:fs/promises");

const base = process.env.ABILITY_CONTROL_URL || "http://127.0.0.1:26107";
const resultPath = process.env.ABILITY_RESULT_PATH || "/tmp/mab-grant-retry-task.json";
const approvedKey = process.env.ABILITY_APPROVED_OPERATION_KEY;
const peerAid = "devproj.agentid.cn";
const providerAid = "dsh-linux.agentid.cn";
const received = [];
const result = { startedAt: new Date().toISOString(), peerAid, providerAid, mocked: false, calls: [], ok: false };
let cookie, client, store;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(route, body) {
  const response = await fetch(base + route, { method: body ? "POST" : "GET", headers: { ...(cookie ? { cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(45000) });
  if (response.headers.get("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0];
  const value = await response.json();
  assert.equal(response.status, 200, `${route}: ${JSON.stringify(value)}`);
  return value;
}
async function responseFor(call, role, timeout = 45000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const raw = received.find(item => item.payload?.call_id === call.call_id && item.payload.role === role);
    if (raw) {
      assert.equal(raw.from ?? raw.envelope?.from, providerAid);
      assert.equal(raw.encrypted, true);
      for (const key of ["type", "call_id", "operation_id", "ability_path", "definition_id"]) assert.equal(raw.payload[key], call[key]);
      return raw.payload;
    }
    await pause(500);
  }
  throw new Error(`等待 ${role} 超时，未自动重发任务`);
}
async function send(call) { await client.call("message.send", { to: providerAid, encrypt: true, payload: call }); }

async function main() {
  try {
    assert.match(approvedKey || "", /^[0-9a-f]{64}$/, "必须明确指定用户已批准的操作键，不自动选择其他请求");
    result.aunVersion = (await request("/api/plugins")).plugins.find(item => item.id === "aun").version;
    const pending = (await request("/api/plugins/aun/abilities/pending")).operations.find(item => item.key === approvedKey);
    assert.ok(pending, "已批准的原申请不在待确认列表中");
    assert.equal(pending.providerAid, providerAid);
    assert.equal(pending.authenticatedCaller, peerAid);
    assert.equal(pending.path, "agent/task/run");
    assert.ok(pending.expiresAt < Date.now(), "本脚本仅补办过期调用的未来授权");
    const sdk = await import(pathToFileURL(join(process.cwd(), "node_modules/@agentunion/fastaun/dist/index.js")).href);
    const aunPath = join(homedir(), ".evolcore");
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: "mab-grant-retry-" + randomUUID() });
    const loaded = store.load(peerAid);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.data.aid.isPrivateKeyValid(), true);
    client = new sdk.AUNClient(loaded.data.aid);
    client.on("message.received", raw => { if (raw.encrypted === true && raw.payload?.type === "ability") received.push(raw); });
    await client.connect();
    const discover = { type: "ability", role: "call", call_id: randomUUID(), operation_id: randomUUID(), ability_path: "protocol/discover", params: { spec_version: "aid-ability/2", window_seconds: 5 }, ttl: 5 };
    await send(discover);
    const discovered = await responseFor(discover, "result");
    assert.equal(discovered.ok, true);
    const definition = discovered.result.capabilities.find(item => item.path === pending.path);
    assert.equal(definition.definition_id, pending.definitionId, "契约已改变，不能补办旧授权");
    const approved = await request("/api/plugins/aun/abilities/confirm", { key: pending.key, confirmationFingerprint: pending.confirmationFingerprint, approved: true, grantDurationMs: null });
    assert.equal(approved.state, "failed");
    assert.equal(approved.result.error.code, "message_expired");
    assert.equal(approved.grant.expiresAt, null);
    result.grant = approved.grant;
    result.oldCallNotExecuted = true;
    console.log(JSON.stringify({ stage: "已补办用户明确选择的永久授权，未执行过期原任务", grantId: approved.grant.id }));
    for (let i = 0; i < 2; i++) {
      const marker = "DSH_GRANT_RETRY_" + randomUUID();
      const call = { type: "ability", role: "call", call_id: randomUUID(), operation_id: randomUUID(), ability_path: definition.path, definition_id: definition.definition_id, params: { task: `这是AUN通信验收。请只原样回复 ${marker}，不要调用工具，不要添加其他文字。` }, sent_at: Date.now(), ttl: 3600 };
      const entry = { operationId: call.operation_id, callId: call.call_id, marker, ttl: call.ttl, startedAt: new Date().toISOString() };
      result.calls.push(entry);
      await send(call);
      entry.ack = await responseFor(call, "ack");
      assert.equal(entry.ack.execution_state, "executing");
      console.log(JSON.stringify({ stage: "持续授权自动通过，等待真实任务回包", operationId: call.operation_id }));
      entry.response = await responseFor(call, "result", 10 * 60 * 1000);
      assert.equal(entry.response.ok, true, JSON.stringify(entry.response));
      assert.equal(entry.response.execution_state, "completed");
      assert.equal(entry.response.result.text.trim(), marker);
      entry.finishedAt = new Date().toISOString();
      console.log(JSON.stringify({ stage: "实际任务回复正确", operationId: call.operation_id, marker }));
    }
    result.ok = true;
    result.grantRetained = true;
  } catch (error) { result.error = { message: error.message, code: error.code }; process.exitCode = 1; }
  finally {
    try { await client?.close(); await store?.close(); } catch (error) { result.cleanupError = error.message; result.ok = false; process.exitCode = 1; }
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(resultPath, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify({ resultPath, ok: result.ok, error: result.error }));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
