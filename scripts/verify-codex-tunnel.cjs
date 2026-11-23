// 在 .246 用真实 devproj 发起同话题两轮对话；只加载身份，不输出凭据。
const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const [aunPackage, provider, output] = process.argv.slice(2);
assert.ok(aunPackage && provider && output, '需要 AUN 包目录、已关联的 Provider AID 和结果路径');
assert.match(provider, /^codex-tunnel[a-z0-9-]*\.agentid\.cn$/);
const report = { peer: 'devproj.agentid.cn', provider, thread: `codex-tunnel-${randomUUID()}`, marker: `CODEX_TUNNEL_${randomUUID().slice(0, 8)}`, replies: [], steps: [], ok: false };
let store, client, subscription;
(async () => {
  const sdk = await require(join(resolve(aunPackage), 'dist/src-ts/plugins/aun/sdk-loader.js')).loadAunSdkPackage(join(resolve(aunPackage), 'node_modules/@agentunion/fastaun'));
  const aunPath = join(homedir(), '.evolcore');
  store = new sdk.AIDStore({ aunPath, encryptionSeed: 'evol', verifySsl: true, rootCaPath: join(aunPath, 'CA/root/root.crt'), slotId: `codex-tunnel-${randomUUID()}` });
  const identity = store.load(report.peer);
  assert.ok(identity.ok && identity.data.aid.isPrivateKeyValid(), 'devproj 身份不可用');
  client = new sdk.AUNClient(identity.data.aid);
  subscription = client.on('message.received', raw => {
    if ((raw.from ?? raw.envelope?.from) !== provider || raw.payload?.thread_id !== report.thread) return;
    assert.equal(raw.encrypted, true, '回包必须加密');
    report.replies.push({ at: new Date().toISOString(), text: raw.payload.text ?? '', type: raw.payload.type });
  });
  await client.connect({ background_sync: true, auto_reconnect: false });
  const messages = [
    `这是原 CMD 通信测试。请记住校验码 ${report.marker}，现在只回复这个校验码，不要执行任何工具。`,
    '刚才我让你记住的校验码是什么？只回复完整校验码，不要执行任何工具。',
  ];
  for (const text of messages) {
    const start = report.replies.length;
    const sent = await client.call('message.send', { to: provider, encrypt: true, payload: { type: 'text', text, thread_id: report.thread } });
    assert.ok(['accepted', 'sent', 'delivered', 'duplicate'].includes(sent.status), 'AUN 未接受消息');
    const until = Date.now() + 180000;
    while (Date.now() < until) {
      const replies = report.replies.slice(start).map(r => r.text).join('');
      if (/消息处理失败|请求失败|CODEX_.*(?:FAILED|TIMEOUT|DISCONNECTED|MISMATCH)/.test(replies)) throw new Error(replies);
      if (replies.includes(report.marker)) { report.steps.push({ text, reply: replies, receivedAt: new Date().toISOString() }); break; }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.equal(report.steps.length, messages.indexOf(text) + 1, '没有收到正确的原线程回复');
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  }
  report.ok = true;
})().catch(error => { report.error = error.message; process.exitCode = 1; }).finally(async () => {
  subscription?.unsubscribe(); await client?.close(); await store?.close();
  await writeFile(output, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report));
});
