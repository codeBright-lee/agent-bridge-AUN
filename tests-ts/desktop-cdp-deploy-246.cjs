// .246 候选部署：先校验冻结归档，按目录切换保留旧载荷，失败恢复原版本；不发布 npm。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync, openSync, closeSync } = require('node:fs');
const { join, resolve, dirname, sep } = require('node:path');
const { homedir, tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const save = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
const pause = ms => new Promise(done => setTimeout(done, ms));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function checkDependencyLayout(root) {
  const metadata = await read(join(root, 'package.json'));
  for (const name of Object.keys(metadata.dependencies ?? {})) {
    const dependency = await fs.realpath(join(root, 'node_modules', name)).catch(() => undefined);
    assert.ok(dependency?.startsWith(resolve(root, 'node_modules') + sep), `${metadata.name} 的依赖 ${name} 未随载荷携带，请使用 --install-strategy=nested 安装候选`);
    assert.equal((await read(join(dependency, 'package.json'))).name, name);
  }
}

async function preserveCorePlugins(current, staged) {
  const bundled = join(current, 'plugins');
  if (!existsSync(bundled)) return;
  assert.equal(existsSync(join(staged, 'plugins')), false, '候选已含插件目录，停止覆盖并先核对迁移方案');
  // 旧后台仍可能携带未迁入独立包的网页插件，核心归档不拥有这些文件。
  await fs.cp(bundled, join(staged, 'plugins'), { recursive: true });
}

async function syncPayload(source, target) {
  const info = await fs.lstat(source);
  assert.equal(info.isSymbolicLink(), false, '候选载荷不得包含外部链接');
  if (info.isDirectory()) {
    await fs.mkdir(target, { recursive: true });
    const entries = await fs.readdir(source);
    for (const name of entries) await syncPayload(join(source, name), join(target, name));
    for (const name of await fs.readdir(target)) if (!entries.includes(name)) await fs.rm(join(target, name), { recursive: true, force: true });
    return;
  }
  const content = await fs.readFile(source);
  const previous = await fs.readFile(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (previous?.equals(content)) return;
  // 相同辅助程序可能正被桌面映射；仅替换有变化的文件，不触碰一致的程序。
  const temporary = target + `.candidate-${process.pid}`;
  try { await fs.writeFile(temporary, content); await fs.rename(temporary, target); }
  finally { await fs.rm(temporary, { force: true }); }
}

async function selfTest() {
  const root = await fs.mkdtemp(join(tmpdir(), 'cdp-payload-check-'));
  try {
    const source = join(root, 'new'), target = join(root, 'current'), backup = join(root, 'old');
    await fs.mkdir(source); await fs.mkdir(target);
    await fs.writeFile(join(source, 'helper.exe'), '相同程序'); await fs.writeFile(join(target, 'helper.exe'), '相同程序');
    await fs.writeFile(join(source, 'code.js'), '新版'); await fs.writeFile(join(target, 'code.js'), '旧版');
    await fs.mkdir(join(target, 'plugins', 'abweb'), { recursive: true });
    await fs.writeFile(join(target, 'plugins', 'abweb', 'plugin.json'), '原网页插件');
    await fs.writeFile(join(target, 'retired.js'), '已退役'); await fs.cp(target, backup, { recursive: true });
    const stamp = (await fs.stat(join(target, 'helper.exe'))).mtimeMs;
    await preserveCorePlugins(target, source);
    await assert.rejects(preserveCorePlugins(target, source), /候选已含插件目录/);
    await syncPayload(source, target);
    assert.equal(await fs.readFile(join(target, 'code.js'), 'utf8'), '新版');
    assert.equal(await fs.readFile(join(target, 'plugins', 'abweb', 'plugin.json'), 'utf8'), '原网页插件');
    assert.equal(existsSync(join(target, 'retired.js')), false);
    assert.equal((await fs.stat(join(target, 'helper.exe'))).mtimeMs, stamp);
    await syncPayload(backup, target);
    assert.equal(await fs.readFile(join(target, 'code.js'), 'utf8'), '旧版');
    assert.equal(await fs.readFile(join(target, 'retired.js'), 'utf8'), '已退役');
    const installed = join(root, 'install/app/node_modules/agent-bridge-aun');
    await fs.mkdir(installed, { recursive: true });
    await fs.mkdir(join(root, 'install/node_modules/probe'), { recursive: true });
    await fs.writeFile(join(root, 'install/node_modules/probe/index.js'), 'module.exports = 42;');
    await save(join(root, 'install/node_modules/probe/package.json'), { name: 'probe', exports: { import: './index.js' } });
    await save(join(installed, 'package.json'), { name: '验收载荷', dependencies: { probe: '*' } });
    await assert.rejects(checkDependencyLayout(installed), /未随载荷携带/);
    await fs.mkdir(join(installed, 'node_modules'), { recursive: true });
    await fs.cp(join(root, 'install/node_modules/probe'), join(installed, 'node_modules/probe'), { recursive: true });
    await fs.cp(installed, join(root, 'isolated'), { recursive: true });
    await checkDependencyLayout(join(root, 'isolated'));
    assert.equal(execFileSync(process.execPath, ['-e', 'import("probe").then(value => process.stdout.write(String(value.default)))'], {
      cwd: join(root, 'isolated'), env: { ...process.env, NODE_PATH: '' }, encoding: 'utf8',
    }), '42', '隔离后台必须仅依赖随载荷复制的模块');
    console.log('载荷差异切换及回滚自检通过');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

async function check(directory, manifest) {
  assert.match(manifest.sourceCommit, /^[a-f0-9]{40}$/);
  for (const item of manifest.packages) {
    const root = join(directory, 'node_modules', item.name), meta = await read(join(root, 'package.json'));
    assert.equal(meta.name, item.name); assert.equal(meta.version, item.version);
    for (const file of item.files) assert.equal(hash(await fs.readFile(join(root, file.path))), file.sha256, `${item.name}/${file.path} 完整性不符`);
    if (item.name !== 'agent-bridge-aun') {
      const plugin = await read(join(root, meta.agentBridge.plugin));
      const entry = require(join(root, plugin.entry));
      const instance = new entry.default();
      assert.equal(instance.manifest.version, meta.version);
    }
  }
  const build = await read(join(directory, 'node_modules/agent-bridge-aun/dist/src-ts/build-source.json'));
  assert.equal(build.commit, manifest.sourceCommit); assert.equal(build.dirty, false);
}

async function waitHealth(state, pid) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    try {
      const address = await read(join(state, 'daemon-address.json'));
      if (address.pid === pid) {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/health`, { signal: AbortSignal.timeout(1500) });
        if (response.ok && (await response.json()).status === 'ok') return address;
      }
    } catch { /* 仅等待本轮后台的只读健康回执。 */ }
    await pause(300);
  }
  throw new Error('隔离后台健康检查超时');
}

async function isolated(run, installed, candidate, manifest) {
  const root = join(run, 'rollback-check'), state = join(root, 'state'), target = join(root, 'app/node_modules/agent-bridge-aun');
  const backup = join(root, 'old-core');
  await fs.mkdir(dirname(target), { recursive: true });
  await fs.mkdir(state, { recursive: true });
  await fs.mkdir(join(root, 'plugins'), { recursive: true });
  await fs.cp(installed, target, { recursive: true });
  let child, address;
  const start = async () => {
    const fd = openSync(join(root, 'daemon.log'), 'a');
    try {
      child = spawn(process.execPath, [join(target, 'dist/src-ts/cli.js'), 'start'], {
        env: { ...process.env, NODE_PATH: '', AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PLUGINS_DIR: join(root, 'plugins'), AGENT_BRIDGE_HOST: '127.0.0.1', AGENT_BRIDGE_PORT: '0', AGENT_BRIDGE_TOKEN: '', AGENT_BRIDGE_CORE_UPDATE_CHILD: '1' },
        stdio: ['ignore', fd, fd], windowsHide: true,
      });
    } finally { closeSync(fd); }
    address = await waitHealth(state, child.pid);
  };
  const stop = async () => {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(done => child.once('exit', done));
    try { await fetch(`http://127.0.0.1:${address.port}/api/shutdown`, { method: 'POST', signal: AbortSignal.timeout(3000) }); } catch { /* 超时只终止本轮隔离进程。 */ }
    const ended = await Promise.race([exited.then(() => true), pause(5000).then(() => false)]);
    if (!ended) { child.kill(); await exited; }
  };
  try {
    await start(); await stop();
    await fs.cp(target, backup, { recursive: true });
    await syncPayload(candidate, target);
    await start(); await stop();
    // 模拟新版健康验收不通过，真实恢复旧目录并重新启动旧后台。
    await syncPayload(backup, target);
    await start();
    const oldVersion = (await read(join(target, 'package.json'))).version;
    await stop();
    await syncPayload(candidate, target);
    await start(); await stop(); await start();
    assert.equal((await read(join(target, 'dist/src-ts/build-source.json'))).commit, manifest.sourceCommit);
    return { ok: true, previousVersion: oldVersion, candidateVersion: (await read(join(candidate, 'package.json'))).version, checks: ['原后台健康', '候选后台健康', '失败恢复旧版并健康', '再次升级并重启健康'] };
  } finally { await stop(); }
}

async function deploy(run, directory, manifest) {
  assert.equal(process.platform, 'win32');
  const user = join(homedir(), '.agent-bridge'), install = join(process.env.LOCALAPPDATA, 'mu-agent-bridge');
  const state = join(user, 'state'), target = join(install, 'app/node_modules/agent-bridge-aun');
  const candidate = join(directory, 'node_modules/agent-bridge-aun');
  const { paths, Journal, saveJson } = require(join(candidate, 'dist/installer/node/common.js'));
  const { WindowsBridge } = require(join(candidate, 'dist/installer/node/windows.js'));
  const { acquireCoreUpdateLock } = require(join(candidate, 'dist/installer/node/core-update-lock.js'));
  const context = paths(install), worker = new WindowsBridge(context, new Journal(context));
  const token = (await fs.readFile(join(user, 'token.txt'), 'utf8')).trim();
  const api = async (path, method = 'GET', body) => {
    const response = await fetch('http://127.0.0.1:26107' + path, { method, signal: AbortSignal.timeout(180000), headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const value = await response.json(); assert.ok(response.ok, `${path}：${JSON.stringify(value)}`); return value;
  };
  const ready = async ids => {
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      const plugins = (await api('/api/plugins')).plugins;
      if (ids.every(id => plugins.some(item => item.id === id && item.status === 'ready'))) return plugins;
      await pause(1500);
    }
    throw new Error('受影响插件启动未就绪，停止后续验收');
  };
  const report = { sourceCommit: manifest.sourceCommit, published: false, startedAt: new Date().toISOString(), checks: [] };
  const release = await acquireCoreUpdateLock(join(user, 'core-update.lock'));
  try {
    try { await api('/api/health'); }
    catch { await worker.start(); report.checks.push('通过候选维护入口恢复原后台，保留桌面并避免重复自升级'); }
    assert.equal((await api('/api/health')).status, 'ok');
    report.rollback = await isolated(run, target, candidate, manifest);
    await save(join(run, 'deployment.json'), report);
    const configPath = join(state, 'aun/config.json'), configBefore = await fs.readFile(configPath);
    const bundlePath = join(install, 'bundle.json'), bundle = await fs.readFile(bundlePath);
    const fresh = join(run, 'fresh-core'), old = join(run, 'original-core');
    await fs.cp(candidate, fresh, { recursive: true });
    await preserveCorePlugins(target, fresh);
    await fs.cp(target, old, { recursive: true });
    const installed = (await api('/api/plugins')).plugins;
    report.plugins = [];
    const switches = [];
    for (const item of manifest.packages.filter(item => item.name !== 'agent-bridge-aun')) {
      const id = item.name.slice('agent-bridge-'.length);
      const previous = installed.find(plugin => plugin.id === id);
      if (!previous) { report.plugins.push({ id, skipped: '本机未安装，保留原安装范围' }); continue; }
      const prefix = join(state, 'npm', item.name);
      assert.equal(resolve(previous.path).toLowerCase(), resolve(prefix, 'node_modules', item.name).toLowerCase(), '只切换已登记的受管插件');
      const staging = join(run, 'fresh-' + id), backup = join(run, 'original-' + id);
      await fs.mkdir(join(staging, 'node_modules'), { recursive: true });
      await fs.cp(join(directory, 'node_modules', item.name), join(staging, 'node_modules', item.name), { recursive: true });
      await fs.cp(prefix, backup, { recursive: true });
      switches.push({ prefix, staging, backup, moved: false, switched: false });
      report.plugins.push({ id, previousVersion: previous.version, version: item.version });
    }
    let stopped = false, switched = false;
    try {
      await worker.stop(false, undefined, 'upgrade');
      stopped = true; switched = true;
      await syncPayload(fresh, target);
      // 保留旧目录内仍被桌面进程映射的辅助程序，不删除或终止这些客户端。
      for (const item of switches) {
        item.switched = true;
        await syncPayload(item.staging, item.prefix);
      }
      const core = manifest.packages.find(item => item.name === 'agent-bridge-aun');
      await saveJson(bundlePath, { ...JSON.parse(bundle), version: core.version, coreSourceCommit: manifest.sourceCommit, coreIntegrity: core.integrity });
      await worker.start();
      assert.equal((await api('/api/health')).status, 'ok');
      await ready(report.plugins.filter(item => !item.skipped).map(item => item.id));
      report.checks.push('正式后台候选切换并通过健康检查');
    } catch (error) {
      if (switched) await worker.stop(false, undefined, true);
      for (const item of [...switches].reverse()) {
        if (item.switched) await syncPayload(item.backup, item.prefix);
      }
      if (switched) { await syncPayload(old, target); await fs.writeFile(bundlePath, bundle); }
      if (stopped) await worker.start();
      throw error;
    }
    for (const item of report.plugins.filter(item => !item.skipped)) item.health = await api(`/api/plugins/${item.id}/health`);
    assert.deepEqual(await fs.readFile(configPath), configBefore, '不得改写原有 AUN 身份或绑定配置');
    await worker.stop(false, undefined, 'upgrade'); await worker.start();
    await ready(report.plugins.filter(item => !item.skipped).map(item => item.id));
    report.health = await api('/api/health');
    report.checks.push('插件候选已安装、原 AUN 配置不变、正式后台重启健康');
    report.ok = true;
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally { await release(); report.finishedAt = new Date().toISOString(); await save(join(run, 'deployment.json'), report); }
  console.log(JSON.stringify(report));
}

async function main() {
  const [mode, artifacts, directory, run] = process.argv.slice(2);
  if (mode === 'self-test') return selfTest();
  assert.ok(['check', 'deploy'].includes(mode), '用法：check|deploy <归档目录> <已安装候选目录> [独立验收目录]');
  const manifest = await read(join(resolve(artifacts), 'manifest.json'));
  for (const item of manifest.packages) assert.equal(hash(await fs.readFile(join(artifacts, item.file))), item.sha256);
  await check(resolve(directory), manifest);
  if (mode === 'check') return console.log(JSON.stringify({ ok: true, sourceCommit: manifest.sourceCommit, packageCount: manifest.packages.length }));
  for (const item of manifest.packages) await checkDependencyLayout(join(resolve(directory), 'node_modules', item.name));
  assert.ok(run && !existsSync(run), '验收目录必须全新'); await fs.mkdir(run, { recursive: true });
  await deploy(resolve(run), resolve(directory), manifest);
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
