// Windows 真机验收：从 Session 0 恢复空闲 DSH，保留用户目录与原生会话，不发送聊天消息。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createServer } = require('node:http');

const candidate = resolve(process.argv[2]), output = resolve(process.argv[3]);
const desktop = require(join(candidate, 'dist/src-ts/plugins/desktop-launch.js'));
const { DesktopProcessManager } = require(join(candidate, 'dist/src-ts/desktop-process-manager.js'));
const { DshCdpClient } = require(join(candidate, 'dist/src-ts/plugins/dsh/cdp-client.js'));
const report = { sourceCommit: process.argv[4], ok: false, checks: [] };
let original, touched = false, client, blocker;

async function processes() {
  const script = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object {$_.Name -eq 'DeepSeek Harness.exe' -or $_.ProcessId -eq " + process.pid + "} | Select-Object ProcessId,ParentProcessId,SessionId,ExecutablePath,CommandLine)";
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000 });
  return JSON.parse(stdout.trim());
}
async function idle() {
  const state = await client.state();
  assert.equal(state.busy, false, 'DSH 正在执行任务，停止验收');
  assert.equal(state.editorText, '', 'DSH 有草稿，停止验收');
  assert.equal(state.pendingAttachments.length, 0, 'DSH 有附件，停止验收');
  assert.equal(await client.question(state.sessionId), null, 'DSH 有待确认交互，停止验收');
  return state.sessionId;
}
async function main() {
  await fs.mkdir(output, { recursive: true });
  const all = await processes();
  report.callerSession = all.find(item => item.ProcessId === process.pid)?.SessionId;
  assert.equal(report.callerSession, 0, '必须从非交互 Session 0 发起验收');
  const matches = all.filter(item => item.ExecutablePath?.endsWith('DeepSeek Harness.exe'));
  const roots = matches.filter(item => !matches.some(parent => parent.ProcessId === item.ParentProcessId));
  assert.equal(roots.length, 1, '必须恰有一个 DSH 主进程');
  const before = roots[0], command = before.CommandLine;
  const port = Number(command.match(/--remote-debugging-port=(\d+)/)?.[1]);
  assert.ok(port > 0 && port <= 65535);
  const args = command.slice(command.indexOf('"', 1) + 1).trim().split(/\s+/);
  assert.deepEqual(args, ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`], '有额外参数，停止以保留用户设置');
  client = new DshCdpClient({ port, connectionTimeoutMs: 10000 });
  await client.connect();
  original = { executable: before.ExecutablePath, port, args, session: await idle(), windowsSession: before.SessionId };
  report.checks.push('原客户端空闲且无草稿、附件和待确认交互');
  await idle(); client.close(); touched = true;
  await desktop.terminateWindowsDesktop(original.executable);
  await desktop.launchManagedAndWait(original.executable, [], async () => {
    assert.equal(await desktop.isWindowsExecutableRunning(original.executable), true);
  }, 30000, () => {}, desktop.launchWindowsDesktopInteractive);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) }));
  report.checks.push('已在原用户桌面启动不带调试参数的客户端，原 CDP 端口不可达');
  blocker = createServer((_request, response) => { response.writeHead(404); response.end(); });
  await new Promise((done, reject) => { blocker.once('error', reject); blocker.listen(0, '127.0.0.1', done); });
  const blockedPort = blocker.address().port;
  client.setPort(blockedPort);
  let activePort;
  const manager = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
  await manager.recover({ executable: original.executable, preferredPort: blockedPort, args: value => ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${value}`],
    beforeLaunch: value => { activePort = value; client.setPort(value); }, connect: async () => { const response = await fetch(`http://127.0.0.1:${activePort}/json/version`, { signal: AbortSignal.timeout(5000) }); assert.equal(response.ok, true); return response.json(); }, timeoutMs: 30000, onProcess() {} });
  client = new DshCdpClient({ port: activePort, connectionTimeoutMs: 10000 }); await client.connect();
  assert.notEqual(activePort, blockedPort); assert.equal(blocker.listening, true);
  assert.equal(await idle(), original.session, '必须保留原生会话');
  const after = await processes(), main = after.filter(item => item.ExecutablePath === original.executable && item.CommandLine.includes(`--remote-debugging-port=${activePort}`) && !item.CommandLine.includes('--type='));
  assert.equal(main.length, 1); assert.equal(main[0].SessionId, original.windowsSession); assert.notEqual(main[0].SessionId, 0);
  report.recoveredSession = main[0].SessionId; report.ports = { original: port, blocked: blockedPort, recovered: activePort };
  report.checks.push('Session 0 的共享后台恢复到原交互会话，避开被占用端口，CDP 与原生会话均可用');
}
main().then(() => { report.ok = true; }).catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  client?.close(); if (blocker) await new Promise(done => blocker.close(done));
  if (touched) {
    try {
      client = new DshCdpClient({ port: original.port, connectionTimeoutMs: 10000 });
      const manager = new DesktopProcessManager().forPlugin(new AbortController().signal, () => {});
      await manager.recover({ executable: original.executable, preferredPort: original.port, forceRestart: true, args: () => original.args,
        beforeLaunch: port => { assert.equal(port, original.port); client.setPort(port); }, connect: () => client.connect(), timeoutMs: 30000, onProcess() {} });
      assert.equal(await idle(), original.session);
      report.checks.push('验收后已恢复原 CDP 参数、端口与原生会话');
    } catch (error) { report.ok = false; report.restoreError = error.stack; process.exitCode = 1; }
    finally { client?.close(); }
  }
  await fs.writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
});
