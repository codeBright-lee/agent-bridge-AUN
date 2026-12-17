// 隔离宿主复用已安装豆包插件，只访问本机 CDP；独立新建测试任务，不重发旧请求。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map(value => {
    const at = value.indexOf('=');
    assert.ok(at > 2, '参数使用 --名称=值');
    return [value.slice(2, at), value.slice(at + 1)];
  }));
  assert.ok(args['candidate-dir'] && args['output-dir'], '必须指定候选源码目录与独立结果目录');
  assert.equal(process.platform, 'win32', '本验收在 Windows 真机执行');
  const root = path.resolve(args['candidate-dir']), output = path.resolve(args['output-dir']);
  const load = name => require(path.join(root, 'dist/src-ts', name));
  const build = JSON.parse(await fs.readFile(path.join(root, 'dist/src-ts/build-source.json'), 'utf8'));
  assert.equal(build.dirty, false, '必须使用已提交源码构建的干净候选');
  assert.match(build.commit, /^[a-f0-9]{40}$/);
  const { DesktopLayoutService } = load('desktop-layouts/service.js');
  const { sha256 } = load('desktop-layouts/profile.js');
  const base = `http://127.0.0.1:${Number(args['control-port'] || 26107)}`;
  const api = async route => {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(5000) });
    assert.ok(response.ok, `读取常驻状态失败：${route} HTTP ${response.status}`);
    return response.json();
  };
  const resident = (await api('/api/plugins')).plugins.find(item => item.id === 'doubao');
  assert.ok(resident && resident.status === 'ready', '常驻豆包插件必须已就绪');
  const health = await api('/api/plugins/doubao/health');
  const port = health.details?.port ?? health.details?.cdpPort;
  assert.ok(Number.isSafeInteger(port), '必须使用真实 CDP 端口');
  const installed = name => require(path.join(resident.path, 'dist/src-ts/plugins/doubao', name));
  const { DoubaoCdpClient } = installed('cdp-client.js');
  const { DoubaoPlugin } = installed('index.js');
  await fs.mkdir(output); // 不覆盖以前的验收目录。
  const dataDir = path.join(output, 'plugin-data'), stateDir = path.join(output, 'host-state');
  await fs.mkdir(dataDir, { recursive: true });
  const result = { host: os.hostname(), sourceCommit: build.commit, startedAt: new Date().toISOString(), pluginVersion: resident.version,
    residentPluginChanged: false, publisherConfigured: false, publicReads: 0, publicWrites: 0, ok: false, rounds: [] };
  let service, plugin, client, binding;
  const start = async () => {
    service = new DesktopLayoutService({ stateDir, pluginVersion: () => resident.version, port: () => ({
      readPublic: async () => { result.publicReads++; throw new Error('本机验证禁止访问公开布局源'); },
      publish: async () => { result.publicWrites++; throw new Error('本机验证禁止上传布局'); },
      notify: async () => { throw new Error('本机验证禁止发送维护通知'); },
      queryNotification: async () => { throw new Error('本机验证禁止查询维护通知'); },
    }) });
    client = new DoubaoCdpClient({ port, timeoutMs: 90000 });
    plugin = new DoubaoPlugin(client);
    binding = service.bind('doubao', dataDir, plugin.desktopLayoutAdapter);
    await plugin.activate({ config: { cdpPort: port, autoStart: false }, dataDir, desktopLayouts: binding.context, logger: { warn() {} } });
    await client.connect();
  };
  const stop = async () => {
    if (plugin) await plugin.deactivate('reload', { preserveDesktop: true });
    binding?.revoke(); service?.close(); client?.close(); plugin = undefined;
  };
  const sessionId = `local-layout-${Date.now()}-${os.hostname()}`;
  try {
    await start();
    result.identity = await client.desktopIdentity();
    const captured = await service.captureLocal('doubao');
    result.capture = { path: captured.path, sha256: captured.sha256, validation: captured.validation, controls: captured.profile.controls, probes: captured.probes };
    assert.equal((await service.getConfig()).layoutPublisherAid, undefined);
    assert.equal(await binding.context.enabled(), true);
    const selected = await plugin.prepareLayout('new-session');
    assert.equal(selected.hash, captured.sha256, '插件必须实际选用本机生成布局');
    assert.equal((await binding.context.resolve(result.identity)).candidates[0].source, 'local');
    const marker = `LOCAL_${os.hostname().replace(/[^A-Za-z0-9]/g, '')}_${Date.now()}`;
    const first = await plugin.handle({ task: `本次是布局验收。只回复 ${marker}_R1 37，不调用工具，不操作文件。`, sessionId, newSession: true, signal: AbortSignal.timeout(120000) });
    result.rounds.push({ round: 1, text: first.text, sessionId: first.sessionId });
    assert.ok(first.text.includes(`${marker}_R1`) && /\b37\b/.test(first.text), '首轮回复没有包含指定验收码和结果');
    const nativeId = JSON.parse(await fs.readFile(path.join(dataDir, 'sessions.json'), 'utf8'))[sessionId];
    assert.match(nativeId, /^\d+$/, '必须记录实际原生任务 ID');
    result.nativeSessionId = nativeId;
    await stop(); await start();
    const afterRestart = await binding.context.resolve(result.identity);
    assert.equal(afterRestart.candidates[0].source, 'local');
    assert.equal(afterRestart.candidates[0].sha256, captured.sha256);
    assert.equal(sha256(await fs.readFile(captured.path)), captured.sha256);
    result.reloadedHash = afterRestart.candidates[0].sha256;
    const second = await plugin.handle({ task: `继续本次布局验收，只回复 ${marker}_R2 74，不调用工具，不操作文件。`, sessionId, signal: AbortSignal.timeout(120000) });
    result.rounds.push({ round: 2, text: second.text, sessionId: second.sessionId });
    assert.ok(second.text.includes(`${marker}_R2`) && /\b74\b/.test(second.text), '续聊回复没有包含指定验收码和结果');
    assert.equal(JSON.parse(await fs.readFile(path.join(dataDir, 'sessions.json'), 'utf8'))[sessionId], nativeId, '续聊必须保持同一个原生任务');
    result.resolution = (await service.stateSnapshot()).resolutions.find(item => item.identity.pluginId === 'doubao');
    assert.equal(result.publicReads, 0); assert.equal(result.publicWrites, 0);
    const after = (await api('/api/plugins')).plugins.find(item => item.id === 'doubao');
    assert.equal(after.version, resident.version); assert.equal(after.path, resident.path); assert.equal(after.status, 'ready');
    result.ok = true;
  } catch (error) { result.error = error.message; result.stack = error.stack; process.exitCode = 1; }
  finally {
    await stop(); result.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
