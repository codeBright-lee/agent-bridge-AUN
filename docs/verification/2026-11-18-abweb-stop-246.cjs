// 使用候选安装包启动隔离后台，仅退出测试副本实际创建的 WorkBuddy。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function processes() {
  const script = "$ErrorActionPreference='Stop';@(Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'WorkBuddy.exe' } | ForEach-Object { [pscustomobject]@{pid=$_.ProcessId;path=$_.ExecutablePath;cdp=[bool]($_.CommandLine -match '--remote-debugging-(?:port|address)');root=[bool]($_.CommandLine -notmatch '--type=|app.asar') } }) | ConvertTo-Json -Compress";
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000 });
  const value = stdout.trim() ? JSON.parse(stdout) : [];
  return Array.isArray(value) ? value : [value];
}
async function until(action, message, timeout = 40000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await action();
    if (result) return result;
    await sleep(100);
  }
  throw Error(message);
}
async function main() {
  assert.equal(process.platform, 'win32', '此验收必须运行于 Windows');
  const root = path.resolve(process.argv[2]);
  const candidate = path.join(root, 'install/node_modules/mu-agent-daemon');
  const meta = JSON.parse(await fs.readFile(path.join(candidate, 'package.json'), 'utf8'));
  assert.match(meta.version, /-test\./, '必须使用 test 候选包');
  const before = await processes();
  const installedExecutable = before.find(p => p.root)?.path;
  assert.ok(installedExecutable, '需先找到本机安装的 WorkBuddy');
  const desktopCopy = path.join(root, 'desktop-copy');
  await fs.cp(path.dirname(installedExecutable), desktopCopy, { recursive: true });
  const executable = path.join(desktopCopy, path.basename(installedExecutable));
  const isTestDesktop = process => process.path?.toLowerCase() === executable.toLowerCase();
  assert.equal(before.filter(isTestDesktop).length, 0, '测试目录已有桌面进程，请先核对归属');
  const plugins = path.join(root, 'test-plugins');
  const state = path.join(root, 'isolated-state');
  await fs.mkdir(plugins, { recursive: true });
  await fs.mkdir(path.join(state, 'workbuddy'), { recursive: true });
  for (const id of ['abweb', 'workbuddy']) await fs.cp(path.join(candidate, 'plugins', id), path.join(plugins, id), { recursive: true });
  const marker = path.join(root, 'unexpected-zcode-start');
  const zcode = path.join(plugins, 'zcode');
  await fs.mkdir(zcode, { recursive: true });
  await fs.writeFile(path.join(zcode, 'plugin.json'), JSON.stringify({ id: 'zcode', version: '1.0.0', entry: 'index.js', apiVersion: '1', capabilities: ['chat'] }));
  await fs.writeFile(path.join(zcode, 'index.js'), `module.exports={activate:async()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'错误启动'),deactivate:async()=>{},health:async()=>({status:'ready'})};`);
  const cdpPort = await freePort();
  const port = await freePort();
  await fs.writeFile(path.join(state, 'workbuddy/config.json'), JSON.stringify({ executablePath: executable, transport: 'cdp', autoStart: true, cdpPort, dailyPoints: false, startupTimeoutMs: 30000 }));
  await fs.writeFile(path.join(state, 'update-policy.json'), JSON.stringify({ mode: 'manual' }));
  const env = { ...process.env, AGENT_BRIDGE_STATE_DIR: state, AGENT_BRIDGE_PLUGINS_DIR: plugins, AGENT_BRIDGE_PORT: String(port), AGENT_BRIDGE_WORKBUDDY_CDP_PORT: String(cdpPort) };
  const result = { sourceCommit: meta.mabVerification.sourceCommit, version: meta.version, startedAt: new Date().toISOString(), steps: [], ok: false };
  const child = spawn(process.execPath, [path.join(candidate, 'dist/src-ts/cli.js'), '--serve'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const base = `http://127.0.0.1:${port}`;
  const api = async (url, method = 'GET') => {
    const response = await fetch(base + url, { method, signal: AbortSignal.timeout(45000) });
    const value = await response.json();
    assert.ok(response.ok, `${url}：${JSON.stringify(value)}`);
    return value;
  };
  const status = async () => (await api('/api/plugins')).plugins;
  const preserved = async () => {
    const current = await processes();
    for (const process of before.filter(p => p.root)) assert.ok(current.some(p => p.pid === process.pid), `原有用户进程 ${process.pid} 不应退出`);
    return current;
  };
  try {
    await until(async () => {
      if (child.exitCode !== null) throw Error(`候选后台退出：${output}`);
      try { return (await status()).find(p => p.id === 'workbuddy' && p.status === 'starting'); }
      catch (error) { if (error.cause?.code === 'ECONNREFUSED') return false; throw error; }
    }, '未捕获 WorkBuddy 初始启动状态');
    await api('/api/plugins/workbuddy/stop', 'POST');
    await until(async () => (await status()).find(p => p.id === 'zcode' && p.status === 'disabled'), '停止未取消后续桌面启动');
    assert.equal(await fs.stat(marker).then(() => true, () => false), false);
    await preserved();
    result.steps.push({ name: '初始启动停止并取消后续桌面队列', ok: true });

    await api('/api/plugins/workbuddy/start', 'POST');
    assert.equal((await status()).find(p => p.id === 'workbuddy').status, 'ready');
    const owned = (await preserved()).filter(p => p.cdp && isTestDesktop(p));
    assert.ok(owned.length, '显式启动没有创建隔离 CDP 桌面');
    await api('/api/plugins/workbuddy/reload', 'POST');
    assert.equal((await status()).find(p => p.id === 'workbuddy').status, 'ready');
    await api('/api/plugins/workbuddy/stop', 'POST');
    await until(async () => !(await processes()).some(p => owned.some(old => old.pid === p.pid)), '重载后停止未退出托管 exe');
    await preserved();
    result.steps.push({ name: '显式启动、重载、停止后退出托管 exe', pids: owned.map(p => p.pid), ok: true });
    await sleep(3000);
    assert.equal((await status()).find(p => p.id === 'workbuddy').status, 'disabled');
    assert.equal((await preserved()).filter(isTestDesktop).length, 0);
    assert.ok(!output.includes('plugin failed: workbuddy'), '手动取消启动不应误报插件启动失败');
    result.steps.push({ name: '停止后未自行恢复且原有用户进程保留', ok: true });
    result.ok = true;
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
    try { await api('/api/plugins/workbuddy/stop', 'POST'); } catch {}
    try { await api('/api/shutdown', 'POST'); } catch {}
    await Promise.race([exited, sleep(5000)]);
    if (child.exitCode === null) child.kill();
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(root, 'daemon.log'), output);
    await fs.writeFile(path.join(root, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
