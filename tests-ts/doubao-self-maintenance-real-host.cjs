// 仅在空闲测试桌面运行；强制失配只作用于独立客户端，候选写入独立验收目录。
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
  for (const key of ['core-dir', 'plugin-dir', 'output-dir']) assert.ok(args[key], `必须指定 ${key}`);
  assert.equal(process.platform, 'win32', '必须在 Windows 测试主机运行');
  const core = path.resolve(args['core-dir']), pluginRoot = path.resolve(args['plugin-dir']), output = path.resolve(args['output-dir']);
  const build = JSON.parse(await fs.readFile(path.join(core, 'dist/src-ts/build-source.json'), 'utf8'));
  assert.match(build.commit, /^[a-f0-9]{40}$/);
  assert.equal(build.dirty, false, '必须使用已提交源码的构建');
  const { DesktopLayoutService } = require(path.join(core, 'dist/src-ts/desktop-layouts/service.js'));
  const { DoubaoCdpClient } = require(path.join(pluginRoot, 'dist/src-ts/plugins/doubao/cdp-client.js'));
  const { DoubaoPlugin } = require(path.join(pluginRoot, 'dist/src-ts/plugins/doubao/index.js'));
  await fs.mkdir(output);
  const result = { hostname: os.hostname(), sourceCommit: build.commit, startedAt: new Date().toISOString(), ok: false,
    skillCalls: 0, probes: [], businessTasksSent: 0, isolatedLayoutDirectory: true };
  let client, plugin, service;
  try {
    const health = await fetch(`${args['control-url'] || 'http://127.0.0.1:26107'}/api/plugins/doubao/health`).then(response => response.json());
    assert.equal(health.status, 'ready', '常驻豆包插件必须就绪');
    const port = health.details?.cdpPort ?? health.details?.port;
    assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535);
    result.port = port;
    client = new DoubaoCdpClient({ port, timeoutMs: 60000, connectionTimeoutMs: 5000, mode: 'local-computer' });
    // 隔离验收只断开自己的 CDP，不取消页面上可能新出现的用户请求。
    client.cancel = async () => { client.closeController.abort(); };
    await client.connect();
    const identity = await client.desktopIdentity();
    assert.ok(identity, '无法确认豆包原生身份');
    const beforePage = await client.evaluate('location.href');
    const evidence = await client.captureLayoutEvidence(AbortSignal.timeout(15000));
    assert.ok(evidence, '豆包有草稿、待确认、正在生成或窗口结构不可采集，停止实测');
    result.identity = identity;
    const realProbe = client.probeLayout.bind(client), realChat = client.completeChat.bind(client);
    client.captureLayout = async () => undefined;
    client.restoreArtifactPreview = async () => false;
    client.complete = async () => { result.businessTasksSent++; throw new Error('布局验收不得发送业务任务'); };
    client.completeChat = async (...parameters) => {
      result.skillCalls++;
      assert.match(parameters[0], result.skillCalls === 1 ? /豆包桌面布局维护/ : /上一条回复/);
      const response = await realChat(...parameters);
      await fs.writeFile(path.join(output, `maintenance-reply-${result.skillCalls}.txt`), response.text, { flag: 'wx' });
      return response;
    };
    client.probeLayout = async (profile, operation, ...parameters) => {
      const probe = await realProbe(profile, operation, ...parameters);
      result.probes.push({ operation, ok: probe.ok, reason: probe.reason });
      return probe;
    };
    const dataDir = path.join(output, 'plugin-data');
    const activate = async (stale) => {
      plugin = new DoubaoPlugin(client);
      service = new DesktopLayoutService({ stateDir: path.join(output, 'state'), pluginVersion: () => plugin.manifest.version });
      const binding = service.bind('doubao', dataDir);
      const context = { ...binding.context, enabled: async () => true };
      if (stale) context.resolve = async () => ({ status: 'ready', candidates: [{ source: 'local', sha256: '0'.repeat(64), profile: {
        schema: 'agent-bridge.desktop-layout.v1', publisher_aid: 'local.agentid.cn', identity, revision: 1,
        min_plugin_version: '0.0.0', controls: { input: { attributes: { 'data-testid': 'bridge-intentionally-stale-input' } } },
      } }] });
      await plugin.activate({ config: { autoStart: false }, dataDir, desktopLayouts: context });
      return binding;
    };
    const binding = await activate(true);
    result.selected = await plugin.prepareLayout('chat', AbortSignal.timeout(120000));
    assert.equal(result.selected?.recorded, true, 'Skill 未生成并保存有效候选');
    assert.ok(result.skillCalls >= 1 && result.skillCalls <= 2, '维护调用次数超限');
    assert.deepEqual(result.probes.slice(-3).map(probe => [probe.operation, probe.ok]), [['chat', true], ['new-session', true], ['attachment', true]]);
    const persisted = await binding.context.resolve(identity);
    result.hash = persisted.candidates[0].sha256;
    assert.equal(result.hash, result.selected.hash);
    assert.equal(await client.evaluate('location.href'), beforePage, '维护聊天不得切换用户桌面会话');
    await plugin.deactivate('reload', { preserveDesktop: true }); plugin = undefined;
    service.close(); service = undefined;
    const maintenanceCalls = result.skillCalls;
    client = new DoubaoCdpClient({ port, timeoutMs: 15000, connectionTimeoutMs: 5000, mode: 'local-computer' });
    client.cancel = async () => { client.closeController.abort(); };
    client.completeChat = async () => { throw new Error('重启复用候选不得再次调用维护模型'); };
    await activate(false);
    result.reused = await plugin.prepareLayout('chat', AbortSignal.timeout(15000));
    assert.equal(result.reused.hash, result.hash);
    assert.equal(result.skillCalls, maintenanceCalls);
    assert.equal(await client.evaluate('location.href'), beforePage);
    assert.equal(result.businessTasksSent, 0);
    result.ok = true;
  } catch (error) { result.error = error.message; process.exitCode = 1; }
  finally {
    if (plugin) await plugin.deactivate('reload', { preserveDesktop: true });
    else await client?.close();
    service?.close();
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
