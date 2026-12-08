// 独立 Windows 真机验收宿主：不加载桌面客户端，仅查询原 daemon 的只读状态。
const assert = require('node:assert/strict');
const { mkdir, writeFile, readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { createServer } = require('node:http');
const { randomUUID, randomBytes } = require('node:crypto');

async function main() {
  const root = __dirname;
  const testHome = process.env.ABILITY_TEST_HOME || join(root, 'state-test');
  const core = join(root, 'dist', 'src-ts');
  const { AunPlugin } = require(join(core, 'plugins', 'aun'));
  const { createReadinessAbility } = require(join(core, 'plugins', 'workbuddy', 'ability'));
  const { managementActor, managementSession, setManagementActor } = require(join(core, 'plugin-http-auth'));
  const sdk = await import(pathToFileURL(process.env.ABILITY_SDK_ENTRY).href);
  let previous;
  try { previous = JSON.parse(await readFile(join(testHome, 'result.json'), 'utf8')); } catch {}
  const suffix = Date.now().toString(36);
  const providerAid = previous?.providerAid || `ability246-${suffix}.agentid.cn`;
  const peerAid = previous?.peerAid || `abilitypeer246-${suffix}.agentid.cn`;
  const result = { timestamp: new Date().toISOString(), providerAid, peerAid, stages: [], productionTouched: false, desktopProbe: false };
  const save = async () => writeFile(join(testHome, 'result.json'), JSON.stringify(result, null, 2));
  const stage = async (name, data = {}) => { result.stages.push({ name, at: new Date().toISOString(), ...data }); await save(); console.log(JSON.stringify({ stage: name, ...data })); };
  const dataDir = join(testHome, 'state', 'aun');
  await mkdir(dataDir, { recursive: true });
  const routes = new Map();
  const session = { id: randomBytes(32).toString('hex'), expiresAt: Date.now() + 600000 };
  const cookie = `ability-test=${randomBytes(32).toString('hex')}`;
  let calls = 0;
  const availability = async () => {
    const response = await fetch('http://127.0.0.1:26107/api/plugins/workbuddy/health', { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    const health = await response.json();
    return { status: health.status ?? 'failed' };
  };
  const readiness = createReadinessAbility(availability);
  const invokeReadiness = async (id, path, params, context) => {
    assert.equal(id, 'workbuddy'); assert.equal(path, readiness.definition.path); assert.equal(context.providerAid, providerAid);
    if (Date.now() >= context.expiresAt) throw Object.assign(new Error('能力调用已过期'), { code: 'message_expired' });
    await context.beforeStart?.();
    if (Date.now() >= context.expiresAt) throw Object.assign(new Error('能力调用已过期'), { code: 'message_expired' });
    calls++;
    return readiness.handler(params, { providerAid, path, signal: AbortSignal.timeout(10000) });
  };
  const logger = { info(message) { console.log(JSON.stringify({ log: message })); }, warn(message) { console.log(JSON.stringify({ warning: message })); }, error(message) { console.log(JSON.stringify({ error: message })); } };
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => { throw new Error('Ability 不得进入聊天路由'); } } });
  let peer;
  let peerStore;
  let server;
  let base;
  const received = [];
  const poll = async (find, label, timeout = 45000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const value = await find(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 250)); }
    throw new Error(`等待超时：${label}`);
  };
  const request = async (path, body) => {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(45000) });
    const value = await response.json();
    assert.equal(response.status, 200, `${path}: ${JSON.stringify(value)}`);
    return value;
  };
  try {
    await stage('开始', { workbuddy: (await availability()).status });
    await plugin.activate({
      dataDir, config: { aun_path: join(testHome, 'identity'), owner_aid: 'lihui7.agentid.cn', allow_from: '' }, logger,
      managementActor, managementSession, pluginStatus: id => id === 'workbuddy' ? 'ready' : undefined,
      pluginVersion: () => 'read-only-production-health', callPlugin: async () => { throw new Error('不得调用桌面任务'); },
      listPluginAbilities: async () => (await availability()).status === 'ready' ? [structuredClone(readiness.definition)] : [],
      callPluginAbility: invokeReadiness,
      http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
    });
    for (const aid of [providerAid, peerAid]) {
      const created = await plugin.identity.create(aid, 'lihui7.agentid.cn');
      assert.equal(created.connection, 'ready', JSON.stringify(created));
      await stage('隔离身份已创建', { aid });
    }
    // 关闭同一测试插件内的新 Peer 连接，再由专用 Caller 连接；不接触旧身份。
    await plugin.deactivate('stop');
    const persisted = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8'));
    persisted.bindings = { [providerAid]: 'workbuddy' };
    persisted.identities = [providerAid];
    persisted.ability_selections = {};
    persisted.ability_ledgers = {};
    persisted.ability_owners = {};
    await plugin.activate({
      dataDir, config: persisted, logger, managementActor, managementSession,
      pluginStatus: id => id === 'workbuddy' ? 'ready' : undefined, pluginVersion: () => 'read-only-production-health',
      callPlugin: async () => { throw new Error('不得调用桌面任务'); },
      listPluginAbilities: async () => (await availability()).status === 'ready' ? [structuredClone(readiness.definition)] : [],
      callPluginAbility: invokeReadiness,
      http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
    });
    peerStore = new sdk.AIDStore({ aunPath: join(testHome, 'identity'), encryptionSeed: 'evol', verifySsl: true, rootCaPath: join(dataDir, 'CA', 'root', 'root.crt') });
    const loaded = peerStore.load(peerAid); assert.equal(loaded.ok, true);
    peer = new sdk.AUNClient(loaded.data.aid);
    peer.on('message.received', async raw => {
      received.push(raw);
      const text = raw?.payload?.text;
      if (typeof text === 'string') {
        const match = text.match(/\/ability-owner ([a-f0-9]{64})/);
        if (match) {
          assert.equal(raw.encrypted, true);
          assert.equal(raw.from ?? raw.envelope?.from, providerAid);
          await peer.call('message.send', { to: providerAid, encrypt: true, payload: { type: 'text', text: `/ability-owner ${match[1]}` } });
        }
      }
    });
    await peer.connect();
    server = createServer(async (req, res) => {
      if (req.headers.cookie === cookie) setManagementActor(req, 'local', session);
      const handler = routes.get(`${req.method} ${new URL(req.url, 'http://localhost').pathname}`);
      if (!handler) { res.statusCode = 404; return res.end('{}'); }
      try { await handler(req, res); } catch { res.statusCode = 500; res.end('{"error":"验收宿主处理失败"}'); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    await request('/api/plugins/aun/abilities/owner-challenge', { aid: providerAid, ownerAid: peerAid });
    await poll(async () => (await request('/api/plugins/aun/abilities')).abilities[providerAid]?.ownerVerified, '真实加密 Owner 证明');
    await stage('Owner真实加密证明成功');
    await request('/api/plugins/aun/abilities/publish', { aid: providerAid, paths: [readiness.definition.path] });
    const indexResponse = await fetch(`https://${providerAid}/.well-known/ability/index.json`, { signal: AbortSignal.timeout(20000) });
    assert.equal(indexResponse.status, 200);
    const index = await indexResponse.json();
    assert.equal(index.publisher, providerAid);
    const definition = index.capabilities.find(item => item.path === readiness.definition.path); assert.ok(definition);
    const detailPath = definition.detail_ref.slice(providerAid.length + 1);
    const detailResponse = await fetch(`https://${providerAid}${detailPath}`, { signal: AbortSignal.timeout(20000) });
    assert.equal(detailResponse.status, 200);
    assert.equal((await detailResponse.json()).definition_id, definition.definition_id);
    await stage('匿名L1L3读取成功', { definitionId: definition.definition_id, catalogRevision: index.catalog_revision });
    const send = async payload => peer.call('message.send', { to: providerAid, encrypt: true, payload });
    const discover = { type: 'ability', role: 'call', call_id: randomUUID(), operation_id: randomUUID(), ability_path: 'protocol/discover', params: { spec_version: 'aid-ability/2', window_seconds: 5 }, ttl: 5 };
    await send(discover);
    const discovered = await poll(() => received.find(raw => raw.payload?.call_id === discover.call_id)?.payload, 'Discover回投');
    assert.equal(discovered.ok, true, JSON.stringify(discovered));
    assert.ok(discovered.result.capabilities.find(item => item.definition_id === definition.definition_id));
    await stage('Discover真实回投成功');
    const invocation = { type: 'ability', role: 'call', call_id: randomUUID(), operation_id: randomUUID(), ability_path: readiness.definition.path, definition_id: definition.definition_id, params: {}, sent_at: Date.now(), ttl: 120 };
    await send(invocation);
    const pending = await poll(async () => (await request('/api/plugins/aun/abilities/pending')).operations.find(item => item.operationId === invocation.operation_id), '待逐次确认');
    assert.equal(calls, 0);
    await request('/api/plugins/aun/abilities/confirm', { key: pending.key, confirmationFingerprint: pending.confirmationFingerprint, approved: true });
    const response = await poll(() => received.find(raw => raw.payload?.call_id === invocation.call_id && raw.payload?.role === 'result')?.payload, 'readiness真实回投');
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(response.operation_id, invocation.operation_id); assert.equal(response.definition_id, definition.definition_id);
    assert.deepEqual(response.result, { status: 'ready' }); assert.equal(calls, 1);
    await stage('逐次确认与readiness真实回投成功', { calls, result: response.result });
    const replayCall = randomUUID(); await send({ ...invocation, call_id: replayCall });
    const replay = await poll(() => received.find(raw => raw.payload?.call_id === replayCall && raw.payload?.role === 'result')?.payload, '幂等回投');
    assert.equal(replay.ok, true); assert.equal(calls, 1);
    await stage('真实重复投递幂等成功', { calls });
    await request('/api/plugins/aun/abilities/publish', { aid: providerAid, paths: [] });
    await stage('测试能力已撤销');
    result.ok = true;
  } catch (error) {
    result.ok = false; result.error = { message: error.message, code: error.code, cause: error.cause?.message }; console.error(JSON.stringify({ failed: result.error })); process.exitCode = 1;
  } finally {
    await peer?.close().catch(() => {});
    await peerStore?.close();
    await plugin.deactivate('stop').catch(() => {});
    if (server) await new Promise(resolve => server.close(resolve));
    result.productionHealthAfter = await fetch('http://127.0.0.1:26107/api/health', { signal: AbortSignal.timeout(10000) }).then(response => response.json()).catch(error => ({ error: error.message }));
    await save();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
