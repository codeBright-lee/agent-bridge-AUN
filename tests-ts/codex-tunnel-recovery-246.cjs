// 普通桌面权限验收：node 本脚本 <候选安装目录> <源码提交>；不改在线配置，不停止用户现有 Codex。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID, createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const [directory, sourceCommit] = process.argv.slice(2), root = resolve(directory);
assert.match(sourceCommit || '', /^[a-f0-9]{40}$/, '需要完整源码提交');
assert.equal(process.platform, 'win32', '仅用于 .246 Windows 普通桌面会话');
const modules = join(root, 'node_modules'), pluginRoot = join(modules, 'agent-bridge-codex-tunnel');
const { CodexTunnelPlugin } = require(join(pluginRoot, 'dist/src-ts/plugins/codex-tunnel/index.js'));
const { DesktopProcessManager } = require(join(modules, 'agent-bridge-aun/dist/src-ts/desktop-process-manager.js'));
const { codexTerminalProcesses, closeCodexTerminals } = require(join(pluginRoot, 'dist/src-ts/plugins/codex-tunnel/terminal-process.js'));
const report = { sourceCommit, host: '246', ok: false, checks: [], logs: [], cleanup: [] };
const state = join(root, `recovery-${randomUUID()}`), codexHome = join(homedir(), `.abcr-${randomUUID().slice(0, 8)}`), dataDir = join(state, 'plugin');
const socket = join(codexHome, 'app-server-control/app-server-control.sock');
const live = join(homedir(), '.agent-bridge/state/codex-tunnel');
const invocation = { providerAid: 'recovery-test.agentid.cn', callerAid: 'owner-test.agentid.cn', signal: AbortSignal.timeout(300000) };
const logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, (message, fields) => report.logs.push({ level, message, ...fields })]));
const lifecycle = new AbortController();
const context = { dataDir, config: { codexHome, cwd: state, terminalIdleTimeoutMs: 0, timeoutMs: 120000 }, desktopStartup: 'connect-only',
  desktop: new DesktopProcessManager().forPlugin(lifecycle.signal, () => {}), signal: lifecycle.signal, logger };
let plugin, threadId, before, bindingBeforeRestart;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const snapshot = async () => Promise.all(['config.json', 'bindings.json'].map(async name => [name, hash(await fs.readFile(join(live, name)))]));
async function native(path, params) {
  const ability = plugin.abilities.find(item => item.definition.path === path);
  assert.ok(ability, `缺少能力 ${path}`);
  return ability.handler(params, { ...invocation, path });
}
async function codex(args) {
  const script = "$ErrorActionPreference='Stop';$exe=Get-Command codex.exe,codex.cmd -ErrorAction SilentlyContinue|Select-Object -First 1;if(-not $exe){throw 'CODEX_EXECUTABLE_NOT_FOUND'};& $exe.Source " + args.map(arg => "'" + arg.replace(/'/g, "''") + "'").join(' ') + ';exit $LASTEXITCODE';
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env: { ...process.env, CODEX_HOME: codexHome }, timeout: 30000, windowsHide: true });
}
(async () => {
  before = await snapshot();
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(codexHome, { recursive: true });
  const account = (await run('whoami.exe', [])).stdout.trim();
  await run('icacls.exe', [codexHome, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`]);
  for (const name of ['config.toml', 'auth.json']) await fs.copyFile(join(homedir(), '.codex', name), join(codexHome, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  report.cliVersion = (await codex(['--version'])).stdout.trim();
  plugin = new CodexTunnelPlugin();
  await plugin.activate(context);
  assert.equal((await plugin.health()).status, 'degraded');
  await plugin.health();
  await assert.rejects(fs.stat(socket), { code: 'ENOENT' });
  report.checks.push('自动激活与健康检查不创建原生服务');
  const created = await native('agent/task/new', {}); threadId = report.threadId = created.sessionId;
  assert.equal((await plugin.health()).status, 'ready');
  const marker = `RECOVERY_${randomUUID().replaceAll('-', '')}`;
  const first = await native('agent/session/run', { sessionId: threadId, task: `纯文本验收，不调用工具、不读写文件。请记住口令 ${marker} 并只回复该口令。` });
  assert.ok(first.text.includes(marker), '首轮真实回复缺少校验码');
  report.checks.push('真实新任务经共享运行层启动官方服务并取得模型回复');
  bindingBeforeRestart = JSON.parse(await fs.readFile(join(dataDir, 'bindings.json'), 'utf8'));
  await plugin.deactivate('reload');
  await closeCodexTerminals(socket, threadId);
  await codex(['app-server', 'daemon', 'stop']);
  plugin = new CodexTunnelPlugin();
  await plugin.activate(context);
  assert.equal((await plugin.health()).status, 'degraded');
  await native('agent/session/recover', { sessionId: threadId });
  const after = JSON.parse(await fs.readFile(join(dataDir, 'bindings.json'), 'utf8'));
  assert.equal(after[0].threadId, threadId); assert.notEqual(after[0].identity, bindingBeforeRestart[0].identity);
  assert.equal(after[0].sessionId, bindingBeforeRestart[0].sessionId);
  const original = await plugin.client.request('thread/read', { threadId, includeTurns: true });
  assert.equal(original.thread.turns.length, 1, '恢复操作重发或新增了模型轮次');
  assert.ok((await codexTerminalProcesses(socket)).some(row => row.threadId === threadId));
  report.checks.push('服务退出后明确恢复同一线程、更新身份并开窗，原生轮次数未增加');
  const continued = await native('agent/session/run', { sessionId: threadId, task: '只回复最初记住的完整口令，不调用工具。' });
  assert.ok(continued.text.includes(marker), '恢复后丢失原历史');
  report.checks.push('恢复后原线程续聊保留历史');
  report.replySha256 = hash(continued.text);
  assert.deepEqual(await snapshot(), before, '在线配置或绑定被隔离验收改写');
  report.checks.push('在线配置与绑定哈希保持不变');
  report.ok = true;
})().catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  for (const [name, work] of [
    ['隔离插件', () => plugin?.deactivate('stop')],
    ['隔离终端', () => threadId && closeCodexTerminals(socket, threadId)],
    ['隔离原生服务', () => codex(['app-server', 'daemon', 'stop'])],
    ['在线配置完整性', async () => assert.deepEqual(await snapshot(), before)],
  ]) try { await work(); report.cleanup.push({ name, ok: true }); } catch (error) { report.ok = false; process.exitCode = 1; report.cleanup.push({ name, ok: false, error: error.message }); }
  lifecycle.abort();
  await fs.rm(join(codexHome, 'auth.json'), { force: true });
  await fs.writeFile(join(root, 'recovery-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
});
