// 使用真实 Peer AID 验收 WorkBuddy readiness 的 AUN 发布、发现和调用闭环。
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { createServer } = require('node:http');
const { randomUUID, randomBytes } = require('node:crypto');

async function main() {
  if (process.env.ABILITY_ISOLATED_TEST !== 'true') throw new Error('这是隔离 Provider 测试脚本；真机正式 AID 验收请运行 workbuddy-ability-formal-real.cjs，并明确设置 ABILITY_ISOLATED_TEST=true 才能执行本脚本');
  const peerPath = process.env.ABILITY_PEER_PATH;
  const peerSeed = process.env.ABILITY_PEER_SEED;
  const healthUrl = process.env.ABILITY_WORKBUDDY_HEALTH_URL;
  assert.ok(peerPath && peerSeed && healthUrl, '必须设置 Peer AUN 路径、种子和 WorkBuddy 健康接口地址');

  const testHome = process.env.ABILITY_TEST_HOME ? resolve(process.env.ABILITY_TEST_HOME) : await mkdtemp(join(tmpdir(), 'mab-ability-peer-'));
  const resultPath = join(testHome, 'result.json');
  const core = join(process.cwd(), 'dist', 'src-ts');
  const { AunPlugin } = require(join(core, 'plugins', 'aun'));
  const { WorkbuddyPlugin } = require(join(core, 'plugins', 'workbuddy'));
  const { managementActor, managementSession, setManagementActor } = require(join(core, 'plugin-http-auth'));
  const sdkEntry = process.env.ABILITY_SDK_ENTRY || join(process.cwd(), 'node_modules', '@agentunion', 'fastaun', 'dist', 'index.js');
  const sdk = await import(pathToFileURL(sdkEntry).href);
  const ownerAid = process.env.ABILITY_OWNER_AID || 'devproj.agentid.cn';
  const peerAids = (process.env.ABILITY_PEER_AIDS || ownerAid).split(',').map(aid => aid.trim()).filter(Boolean);
  assert.ok(peerAids.includes(ownerAid), 'Owner AID 必须包含在真实 Peer 验收列表中');
  assert.ok(peerAids.every(aid => /^[a-z0-9][a-z0-9_-]{2,63}\.agentid\.cn$/.test(aid)), 'Peer AID 格式无效');
  const providerAid = process.env.ABILITY_PROVIDER_AID || `mabability-${randomUUID().slice(0, 8)}.agentid.cn`;
  assert.match(providerAid, /^[a-z0-9][a-z0-9_-]{2,63}\.agentid\.cn$/);
  const requiredPeerAids = (process.env.ABILITY_REQUIRED_PEERS || 'lihui7.agentid.cn,devproj.agentid.cn').split(',').map(aid => aid.trim()).filter(Boolean);
  const result = { timestamp: new Date().toISOString(), providerAid, ownerAid, peerAids, requiredPeerAids, stages: [], aunTestAidRegistered: false, productionConfigTouched: false, desktopProcessTouched: false, cleanupErrors: [] };
  const save = async () => { await mkdir(testHome, { recursive: true }); await writeFile(resultPath, JSON.stringify(result, null, 2)); };
  const stage = async (name, data = {}) => { result.stages.push({ name, at: new Date().toISOString(), ...data }); await save(); console.log(JSON.stringify({ stage: name, ...data })); };
  const dataDir = join(testHome, 'state', 'aun');
  const identityPath = join(testHome, 'identity');
  const session = { id: randomBytes(32).toString('hex'), expiresAt: Date.now() + 600_000 };
  const cookie = `ability-peer-test=${randomBytes(32).toString('hex')}`;
  const routes = new Map();
  const received = new Map(peerAids.map(aid => [aid, []]));
  const clients = [];
  const stores = [];
  let server;
  let base;
  let calls = 0;
  const ownerChallenges = new Set();
  let published = false;
  let plugin;

  const poll = async (find, label, timeout = 45_000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const value = await find(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 250)); }
    throw new Error(`等待超时：${label}`);
  };
  const request = async (path, body) => {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(45_000) });
    const value = await response.json();
    assert.equal(response.status, 200, `${path}: ${JSON.stringify(value)}`);
    return value;
  };
  const availability = async () => {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    const health = await response.json();
    return { status: health.status ?? 'failed' };
  };
  const workbuddy = new WorkbuddyPlugin();
  workbuddy.health = availability;
  const readiness = workbuddy.abilities.find(ability => ability.definition.path === 'agent/status/readiness');
  assert.ok(readiness, '实际 WorkBuddy 插件必须声明 readiness Ability');
  const logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, (message, fields = {}) => console.log(JSON.stringify({ level, message, ...fields }))]));
  const activate = async config => plugin.activate({
    dataDir, config, logger, managementActor, managementSession,
    pluginStatus: id => id === 'workbuddy' ? 'ready' : undefined,
    pluginVersion: () => 'peer-readiness-test',
    callPlugin: async () => { throw new Error('能力验收不得调用桌面任务'); },
    listPluginAbilities: async () => (await availability()).status === 'ready' ? workbuddy.abilities.map(ability => structuredClone(ability.definition)) : [],
    callPluginAbility: async (id, path, params, context) => {
      assert.equal(id, 'workbuddy'); assert.equal(path, readiness.definition.path); assert.equal(context.providerAid, providerAid);
      if (Date.now() >= context.expiresAt) throw Object.assign(new Error('能力调用已过期'), { code: 'message_expired' });
      await context.beforeStart?.();
      calls++;
      return readiness.handler(params, { providerAid, path, signal: AbortSignal.timeout(10_000) });
    },
    http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
  });

  try {
    assert.deepEqual(await availability(), { status: 'ready' }, '真实 WorkBuddy 必须已就绪');
    plugin = new AunPlugin({ sdk, ingress: { publish: async () => { throw new Error('Ability 不得进入聊天路由'); } } });
    await activate({ aun_path: identityPath, owner_aid: ownerAid, allow_from: '' });
    const existingAids = await plugin.identity.list();
    result.aunTestAidRegistered = [...existingAids.evolcore, ...existingAids.muAgentBridge, ...(existingAids.localMuAgentBridge || [])].includes(providerAid);
    const created = await plugin.identity.create(providerAid, ownerAid);
    result.aunTestAidRegistered = true;
    assert.equal(created.connection, 'ready', JSON.stringify(created));
    await plugin.identity.bind('workbuddy', providerAid);

    const managementServer = createServer(async (req, res) => {
      if (req.headers.cookie === cookie) setManagementActor(req, 'local', session);
      const handler = routes.get(`${req.method} ${new URL(req.url, 'http://localhost').pathname}`);
      if (!handler) { res.statusCode = 404; return res.end('{}'); }
      try { await handler(req, res); } catch (error) { res.statusCode = 500; res.end(JSON.stringify({ error: error.message })); }
    });
    server = managementServer;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;

    for (const [index, aid] of peerAids.entries()) {
      const store = new sdk.AIDStore({ aunPath: peerPath, encryptionSeed: peerSeed, verifySsl: true, rootCaPath: join(peerPath, 'CA', 'root', 'root.crt'), slotId: `mab-ability-peer-${randomUUID()}` });
      stores.push(store);
      const loaded = store.load(aid);
      assert.equal(loaded.ok, true, `${aid} 本地 Peer 身份不可加载：${loaded.error?.code ?? 'unknown'}`);
      assert.equal(loaded.data.aid.isPrivateKeyValid(), true, `${aid} 只有公开身份资料，不能用于真实 Peer 验收`);
      const client = new sdk.AUNClient(loaded.data.aid);
      clients.push(client);
      client.on('message.received', async raw => {
        received.get(aid).push(raw);
        if (aid === ownerAid && (raw.from ?? raw.envelope?.from) !== providerAid) return;
        const text = raw?.payload?.text;
        const match = typeof text === 'string' ? text.match(/\/ability-owner ([a-f0-9]{64})/) : undefined;
        if (aid === ownerAid && match && !ownerChallenges.has(match[1])) {
          assert.equal(raw.encrypted, true);
          assert.equal(raw.from ?? raw.envelope?.from, providerAid);
          ownerChallenges.add(match[1]);
          await stage('真实 Owner 收到加密挑战', { aid });
          const sent = await client.call('message.send', { to: providerAid, encrypt: true, payload: { type: 'text', text: `/ability-owner ${match[1]}` } });
          await stage('真实 Owner 已回送证明', { aid, status: sent.status });
        }
      });
      await client.connect();
      await stage('真实 Peer 已连接', { aid, index });
    }

    await request('/api/plugins/aun/abilities/owner-challenge', { aid: providerAid, ownerAid });
    await poll(async () => (await request('/api/plugins/aun/abilities')).abilities[providerAid]?.ownerVerified, `${ownerAid} 真实加密 Owner 证明`);
    await stage('真实 Owner 证明成功');

    await request('/api/plugins/aun/abilities/publish', { aid: providerAid, paths: [readiness.definition.path] });
    published = true;
    const indexResponse = await fetch(`https://${providerAid}/.well-known/ability/index.json`, { signal: AbortSignal.timeout(20_000) });
    assert.equal(indexResponse.status, 200);
    const index = await indexResponse.json();
    assert.equal(index.schema, 'aun.ability.index.v1');
    assert.equal(index.publisher, providerAid);
    const definition = index.capabilities.find(item => item.path === readiness.definition.path);
    assert.ok(definition);
    assert.equal(definition.auth_required, true);
    assert.equal(definition.require_confirm, true);
    assert.equal(definition.detail_ref, `${providerAid}:/ability/definitions/${definition.definition_id}/${definition.path}.json`);
    const detailResponse = await fetch(`https://${providerAid}${definition.detail_ref.slice(providerAid.length + 1)}`, { signal: AbortSignal.timeout(20_000) });
    assert.equal(detailResponse.status, 200);
    assert.equal((await detailResponse.json()).definition_id, definition.definition_id);
    await stage('FS L1 和 L3 匿名读取成功', { definitionId: definition.definition_id, catalogRevision: index.catalog_revision });

    for (const [index, aid] of peerAids.entries()) {
      const client = clients[index];
      const send = payload => client.call('message.send', { to: providerAid, encrypt: true, payload });
      const discover = { type: 'ability', role: 'call', call_id: randomUUID(), operation_id: randomUUID(), ability_path: 'protocol/discover', params: { spec_version: 'aid-ability/2', window_seconds: 5 }, ttl: 5 };
      await send(discover);
      const discovered = await poll(() => received.get(aid).find(raw => raw.payload?.call_id === discover.call_id)?.payload, `${aid} Discover 回投`);
      assert.equal(discovered.type, 'ability'); assert.equal(discovered.role, 'result'); assert.equal(discovered.call_id, discover.call_id); assert.equal(discovered.operation_id, discover.operation_id);
      assert.equal(discovered.ability_path, 'protocol/discover'); assert.equal(discovered.ok, true, JSON.stringify(discovered));
      assert.ok(discovered.result.capabilities.find(item => item.definition_id === definition.definition_id));
      await stage('真实 Peer Discover 成功', { callerAid: aid, callId: discover.call_id, operationId: discover.operation_id, definitionId: definition.definition_id });

      const invocation = { type: 'ability', role: 'call', call_id: randomUUID(), operation_id: randomUUID(), ability_path: readiness.definition.path, definition_id: definition.definition_id, params: {}, sent_at: Date.now(), ttl: 120 };
      await send(invocation);
      const pending = await poll(async () => (await request('/api/plugins/aun/abilities/pending')).operations.find(item => item.operationId === invocation.operation_id), `${aid} 待逐次确认`);
      assert.equal(calls, index, '未经逐次确认不得执行 handler');
      await request('/api/plugins/aun/abilities/confirm', { key: pending.key, confirmationFingerprint: pending.confirmationFingerprint, approved: true });
      const message = await poll(() => received.get(aid).find(raw => raw.payload?.call_id === invocation.call_id && raw.payload?.role === 'result'), `${aid} readiness 回投`);
      assert.equal(message.encrypted, true);
      assert.equal(message.from ?? message.envelope?.from, providerAid);
      const response = message.payload;
      assert.equal(response.type, 'ability'); assert.equal(response.role, 'result'); assert.equal(response.call_id, invocation.call_id); assert.equal(response.ability_path, invocation.ability_path); assert.equal(response.execution_state, 'completed'); assert.equal(response.ok, true, JSON.stringify(response));
      assert.equal(response.operation_id, invocation.operation_id);
      assert.equal(response.definition_id, definition.definition_id);
      assert.deepEqual(response.result, { status: 'ready' });
      assert.equal(calls, index + 1);
      await stage('真实 Peer 确认调用并收到 WorkBuddy ready', { callerAid: aid, callId: response.call_id, operationId: response.operation_id, definitionId: response.definition_id, encrypted: message.encrypted, calls, result: response.result });
    }

    await request('/api/plugins/aun/abilities/publish', { aid: providerAid, paths: [] });
    published = false;
    const revokedResponse = await fetch(`https://${providerAid}/.well-known/ability/index.json`, { signal: AbortSignal.timeout(20_000) });
    assert.equal(revokedResponse.status, 200);
    const revokedIndex = await revokedResponse.json();
    assert.equal(revokedIndex.capabilities.some(item => item.path === readiness.definition.path), false);
    await stage('测试能力已从 FS 索引撤销');
    result.completedPeerAids = peerAids.slice();
    result.phaseAccepted = requiredPeerAids.every(aid => result.completedPeerAids.includes(aid));
    result.ok = true;
  } catch (error) {
    result.ok = false;
    result.error = { message: error.message, code: error.code, cause: error.cause?.message };
    console.error(JSON.stringify({ failed: result.error }));
    process.exitCode = 1;
  } finally {
    if (published && base) {
      try { await request('/api/plugins/aun/abilities/publish', { aid: providerAid, paths: [] }); }
      catch (error) { result.cleanupErrors.push(`撤销公开能力失败：${error.message}`); result.ok = false; process.exitCode = 1; }
    }
    const close = async (name, action) => { try { await action(); } catch (error) { result.cleanupErrors.push(`${name}：${error.message}`); } };
    for (const client of clients) await close('关闭 Peer 连接失败', () => client.close());
    for (const store of stores) await close('关闭身份库失败', () => store.close());
    await close('停止测试 AUN 插件失败', () => plugin?.deactivate('stop'));
    if (server) await new Promise(resolve => server.close(resolve));
    if (result.cleanupErrors.length) { result.ok = false; process.exitCode = 1; }
    await save();
    console.log(JSON.stringify({ resultPath, ok: result.ok, providerAid, peerAids }));
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
