// 连接真实 Codex，使用隔离 PluginManager 和内存 AUN 传输验证两个话题在插件重载后恢复。
// 用法：node scripts/verify-codex-sync-reload.cjs <构建源码目录> <全新验收目录>
// 不连接 AUN 网关、不读取身份私钥；结果仅说明真实原生事件与本地回传链路通过。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const source = path.resolve(process.argv[2] || '.');
const root = process.argv[3] && path.resolve(process.argv[3]);
assert.ok(root && root !== source, '需要指定独立、尚不存在的验收目录');
process.env.AGENT_BRIDGE_PLUGIN_PACKAGES = '';
const remoteModules = process.env.AGENT_BRIDGE_NODE_MODULES || (process.env.APPDATA && path.join(process.env.APPDATA, 'agent-bridge', 'state', 'npm', 'agent-bridge-auncore', 'node_modules'));
if (remoteModules) { process.env.NODE_PATH = remoteModules; require('node:module').Module._initPaths(); }
const { PluginManager } = require(path.join(source, 'dist/src-ts/plugin-manager.js'));
const { CodexAppServerClient } = require(path.join(source, 'plugins/codex-tunnel/dist/src-ts/plugins/codex-tunnel/app-server-client.js'));
const self = 'sync-reload-test.agentid.cn', owner = 'sync-reload-owner.agentid.cn';
const sent = [], notified = [], logs = [];
const report = { host: os.hostname(), sourceCommit: process.env.AGENT_BRIDGE_VERIFICATION_COMMIT || '未提供', startedAt: new Date().toISOString(), transport: '内存 AUN 传输与真实 Codex 原生连接', ok: false, threads: [], checks: [] };
const ownership = { status: 'consensus', sub_aid: self, owner_aid: owner, cached: false };
const sdk = {
  AIDStore: class {
    list() { return { ok: true, data: { identities: [{ aid: self }] } }; }
    load() { return { ok: true, data: { aid: self } }; }
    async resolve() { return { ok: true, data: { ownership, agent_md: { aid: self, verification: { status: 'verified' },
      content: `---\naid: ${self}\ntype: agent\nowner: ${owner}\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${self}\n---\n` } } }; }
    close() {}
  },
  AUNClient: class {
    async checkOwnershipConsensus() { return ownership; }
    on() { return { unsubscribe() {} }; }
    async connect() {}
    async close() {}
    async notify(method, params) { notified.push({ method, params }); }
    async call(method, params) { sent.push({ method, ...params }); return { status: 'delivered', message_id: randomUUID() }; }
  },
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeout = 180000) {
  const end = Date.now() + timeout;
  while (!await check()) { assert.ok(Date.now() < end, `等待超时：${label}`); await delay(200); }
}
let manager, terminal;
(async () => {
  // mkdir 不允许复用既有目录，避免读到上一次运行的通过证据。
  await fs.mkdir(root);
  try {
    const plugins = path.join(root, 'plugins');
    for (const id of ['aun', 'codex-tunnel']) await fs.cp(path.join(source, 'plugins', id), path.join(plugins, id), { recursive: true });
    manager = new PluginManager({ pluginsDir: plugins, stateDir: path.join(root, 'state') });
    const load = manager.load.bind(manager);
    manager.load = async record => { const instance = await load(record); if (record.id === 'aun') instance.sdk = sdk; return instance; };
    await manager.discover();
    await manager.saveConfig('aun', { aun_path: path.join(root, 'identities'), root_ca_path: path.join(plugins, 'aun/dist/src-ts/plugins/aun/certs/root.crt'),
      created_aids: [self], bindings: { [self]: 'codex-tunnel' }, binding_times: { [self]: 'reload-verification' } });
    await manager.saveConfig('codex-tunnel', { cwd: root, timeoutMs: 180000 });
    await manager.start('codex-tunnel');
    await manager.start('aun');
    const aun = manager.get('aun').instance;
    const logger = aun.context.logger;
    aun.context.logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, (message, data) => { logs.push({ level, message, data }); logger[level](message, data); }]));
    terminal = new CodexAppServerClient({ socketPath: path.join(os.homedir(), '.codex/app-server-control/app-server-control.sock') });
    await terminal.connect();
    for (let i = 0; i < 2; i++) {
      const native = await terminal.startThread({ cwd: root, serviceName: 'agent_bridge_reload_verification' });
      await terminal.request('thread/queue/add', { threadId: native.id, input: [{ type: 'text', text: '初始化验收线程，只回复 INIT_OK。', textElements: [] }], clientUserMessageId: randomUUID() });
      try { await terminal.request('thread/queue/start', { threadId: native.id }); }
      catch (error) { if (!['CODEX_RPC_-32600', 'CODEX_RPC_-32000'].includes(error.code)) throw error; }
      await until(async () => (await terminal.request('thread/read', { threadId: native.id, includeTurns: false })).thread.status.type === 'idle', '初始化线程空闲');
      const topic = await aun.threads.register({ self, peer: owner, threadId: `thread-${randomUUID()}` }, {
        name: `重载验收话题${i + 1}`, message: { msgId: randomUUID(), dir: 'in', from: owner, to: self, timestamp: 1, time: new Date(1).toISOString(), msgType: 'text', content: '已使用测试话题' },
      });
      await aun.threads.store.transaction(file => Object.assign(file.records.find(record => record.threadId === topic.threadId), {
        nativeProjection: true, agentPlugin: 'codex-tunnel', nativeAssociation: 'reload-verification', agentSessionId: native.id, agentSessionUpdatedAt: Date.now(),
      }));
      report.threads.push({ nativeId: native.id, topicId: topic.threadId });
    }
    await aun.restoreCodexSyncs();
    const watches = () => [...aun.codexGoalWatches.values()];
    assert.equal(watches().length, 2);
    async function round(label) {
      for (const thread of report.threads) {
        const marker = `RELOAD_${label}_${randomUUID().slice(0, 8)}`;
        await terminal.request('thread/queue/add', { threadId: thread.nativeId, input: [{ type: 'text', text: `只回复 ${marker}，不要调用工具。`, textElements: [] }], clientUserMessageId: randomUUID() });
        try { await terminal.request('thread/queue/start', { threadId: thread.nativeId }); }
        catch (error) { if (!['CODEX_RPC_-32600', 'CODEX_RPC_-32000'].includes(error.code)) throw error; }
        await until(() => sent.some(item => item.payload?.text === marker && item.payload?.thread_id === thread.topicId), `${label} 的原话题回答`);
        await until(async () => (await terminal.request('thread/read', { threadId: thread.nativeId, includeTurns: false })).thread.status.type === 'idle', `${label} 的原生轮次结束`);
        assert.equal(sent.filter(item => item.payload?.text === marker).length, 1, '正文必须只回传到自己的话题一次');
        report.checks.push({ label, ...thread, marker });
      }
      assert.equal(notified.filter(item => item.params.status === 'error').length, 0, '重载不能误报任务错误');
    }
    await round('BEFORE');
    await manager.stop('codex-tunnel', 'reload');
    await until(() => watches().length === 0, '停止后的同步暂停', 10000);
    assert.equal(notified.filter(item => item.params.status === 'error').length, 0);
    await manager.start('codex-tunnel');
    await until(() => watches().length === 2 && watches().every(watch => watch.cursor), '重载后的两个订阅自动恢复', 15000);
    await round('AFTER_STOP');
    // 两次生命周期操作紧邻执行，覆盖守卫尚未观察到未就绪、旧游标已失效的窗口。
    const previous = watches();
    await manager.stop('codex-tunnel', 'reload');
    await manager.start('codex-tunnel');
    await until(() => watches().length === 2 && watches().every(watch => watch.cursor && !previous.includes(watch)), '快速重载后的失效游标恢复', 15000);
    await round('AFTER_FAST');
    assert.ok(logs.some(item => item.message === 'Codex 会话同步等待恢复'));
    assert.ok(!logs.some(item => item.message === 'Codex 会话同步失败'));
    for (const thread of report.threads) {
      const result = await terminal.request('thread/read', { threadId: thread.nativeId, includeTurns: true });
      assert.equal(result.thread.turns.length, 4, '订阅恢复不能重新提交原生任务');
      assert.ok(result.thread.turns.every(turn => turn.status === 'completed'));
    }
    report.ok = true;
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally {
    terminal?.close();
    if (manager) {
      for (const id of ['aun', 'codex-tunnel']) try { await manager.stop(id, 'reload'); } catch (error) { report.cleanupError = error.message; report.ok = false; process.exitCode = 1; }
      await manager.logs.flush();
    }
    report.notifications = notified;
    report.logs = logs;
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report));
  }
})().then(() => process.exit(process.exitCode || 0), error => { console.error(error.stack); process.exit(1); });
