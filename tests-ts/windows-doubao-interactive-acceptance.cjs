// Windows 真机验收：从 Session 0 恢复空闲豆包，保留用户目录与原生会话，不发送聊天消息。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');

const candidate = resolve(process.argv[2]), output = resolve(process.argv[3]);
const desktop = require(join(candidate, 'packages/doubao/dist/src-ts/plugins/desktop-launch.js'));
const { recoverDesktop } = require(join(candidate, 'packages/doubao/dist/src-ts/plugins/desktop-runtime.js'));
const { DoubaoPlugin } = require(join(candidate, 'packages/doubao/dist/src-ts/plugins/doubao/index.js'));
const { DoubaoCdpClient } = require(join(candidate, 'packages/doubao/dist/src-ts/plugins/doubao/cdp-client.js'));
const report = { sourceCommit: process.argv[4], ok: false, checks: [] };
let original, touched = false, paused = false, client, plugin;

async function api(path, method = 'GET') {
  const token = (await fs.readFile(join(process.env.USERPROFILE, '.agent-bridge/token.txt'), 'utf8')).trim();
  const response = await fetch(`http://127.0.0.1:26107${path}`, { method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(45000) });
  assert.equal(response.status, 200, `后台接口失败：${path}`);
  return response.json();
}

async function processes() {
  const script = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process|Where-Object {$_.Name -eq 'Doubao.exe' -or $_.ProcessId -eq " + process.pid + "}|Select-Object ProcessId,ParentProcessId,SessionId,ExecutablePath,CommandLine)";
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeout: 15000, windowsHide: true });
  return JSON.parse(stdout);
}

async function idle(c) {
  let state;
  for (let attempt = 0; attempt < 90; attempt++) {
    state = await c.evaluate(`(()=>({page:location.pathname,inputs:[...document.querySelectorAll('[contenteditable="true"]')].filter(n=>n.getClientRects().length>0).map(n=>Boolean(n.innerText.trim())),busy:Boolean(document.querySelector('button[aria-label="停止生成"],[data-testid="stop_button"]')||window.__mab_doubao_request_id&&window.__mab_doubao_result==null),question:Boolean(window.__mab_doubao_question)}))()`);
    if (/^\/chat(?:\/\d+)?\/?$/.test(state.page) && state.inputs.length) {
      assert.ok(state.inputs.every(value => !value), '豆包存在草稿');
      assert.equal(state.busy, false, '豆包正在执行任务');
      assert.equal(state.question, false, '豆包存在待确认交互');
      return state.page;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('豆包界面在45秒内未出现可确认的输入控件：' + JSON.stringify(state));
}

async function main() {
  await fs.mkdir(output, { recursive: true });
  const all = await processes();
  report.callerSession = all.find(item => item.ProcessId === process.pid)?.SessionId;
  assert.equal(report.callerSession, 0, '必须从非交互 Session 0 发起验收');
  const health = await api('/api/plugins/doubao/health');
  assert.equal(health.status, 'ready');
  const roots = all.filter(item => item.Name !== 'node.exe' && item.ExecutablePath?.toLowerCase().endsWith('doubao.exe') && !item.CommandLine.includes('--type=') && !all.some(parent => parent.ProcessId === item.ParentProcessId));
  assert.equal(roots.length, 1, '必须只有一个豆包主进程');
  const before = roots[0], port = health.details.port;
  assert.ok([before.ExecutablePath + ' --remote-debugging-port=' + port, '"' + before.ExecutablePath + '" --remote-debugging-port=' + port].includes(before.CommandLine.trim()), '原客户端存在其他参数，保留现场并停止验收');
  client = new DoubaoCdpClient({ port, timeoutMs: 10000 });
  await client.connect();
  original = { executable: before.ExecutablePath, port, page: await idle(client), windowsSession: before.SessionId };
  report.checks.push('原豆包空闲、无草稿及待确认交互');
  await client.close();
  touched = true; paused = true;
  await api('/api/plugins/doubao/stop', 'POST');
  await desktop.terminateWindowsDesktop(original.executable);
  await desktop.launchManagedAndWait(original.executable, [], async () => {
    assert.equal(await desktop.isWindowsExecutableRunning(original.executable), true);
  }, 30000, () => {}, (file, args, signal) => desktop.launchWindowsDesktopInteractive(file, args, {}, [], signal));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) }));
  report.checks.push('用户原目录启动无调试参数豆包，原 CDP 不可达');

  let oldCalls = 0;
  plugin = new DoubaoPlugin();
  await plugin.activate({
    config: { executablePath: original.executable, cdpPort: port, startupTimeoutMs: 30000, timeoutMs: 10000 },
    dataDir: join(output, 'plugin-state'), signal: new AbortController().signal,
    desktop: { recover: async () => { oldCalls++; throw new Error('不得调用旧宿主恢复器'); }, retain: async () => {} },
    logger: { warn() {} },
  });
  assert.equal(oldCalls, 0);
  const recovered = await plugin.health();
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.details.cdp, true);
  client = new DoubaoCdpClient({ port: recovered.details.port, timeoutMs: 10000 });
  await client.connect();
  assert.equal(await idle(client), original.page);
  const after = (await processes()).filter(item => item.ExecutablePath === original.executable && !item.CommandLine.includes('--type=') && item.CommandLine.includes('--remote-debugging-port=' + recovered.details.port));
  assert.equal(after.length, 1);
  assert.equal(after[0].SessionId, original.windowsSession);
  assert.notEqual(after[0].SessionId, 0);
  report.recoveredSession = after[0].SessionId;
  report.ports = { original: port, recovered: recovered.details.port };
  report.checks.push('新版独立豆包插件绕过旧宿主恢复器，在原交互会话启动并连通 CDP，原生页面保留');
}

main().then(() => { report.ok = true; }).catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  try { await client?.close(); await plugin?.deactivate('reload', { preserveDesktop: true }); }
  catch (error) { report.ok = false; report.cleanupError = error.stack; process.exitCode = 1; }
  if (touched) {
    try {
      client = new DoubaoCdpClient({ port: original.port, timeoutMs: 10000 });
      await recoverDesktop({ executable: original.executable, preferredPort: original.port, args: port => ['--remote-debugging-port=' + port],
        beforeLaunch: port => assert.equal(port, original.port), connect: () => client.connect(), timeoutMs: 30000, onProcess() {} });
      assert.equal(await idle(client), original.page);
      await client.close();
      report.checks.push('验收后已恢复原端口和页面');
    } catch (error) {
      report.ok = false;
      report.restoreError = error.stack;
      process.exitCode = 1;
    } finally {
      try {
        await client?.close();
        if (paused) await api('/api/plugins/doubao/start', 'POST');
        assert.equal((await api('/api/plugins/doubao/health')).status, 'ready');
        report.checks.push('在线豆包插件重新 ready');
      } catch (error) { report.ok = false; report.pluginRestoreError = error.stack; process.exitCode = 1; }
    }
  }
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
});
