// 用真实 devproj 验收两个 Codex 话题及交叉续聊；只加载身份，不输出凭据。
const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { createRequire } = require('node:module');
const [aunPackage, provider, output, workingDirectory] = process.argv.slice(2);
assert.ok(aunPackage && provider && output, '需要 AUN 包目录、已关联的 Provider AID 和结果路径');
assert.match(provider, /^codex-tunnel[a-z0-9-]*\.agentid\.cn$/);
const report = { peer: 'devproj.agentid.cn', provider, threads: [`thread-${randomUUID()}`, `thread-${randomUUID()}`], markers: [`CODEX_A_${randomUUID().slice(0, 8)}`, `CODEX_B_${randomUUID().slice(0, 8)}`], replies: [], steps: [], ok: false };
let store, client, subscription;
(async () => {
  const resolver = createRequire(join(resolve(aunPackage), 'package.json'));
  const sdkRoot = (resolver.resolve.paths('@agentunion/fastaun') ?? []).map(path => join(path, '@agentunion/fastaun')).find(path => existsSync(join(path, 'package.json')));
  assert.ok(sdkRoot, 'AUN SDK 依赖未安装');
  const sdk = await require(join(resolve(aunPackage), 'dist/src-ts/plugins/aun/sdk-loader.js')).loadAunSdkPackage(sdkRoot);
  const aunPath = join(homedir(), 'agent-bridge', 'aun');
  require(require("node:path").join(resolve(aunPackage), "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
  store = new sdk.AIDStore({ aunPath, encryptionSeed: 'evol', verifySsl: true, rootCaPath: join(aunPath, 'CA/root/root.crt'), slotId: `codex-tunnel-${randomUUID()}` });
  const identity = store.load(report.peer);
  assert.ok(identity.ok && identity.data.aid.isPrivateKeyValid(), 'devproj 身份不可用');
  client = new sdk.AUNClient(identity.data.aid);
  subscription = client.on('message.received', raw => {
    if ((raw.from ?? raw.envelope?.from) !== provider || !report.threads.includes(raw.payload?.thread_id)) return;
    assert.equal(raw.encrypted, true, '回包必须加密');
    report.replies.push({ at: new Date().toISOString(), text: raw.payload.text ?? '', type: raw.payload.type, thread: raw.payload.thread_id });
  });
  await client.connect({ background_sync: true, auto_reconnect: false });
  const messages = [0, 1, 0, 1].map((index, step) => ({ thread: report.threads[index], marker: report.markers[index],
    text: step < 2 ? `这是 Codex 新话题验收。记住本话题校验码 ${report.markers[index]}，只回复校验码，不要执行任何工具。` : '只回复本话题最初要求记住的完整校验码，不要执行工具。' }));
  if (workingDirectory) messages.push({ thread: report.threads[0], marker: workingDirectory, text: `/cd "${workingDirectory}"` });
  for (const { thread, marker, text } of messages) {
    const start = report.replies.length;
    const sent = await client.call('message.send', { to: provider, encrypt: true, payload: { type: 'text', text, thread_id: thread, topicStatus: 'active' } });
    assert.ok(['accepted', 'sent', 'delivered', 'duplicate'].includes(sent.status), 'AUN 未接受消息');
    const until = Date.now() + 180000;
    while (Date.now() < until) {
      const replies = report.replies.slice(start).filter(r => r.thread === thread).map(r => r.text).join('');
      if (/消息处理失败|原生话题执行失败|请求失败|CODEX_.*(?:FAILED|TIMEOUT|DISCONNECTED|MISMATCH)/.test(replies)) throw new Error(replies);
      if (replies.includes(marker)) { report.steps.push({ thread, text, reply: replies, receivedAt: new Date().toISOString() }); break; }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.equal(report.steps.length, messages.findIndex(item => item.text === text && item.thread === thread) + 1, '没有收到正确的 Codex 话题回复');
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  }
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.ok(!report.replies.some(reply => /消息处理失败|原生话题执行失败|请求失败|CODEX_.*(?:FAILED|TIMEOUT|DISCONNECTED|MISMATCH)/.test(reply.text)), '正确回包后出现额外错误，验收未通过');
  report.ok = true;
})().catch(error => { report.error = error.message; process.exitCode = 1; }).finally(async () => {
  subscription?.unsubscribe(); await client?.close(); await store?.close();
  await writeFile(output, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report));
});
