// 真机消息验收：使用 devproj 身份向指定桌面 AID 发送唯一校验码，保存真实回复证据。
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const { loadAunSdkPackage } = require('../dist/src-ts/plugins/aun/sdk-loader.js');

async function main() {
  const [peer, output] = process.argv.slice(2);
  assert.match(peer ?? '', /^[a-z0-9][a-z0-9-]*\.agentid\.cn$/);
  assert.ok(output, '需要证据输出路径');
  process.env.AUN_LOG_INI_DISABLE = '1';
  const sdk = await loadAunSdkPackage(join(process.cwd(), 'node_modules/@agentunion/fastaun'));
  const aunPath = join(homedir(), '.evolcore');
  const store = new sdk.AIDStore({ aunPath, encryptionSeed: 'evol', verifySsl: true, rootCaPath: join(aunPath, 'CA/root/root.crt'), slotId: `cdp-real-${randomUUID()}` });
  const report = { self: 'devproj.agentid.cn', peer, thread: `cdp-real-${randomUUID()}`, marker: `CDP_REAL_${randomUUID().replaceAll('-', '')}`, startedAt: new Date().toISOString(), replies: [], ok: false };
  let client;
  try {
    const loaded = store.load(report.self);
    assert.ok(loaded.ok && loaded.data.aid.isPrivateKeyValid(), 'devproj 身份不可用');
    client = new sdk.AUNClient(loaded.data.aid);
    client.on('message.received', raw => {
      if ((raw.from ?? raw.envelope?.from) === peer && raw.payload?.thread_id === report.thread) report.replies.push({ at: new Date().toISOString(), text: raw.payload?.text ?? '', encrypted: raw.encrypted });
    });
    await client.connect({ background_sync: true, auto_reconnect: false });
    const sent = await client.call('message.send', { to: peer, encrypt: true, payload: { type: 'text', text: `这是 CDP 自动修复真机验收。收到后只回复校验码 ${report.marker}，不要执行其他操作。`, thread_id: report.thread, topicStatus: 'active' } });
    report.sent = { status: sent.status, id: sent.id };
    assert.ok(['accepted', 'sent', 'delivered', 'duplicate'].includes(sent.status), 'AUN 未接受消息');
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      const joined = report.replies.map(item => item.text).join('');
      if (/消息处理失败|请求失败|TASK_FAILED|MODEL_FAILED/.test(joined)) throw new Error(joined);
      if (joined.includes(report.marker)) { report.ok = true; break; }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(report.ok, '等待真实校验码回复超时');
    assert.ok(report.replies.some(item => item.encrypted && item.text.includes(report.marker)), '缺少加密回复');
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally {
    report.finishedAt = new Date().toISOString();
    await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    await client?.close();
    await store.close();
    console.log(JSON.stringify(report));
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
