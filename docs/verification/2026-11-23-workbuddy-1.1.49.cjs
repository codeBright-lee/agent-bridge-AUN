// 在空闲的 Windows 测试桌面运行：node 本脚本 候选目录 [旧验证目录] [原桌面会话ID]。
// 候选目录包含 package；旧验证目录包含 state/known-sessions.json，可复用两条测试会话。
// 只发送验证文字，不调用外部工具；结束时等待生成完成并恢复原桌面。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

(async () => {
  const root = process.argv[2];
  const { WorkbuddyPlugin } = require(path.join(root, 'package/dist/src-ts/plugins/workbuddy/index.js'));
  const { WorkbuddyCdpClient } = require(path.join(root, 'package/dist/src-ts/plugins/workbuddy/cdp-client.js'));
  const client = new WorkbuddyCdpClient({ port: 50393 });
  const external = new WorkbuddyCdpClient({ port: 50393 });
  await client.connect();
  await external.connect();
  const original = process.argv[4] || await client.conversationId();
  const availability = await client.historyAvailability();
  if (availability.waiting || availability.generating || availability.draft) throw new Error('当前桌面有任务或草稿，停止验证');
  const dataDir = path.join(root, 'state');
  fs.mkdirSync(dataDir, { recursive: true });
  if (process.argv[3]) fs.copyFileSync(path.join(process.argv[3], 'state/known-sessions.json'), path.join(dataDir, 'known-sessions.json'));
  const expectedCreates = process.argv[3] ? 0 : 1;
  const waitIdle = async () => {
    const deadline = Date.now() + 60000;
    while ((await client.historyAvailability()).generating) {
      if (Date.now() > deadline) throw new Error('桌面未在期限内结束生成');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  let creates = 0;
  let submissions = 0;
  const create = client.createTask.bind(client);
  const complete = client.complete.bind(client);
  client.createTask = async (...args) => { creates++; return create(...args); };
  client.complete = async (...args) => { submissions++; return complete(...args); };
  const plugin = new WorkbuddyPlugin({ client });
  const log = [];
  const progress = message => { log.push(message); console.log(JSON.stringify(message)); };
  const token = '会话恢复验证甲七四二';
  const request = (task, sessionId = 'verify-a') => ({ task, sessionId, timeoutMs: 60000 });
  try {
    await plugin.activate({ dataDir, config: { transport: 'cdp', dailyPoints: false, autoStart: false }, logger: { info() {}, warn(message) { log.push({ warning: message }); }, error() {} } });
    const first = await plugin.handle(request(`这是桥接会话恢复验证。记住口令「${token}」，只回复这个口令。不要调用工具，不要联系任何人。`));
    progress({ stage: '首次回复完成' });
    await waitIdle();
    const sessionA = await client.conversationId();
    assert.ok(first.text.includes(token));
    await client.activateConversation(original, true);
    const second = await plugin.handle(request('只回复本会话上一条的口令，不要调用工具，不要联系任何人。'));
    await waitIdle();
    assert.ok(second.text.includes(token));
    assert.equal(await client.conversationId(), sessionA);
    assert.equal(creates, expectedCreates);
    progress({ check: '桌面切换后首次请求恢复原会话', sessionA, creates, passed: true });

    await plugin.handle(request('这是桥接忙碌保护验证乙，只回复“验证乙”。不要调用工具，不要联系任何人。', 'verify-b'));
    await waitIdle();
    const sessionB = await client.conversationId();
    assert.notEqual(sessionA, sessionB);
    const running = external.complete(request('请直接写一段至少三百字的中文科普文字，主题是春天。不要调用工具，不要联系任何人。', 'verify-b'), undefined, false, sessionB).catch(error => ({ error: String(error) }));
    const deadline = Date.now() + 15000;
    while (!(await client.historyAvailability()).generating) {
      if (Date.now() > deadline) throw new Error('未观测到真实生成状态');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const submitted = submissions;
    await assert.rejects(plugin.handle(request('只回复口令，不要调用工具。')), /正在生成回复|待确认/);
    assert.equal(submissions, submitted);
    assert.equal(await client.conversationId(), sessionB);
    progress({ stage: '当前任务生成保护通过' });
    await client.activateConversation(sessionA, false);
    await assert.rejects(plugin.handle(request('只回复验证乙，不要调用工具。', 'verify-b')), /原会话任务仍在生成|正在生成回复/);
    assert.equal(submissions, submitted);
    progress({ check: '原会话在后台生成时不追加重试消息', sessionB, passed: true });
    await client.activateConversation(sessionB, false);
    await waitIdle();
    await running;
    progress({ check: '其他会话正在生成时不切换或发送', sessionB, creates, passed: true });

    const recovered = await plugin.handle(request('只回复本会话的口令，不要调用工具，不要联系任何人。'));
    await waitIdle();
    assert.ok(recovered.text.includes(token));
    assert.equal(await client.conversationId(), sessionA);
    assert.equal(creates, expectedCreates * 2);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'known-sessions.json'), 'utf8'));
    assert.equal(saved.bindings['verify-a'].conversationId, sessionA);
    assert.equal(saved.bindings['verify-b'].conversationId, sessionB);
    progress({ check: '忙碌结束后保留原绑定继续', creates, passed: true });
  } finally {
    try { await waitIdle(); if (original) await client.activateConversation(original, true); }
    finally { await plugin.deactivate('reload'); external.close(); }
    const result = { original, restored: true, creates, submissions, indexSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'package/dist/src-ts/plugins/workbuddy/index.js'))).digest('hex'), log };
    fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
