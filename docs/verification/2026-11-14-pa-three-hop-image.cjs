// 真实 devproj 自然语言调用 PA，再由 PA 调用 WorkBuddy 生成一张图片；仅批准带本轮标记的调用。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync, readFileSync } = require('node:fs');
const { join, dirname, resolve } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID, createHash } = require('node:crypto');
const [aunRoot, output, mode] = process.argv.slice(2);
assert.ok(aunRoot && output, '需要 AUN 包目录和验收结果路径');
assert.ok(mode === undefined || mode === '--resume', '只支持 --resume 复核已收到的原附件');
const root = resolve(aunRoot), peer = 'devproj.agentid.cn', pa = 'pa246.agentid.cn', provider = 'workbuddy246.agentid.cn';
const base = process.env.PA_TEST_BASE || 'http://127.0.0.1:36107';
const report = mode === '--resume' ? JSON.parse(readFileSync(output, 'utf8')) : { startedAt: new Date().toISOString(), peer, pa, provider, marker: `PA_IMAGE_SPEED_${Date.now()}`, thread: `pa-image-speed-${randomUUID()}`, mocked: false, approvals: [], replies: [], downloads: [], ok: false };
assert.equal(report.peer, peer); assert.equal(report.pa, pa); assert.equal(report.provider, provider);
const { marker, thread } = report;
if (mode === '--resume') {
  assert.ok(report.replies.some(r => r.encrypted && r.payload.type === 'image' && r.payload.thread_id === thread), '原记录没有对应会话的加密图片回包，不能恢复');
  report.initialVerificationError ??= report.error;
  delete report.error;
  report.resumedAt = new Date().toISOString();
}
const confirmations = [], approved = new Set();
let store, client, subscription, receivedAt;
const pause = ms => new Promise(r => setTimeout(r, ms));
async function api(path, body) {
  const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: body ? { 'content-type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(1200000) });
  const j = await r.json(); assert.equal(r.status, 200, JSON.stringify(j)); return j;
}
async function save() { await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n'); }
async function approve() {
  for (const p of (await api('/api/plugins/aun/abilities/pending')).operations) {
    if (p.providerAid !== provider || p.authenticatedCaller !== pa || p.path !== 'agent/image/generate' || !JSON.stringify(p.params).includes(marker) || approved.has(p.key)) continue;
    approved.add(p.key);
    const record = { callId: p.callId, operationId: p.operationId, createdAt: p.createdAt, approvedAt: Date.now() };
    report.approvals.push(record); await save();
    confirmations.push(api('/api/plugins/aun/abilities/confirm', { key: p.key, confirmationFingerprint: p.confirmationFingerprint, approved: true })
      .then(result => { record.resultAt = Date.now(); record.state = result.state; record.result = result.result; })
      .catch(e => { record.error = e.message; }));
  }
}
(async () => {
  const sdkRoot = [join(root, 'node_modules/@agentunion/fastaun'), join(dirname(root), '@agentunion/fastaun')].find(p => existsSync(join(p, 'package.json')));
  const sdk = await require(join(root, 'dist/src-ts/plugins/aun/sdk-loader.js')).loadAunSdkPackage(sdkRoot);
  const aunPath = process.env.PA_AUN_PATH ? resolve(process.env.PA_AUN_PATH) : join(homedir(), '.evolcore');
  store = new sdk.AIDStore({ aunPath, encryptionSeed: 'evol', verifySsl: true, rootCaPath: join(aunPath, 'CA/root/root.crt'), slotId: `pa-speed-${randomUUID()}` });
  const loaded = store.load(peer); assert.ok(loaded.ok && loaded.data.aid.isPrivateKeyValid(), 'devproj 身份不可用');
  client = new sdk.AUNClient(loaded.data.aid);
  subscription = client.on('message.received', raw => {
    if ((raw.from ?? raw.envelope?.from) !== pa || raw.encrypted !== true || raw.payload?.thread_id !== thread) return;
    receivedAt = Date.now(); report.replies.push({ receivedAt, encrypted: raw.encrypted, payload: raw.payload });
    console.log(JSON.stringify({ stage: '收到 PA 回包', type: raw.payload.type, elapsedMs: receivedAt - report.sentAt }));
  });
  await client.connect({ background_sync: true, auto_reconnect: false });
  if (mode !== '--resume') {
  const task = `请先查看聚合 Ability 目录，选 WorkBuddy（${provider}）的 agent/image/generate，并按精确契约实际调用。任务：真正生成一张白色背景、中央蓝色圆形的 PNG 图片，文件名包含 ${marker}，直接交付图片。只生成一次。不要使用普通聊天、agents_call 或 coordination_dispatch。若 pending，查询原 requestId；不要重发。最终将实际图片附件返回。`;
  report.sentAt = Date.now(); report.task = task;
  const sent = await client.call('message.send', { to: pa, encrypt: true, payload: { type: 'text', text: task, thread_id: thread } });
  assert.ok(['accepted', 'sent', 'delivered', 'duplicate'].includes(sent.status), '消息未确认投递'); await save();
  }
  const until = Date.now() + 15 * 60000;
  const { parseAunAttachment, downloadAunAttachments } = require(join(root, 'dist/src-ts/plugins/aun/attachments.js'));
  while (Date.now() < until) {
    if (mode !== '--resume') await approve();
    const images = report.replies.filter(r => r.payload.type === 'image');
    if (images.length) {
      const refs = images.flatMap(r => {
        assert.ok(Array.isArray(r.payload.attachments) && r.payload.attachments.length, '图片消息缺少附件列表');
        return r.payload.attachments.map(parseAunAttachment);
      });
      const downloaded = await downloadAunAttachments(client, refs);
      report.downloads = downloaded.map((item, i) => {
        assert.ok(item.contentType.startsWith('image/')); assert.equal(item.data.length, refs[i].sizeBytes);
        const sha256 = createHash('sha256').update(item.data).digest('hex'); assert.equal(sha256, refs[i].sha256);
        assert.ok(Buffer.from(item.data).subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), '附件不是实际 PNG 图片');
        return { filename: item.filename, contentType: item.contentType, size: item.data.length, sha256, ownerAid: refs[i].ownerAid };
      });
      report.imageReceivedAt = images[0].receivedAt; report.imageElapsedMs = report.imageReceivedAt - report.sentAt;
      report.downloadCompletedAt = Date.now(); report.ok = true; break;
    }
    const failure = report.replies.find(r => r.payload.type === 'text' && /PA_REQUEST_FAILED|个人助理请求失败|消息处理失败/.test(r.payload.text));
    if (failure) throw new Error(failure.payload.text);
    await pause(1000);
  }
  assert.equal(report.ok, true, '十五分钟内未收到实际图片，不算验收成功');
  await Promise.all(confirmations);
  assert.ok(report.approvals.length <= 1, '同一图片任务不应多次发起');
})().catch(e => { report.error = { message: e.message, code: e.code }; process.exitCode = 1; })
  .finally(async () => { subscription?.unsubscribe(); try { await client?.close(); await store?.close(); } catch (e) { report.closeError = e.message; } report.finishedAt = new Date().toISOString(); await save(); console.log(JSON.stringify({ ok: report.ok, imageElapsedMs: report.imageElapsedMs, error: report.error, output })); });
