// 只在独立验收对话回答本脚本生成的无副作用问题，不触碰用户业务选择。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const [provider, output] = process.argv.slice(2);
assert.ok(provider && output, '需要目标 AID 和结果文件路径');
const root = resolve('plugins/aun');
const report = { provider, peer: 'devproj.agentid.cn', thread: 'dsh-question-' + randomUUID(), marker: 'DSH_QUESTION_OK_' + randomUUID().slice(0, 8), startedAt: new Date().toISOString(), replies: [], ok: false };
let store, client, subscription;
const pause = ms => new Promise(r => setTimeout(r, ms));
const save = () => fs.writeFile(output, JSON.stringify(report, null, 2));
async function waitFor(check, label) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const failure = report.replies.find(r => /消息处理失败|附件处理失败/.test(r.text));
    if (failure) throw Error(failure.text);
    const value = check(); if (value) return value;
    await pause(500);
  }
  throw Error(label + '：三分钟内没有真实回包');
}
async function send(text) {
  const r = await client.call('message.send', { to: provider, encrypt: true, payload: { type: 'text', text, thread_id: report.thread } });
  assert.ok(['sent', 'delivered', 'accepted', 'duplicate'].includes(r.status), '消息未确认投递');
  return r.status;
}
(async () => {
  const sdk = await require(join(root, 'dist/src-ts/plugins/aun/sdk-loader.js')).loadAunSdkPackage(resolve('node_modules/@agentunion/fastaun'));
  const aunPath = join(homedir(), '.evolcore');
  store = new sdk.AIDStore({ aunPath, encryptionSeed: 'evol', verifySsl: true, rootCaPath: join(aunPath, 'CA/root/root.crt'), slotId: 'dsh-question-' + randomUUID() });
  const loaded = store.load(report.peer); assert.ok(loaded.ok && loaded.data.aid.isPrivateKeyValid(), 'devproj 身份不可用');
  client = new sdk.AUNClient(loaded.data.aid);
  subscription = client.on('message.received', raw => {
    if ((raw.from ?? raw.envelope?.from) !== provider || raw.encrypted !== true || raw.payload?.thread_id !== report.thread || typeof raw.payload.text !== 'string') return;
    report.replies.push({ at: Date.now(), encrypted: true, text: raw.payload.text });
    console.log(JSON.stringify({ received: raw.payload.text.slice(0, 180), at: Date.now() }));
  });
  await client.connect({ background_sync: true, auto_reconnect: false });
  report.sentAt = Date.now();
  report.delivery = await send(`这是桥接原生选择面板验收 ${report.marker}，请实际调用 ask_user_question，只问一题“是否继续本次桥接验收？”，给出两个选项“继续验收（测试）”和“取消验收（测试）”。必须等待用户回答，不要自行选择，也不要只用普通文本提问。用户选择继续后只回复校验码 ${report.marker}。不要读写文件，不修改配置，不调用其它工具。`);
  await save();
  const question = await waitFor(() => report.replies.find(r => r.text.includes('DSH 正在等待你的选择') && r.text.includes('继续验收（测试）') && r.text.includes('取消验收（测试）')), '题目未返回 AUN');
  report.questionElapsedMs = question.at - report.sentAt; report.answeredAt = Date.now();
  report.answerDelivery = await send('继续验收（测试）'); await save();
  const final = await waitFor(() => report.replies.find(r => r.at > report.answeredAt && r.text.includes(report.marker) && !r.text.includes('DSH 正在等待你的选择')), '回答后原任务未返回');
  report.answerElapsedMs = final.at - report.answeredAt; report.ok = true;
})().catch(e => { report.error = e.stack || String(e); process.exitCode = 1; })
  .finally(async () => { subscription?.unsubscribe(); try { await client?.close(); await store?.close(); } catch (e) { report.closeError = e.message; } report.finishedAt = new Date().toISOString(); await save(); console.log(JSON.stringify({ ok: report.ok, error: report.error, output })); });
