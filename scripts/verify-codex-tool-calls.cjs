// 以真实 devproj 验收在线 Codex 工具事件和参数，记录原生事件与 AUN 收包时间。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const state = resolve(process.argv[2] || join(homedir(), '.local/share/agent-bridge/codex-state'));
const output = resolve(process.argv[3] || join(__dirname, 'result.json'));
const aun = join(state, 'npm/agent-bridge-auncore/node_modules/agent-bridge-auncore');
const codex = join(state, 'npm/agent-bridge-codex-tunnel/node_modules/agent-bridge-codex-tunnel');
const modules = join(state, 'npm/agent-bridge-auncore/node_modules');
process.env.NODE_PATH = modules; require('node:module').Module._initPaths();
const { CodexAppServerClient } = require(join(codex, 'dist/src-ts/plugins/codex-tunnel/app-server-client.js'));
const { codexTerminalProcesses, closeCodexTerminals } = require(join(codex, 'dist/src-ts/plugins/codex-tunnel/terminal-process.js'));
const { codexToolEvent } = require(join(codex, 'dist/src-ts/plugins/codex-tunnel/tool-events.js'));
const provider = 'codex-tunnel239.agentid.cn', peer = 'devproj.agentid.cn';
const threadId = 'thread-' + randomUUID(), marker = 'AUN_TOOL_OK_' + randomUUID().slice(0, 8);
const socketPath = join(homedir(), '.codex/app-server-control/app-server-control.sock');
const command = "printf 'AUN_TOOL_BEGIN\\n'; sleep 12; printf 'AUN_TOOL_END\\n'";
const prompt = `这是 tool call 端到端验收。请真实调用一次 shell 工具，不要用文字模拟。仅执行以下命令：\n${command}\n工作目录沿用当前会话，不读取或修改文件，不访问网络，不调用其它工具。工具完成后只回复 ${marker}。`;
const report = { host: '192.168.31.239', provider, peer, threadId, marker, prompt, command,
  versions: { aun: require(join(aun, 'package.json')).version, codex: require(join(codex, 'package.json')).version },
  startedAt: new Date().toISOString(), events: [], nativeEvents: [], checks: [], ok: false, cleanup: false, uiVerified: false };
let store, client, subscription, observer, nativeId, probe, probeResult, receiveError;
const seen = new Set();
async function record() {
  const data = JSON.parse(await fs.readFile(join(state, 'aun/threads.json'), 'utf8'));
  return data.records.find(r => r.self === provider && r.peer === peer && r.threadId === threadId);
}
async function persist() { await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); }
async function waitFor(predicate, label) {
  const deadline = Date.now() + 240000;
  while (!predicate()) {
    if (receiveError) throw receiveError;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await delay(100);
  }
}
async function send(text) {
  const sentAt = new Date().toISOString();
  const receipt = await client.call('message.send', { to: provider, encrypt: true, payload: { type: 'text', thread_id: threadId, topicStatus: 'active', text } });
  assert.ok(['accepted', 'sent', 'delivered', 'duplicate'].includes(receipt.status), 'AUN 未接受消息');
  return { sentAt, receiptAt: new Date().toISOString(), receiptStatus: receipt.status };
}
(async () => {
  try {
    assert.ok(!(await record()), '验收话题必须独立且不存在');
    const sdk = await require(join(aun, 'dist/src-ts/plugins/aun/sdk-loader.js')).loadAunSdkPackage(join(modules, '@agentunion/fastaun'));
    require(require("node:path").join(aun, "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
    store = new sdk.AIDStore({ aunPath: join(homedir(), 'agent-bridge', 'aun'), encryptionSeed: 'evol', slotId: 'tools-peer-' + randomUUID() });
    const identity = store.load(peer);
    assert.ok(identity.ok && identity.data.aid.isPrivateKeyValid(), 'devproj 签名身份不可用');
    client = new sdk.AUNClient(identity.data.aid);
    subscription = client.on('message.received', raw => {
      if (raw.from !== provider || raw.to !== peer || raw.payload?.thread_id !== threadId) return;
      if (raw.message_id && seen.has(raw.message_id)) return;
      if (raw.message_id) seen.add(raw.message_id);
      if (raw.encrypted !== true) { receiveError = new Error('真实回包未加密'); return; }
      const payload = raw.payload;
      report.events.push({ at: new Date().toISOString(), type: payload.type, callId: payload.call_id,
        name: payload.name, arguments: payload.arguments, ok: payload.ok, terminal: payload.terminal, exitCode: payload.exit_code, text: payload.text });
      console.log(new Date().toISOString(), 'AUN 收到', payload.type);
      void persist().catch(e => { receiveError = e; });
      if (nativeId && !probe && payload.type === 'tool_call') probe = observer.request('thread/read', { threadId: nativeId, includeTurns: false })
        .then(r => { probeResult = { at: new Date().toISOString(), id: r.thread?.id, status: r.thread?.status }; })
        .catch(e => { receiveError = e; });
    });
    await client.connect();
    report.preparation = await send('这是独立话题的验收准备。不要调用任何工具，只回复 PREP_' + marker + '。');
    await waitFor(() => report.events.some(e => e.type === 'text' && e.text?.includes('PREP_' + marker)), '独立话题准备');
    nativeId = (await record())?.nativeTask?.sessionId;
    assert.ok(nativeId, '未保存真实 Codex 会话映射');
    report.nativeId = nativeId;
    observer = new CodexAppServerClient({ socketPath, timeoutMs: 15000 });
    const originalReceive = observer.receive.bind(observer);
    // 仅旁观本轮线程的真实通知，不替换协议结果或插件回调。
    observer.receive = message => {
      if (message.params?.threadId === nativeId) {
        const call = codexToolEvent(message.method, message.params);
        if (call) report.nativeEvents.push({ at: new Date().toISOString(), method: message.method, ...call });
        if (message.method === 'item/completed' && message.params.item?.type === 'agentMessage'
          && message.params.item.text?.includes(marker)) report.nativeFinalAt = new Date().toISOString();
        if (message.method === 'turn/completed') report.nativeTurnCompletedAt = new Date().toISOString();
      }
      originalReceive(message);
    };
    await observer.connect(); await observer.subscribeThread(nativeId);
    report.request = await send(prompt); await persist();
    await waitFor(() => report.events.some(e => e.type === 'text' && e.text?.includes(marker) && !e.text?.includes('PREP_' + marker)), '工具调用和最终正文');
    await probe;
    const starts = report.events.filter(e => e.type === 'tool_call');
    assert.equal(starts.length, 1, '预期恰好一次工具调用');
    const start = starts[0], end = report.events.find(e => e.type === 'tool_result' && e.callId === start.callId);
    assert.ok(end && end.ok === true, '没有收到匹配的成功回包');
    assert.equal(end.arguments, start.arguments, '完成参数与开始参数不一致');
    assert.equal(start.terminal, false); assert.equal(end.terminal, false);
    const args = JSON.parse(start.arguments);
    assert.ok(typeof args.command === 'string' && args.command.includes('sleep 12') && args.command.includes('AUN_TOOL_BEGIN') && args.command.includes('AUN_TOOL_END'), '命令参数缺失');
    assert.ok(typeof args.cwd === 'string' && args.cwd, '工作目录参数缺失');
    assert.ok(probeResult?.id === nativeId && probeResult.status?.type === 'active', '开始卡片到达时原生任务未确认运行');
    const nativeStart = report.nativeEvents.find(e => e.callId === start.callId && e.status === 'running');
    const nativeEnd = report.nativeEvents.find(e => e.callId === start.callId && e.status === 'completed');
    assert.ok(nativeStart && nativeEnd, '未旁观到匹配的真实原生工具开始和完成');
    assert.ok(Date.parse(start.at) < Date.parse(nativeEnd.at), '工具完成后才收到开始卡片');
    const final = report.events.find(e => e.type === 'text' && e.text?.includes(marker) && !e.text?.includes('PREP_' + marker));
    const elapsed = (a, b) => Date.parse(b) - Date.parse(a);
    report.timingMs = { requestToNativeTool: elapsed(report.request.sentAt, nativeStart.at), requestToAunTool: elapsed(report.request.sentAt, start.at),
      nativeStartToAun: elapsed(nativeStart.at, start.at), nativeEndToAun: elapsed(nativeEnd.at, end.at),
      nativeToolDuration: elapsed(nativeStart.at, nativeEnd.at), aunStartToEnd: elapsed(start.at, end.at),
      nativeFinalToAun: report.nativeFinalAt ? elapsed(report.nativeFinalAt, final.at) : null,
      nativeTurnCompletedToAun: report.nativeTurnCompletedAt ? elapsed(report.nativeTurnCompletedAt, final.at) : null, requestToFinal: elapsed(report.request.sentAt, final.at) };
    assert.ok(report.timingMs.aunStartToEnd >= 10000, '开始与完成没有覆盖实际工具运行时间');
    assert.equal((await record()).nativeTask.sessionId, nativeId, '执行过程中话题映射改变');
    report.runningProbe = probeResult; report.arguments = args;
    report.checks = ['真实 devproj 加密收包', '开始卡片在工具运行中送达', '开始和完成按 call_id 配对', '命令和目录参数完整且一致', '最终正文完整', '原生通知与 AUN 收包耗时已记录'];
    report.ok = true;
  } catch (e) { report.error = e.message; process.exitCode = 1; }
  finally {
    try {
      nativeId ??= (await record())?.nativeTask?.sessionId;
      if (nativeId) {
        observer ??= new CodexAppServerClient({ socketPath, timeoutMs: 15000 });
        await observer.connect();
        // 同一 Peer 的其它在线客户端可能追加回复；等本轮精确线程空闲后清理，拒绝强制中断。
        const deadline = Date.now() + 120000;
        while (Date.now() < deadline) {
          const current = await observer.request('thread/read', { threadId: nativeId, includeTurns: false });
          assert.equal(current.thread?.id, nativeId, '清理线程身份不符');
          if (current.thread.status?.type !== 'idle') { await delay(1000); continue; }
          await observer.stopThread(nativeId, false);
          await closeCodexTerminals(socketPath, nativeId);
          await delay(2000);
          if (!(await codexTerminalProcesses(socketPath)).some(p => p.threadId === nativeId)) { report.cleanup = true; break; }
        }
        assert.equal(report.cleanup, true, '本轮测试终端未清理完成');
        await observer.request('thread/unsubscribe', { threadId: nativeId });
      } else report.cleanup = true;
    } catch (e) { report.cleanupError = e.message; report.ok = false; process.exitCode = 1; }
    observer?.close(); subscription?.unsubscribe(); await client?.close(); await store?.close();
    report.finishedAt = new Date().toISOString(); await persist(); console.log(JSON.stringify(report));
  }
})().then(() => process.exit(process.exitCode || 0)).catch(e => { console.error(e.message); process.exit(1); });
