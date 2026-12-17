// 在隔离宿主加载候选后台、管理员及已安装的 WorkBuddy，只读验证真实动态 CDP。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

async function main() {
  const [candidateDir, outputDir, managerPackage, mode] = process.argv.slice(2);
  assert.ok(candidateDir && outputDir, '须指定候选目录和独立结果目录');
  const root = path.resolve(candidateDir), output = path.resolve(outputDir);
  const build = JSON.parse(await fs.readFile(path.join(root, 'dist/src-ts/build-source.json'), 'utf8'));
  assert.equal(build.dirty, false, '须使用已提交源码构建的干净候选');
  const api = async route => {
    const response = await fetch('http://127.0.0.1:26107' + route, { signal: AbortSignal.timeout(5000) });
    assert.ok(response.ok, `常驻后台查询失败：${route}`);
    return response.json();
  };
  const resident = (await api('/api/plugins')).plugins.find(item => item.id === 'workbuddy');
  assert.equal(resident?.status, 'ready');
  const health = await api('/api/plugins/workbuddy/health');
  const port = health.details.port;
  assert.equal(health.status, 'ready');
  assert.ok(Number.isInteger(port) && port !== 9229, '须使用真实动态端口验收');
  const config = await api('/api/plugins/workbuddy/config');
  const saved = JSON.parse(await fs.readFile(path.join(os.homedir(), '.agent-bridge/state/workbuddy/desktop-cdp.json'), 'utf8'));
  assert.equal(saved.port, port);
  await fs.mkdir(output);
  const pluginsDir = path.join(output, 'plugins'), stateDir = path.join(output, 'state');
  const publishedHost = mode === '--published-host';
  const paths = publishedHost ? JSON.parse(await fs.readFile(path.join(os.homedir(), '.agent-bridge/paths.json'), 'utf8')) : undefined;
  const hostRoot = paths ? path.resolve(paths.cli, '../../..') : root;
  const { PluginManager } = require(path.join(hostRoot, 'dist/src-ts/plugin-manager.js'));
  const host = new PluginManager({ pluginsDir, stateDir });
  if (publishedHost) host.setControlUrl('http://127.0.0.1:26107');
  const managerEntry = managerPackage ? path.resolve(managerPackage) : path.join(root, 'dist/src-ts/plugins/manager/index.js');
  const result = { host: os.hostname(), sourceCommit: build.commit, pluginVersion: resident.version, coreVersion: require(path.join(hostRoot, 'package.json')).version, managerVersion: require(managerEntry).managerManifest.version, port, ok: false };
  try {
    const fixtures = [
      ['aun', 'channel', ['channel'], `module.exports={activate:async c=>{globalThis.managerCdpIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready',details:{bindings:{'manager.agentid.cn':'manager'}}})};`],
      ['manager', 'agent', ['chat', 'management'], `module.exports=new (require(${JSON.stringify(managerEntry)}).ManagerPlugin)();`],
      ['workbuddy', 'agent', ['chat', 'health'], `module.exports=()=>{const p=new (require(${JSON.stringify(path.join(resident.path, 'dist/src-ts/plugins/workbuddy/index.js'))}).WorkbuddyPlugin)();const activate=p.activate.bind(p);p.activate=c=>activate({...c,desktopCollaboration:undefined,desktopLayouts:undefined});return p;};`],
    ];
    for (const [id, type, capabilities, code] of fixtures) {
      const dir = path.join(pluginsDir, id); await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ id, type, capabilities, version: '1.0.0', apiVersion: '1', entry: 'index.js' }));
      await fs.writeFile(path.join(dir, 'index.js'), code);
    }
    await host.discover();
    await host.saveConfig('manager', { aid: 'manager.agentid.cn', allowedPeers: ['owner.agentid.cn'], allowedAgents: ['workbuddy'] });
    await host.saveConfig('workbuddy', { transport: 'cdp', cdpPort: saved.preferredPort, executablePath: config.config?.executablePath ?? config.executablePath, autoStart: false, dailyPoints: false });
    await fs.writeFile(path.join(stateDir, 'workbuddy/desktop-cdp.json'), JSON.stringify(saved));
    for (const id of ['workbuddy', 'manager', 'aun']) await host.start(id, { automatic: true });
    const connection = { transport: 'cdp', host: '127.0.0.1', port };
    const queryManager = async task => {
      const replies = [];
      await globalThis.managerCdpIngress.publish({ channel: 'aun', recipientId: 'manager.agentid.cn', peerId: 'owner.agentid.cn', agentPlugin: 'manager', text: task, reply: async text => { replies.push(text); } });
      assert.equal(replies.length, 1);
      return replies[0];
    };
    for (const task of ['/ablist --json', '/abhelp', '/ablist']) {
      const reply = await queryManager(task);
      if (task === '/ablist') { assert.ok(reply.includes(`127.0.0.1:${port}`)); result.table = reply; }
      else {
        const agent = JSON.parse(reply).agents.find(item => item.id === 'workbuddy');
        assert.deepEqual(agent.connection, connection);
        result[task === '/abhelp' ? 'helpConnection' : 'listConnection'] = agent.connection;
      }
    }
    if (!publishedHost) {
    const { AunCollaborationService } = require(path.join(root, 'dist/src-ts/plugins/aun/collaboration-service.js'));
    const { CollaborationContextStore } = require(path.join(root, 'dist/src-ts/plugins/aun/collaboration-context.js'));
    const { AunPeerMessagingStore } = require(path.join(root, 'dist/src-ts/plugins/aun/peer-messaging.js'));
    const instance = {};
    const contexts = new CollaborationContextStore(() => [{ pluginId: 'workbuddy', instance, selfAid: 'owner.agentid.cn', managerAid: 'manager.agentid.cn', bindingVersion: 'test' }]);
    const handle = contexts.issue(instance, { pluginId: 'workbuddy', nativeSessionId: 'manager-cdp-check', toolCallId: 'catalog-check' });
    const store = await AunPeerMessagingStore.open(path.join(output, 'catalog.json'));
    const service = new AunCollaborationService({ dataDir: output, readContext: () => contexts.read(handle), readAunFile: async () => { throw Error('目录查询不读取远端文件'); }, peerMessaging: {
      send: input => store.send({ ...input, waitMs: 0 }, async () => {
        const text = await queryManager(input.payload.text);
        await store.accept(input.selfAid, { from: input.peerAid, to: input.selfAid, encrypted: true, sender_device_id: 'local-check', payload: { type: 'text', request_id: input.requestId, thread_id: input.requestId, text } });
        return { status: 'delivered' };
      }),
      query: input => store.query(input),
    } });
    const catalog = await service.execute({ action: 'catalog' });
    assert.equal(catalog.ok, true);
    result.aunCatalogConnection = catalog.data.agents.find(item => item.id === 'workbuddy').connection;
    assert.deepEqual(result.aunCatalogConnection, connection);
    const restored = await service.execute({ action: 'result', requestId: catalog.data.request_id });
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.data.agents.find(item => item.id === 'workbuddy').connection, connection);
    }
    const response = await fetch(`http://127.0.0.1:${result.listConnection.port}/json/list`, { signal: AbortSignal.timeout(5000) });
    const pages = await response.json();
    const page = pages.find(item => item.type === 'page' && /WorkBuddy/i.test(item.title));
    assert.ok(page?.webSocketDebuggerUrl, 'Manager 返回端口须有真实 WorkBuddy 页面');
    result.page = { title: page.title, type: page.type };
    assert.equal((await api('/api/plugins/workbuddy/health')).details.port, port);
    result.ok = true;
  } finally {
    for (const id of ['aun', 'manager', 'workbuddy']) await host.stop(id, 'reload').catch(() => {});
    host.desktopLayouts.close(); await host.logs.flush(); delete globalThis.managerCdpIngress;
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  }
  console.log(JSON.stringify(result));
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
