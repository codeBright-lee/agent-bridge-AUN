// .246 隔离验收：安装真实四核候选包，验证加载、后台重启与升级回滚。
// 参数：全新验收目录、候选产物目录、源码提交；不接触在线服务或现有 AID。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join, resolve, dirname } = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash, randomUUID } = require('node:crypto');
const exec = promisify(execFile);
const [run, artifacts, sourceCommit] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.match(sourceCommit, /^[a-f0-9]{40}$/);
const root = resolve(run), packages = resolve(artifacts);
assert.equal(existsSync(root), false, '验收目录必须全新');
assert.ok(root.toLowerCase().startsWith(join(process.env.USERPROFILE, 'agent-bridge-validation').toLowerCase() + '\\'));
const state = join(root, 'state'), plugins = join(root, 'plugins');
const profile = join(root, 'profile');
const isolatedEnv = { ...process.env, USERPROFILE: profile, HOME: profile, APPDATA: join(profile, 'AppData/Roaming'), LOCALAPPDATA: join(profile, 'AppData/Local'), AUN_HOME: join(root, 'aun') };
const packageRoot = join(root, 'runtime/node_modules/agent-bridge-aun');
const npmCli = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const json = file => fs.readFile(file, 'utf8').then(JSON.parse);
const delay = ms => new Promise(done => setTimeout(done, ms));
const token = randomUUID();
const report = { sourceCommit, isolated: true, ok: false, startedAt: new Date().toISOString() };
let child, base;
async function start() {
  await fs.rm(join(state, 'daemon-address.json'), { force: true });
  child = spawn(process.execPath, [join(packageRoot, 'dist/src-ts/cli.js'), '--serve'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...isolatedEnv, AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PLUGINS_DIR: plugins, AGENT_BRIDGE_PORT: '0', AGENT_BRIDGE_HOST: '127.0.0.1', AGENT_BRIDGE_TOKEN: token, AGENT_BRIDGE_CORE_UPDATE_CHILD: '1', AGENT_BRIDGE_PLUGIN_PACKAGES: '' },
  });
  const logs = [];
  child.stdout.on('data', bytes => logs.push(String(bytes)));
  child.stderr.on('data', bytes => logs.push(String(bytes)));
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error('验收后台提前退出：' + logs.join('').slice(-3000));
    try {
      const address = await json(join(state, 'daemon-address.json'));
      base = `http://127.0.0.1:${address.port}`;
      const response = await fetch(base + '/api/plugins', { headers: { authorization: `Bearer ${token}` } });
      const body = await response.json();
      const aun = body.plugins?.find(item => item.id === 'aun');
      if (['ready', 'degraded'].includes(aun?.status) && ['abweb', 'manager'].every(id => body.plugins?.find(item => item.id === id)?.status === 'ready')) {
        assert.equal(aun.packageName, 'agent-bridge-auncore');
        assert.equal((await fetch(base + '/api/health').then(r => r.json())).status, 'ok');
        const health = await fetch(base + '/api/plugins/aun/health', { headers: { authorization: `Bearer ${token}` } }).then(r => r.json());
        assert.equal(health.details.identityStorePath, join(root, 'aun'));
        assert.equal(health.details.connected, false);
        assert.deepEqual(health.details.aids, []);
        for (const id of ['abweb', 'manager']) assert.equal(body.plugins.find(item => item.id === id)?.status, 'ready');
        assert.equal((await fetch(base + '/abweb/')).status, 200);
        return { pid: child.pid };
      }
    } catch (error) { if (error.code === 'ERR_ASSERTION') throw error; }
    await delay(100);
  }
  throw new Error('验收后台启动超时：' + logs.join('').slice(-3000));
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const current = child, exited = new Promise(done => current.once('exit', done));
  try { await fetch(base + '/api/shutdown', { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) }); }
  catch { /* 启动未完成时仍须清理本脚本创建的进程。 */ }
  const stopped = await Promise.race([exited.then(() => true), delay(15000).then(() => false)]);
  if (!stopped) {
    await exec('taskkill.exe', ['/PID', String(current.pid), '/F'], { timeout: 15000, windowsHide: true });
    await exited;
    child = undefined;
    throw new Error('验收后台未正常退出，已强制清理');
  }
  child = undefined;
}
async function main() {
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(profile, { recursive: true });
  const rows = await json(join(packages, 'candidates.json'));
  for (const row of rows) assert.equal('sha512-' + createHash('sha512').update(await fs.readFile(join(packages, row.filename))).digest('base64'), row.integrity);
  const core = rows.find(row => row.name === 'agent-bridge-aun');
  const aun = rows.find(row => row.name === 'agent-bridge-auncore');
  assert.ok(core && aun);
  assert.deepEqual(rows.map(row => row.name).sort(), ['agent-bridge-abweb', 'agent-bridge-aun', 'agent-bridge-auncore', 'agent-bridge-manager']);
  await exec(process.execPath, [npmCli, 'install', '--prefix', join(root, 'runtime'), '--ignore-scripts', '--no-audit', '--no-fund', '--install-strategy=nested', ...rows.map(row => join(packages, row.filename))], { timeout: 240000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  assert.equal((await json(join(packageRoot, 'package.json'))).name, core.name);
  const aunRoot = join(root, 'runtime/node_modules/agent-bridge-auncore');
  const meta = await json(join(aunRoot, 'package.json'));
  assert.equal(meta.agentBridge.id, 'aun');
  assert.equal(new (require(join(aunRoot, meta.main)).default)().manifest.id, 'aun');
  report.installed = rows.map(({ name, version, integrity }) => ({ name, version, integrity }));
  await fs.mkdir(plugins);
  await fs.cp(aunRoot, join(plugins, 'aun'), { recursive: true });
  for (const [id, name] of [['abweb', 'agent-bridge-abweb'], ['manager', 'agent-bridge-manager']]) {
    const installed = join(root, 'runtime/node_modules', name), metadata = await json(join(installed, 'package.json'));
    const bundled = await json(join(packageRoot, 'plugins', id, 'package.json'));
    assert.equal(metadata.version, bundled.version);
    assert.equal(new (require(join(installed, metadata.main)).default)().manifest.version, metadata.version);
    await fs.cp(installed, join(plugins, id), { recursive: true });
  }
  assert.equal(meta.version, (await json(join(packageRoot, 'plugins/aun/package.json'))).version);
  await fs.readFile(join(packageRoot, 'docs/安装升级迁移卸载.md'));
  const help = await exec(process.execPath, [join(packageRoot, 'dist/skills/agent-bridge-install/scripts/install.cjs'), '--help']);
  assert.match(help.stdout, /Owner-AID/);
  await fs.mkdir(join(state, 'aun'), { recursive: true });
  await fs.writeFile(join(state, 'aun/config.json'), JSON.stringify({ aun_path: join(root, 'aun'), created_aids: [] }));
  await fs.writeFile(join(state, 'update-policy.json'), JSON.stringify({ mode: 'manual' }));
  await start(); await stop(); await start(); await stop(); report.restartVerified = true;
  const { updateCoreAtStartup } = require(join(packageRoot, 'dist/src-ts/core-updater.js'));
  const original = await json(join(packageRoot, 'package.json'));
  for (const healthy of [false, true]) {
    const previousVersion = core.version.replace(/\d+$/, patch => String(Number(patch) - 1));
    await fs.writeFile(join(packageRoot, 'package.json'), JSON.stringify({ ...original, version: previousVersion }));
    let checks = 0;
    const updated = await updateCoreAtStartup({ packageRoot, stateDir: state,
      npm: async args => {
        if (args[0] === 'view') { assert.equal(args[1], 'agent-bridge-aun@latest'); return JSON.stringify(core.version); }
        assert.ok(args.includes('agent-bridge-aun@' + core.version));
        return (await exec(process.execPath, [npmCli, ...args.map(arg => arg === 'agent-bridge-aun@' + core.version ? join(packages, core.filename) : arg)], { timeout: 240000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })).stdout;
      }, stopDaemon: stop, startDaemon: start,
      waitForHealth: async () => healthy || ++checks > 1,
    });
    assert.equal(updated, healthy);
    assert.equal((await json(join(packageRoot, 'package.json'))).version, healthy ? core.version : previousVersion);
    await stop();
  }
  report.migrationAndRollbackVerified = true;
  assert.deepEqual(await fs.readdir(join(root, 'aun', 'AIDs')).catch(error => { if (error.code === 'ENOENT') return []; throw error; }), [], '验收不创建 AID');
  report.ok = true;
}
main().catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  try { await stop(); } catch (error) { report.cleanupError = error.message; report.ok = false; process.exitCode = 1; }
  try { assert.equal((await fetch('http://127.0.0.1:26107/api/health').then(r => r.json())).status, 'ok'); report.onlineHealthy = true; }
  catch { report.ok = false; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString();
  await fs.mkdir(root, { recursive: true }); await fs.writeFile(join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
});
