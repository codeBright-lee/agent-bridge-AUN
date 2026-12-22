// 在 .246 普通桌面用户会话验收：node 本文件 隔离安装目录 源码提交 在线配置文件 在线绑定文件。
// 只断开隔离插件自身的连接，不重载在线后台、不重发巡检、不修改在线配置和绑定。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { join, resolve } = require('node:path');
const { hostname } = require('node:os');
const run = promisify(execFile), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const [install, sourceCommit, configFile, bindingsFile] = process.argv.slice(2);
assert.equal(process.platform, 'win32', '本脚本用于 Windows 真机验收');
assert.ok(install && /^[a-f0-9]{40}$/.test(sourceCommit) && configFile && bindingsFile, '需要准确源码提交、隔离安装目录与已核对的在线配置和绑定文件');
const pkg = join(resolve(install), 'node_modules/agent-bridge-codex-tunnel');
const entry = join(pkg, 'dist/src-ts/plugins/codex-tunnel');
const { CodexTunnelPlugin } = require(join(entry, 'index.js'));
const relay = require(join(entry, 'windows-socket.js')), originalConnect = relay.connectWindowsSocket;
const root = join(resolve(install), 'real');
const report = { host: hostname(), sourceCommit, startedAt: new Date().toISOString(), ok: false, stage: '准备', logs: [], reconnects: [], queueAdds: 0 };
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
let plugin, created = false;
async function waitFor(work, label, timeout = 75000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await work(); if (result) return result; await delay(100); }
  throw new Error(`等待超时：${label}`);
}
async function processes(terminalPid) {
  const script = `$ErrorActionPreference='Stop';@(Get-CimInstance Win32_Process|Where-Object{$_.ProcessId -eq ${terminalPid} -or $_.ParentProcessId -eq ${terminalPid}}|Sort-Object ProcessId|ForEach-Object{[pscustomobject]@{pid=[int]$_.ProcessId;parentPid=[int]$_.ParentProcessId;start=$_.CreationDate.ToUniversalTime().ToString('o')}})|ConvertTo-Json -Compress`;
  const { stdout } = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000 });
  return JSON.parse(stdout.replace(/^\uFEFF/, ''));
}
(async () => {
  await fs.mkdir(root);
  created = true;
  report.version = JSON.parse(await fs.readFile(join(pkg, 'package.json'), 'utf8')).version;
  report.files = {};
  for (const name of ['index.js', 'app-server-client.js', 'windows-socket.js']) report.files[name] = hash(await fs.readFile(join(entry, name)));
  const saved = JSON.parse((await fs.readFile(configFile, 'utf8')).replace(/^\uFEFF/, ''));
  assert.ok(saved.socketPath && Number.isSafeInteger(saved.terminalPid), '在线配置没有唯一原 socket 和终端 PID');
  const config = { socketPath: saved.socketPath, terminalPid: saved.terminalPid, timeoutMs: 180000, terminalIdleTimeoutMs: 0 };
  report.terminalPid = config.terminalPid;
  report.processesBefore = await processes(config.terminalPid);
  assert.ok([report.processesBefore].flat().some(row => row.pid === config.terminalPid), '原 Codex 终端进程不存在');
  report.bindingsBefore = hash(await fs.readFile(bindingsFile));
  const logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, (text, data) => report.logs.push({ level, text, ...data })]));
  report.stage = '连接原 app-server';
  plugin = new CodexTunnelPlugin();
  await plugin.activate({ dataDir: join(root, 'plugin'), config, logger });
  const client = plugin.client, identity = client.getIdentity();
  assert.equal((await plugin.health()).status, 'ready'); report.identityBefore = identity;
  const request = client.request.bind(client);
  client.request = async (method, ...args) => { if (method === 'thread/queue/add') report.queueAdds++; return request(method, ...args); };
  report.stage = '原线程首轮真实回复';
  const thread = await client.startThread({ cwd: root, serviceName: 'agent_bridge_reconnect_verification' });
  report.threadId = thread.id;
  const marker = `RECONNECT_${randomUUID().replaceAll('-', '')}`;
  const first = await client.startTurn(thread.id, `这是纯文本验收，不调用工具、不读写文件。记住口令 ${marker}，只回复该完整口令。`, AbortSignal.timeout(180000));
  assert.ok(first.text.includes(marker), '首轮回复缺少独立校验码'); report.firstTurnId = first.turnId;
  const events = plugin.abilities.find(item => item.definition.path === 'agent/session/events');
  const invocation = { path: 'agent/session/events', providerAid: 'reconnect-test.agentid.cn', callerAid: 'owner-test.agentid.cn', signal: AbortSignal.timeout(180000) };
  const baseline = await events.handler({ sessionId: thread.id }, invocation);
  // 第一次恢复连接真实探测不存在的独立端点；第二次恢复原路径，验证失败后的自动再试。
  relay.connectWindowsSocket = async (socketPath, terminalPid) => {
    const attempt = report.reconnects.length + 1, item = { attempt, startedAt: new Date().toISOString(), injectedMissingSocket: attempt === 1 };
    report.reconnects.push(item);
    try { const result = await originalConnect(attempt === 1 ? `${socketPath}.missing-${process.pid}` : socketPath, terminalPid); item.connected = true; return result; }
    catch (error) { item.error = error.message; throw error; }
  };
  report.stage = '断线及两次自动重连';
  client.socket.terminate();
  await waitFor(async () => (await plugin.health()).status === 'failed', '观察断线');
  await assert.rejects(events.handler({ sessionId: thread.id, cursor: baseline.cursor }, invocation), { code: 'CODEX_EVENTS_RESET' });
  await waitFor(async () => report.reconnects.length === 2 && (await plugin.health()).status === 'ready', '第二次自动重连恢复 ready');
  assert.ok(report.reconnects[0].error, '第一次重连应按注入条件失败');
  assert.equal(report.reconnects[1].connected, true); assert.equal(client.getIdentity(), identity);
  await assert.rejects(events.handler({ sessionId: thread.id, cursor: baseline.cursor }, invocation), { code: 'CODEX_EVENTS_RESET' });
  const resumed = await events.handler({ sessionId: thread.id }, invocation);
  assert.equal(resumed.sessionId, thread.id); report.subscribedOriginalThread = true;
  report.stage = '重连后原线程续聊';
  const next = await client.startTurn(thread.id, '只回复刚才记住的完整口令，不调用工具、不读写文件。', AbortSignal.timeout(180000));
  assert.ok(next.text.includes(marker), '重连后未保留原线程上下文'); assert.notEqual(next.turnId, first.turnId);
  report.secondTurnId = next.turnId; assert.equal(report.queueAdds, 2, '连接恢复不得重复投递原任务');
  report.identityAfter = client.getIdentity(); report.processesAfter = await processes(config.terminalPid);
  assert.deepEqual(report.processesAfter, report.processesBefore, '原 Codex 进程或启动标识发生变化');
  report.bindingsAfter = hash(await fs.readFile(bindingsFile)); assert.equal(report.bindingsAfter, report.bindingsBefore);
  assert.equal((await plugin.health()).status, 'ready'); report.stage = '完成'; report.ok = true;
})().catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  await plugin?.deactivate('stop').catch(error => { report.cleanupError = error.message; report.ok = false; process.exitCode = 1; });
  relay.connectWindowsSocket = originalConnect;
  report.finishedAt = new Date().toISOString();
  if (created) await fs.writeFile(join(root, 'result.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify(report));
});
