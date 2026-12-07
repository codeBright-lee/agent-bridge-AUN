// .246 隔离验收：真实旧更新器升级、两阶段回滚与同版本 daemon 迁移。
// 参数为全新验收目录、包含 candidates.json 和旧 1.0.82 包的产物目录、源码提交。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join, resolve, dirname } = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const exec = promisify(execFile);
const [run, artifacts, sourceCommit] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.match(sourceCommit, /^[a-f0-9]{40}$/);
const root = resolve(run), packages = resolve(artifacts);
assert.equal(existsSync(root), false, '验收目录必须全新');
assert.ok(!root.toLowerCase().startsWith(join(process.env.APPDATA, 'agent-bridge').toLowerCase()), '禁止使用在线数据目录');
assert.ok(!root.toLowerCase().startsWith(join(process.env.APPDATA, 'npm').toLowerCase()), '禁止使用在线安装目录');
const state = join(root, 'state'), plugins = join(root, 'empty-plugins');
const packageRoot = join(root, 'runtime/node_modules/mu-agent-bridge');
const npmCli = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const json = file => fs.readFile(file, 'utf8').then(JSON.parse);
const delay = ms => new Promise(done => setTimeout(done, ms));
const report = { sourceCommit, startedAt: new Date().toISOString(), events: [], isolated: true, ok: false };
let child, base, directoryHolder;
async function start() {
  await fs.rm(join(state, 'daemon-address.json'), { force: true });
  child = spawn(process.execPath, [join(packageRoot, 'dist/src-ts/cli.js'), 'start'], {
    cwd: root, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, AGENT_BRIDGE_CORE_UPDATE_CHILD: '1', AGENT_BRIDGE_STATE_DIR: state,
      AGENT_BRIDGE_PLUGINS_DIR: plugins, AGENT_BRIDGE_PLUGIN_PACKAGES: '', AGENT_BRIDGE_PORT: '0',
      AGENT_BRIDGE_HOST: '127.0.0.1', AGENT_BRIDGE_FALLBACK_PORTS: '', AGENT_BRIDGE_TOKEN: '', AGENT_BRIDGE_PLUGIN_UPDATE_INTERVAL_MS: '3600000' },
  });
  let launchError; child.once('error', error => { launchError = error; });
  for (let n = 0; n < 200; n++) {
    if (launchError || child.exitCode !== null || child.signalCode !== null) throw Error('隔离后台启动失败');
    try {
      const address = await json(join(state, 'daemon-address.json'));
      assert.equal(address.pid, child.pid); assert.notEqual(address.port, 26107);
      base = 'http://127.0.0.1:' + address.port;
      const health = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1500) }).then(r => r.json());
      assert.equal(health.status, 'ok'); assert.equal(health.plugins, 0);
      const metadata = await json(join(packageRoot, 'package.json'));
      report.events.push({ kind: 'start', pid: child.pid, port: address.port, name: metadata.name, version: metadata.version, healthy: true });
      return { pid: child.pid };
    } catch { await delay(250); }
  }
  throw Error('隔离后台健康检查超时');
}
async function stop() {
  const current = child;
  if (!current || current.exitCode !== null || current.signalCode !== null) { child = undefined; return; }
  const exited = new Promise(done => current.once('exit', done));
  try { await fetch(base + '/api/shutdown', { method: 'POST', signal: AbortSignal.timeout(2000) }); } catch {}
  if (!await Promise.race([exited.then(() => true), delay(30000).then(() => false)])) {
    await exec('taskkill.exe', ['/PID', String(current.pid), '/F'], { timeout: 15000, windowsHide: true }); await exited;
  }
  report.events.push({ kind: 'stop', pid: current.pid }); child = undefined;
}
async function checkFiles(row) {
  for (const [file, hash] of Object.entries(row.files)) {
    assert.equal(createHash('sha256').update(await fs.readFile(join(packageRoot, file))).digest('hex'), hash, file);
  }
  return Object.keys(row.files).length;
}
async function main() {
  await fs.mkdir(root); await fs.mkdir(state); await fs.mkdir(plugins);
  await fs.writeFile(join(root, 'package.json'), JSON.stringify({ name: 'mab-legacy-isolated', version: '0.0.0', private: true }));
  await fs.writeFile(join(state, 'update-policy.json'), JSON.stringify({ mode: 'manual' }));
  const rows = await json(join(packages, 'candidates.json'));
  for (const row of rows) assert.equal('sha512-' + createHash('sha512').update(await fs.readFile(join(packages, row.filename))).digest('base64'), row.integrity);
  const legacy = rows.find(row => row.name === 'mu-agent-bridge'), daemon = rows.find(row => row.name === 'agent-bridge-aun');
  assert.equal(legacy.version, daemon.version);
  await exec(process.execPath, [npmCli, 'install', '--prefix', join(root, 'runtime'), '--ignore-scripts', '--no-audit', '--no-fund', join(packages, 'mu-agent-bridge-1.0.82.tgz')], { timeout: 180000, windowsHide: true });
  assert.equal((await json(join(packageRoot, 'package.json'))).version, '1.0.82');
  await fs.writeFile(join(packageRoot, 'local-config.json'), '本地配置保留');
  await fs.writeFile(join(state, 'sentinel.json'), '用户数据保留');
  const oldUpdater = require(join(packageRoot, 'dist/src-ts/core-updater.js')).updateCoreAtStartup;
  async function upgrade(updater, row, rollback) {
    let checks = 0;
    return updater({ packageRoot, stateDir: state,
      npm: async args => {
        if (args[0] === 'view') { assert.equal(args[1], row.name + '@latest'); return JSON.stringify(row.version); }
        assert.ok(args.includes(row.name + '@' + row.version));
        const result = await exec(process.execPath, [npmCli, ...args.map(arg => arg === row.name + '@' + row.version ? join(packages, row.filename) : arg)], { timeout: 180000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
        return result.stdout;
      }, stopDaemon: stop, startDaemon: start,
      waitForHealth: async () => {
        const health = await fetch(base + '/api/health').then(r => r.json()); assert.equal(health.status, 'ok');
        return !rollback || ++checks > 1;
      }, log: (level, message, fields) => report.events.push({ kind: 'update', level, message, fields }),
    });
  }
  await start();
  assert.equal(await upgrade(oldUpdater, legacy, true), false);
  assert.equal((await json(join(packageRoot, 'package.json'))).version, '1.0.82'); report.oldUpdaterRollback = true;
  assert.equal(await upgrade(oldUpdater, legacy, false), true); report.legacyFilesMatched = await checkFiles(legacy);
  assert.equal((await json(join(packageRoot, 'plugins/manager/plugin.json'))).version, rows.find(row => row.name === 'agent-bridge-manager').version);
  report.managerBundled = true;
  directoryHolder = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    cwd: join(packageRoot, 'dist/src-ts'), windowsHide: true, stdio: 'ignore',
  });
  await new Promise((done, reject) => { directoryHolder.once('spawn', done); directoryHolder.once('error', reject); });
  const newUpdater = require(join(packages, 'installed/node_modules/agent-bridge-aun/dist/src-ts/core-updater.js')).updateCoreAtStartup;
  assert.equal(await upgrade(newUpdater, daemon, true), false);
  assert.equal((await json(join(packageRoot, 'package.json'))).name, 'mu-agent-bridge'); report.sameVersionRollback = true;
  assert.equal(await upgrade(newUpdater, daemon, false), true); report.daemonFilesMatched = await checkFiles(daemon);
  assert.equal((await json(join(packageRoot, 'package.json'))).name, 'agent-bridge-aun'); report.sameVersionMigration = true;
  assert.equal(directoryHolder.exitCode, null); report.occupiedDirectoryPreserved = true;
  await stop(); await start(); report.restartVerified = true;
  assert.equal(await fs.readFile(join(packageRoot, 'local-config.json'), 'utf8'), '本地配置保留');
  assert.equal(await fs.readFile(join(state, 'sentinel.json'), 'utf8'), '用户数据保留'); report.userDataPreserved = true;
  report.ok = true;
}
main().catch(error => { report.error = error.message; process.exitCode = 1; }).finally(async () => {
  if (directoryHolder && directoryHolder.exitCode === null) {
    const exited = new Promise(done => directoryHolder.once('exit', done)); directoryHolder.kill(); await exited;
  }
  try { await stop(); report.processStopped = true; } catch (error) { report.ok = false; report.cleanupError = error.message; process.exitCode = 1; }
  try { assert.equal((await fetch('http://127.0.0.1:26107/api/health').then(r => r.json())).status, 'ok'); report.onlineHealthy = true; }
  catch { report.ok = false; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString(); await fs.writeFile(join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report));
});
