// .246 普通桌面权限隔离验收：node 本脚本 <候选安装目录> <源码提交>；不修改在线插件、全局配置或已有会话。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const [directory, sourceCommit] = process.argv.slice(2);
assert.ok(directory, '需要候选安装目录');
assert.match(sourceCommit || '', /^[a-f0-9]{40}$/, '需要完整源码提交');
const root = resolve(directory), modules = join(root, 'node_modules');
const codexPath = join(modules, 'agent-bridge-codex-tunnel');
const aunPath = join(modules, 'agent-bridge-auncore');
const { CodexTunnelPlugin } = require(join(codexPath, 'dist/src-ts/plugins/codex-tunnel/index.js'));
const { AunPlugin } = require(join(aunPath, 'dist/src-ts/plugins/aun/index.js'));
const { loadAunSdkPackage } = require(join(aunPath, 'dist/src-ts/plugins/aun/sdk-loader.js'));
const { closeCodexTerminals } = require(join(codexPath, 'dist/src-ts/plugins/codex-tunnel/terminal-process.js'));
const runId = randomUUID();
const self = `model-agent-${runId.slice(0, 12)}.agentid.cn`, owner = `model-owner-${runId.slice(0, 12)}.agentid.cn`;
const dataDir = join(homedir(), `.ab-model-${runId.slice(0, 8)}`);
const reportPath = join(root, 'codex-model-result.json');
const report = { sourceCommit, host: '246', mocked: false, ok: false, stage: '初始化', checks: [], cleanup: [] };
const logger = { info() {}, warn(message) { report.lastWarning = message; }, error(message) { report.lastError = message; } };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const liveConfigFile = join(homedir(), '.agent-bridge/state/codex-tunnel/config.json');
const socketPath = join(homedir(), '.codex/app-server-control/app-server-control.sock');
const controls = new Set(), pending = new Map();
let codex, aun, bootstrap, ownerClient, ownerStore, server, threadId, beforeConfig, beforeBindings, liveBindings, token;
const save = () => fs.writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
async function stage(value) { report.stage = value; await save(); }
async function native(path, params, options = {}) {
  await options.beforeStart?.();
  const ability = codex.abilities.find(item => item.definition.path === path);
  assert.ok(ability, `缺少原生能力 ${path}`);
  return ability.handler(params, { providerAid: self, callerAid: owner, path, signal: options.signal ?? AbortSignal.timeout(120000) });
}
async function request(payload) {
  const id = randomUUID(); controls.add(id);
  let timer;
  const response = new Promise((accept, reject) => {
    timer = setTimeout(() => { pending.delete(id); reject(new Error('等待真实 AUN 菜单响应超时')); }, 45000);
    pending.set(id, accept);
  });
  try {
    const sent = await ownerClient.call('message.send', { to: self, payload: { ...payload, id, ...(token ? { menu_token: token } : {}) }, encrypt: true, message_class: 'control', ttl: 60 });
    assert.ok(['accepted', 'sent', 'delivered', 'duplicate'].includes(sent.status), 'AUN 未确认发送');
    const raw = await response;
    assert.equal(raw.encrypted, true);
    assert.ok(!raw.payload.error, `菜单错误：${JSON.stringify(raw.payload.error)}`);
    return raw.payload.data;
  } finally { clearTimeout(timer); pending.delete(id); }
}
(async () => {
  await fs.mkdir(dataDir, { recursive: true });
  beforeConfig = await fs.readFile(liveConfigFile);
  liveBindings = await fs.readFile(join(homedir(), '.agent-bridge/state/aun/config.json'));
  const config = JSON.parse(liveBindings);
  assert.ok(!config.bindings?.[self], '验收身份已绑定在线插件，停止');
  beforeBindings = hash(liveBindings);
  const identityRoot = join(dataDir, 'identities');
  assert.ok(identityRoot && !identityRoot.toLowerCase().includes('.evolcore'), '需要独立 AUN 身份目录');
  codex = new CodexTunnelPlugin();
  const codexContext = { dataDir: join(dataDir, 'codex'), config: { socketPath, terminalIdleTimeoutMs: 0, timeoutMs: 120000, cwd: dataDir }, logger };
  await fs.mkdir(codexContext.dataDir, { recursive: true });
  await stage('读取真实模型目录');
  await codex.activate(codexContext);
  const initial = await native('agent/model/read', { includeCatalog: true });
  assert.ok(initial.model && initial.provider && initial.models.length);
  report.directory = { provider: initial.provider, model: initial.model, effort: initial.effort, providers: initial.providers, modelCount: initial.models.length };
  report.checks.push('真实 Codex 返回服务商、模型和推理强度目录');
  const chosen = initial.models.find(item => item.value !== initial.model && item.efforts.includes('low'));
  assert.ok(chosen, '目录中没有可验证切换的另一模型');
  await stage('保存另一模型及推理强度');
  const savedChoice = await native('agent/model/write', { provider: initial.provider, model: chosen.value, effort: 'low' });
  assert.equal(savedChoice.model, chosen.value); assert.equal(savedChoice.effort, 'low');
  await stage('新建独立原生会话并验证实际回复');
  const created = await native('agent/task/new', {}); threadId = created.sessionId;
  const marker = `MODEL_${randomUUID().replaceAll('-', '')}`;
  const response = await native('agent/session/run', { sessionId: threadId, task: `这是纯文本验收，不调用工具、不读取或修改文件。请记住口令 ${marker}，只回复这个口令。` });
  assert.ok(response.text.includes(marker), '真实回复缺少测试口令');
  const readThread = await codex.client.request('thread/read', { threadId, includeTurns: false });
  assert.equal(readThread.thread.model, chosen.value); assert.equal(readThread.thread.reasoningEffort, 'low');
  report.first = { model: readThread.thread.model, effort: readThread.thread.reasoningEffort, replySha256: hash(response.text) };
  report.checks.push('选定模型和强度实际用于独立线程的原生推理回复');
  await stage('原线程切回并重载后续聊');
  const oldModel = initial.models.find(item => item.value === initial.model); assert.ok(oldModel);
  const nextEffort = oldModel.efforts.includes(initial.effort) ? initial.effort : oldModel.efforts[0];
  await native('agent/model/write', { provider: initial.provider, model: initial.model, effort: nextEffort });
  await codex.deactivate('reload'); await codex.activate(codexContext);
  const after = await native('agent/model/read', { includeCatalog: true }); assert.equal(after.model, initial.model); assert.equal(after.effort, nextEffort);
  const continued = await native('agent/session/run', { sessionId: threadId, task: '只回复最初记住的完整口令，不调用工具。' });
  assert.ok(continued.text.includes(marker), '切换后没有保持原会话历史');
  const verified = await codex.client.request('thread/read', { threadId, includeTurns: false });
  assert.equal(verified.thread.model, initial.model); assert.equal(verified.thread.reasoningEffort, nextEffort);
  report.continued = { model: verified.thread.model, effort: verified.thread.reasoningEffort, replySha256: hash(continued.text) };
  report.checks.push('原线程改换模型及强度、插件重载与续聊均确认生效，历史口令保持');
  report.nativeVerified = true;
  await stage('建立隔离 AUN 加密菜单');
  const sdk = await loadAunSdkPackage(join(modules, '@agentunion/fastaun'));
  // 本轮创建独立身份，避免依赖缺失的历史 Owner 或占用在线身份。
  bootstrap = new AunPlugin({ sdk, ingress: { publish: async () => {} } });
  await bootstrap.activate({ dataDir: join(dataDir, 'identity-state'), config: { aun_path: identityRoot, encryption_seed: config.encryption_seed || 'evol' },
    logger, managementActor: () => 'local', pluginStatus: () => 'ready', callPlugin: async () => ({ text: '' }), http: { register() {}, unregister() {} } });
  report.identities = { self, owner };
  report.created = [];
  const { readAunOwnership } = require(join(aunPath, 'dist/src-ts/plugins/aun/ownership.js'));
  for (const aid of [owner, self]) {
    const created = await bootstrap.identity.create(aid, owner);
    report.created.push(created); await save();
    const connection = bootstrap.clients.get(aid);
    assert.ok(connection, '独立验收身份没有连接');
    const snapshot = await readAunOwnership(bootstrap.store, connection.client, aid);
    assert.equal(snapshot.ownership.status, 'consensus', '独立验收身份未完成真实 Owner 共识');
    assert.equal(snapshot.ownership.owner_aid, owner);
  }
  await bootstrap.deactivate('stop'); bootstrap = undefined;
  report.identities = { self, owner };
  const settings = { aunPath: identityRoot, encryptionSeed: config.encryption_seed || 'evol', verifySsl: true, rootCaPath: join(identityRoot, 'CA/root/root.crt') };
  ownerStore = new sdk.AIDStore({ ...settings, slotId: `model-owner-${runId}` });
  const loaded = ownerStore.load(owner); assert.equal(loaded.ok, true, '无法加载测试 Owner');
  ownerClient = new sdk.AUNClient(loaded.data.aid);
  ownerClient.on('message.received', raw => {
    if (raw.from === self && raw.to === owner && raw.encrypted === true && raw.payload?.type === 'menu.response') pending.get(raw.payload.id)?.(raw);
  });
  await ownerClient.connect();
  const IsolatedStore = class extends sdk.AIDStore { constructor(options) { super({ ...options, slotId: `model-provider-${runId}` }); } };
  const IsolatedClient = class extends sdk.AUNClient {
    on(event, handler) { return super.on(event, event === 'message.received' ? raw => {
      if (raw.from === owner && raw.to === self && raw.encrypted === true && controls.has(raw.payload?.id)) return handler(raw);
    } : handler); }
  };
  server = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(req.url === '/api/sessions' ? { sessions: [] } : { plugins: [] })); });
  await new Promise(accept => server.listen(0, '127.0.0.1', accept));
  aun = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore, AUNClient: IsolatedClient }, ingress: { publish: async () => { throw new Error('菜单不得进入普通任务入口'); } } });
  await aun.activate({ dataDir: join(dataDir, 'aun'), config: { aun_path: identityRoot, encryption_seed: config.encryption_seed || 'evol', created_aids: [self], bindings: { [self]: 'codex-tunnel' }, binding_times: { [self]: new Date().toISOString() } },
    logger, managementActor: () => 'local', pluginStatus: id => ['codex-tunnel', 'aun'].includes(id) ? 'ready' : undefined,
    pluginVersion: id => id === 'codex-tunnel' ? codex.manifest.version : aun.manifest.version,
    listPluginAbilities: async () => structuredClone(codex.abilities.map(item => item.definition)),
    callPluginAbility: async (id, path, params, options) => { assert.equal(id, 'codex-tunnel'); assert.equal(options.providerAid, self); return native(path, params, options); },
    callPlugin: async () => { throw new Error('模型菜单不允许发送聊天'); },
    runtime: { controlUrl: `http://127.0.0.1:${server.address().port}` }, http: { register() {}, unregister() {} } });
  assert.equal((await aun.health()).status, 'ready', '隔离 AUN 连接未就绪');
  token = (await request({ type: 'menu.token.request' })).menu_token;
  assert.ok(token);
  const page = await request({ type: 'menu.query', name: 'model', args: { scope: 'agent', view: 'page' } });
  assert.equal(page.selectedModel, initial.model); assert.equal(page.provider.selected.id, initial.provider);
  assert.equal(page.provider.catalog.models.length, initial.models.length); assert.equal(page.permissions.canWrite, true);
  report.checks.push('真实 Owner 加密菜单展示服务商、模型目录、当前选择和写权限');
  await stage('保存另一模型及推理强度');
  const saved = await request({ type: 'menu.action', name: 'agent', action: 'update', args: { scope: 'agent', patch: { provider: initial.provider, model: chosen.value } } });
  assert.equal(saved.saved, true); assert.equal(saved.model, chosen.value);
  const effort = await request({ type: 'menu.update', name: 'effort', value: 'low', args: { scope: 'agent', self, baseagent: 'codex' } });
  assert.equal(effort.saved, true); assert.equal(effort.effort, 'low');
  const changedPage = await request({ type: 'menu.query', name: 'model', args: { scope: 'agent', view: 'page' } });
  assert.equal(changedPage.selectedModel, chosen.value);
  report.selection = { provider: initial.provider, model: chosen.value, effort: 'low' };
  report.checks.push('真实加密模型更新及强度更新返回保存回执并回读一致');
  report.ok = true; await stage('验收通过');
})().catch(async error => { report.error = error.message; process.exitCode = 1; await save(); }).finally(async () => {
  for (const [name, work] of [
    ['身份创建连接', () => bootstrap?.deactivate('stop')],
    ['AUN 隔离连接', () => aun?.deactivate('stop')],
    ['测试终端', () => threadId ? closeCodexTerminals(socketPath, threadId) : undefined],
    ['Codex 隔离连接', () => codex?.deactivate('stop')],
    ['Owner 隔离连接', () => ownerClient?.close()],
    ['Owner Store', () => ownerStore?.close()],
    ['隔离 HTTP', () => server && new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()))],
    ['在线配置完整性', async () => { assert.equal(hash(await fs.readFile(liveConfigFile)), hash(beforeConfig)); assert.equal(hash(await fs.readFile(join(homedir(), '.agent-bridge/state/aun/config.json'))), beforeBindings); }],
  ]) {
    try { await work(); report.cleanup.push({ name, ok: true }); }
    catch (error) { report.ok = false; report.cleanup.push({ name, ok: false, error: error.message }); process.exitCode = 1; }
  }
  await save();
  console.log(JSON.stringify(report));
  process.exit(process.exitCode || 0);
});
