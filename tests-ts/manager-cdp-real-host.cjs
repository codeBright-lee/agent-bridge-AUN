// 在隔离宿主加载候选后台、管理员及已安装的 WorkBuddy，只读验证真实动态 CDP。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

async function main() {
  const [candidateDir, outputDir] = process.argv.slice(2);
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
  const { PluginManager } = require(path.join(root, 'dist/src-ts/plugin-manager.js'));
  const host = new PluginManager({ pluginsDir, stateDir });
  const result = { host: os.hostname(), sourceCommit: build.commit, pluginVersion: resident.version, port, ok: false };
  try {
    const fixtures = [
      ['aun', 'channel', ['channel'], `module.exports={activate:async c=>{globalThis.managerCdpIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready',details:{bindings:{'manager.agentid.cn':'manager'}}})};`],
      ['manager', 'agent', ['chat', 'management'], `module.exports=new (require(${JSON.stringify(path.join(root, 'dist/src-ts/plugins/manager/index.js'))}).ManagerPlugin)();`],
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
    for (const task of ['/ablist --json', '/abhelp', '/ablist']) {
      const replies = [];
      await globalThis.managerCdpIngress.publish({ channel: 'aun', recipientId: 'manager.agentid.cn', peerId: 'owner.agentid.cn', agentPlugin: 'manager', text: task, reply: async text => { replies.push(text); } });
      assert.equal(replies.length, 1);
      if (task === '/ablist') { assert.ok(replies[0].includes(`127.0.0.1:${port}`)); result.table = replies[0]; }
      else {
        const agent = JSON.parse(replies[0]).agents.find(item => item.id === 'workbuddy');
        assert.deepEqual(agent.connection, connection);
        result[task === '/abhelp' ? 'helpConnection' : 'listConnection'] = agent.connection;
      }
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
