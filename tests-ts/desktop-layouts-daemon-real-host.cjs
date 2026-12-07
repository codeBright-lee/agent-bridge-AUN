// 隔离状态和 ABWeb 插件目录，验证旧后台→候选→重启→旧后台；不加载桌面或 AUN 插件。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map(value => { const at = value.indexOf('='); assert.ok(at > 2); return [value.slice(2, at), value.slice(at + 1)]; }));
  for (const key of ['candidate-dir', 'previous-dir', 'output-dir']) assert.ok(args[key], `必须指定 ${key}`);
  const candidate = path.resolve(args['candidate-dir']), previous = path.resolve(args['previous-dir']), output = path.resolve(args['output-dir']);
  const readMetadata = async root => JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const meta = await readMetadata(candidate), old = await readMetadata(previous);
  assert.equal(meta.name, 'agent-bridge-aun');
  assert.notEqual(candidate, previous);
  const build = JSON.parse(await fs.readFile(path.join(candidate, 'dist/src-ts/build-source.json'), 'utf8'));
  assert.equal(build.dirty, false);
  assert.match(build.commit, /^[a-f0-9]{40}$/);
  const state = path.join(output, 'state'), plugins = path.join(output, 'plugins');
  await fs.mkdir(output, { recursive: true });
  await fs.mkdir(state); // 已使用目录必须改名保留，不能覆盖旧验收记录。
  await fs.writeFile(path.join(state, 'update-policy.json'), JSON.stringify({ mode: 'manual' }));
  const result = { previousVersion: old.version, candidateVersion: meta.version, sourceCommit: build.commit, startedAt: new Date().toISOString(), steps: [], ok: false };
  let child, base, exited, log = '';
  const api = async (route, method = 'GET', body) => {
    const response = await fetch(base + route, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    const value = await response.json();
    assert.ok(response.ok, `${route}: ${JSON.stringify(value)}`);
    return value;
  };
  const stop = async () => {
    if (!child) return;
    if (child.exitCode === null) { await api('/api/shutdown', 'POST'); await Promise.race([exited, sleep(10000)]); }
    assert.notEqual(child.exitCode, null, '隔离后台关闭超时');
    child = undefined;
  };
  const start = async (root, name) => {
    assert.equal(child, undefined);
    await fs.rm(plugins, { recursive: true, force: true });
    await fs.mkdir(plugins);
    await fs.cp(path.join(root, 'plugins/abweb'), path.join(plugins, 'abweb'), { recursive: true });
    await fs.rm(path.join(state, 'daemon-address.json'), { force: true });
    child = spawn(process.execPath, [path.join(root, 'dist/src-ts/cli.js'), 'start'], { cwd: output, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, AGENT_BRIDGE_CORE_UPDATE_CHILD: '1', AGENT_BRIDGE_CORE_UPDATE_ONLY: '', AGENT_BRIDGE_TOKEN: '', AGENT_BRIDGE_HOST: '127.0.0.1', AGENT_BRIDGE_PORT: '0', AGENT_BRIDGE_FALLBACK_PORTS: '', AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PLUGINS_DIR: plugins } });
    child.stdout.on('data', data => { log += data; }); child.stderr.on('data', data => { log += data; });
    exited = new Promise(resolve => child.once('exit', resolve));
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) throw new Error(`隔离后台提前退出：${name}`);
      try {
        const address = JSON.parse(await fs.readFile(path.join(state, 'daemon-address.json'), 'utf8'));
        assert.equal(address.pid, child.pid); assert.notEqual(address.port, 26107);
        base = `http://127.0.0.1:${address.port}`;
        const health = await api('/api/health'), items = (await api('/api/plugins')).plugins;
        if (health.status === 'ok' && items.length === 1 && items[0].id === 'abweb' && items[0].status === 'ready') {
          result.steps.push({ name, pid: child.pid, port: address.port, version: (await readMetadata(root)).version, healthy: true }); return;
        }
      } catch { /* 地址和插件尚未就绪。 */ }
      await sleep(200);
    }
    throw new Error(`隔离后台未就绪：${name}`);
  };
  try {
    await start(previous, '旧版健康基线'); await stop();
    await start(candidate, '候选升级后健康');
    const before = await api('/api/desktop-layouts');
    const saved = await api('/api/desktop-layouts/config', 'PATCH', { _expectedRevision: before.revision, _changes: { publisherEnabled: false, layoutPublisherAid: 'lihui7.agentid.cn' } });
    const page = await fetch(base + '/abweb/app.js'); assert.equal(page.ok, true); assert.match(await page.text(), /desktop-layouts/);
    await stop(); await start(candidate, '候选重启后健康');
    const restarted = await api('/api/desktop-layouts'); assert.equal(restarted.revision, saved.revision); assert.equal(restarted.config.publisherEnabled, false);
    result.steps.push({ name: '布局配置重启后持久化', ok: true });
    await stop(); await start(previous, '回滚旧版后健康'); await stop(); result.ok = true;
  } finally {
    if (child?.exitCode === null) { try { await stop(); } catch { child?.kill(); } }
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(output, 'daemon.log'), log);
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
