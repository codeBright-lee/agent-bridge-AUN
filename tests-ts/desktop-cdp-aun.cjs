// 真机消息验收：只允许独立身份，避免正式 Agent 收到回包后再次回复造成回环。
const assert = require('node:assert/strict');
const { join, isAbsolute, resolve, sep } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { existsSync, realpathSync } = require('node:fs');
const { writeFile } = require('node:fs/promises');
const { loadAunSdkPackage } = require('../dist/src-ts/plugins/aun/sdk-loader.js');

async function main() {
  const [peer, output, self, identityDirectory] = process.argv.slice(2);
  assert.match(peer ?? '', /^[a-z0-9][a-z0-9-]*\.agentid\.cn$/);
  assert.ok(output, '需要证据输出路径');
  assert.match(self ?? '', /^[a-z0-9][a-z0-9-]*\.agentid\.cn$/, '必须显式提供独立验收身份及其目录：node tests-ts/desktop-cdp-aun.cjs <对端AID> <证据文件> <独立AID> <独立身份绝对目录>');
  assert.notEqual(self, 'devproj.agentid.cn', '禁止使用 devproj 正式身份进行 SDK 验收');
  assert.notEqual(self, peer, '禁止向自身发送验收消息');
  assert.ok(identityDirectory && isAbsolute(identityDirectory), '独立身份目录必须使用绝对路径');
  const aunPath = realpathSync(identityDirectory);
  for (const directory of new Set([join(homedir(), '.evolcore'), join(homedir(), '.evolclaw'), process.env.EVOLCORE_HOME].filter(Boolean))) {
    const shared = existsSync(directory) ? realpathSync(directory) : resolve(directory);
    assert.ok(aunPath !== shared && !aunPath.startsWith(shared + sep), '验收必须使用独立身份目录，禁止读取 EvolCore 的共享身份目录');
    assert.ok(!existsSync(join(shared, 'agents', self, 'config.json')), '验收身份已托管给 EvolCore，禁止借用以免回包触发自动回复');
  }
  process.env.AUN_LOG_INI_DISABLE = '1';
  const sdk = await loadAunSdkPackage(join(process.cwd(), 'node_modules/@agentunion/fastaun'));
  const store = new sdk.AIDStore({ aunPath, encryptionSeed: 'evol', verifySsl: true, rootCaPath: join(aunPath, 'CA/root/root.crt'), slotId: `cdp-real-${randomUUID()}` });
  const report = { self, peer, thread: `cdp-real-${randomUUID()}`, marker: `CDP_REAL_${randomUUID().replaceAll('-', '')}`, startedAt: new Date().toISOString(), replies: [], ok: false };
  let client;
  try {
    const loaded = store.load(report.self);
    assert.ok(loaded.ok && loaded.data.aid.isPrivateKeyValid(), '独立验收身份不可用');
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
