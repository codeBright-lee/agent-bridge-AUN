// 只验证已部署 daemon 的正式 AID，不注册身份、不替代 PluginManager 或桌面 handler。
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdir, writeFile } = require('node:fs/promises');
const { homedir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const base = process.env.ABILITY_CONTROL_URL || 'http://127.0.0.1:26108';
  const providerAid = '209530905.agentid.cn';
  const peerAid = 'devproj.agentid.cn';
  const ownerAid = 'lihui7.agentid.cn';
  const path = 'agent/status/readiness';
  const resultPath = resolve(process.env.ABILITY_RESULT_PATH || 'docs/verification/2026-11-03-workbuddy-ability-formal-real.json');
  const result = { startedAt: new Date().toISOString(), providerAid, peerAid, ownerAid, stages: [], ok: false, registeredAid: false, mockedHost: false, userPeerVerification: 'lihui7 回复新挑战后 daemon verified=true；加密成功回执发送未报错' };
  let cookie;
  let client;
  let store;
  const received = [];
  const ownerReplies = [];
  const save = async () => { await mkdir(dirname(resultPath), { recursive: true }); await writeFile(resultPath, JSON.stringify(result, null, 2) + '\n'); };
  const stage = async (name, fields = {}) => {
    const item = { name, at: new Date().toISOString(), ...fields };
    result.stages.push(item); await save(); console.log(JSON.stringify(item));
  };
  const request = async (route, body) => {
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(cookie ? { cookie } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(45_000),
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const value = await response.json();
    assert.equal(response.status, 200, `${route} HTTP ${response.status}: ${JSON.stringify(value)}`);
    return value;
  };
  const poll = async (find, label, timeout = 45_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { const value = await find(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 500)); }
    throw new Error(`等待超时：${label}`);
  };
  const responseFor = async (call, role) => {
    const message = await poll(() => received.find(raw => raw.payload?.call_id === call.call_id && raw.payload?.role === role), `${call.ability_path} 的 ${role} 加密回包`);
    assert.equal(message.from ?? message.envelope?.from, providerAid);
    assert.equal(message.encrypted, true);
    for (const key of ['type', 'call_id', 'operation_id', 'ability_path']) assert.equal(message.payload[key], call[key], key);
    return message.payload;
  };
  try {
    const plugins = (await request('/api/plugins')).plugins;
    for (const id of ['workbuddy', 'aun']) {
      const plugin = plugins.find(item => item.id === id);
      assert.equal(plugin?.status, 'ready', `${id} 必须在正式 daemon 已就绪`);
      await stage('实际运行插件', { id, version: plugin.version, packagePath: plugin.path });
    }
    const config = await request('/api/plugins/aun/config');
    assert.equal(config.bindings?.[providerAid], 'workbuddy', '正式 Provider 必须绑定 WorkBuddy');
    assert.equal(config.owner_aid, ownerAid, '不得更改正式 Owner 来通过测试');
    const provider = (await request('/api/plugins/aun/abilities')).abilities?.[providerAid];
    assert.ok(provider, '正式 Provider 必须通过实际 PluginManager 列出能力');
    assert.ok(!provider.ownerAid || provider.ownerAid === ownerAid, '正式能力 Owner 不一致，停止测试');
    assert.ok(provider.definitions.some(item => item.path === path), '实际 WorkBuddy 未加载 readiness');
    assert.equal((await request('/api/plugins/workbuddy/health')).status, 'ready');
    await stage('正式绑定和能力注册已确认', { providerAid, path });
    if (process.argv.includes('--preflight')) { result.preflightOnly = true; return; }

    const sdkEntry = process.env.ABILITY_SDK_ENTRY || join(process.cwd(), 'node_modules/@agentunion/fastaun/dist/index.js');
    const sdk = await import(pathToFileURL(sdkEntry).href);
    const aunPath = process.env.ABILITY_PEER_PATH || join(homedir(), '.evolcore');
    store = new sdk.AIDStore({ aunPath, encryptionSeed: process.env.ABILITY_PEER_SEED || 'evol', verifySsl: true, rootCaPath: join(aunPath, 'CA/root/root.crt'), slotId: 'mab-formal-ability-devproj-20261103' });
    const loaded = store.load(peerAid);
    assert.equal(loaded.ok, true, '真实 devproj 身份不可加载');
    assert.equal(loaded.data.aid.isPrivateKeyValid(), true, 'devproj 必须有有效私钥，不接受公开资料替代');
    client = new sdk.AUNClient(loaded.data.aid);
    client.on('message.received', raw => {
      if ((raw.from ?? raw.envelope?.from) === providerAid && raw.encrypted === true && raw.payload?.type === 'ability') received.push(raw);
      if ((raw.from ?? raw.envelope?.from) === providerAid && raw.encrypted === true && /^Owner 控制权验证/.test(raw.payload?.text || '')) ownerReplies.push(raw);
    });
    await client.connect();
    await stage('真实 Peer 已连接', { peerAid });
    const receiptThread = `owner-receipt-${randomUUID()}`;
    await client.call('message.send', { to: providerAid, encrypt: true, payload: { type: 'text', text: '/ability-owner', thread_id: receiptThread } });
    const receipt = await poll(() => ownerReplies.find(raw => raw.payload?.thread_id === receiptThread), 'Owner 指令格式失败的加密回执');
    assert.match(receipt.payload.text, /Owner 控制权验证失败.*指令格式/);
    await stage('真实 Peer 收到 Owner 指令格式失败回执', { encrypted: receipt.encrypted, payload: receipt.payload });
    if (!provider.ownerVerified) {
      const challenge = await request('/api/plugins/aun/abilities/owner-challenge', { aid: providerAid, ownerAid });
      await stage('等待真实 Owner 证明', { ownerAid, expiresAt: challenge.expiresAt, instruction: '请用户在 lihui7 客户端回复正式 WorkBuddy 发来的 /ability-owner 指令' });
      await poll(async () => (await request('/api/plugins/aun/abilities')).abilities[providerAid]?.ownerVerified, 'lihui7 的真实加密 Owner 证明', 9 * 60_000);
    }
    await stage('真实 Owner 证明已通过');
    const paths = [...new Set([...(provider.selected || []), path])];
    await request('/api/plugins/aun/abilities/publish', { aid: providerAid, paths });
    const indexResponse = await fetch(`https://${providerAid}/.well-known/ability/index.json`, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(20_000) });
    assert.equal(indexResponse.status, 200);
    const index = await indexResponse.json();
    assert.equal(index.schema, 'aun.ability.index.v1'); assert.equal(index.publisher, providerAid);
    const definition = index.capabilities.find(item => item.path === path);
    assert.ok(definition);
    for (const key of ['auth_required', 'require_confirm']) assert.equal(definition[key], true);
    assert.equal(definition.detail_ref, `${providerAid}:/ability/definitions/${definition.definition_id}/${path}.json`);
    const detailResponse = await fetch(`https://${providerAid}${definition.detail_ref.slice(providerAid.length + 1)}`, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(20_000) });
    assert.equal(detailResponse.status, 200);
    const detail = await detailResponse.json();
    assert.equal(detail.definition_id, definition.definition_id);
    assert.equal(detail.path, path);
    for (const key of ['name', 'summary', 'params_schema', 'result_schema', 'effects', 'auth_required', 'require_confirm', 'idempotency', 'allowed_modes']) assert.deepEqual(detail[key], definition[key], `L1/L3 ${key}`);
    await stage('正式 FS L1 和 L3 匿名读取成功', { definitionId: definition.definition_id, catalogRevision: index.catalog_revision, indexUrl: `https://${providerAid}/.well-known/ability/index.json` });

    const discover = { type: 'ability', role: 'call', call_id: randomUUID(), operation_id: randomUUID(), ability_path: 'protocol/discover', params: { spec_version: 'aid-ability/2', window_seconds: 5 }, ttl: 5 };
    await client.call('message.send', { to: providerAid, encrypt: true, payload: discover });
    const discovered = await responseFor(discover, 'result');
    assert.equal(discovered.ok, true, JSON.stringify(discovered)); assert.equal(discovered.execution_state, 'completed');
    assert.ok(discovered.result.capabilities.some(item => item.path === path && item.definition_id === definition.definition_id));
    await stage('真实 Peer 在线 Discover 成功', { payload: discovered });

    const call = { type: 'ability', role: 'call', call_id: randomUUID(), operation_id: randomUUID(), ability_path: path, definition_id: definition.definition_id, params: {}, sent_at: Date.now(), ttl: 120 };
    await client.call('message.send', { to: providerAid, encrypt: true, payload: call });
    const pending = await poll(async () => (await request('/api/plugins/aun/abilities/pending')).operations.find(item => item.operationId === call.operation_id), '正式 daemon 的待确认操作');
    assert.equal(pending.providerAid, providerAid); assert.equal(pending.authenticatedCaller, peerAid);
    assert.equal(pending.path, path); assert.equal(pending.definitionId, definition.definition_id);
    assert.equal(pending.state, 'pending_confirmation');
    assert.equal(pending.executionTarget.pluginId, 'workbuddy'); assert.equal(pending.executionTarget.ownerAid, ownerAid);
    await request('/api/plugins/aun/abilities/confirm', { key: pending.key, confirmationFingerprint: pending.confirmationFingerprint, approved: true });
    const final = await responseFor(call, 'result');
    assert.equal(final.definition_id, definition.definition_id); assert.equal(final.ok, true, JSON.stringify(final));
    assert.equal(final.execution_state, 'completed'); assert.deepEqual(final.result, { status: 'ready' });
    await stage('真实 Peer 经确认调用正式 WorkBuddy 并收到 ready', { encrypted: true, payload: final });
    result.ok = true;
  } catch (error) {
    result.error = { message: error.message, code: error.code };
    console.error(JSON.stringify({ failed: result.error })); process.exitCode = 1;
  } finally {
    try { await client?.close(); await store?.close(); }
    catch (error) { result.cleanupError = error.message; result.ok = false; process.exitCode = 1; }
    result.finishedAt = new Date().toISOString(); await save();
    console.log(JSON.stringify({ resultPath, ok: result.ok, preflightOnly: result.preflightOnly || false }));
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
