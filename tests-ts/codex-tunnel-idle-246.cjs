// 在 .246 普通桌面用户会话运行：node 本文件 安装目录 源码提交 [Codex 可执行文件]；只使用独立后台和本轮终端。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { join, dirname, resolve } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const run = promisify(execFile), sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const [install, sourceCommit, codexExecutable] = process.argv.slice(2);
assert.ok(install && sourceCommit, '需要隔离安装目录和源码提交');
assert.equal(process.platform, 'win32', '本脚本用于 Windows 真机验收');
const pkg = join(resolve(install), 'node_modules/agent-bridge-codex-tunnel');
const { CodexTunnelPlugin } = require(join(pkg, 'dist/src-ts/plugins/codex-tunnel/index.js'));
const { CodexAppServerClient } = require(join(pkg, 'dist/src-ts/plugins/codex-tunnel/app-server-client.js'));
const { codexTerminalProcesses, closeCodexTerminals } = require(join(pkg, 'dist/src-ts/plugins/codex-tunnel/terminal-process.js'));
const root = join(resolve(install), 'real'), codexHome = join(homedir(), `.codex-idle-${randomUUID().slice(0, 8)}`), socketPath = join(codexHome, 'control.sock');
const report = { sourceCommit, version: require(join(pkg, 'package.json')).version, host: '246', ok: false, logs: [] };
let backend, probe, server, serverLog, manualHost;
const ps = value => `'${value.replace(/'/g, "''")}'`;
async function waitFor(work, label, timeoutMs = 90000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const result = await work(); if (result) return result; await sleep(500); }
  throw new Error(`等待超时：${label}`);
}
(async () => {
  await fs.mkdir(root, { recursive: false }); await fs.mkdir(codexHome);
  const account = (await run('whoami.exe', [])).stdout.trim();
  await run('icacls.exe', [codexHome, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`]);
  // 在线 socket 位于单独目录，但实际加载的是用户 .codex 配置；不能把 socket 目录当配置根。
  for (const name of ['config.toml', 'auth.json']) await fs.copyFile(join(homedir(), '.codex', name), join(codexHome, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (codexExecutable) process.env.PATH = `${dirname(resolve(codexExecutable))};${process.env.PATH ?? ''}`;
  const command = codexExecutable ? resolve(codexExecutable) : (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Command codex.exe,codex.cmd -ErrorAction SilentlyContinue|Select-Object -First 1).Source'])).stdout.trim();
  assert.ok(command, '未找到 Codex');
  const cli = command.toLowerCase().endsWith('.cmd') ? [process.execPath, join(dirname(command), 'node_modules/@openai/codex/bin/codex.js')] : [command];
  report.cliVersion = (await run(cli[0], [...cli.slice(1), '--version'])).stdout.trim();
  serverLog = createWriteStream(join(root, 'server.log'));
  server = spawn(cli[0], [...cli.slice(1), 'app-server', '--listen', `unix://${socketPath}`], { env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  server.stdout.pipe(serverLog); server.stderr.pipe(serverLog); server.on('error', error => { report.serverError = error.message; });
  probe = new CodexAppServerClient({ socketPath, timeoutMs: 120000 });
  await waitFor(async () => { try { await probe.connect(); delete report.connectionError; return true; } catch (error) { report.connectionError = error.message; return false; } }, '独立 Codex 后台', 30000);
  backend = new CodexTunnelPlugin();
  const logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, (text, data) => report.logs.push({ level, text, ...data })]));
  const dataDir = join(root, 'plugin'), cwd = join(root, 'workspace'); await fs.mkdir(cwd);
  // 先停用清理，准备好两个真实终端后再重载到短周期，避免启动过程影响验收。
  await backend.activate({ dataDir, config: { socketPath, codexHome, cwd, terminalIdleTimeoutMs: 0 }, logger });
  const invocation = { signal: AbortSignal.timeout(180000), providerAid: 'idle-test.agentid.cn', callerAid: 'owner-test.agentid.cn' };
  const selected = await backend.abilities.find(item => item.definition.path === 'agent/task/new').handler({}, invocation);
  const threadId = report.threadId = selected.sessionId;
  const marker = `IDLE_${randomUUID().replaceAll('-', '')}`;
  const first = await backend.handle({ sessionId: 'idle-real', newSession: true, task: `这是纯文本验收，不调用工具、不读写文件。记住 ${marker}，只回复该口令。`, signal: AbortSignal.timeout(180000) });
  assert.ok(first.text.includes(marker), '首轮真实回复缺少校验码'); report.firstReply = true;
  const before = await fs.readFile(join(dataDir, 'bindings.json'));
  const manual = `Start-Transcript -LiteralPath ${ps(join(root, 'manual.log'))}|Out-Null;$Host.UI.RawUI.WindowTitle='手动终端隔离验收';& ${ps(command)} '-c' 'check_for_update_on_startup=false' '-c' 'tui.resume_cwd="session"' '-a' 'never' '-s' 'danger-full-access' '--remote' ${ps(`unix://${socketPath}`)} 'resume' ${ps(threadId)};$code=$LASTEXITCODE;Stop-Transcript|Out-Null;exit $code`;
  // 直接 spawn 并重定向标准输入会使原生 TUI 退出；让 PowerShell 创建真实控制台。
  const manualLaunch = `$p=Start-Process powershell.exe -ArgumentList '-NoLogo','-NoProfile','-EncodedCommand','${Buffer.from(manual, 'utf16le').toString('base64')}' -PassThru;@{pid=$p.Id;start=$p.StartTime.ToFileTimeUtc().ToString()}|ConvertTo-Json -Compress`;
  manualHost = JSON.parse((await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(manualLaunch, 'utf16le').toString('base64')], { env: { ...process.env, CODEX_HOME: codexHome }, windowsHide: true })).stdout.replace(/^\uFEFF/, ''));
  const processes = await waitFor(async () => { const rows = report.before = await codexTerminalProcesses(socketPath); return rows.some(row => row.managed) && rows.some(row => !row.managed) ? rows : undefined; }, '受管终端和同线程手动终端');
  report.before = processes;
  assert.ok(processes.every(row => row.threadId === threadId), '隔离 socket 中存在其它线程');
  await backend.deactivate('reload');
  await backend.activate({ dataDir, config: { socketPath, codexHome, cwd, terminalIdleTimeoutMs: 3000 }, logger });
  const remaining = await waitFor(async () => { const rows = await codexTerminalProcesses(socketPath); return !rows.some(row => row.managed) ? rows : undefined; }, '自动关闭受管终端');
  for (const row of processes.filter(row => !row.managed)) assert.ok(remaining.some(item => item.pid === row.pid && item.start === row.start), '用户手动终端被自动关闭');
  assert.ok(remaining.length, '同线程手动终端没有保留'); report.manualPreserved = true; report.after = remaining;
  assert.deepEqual(await fs.readFile(join(dataDir, 'bindings.json')), before, '自动清理改变了会话绑定');
  // 只清理本脚本独立 socket 的手动验收终端，再验证无窗口时恢复原会话。
  await closeCodexTerminals(socketPath, threadId);
  const continued = await backend.handle({ sessionId: 'idle-real', task: '只回复最初记住的完整口令，不调用工具。', signal: AbortSignal.timeout(180000) });
  assert.ok(continued.text.includes(marker), '关窗后没有恢复原会话历史');
  assert.deepEqual(await fs.readFile(join(dataDir, 'bindings.json')), before, '续聊替换了原会话绑定');
  report.resumed = (await codexTerminalProcesses(socketPath)).some(row => row.threadId === threadId && row.managed);
  assert.ok(report.resumed, '续聊没有恢复原线程终端'); report.historyPreserved = true;
  await waitFor(async () => !(await codexTerminalProcesses(socketPath)).length, '续聊后再次自动清理');
  report.ok = true;
})().catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  if (!report.ok) report.manualOutput = await fs.readFile(join(root, 'manual.log'), 'utf8').catch(() => '尚未生成终端日志');
  await backend?.deactivate('stop');
  if (report.threadId) await closeCodexTerminals(socketPath, report.threadId).catch(error => { report.cleanupError = error.message; });
  probe?.close();
  if (manualHost) {
    const cleanup = `$ProgressPreference='SilentlyContinue';$p=Get-Process -Id ${manualHost.pid} -ErrorAction SilentlyContinue;if($p -and $p.StartTime.ToFileTimeUtc().ToString() -eq '${manualHost.start}'){Stop-Process -InputObject $p};exit 0`;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(cleanup, 'utf16le').toString('base64')], { windowsHide: true }).catch(error => { report.manualCleanupError = error.message; });
  }
  if (server && server.exitCode === null) await run('taskkill.exe', ['/PID', String(server.pid), '/T', '/F']).catch(() => {});
  serverLog?.end();
  await fs.rm(codexHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(error => { report.homeCleanupError = error.message; });
  await fs.writeFile(join(root, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
});
