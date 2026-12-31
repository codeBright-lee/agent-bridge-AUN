// 普通桌面权限隔离验收：node 本脚本 <候选安装目录> <源码提交> [246|239]；不修改在线插件、全局配置或已有会话。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const [directory, sourceCommit, host = '246'] = process.argv.slice(2);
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
assert.ok(['246', '239'].includes(host), '仅支持已授权的验收主机');
const report = { sourceCommit, host, mocked: false, ok: false, stage: '初始化', checks: [], cleanup: [] };
const logger = { info() {}, warn(message) { report.lastWarning = message; }, error(message) { report.lastError = message; } };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const liveState = host === '239' ? join(homedir(), '.local/share/agent-bridge/codex-state') : join(homedir(), '.agent-bridge/state');
const liveConfigFile = join(liveState, 'codex-tunnel/config.json');
const socketPath = join(homedir(), '.codex/app-server-control/app-server-control.sock');
const controls = new Set(), pending = new Map();
const textReplies = [], testThreads = new Set();
let codex, aun, ownerClient, server, threadId, beforeConfig, beforeBindings, token;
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
  response.catch(() => {});
  try {
    const sent = await ownerClient.call('message.send', { to: self, payload: { ...payload, id, ...(token ? { menu_token: token } : {}) }, encrypt: true, message_class: 'control', ttl: 60 });
    assert.ok(['accepted', 'sent', 'delivered', 'duplicate'].includes(sent.status), 'AUN 未确认发送');
    const raw = await response;
    assert.equal(raw.encrypted, true);
    assert.ok(!raw.payload.error, `菜单错误：${JSON.stringify(raw.payload.error)}`);
    return raw.payload.data;
  } finally { clearTimeout(timer); pending.delete(id); }
}
async function waitFor(check, description, timeout = 120000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await check();
    if (result) return result;
    await new Promise(accept => setTimeout(accept, 100));
  }
  throw new Error(`等待${description}超时`);
}
async function textMessage(text, topic, wait = true, inputMode) {
  const id = randomUUID();
  const sent = await ownerClient.call('message.send', { to: self, payload: { type: 'text', text, thread_id: topic, request_id: id,
    ...(inputMode ? { input_mode: inputMode } : {}) }, encrypt: true, ttl: 180 });
  assert.ok(['accepted', 'sent', 'delivered', 'duplicate'].includes(sent.status), '文本投递未确认');
  if (!wait) return id;
  const reply = await waitFor(() => textReplies.find(item => item.payload.request_id === id
    && (item.payload.reply_state === 'completed' || item.payload.reply_state === 'failed' || item.payload.text && item.payload.reply_state !== 'streaming')), '当前请求加密回包');
  assert.equal(reply.encrypted, true);
  assert.notEqual(reply.payload.reply_state, 'failed', reply.payload.text);
  return textReplies.filter(item => item.payload.request_id === id).map(item => item.payload.text ?? '').join('');
}
(async () => {
  await fs.mkdir(dataDir, { recursive: true });
  beforeConfig = await fs.readFile(liveConfigFile);
  const liveBindings = await fs.readFile(join(liveState, 'aun/config.json'));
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
  await stage('建立隔离 AUN 加密菜单');
  const sdk = await loadAunSdkPackage(join(modules, '@agentunion/fastaun'));
  // 本轮独立身份共用一个真实实例，创建和绑定都走插件入口。
  server = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(req.url === '/api/sessions' ? { sessions: [] } : { plugins: [] })); });
  await new Promise(accept => server.listen(0, '127.0.0.1', accept));
  aun = new AunPlugin({ sdk, ingress: { publish: async () => { throw new Error('菜单不得进入普通任务入口'); } } });
  await aun.activate({ dataDir: join(dataDir, 'aun'), config: { aun_path: identityRoot, encryption_seed: config.encryption_seed || 'evol' },
    logger, managementActor: () => 'local', pluginStatus: id => ['codex-tunnel', 'aun'].includes(id) ? 'ready' : undefined,
    pluginVersion: id => id === 'codex-tunnel' ? codex.manifest.version : aun.manifest.version,
    listPluginAbilities: async () => structuredClone(codex.abilities.map(item => item.definition)),
    callPluginAbility: async (id, path, params, options) => { assert.equal(id, 'codex-tunnel'); assert.equal(options.providerAid, self); return native(path, params, options); },
    callPlugin: async () => { throw new Error('模型菜单不允许发送聊天'); },
    runtime: { controlUrl: 'http://127.0.0.1:' + server.address().port }, http: { register() {}, unregister() {} } });
  report.identities = { self, owner }; report.created = [];
  const { readAunOwnership } = require(join(aunPath, 'dist/src-ts/plugins/aun/ownership.js'));
  for (const aid of [owner, self]) {
    const created = await aun.identity.create(aid, owner);
    report.created.push(created); await save();
    const connection = aun.clients.get(aid);
    assert.ok(connection, '独立验收身份没有连接');
    const snapshot = await readAunOwnership(aun.store, connection.client, aid);
    assert.equal(snapshot.ownership.status, 'consensus', '独立验收身份未完成真实 Owner 共识');
    assert.equal(snapshot.ownership.owner_aid, owner);
  }
  ownerClient = aun.clients.get(owner).client;
  ownerClient.on('message.received', raw => {
    if (raw.from === self && raw.to === owner && raw.encrypted === true && raw.payload?.type === 'menu.response') pending.get(raw.payload.id)?.(raw);
    if (raw.from === self && raw.to === owner && raw.encrypted === true && raw.payload?.type === 'text') textReplies.push(raw);
  });
  await aun.identity.bind('codex-tunnel', self);
  report.health = await aun.health(); await save();
  assert.equal(report.health.details.connectionStates[self], 'ready', '测试 Provider 未就绪');
  token = (await request({ type: 'menu.token.request' })).menu_token;
  assert.ok(token);
  report.healthAfterReply = await aun.health(); await save();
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
  await stage('新建独立原生会话并验证实际回复');
  const created = await native('agent/task/new', {}); threadId = created.sessionId; testThreads.add(threadId);
  const marker = `MODEL_${randomUUID().replaceAll('-', '')}`;
  const response = await native('agent/session/run', { sessionId: threadId, task: `这是纯文本验收，不调用工具、不读取或修改文件。请记住口令 ${marker}，只回复这个口令。` });
  assert.ok(response.text.includes(marker), `真实回复缺少测试口令：${response.text.slice(0, 300)}`);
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
  await stage('真实加密会话停止与续聊');
  const catalog = await request({ type: 'menu.query', name: 'slash-commands', args: { view: 'commands', level: 'all' } });
  assert.ok(catalog.commands.some(item => item.command === '/stop'));
  const topicId = `thread-${randomUUID()}`, seedMarker = `SESSION_${randomUUID().replaceAll('-', '')}`;
  const seed = await textMessage(`纯文本验收，不调用工具；记住口令 ${seedMarker} 并仅回复口令。`, topicId);
  assert.ok(seed.includes(seedMarker), '真实 AUN 首轮回复没有口令');
  const topic = (await aun.threads.store.read()).records.find(item => item.threadId === topicId);
  assert.equal(topic.nativeTask.state, 'ready');
  const sessionId = topic.nativeTask.sessionId; testThreads.add(sessionId);
  await textMessage('请用系统终端执行一次 30 秒等待，不读取或修改文件，等待结束后回复等待完成。', topicId, false);
  await waitFor(async () => (await codex.client.request('thread/read', { threadId: sessionId, includeTurns: false })).thread.status.type === 'active', '独立任务进入原生运行状态');
  const queuedMarker = `QUEUED_${randomUUID()}`;
  await textMessage(`停止前排队消息：${queuedMarker}`, topicId, false, 'follow_up');
  await waitFor(() => aun.threads.runtime.count(topic) >= 2, '停止前消息实际进入当前话题队列');
  const stopped = await textMessage('/stop', topicId);
  assert.match(stopped, /已停止/);
  const status = await codex.client.request('thread/read', { threadId: sessionId, includeTurns: false });
  assert.equal(status.thread.status.type, 'idle');
  const resumed = await textMessage('只回复最初记住的完整口令，不调用工具。', topicId);
  assert.ok(resumed.includes(seedMarker), '停止后原会话不能续聊或历史丢失');
  const rejected = await textMessage('/compact', topicId);
  assert.match(rejected, /不支持/);
  const history = await codex.client.request('thread/read', { threadId: sessionId, includeTurns: true });
  const nativeText = JSON.stringify(history.thread.turns);
  assert.ok(!nativeText.includes('"text":"/stop"') && !nativeText.includes('"text":"/compact"'), '控制命令被提交给原生模型');
  assert.ok(!nativeText.includes(queuedMarker), '停止前排队消息仍被投递');
  const unaffected = await native('agent/session/run', { sessionId: threadId, task: '只回复最初记住的完整口令，不调用工具。' });
  assert.ok(unaffected.text.includes(marker), '停止其它话题影响原验收话题');
  report.sessionControl = { topicId, sessionId, stopped: true, resumed: true, queueCancelled: true, otherThreadPreserved: true };
  report.checks.push('App 同形的真实加密 /stop 中断当前任务、取消待发消息，原话题保留历史续聊，其它话题不受影响，未支持命令不进入模型');
  await stage('默认立即插入新消息');
  for (const inputMode of [undefined, 'interrupt']) {
    const before = await codex.client.request('thread/read', { threadId: sessionId, includeTurns: true });
    const previousTurns = new Set(before.thread.turns.map(turn => turn.id));
    await textMessage('请用系统终端执行一次 60 秒等待，不读取或修改文件，等待结束后回复等待完成。', topicId, false);
    const active = await waitFor(async () => {
      const read = await codex.client.request('thread/read', { threadId: sessionId, includeTurns: true });
      return read.thread.turns.find(turn => !previousTurns.has(turn.id) && turn.status === 'inProgress');
    }, '原生等待任务实际开始');
    const pendingMarker = `FOLLOWUP_${randomUUID()}`;
    await textMessage(`不应执行的旧队列：${pendingMarker}`, topicId, false, 'follow_up');
    await waitFor(() => aun.threads.runtime.count(topic) >= 2, '明确排队消息进入当前话题队列');
    const startedAt = Date.now();
    const inserted = await textMessage('立即停止之前的等待；只回复最初记住的完整口令，不调用工具。', topicId, true, inputMode);
    assert.ok(inserted.includes(seedMarker), '立即插入没有沿用原会话历史');
    const after = await codex.client.request('thread/read', { threadId: sessionId, includeTurns: true });
    assert.equal(after.thread.turns.find(turn => turn.id === active.id).status, 'interrupted');
    assert.ok(!JSON.stringify(after.thread.turns).includes(pendingMarker), '默认立即插入后仍执行旧排队消息');
    report.defaultInterrupt ??= [];
    report.defaultInterrupt.push({ inputMode: inputMode ?? 'default', sessionId, interruptedTurn: active.id, elapsedMs: Date.now() - startedAt,
      sameThread: true, historyPreserved: true, oldQueueCancelled: true });
  }
  report.checks.push('未带 input_mode 和显式 interrupt 的新消息均打断未完成的原生轮次，取消旧队列并在同一会话保留历史继续');
  report.ok = true; await stage('验收通过');
})().catch(async error => { report.error = error.message; process.exitCode = 1; await save(); }).finally(async () => {
  for (const [name, work] of [
    ['AUN 隔离连接', () => aun?.deactivate('stop')],
    ['测试终端', async () => { for (const id of testThreads) await closeCodexTerminals(socketPath, id); }],
    ['Codex 隔离连接', () => codex?.deactivate('stop')],
    ['隔离 HTTP', () => server && new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()))],
    ['在线配置完整性', async () => { assert.equal(hash(await fs.readFile(liveConfigFile)), hash(beforeConfig)); assert.equal(hash(await fs.readFile(join(liveState, 'aun/config.json'))), beforeBindings); }],
  ]) {
    try { await work(); report.cleanup.push({ name, ok: true }); }
    catch (error) { report.ok = false; report.cleanup.push({ name, ok: false, error: error.message }); process.exitCode = 1; }
  }
  await save();
  console.log(JSON.stringify(report));
  process.exit(process.exitCode || 0);
});
