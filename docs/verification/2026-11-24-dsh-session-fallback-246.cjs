// 在 .246 隔离安装的候选包上验收真实桌面：失效绑定新建、持久化和重载续聊。
// 用法：node 本脚本 <候选包目录> <隔离数据目录> <源码提交>
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const packageRoot = path.resolve(process.argv[2]);
const dataDir = path.resolve(process.argv[3]);
const sourceCommit = process.argv[4];
const { DshPlugin } = require(path.join(packageRoot, "dist/src-ts/plugins/dsh/index.js"));
const { DshCdpClient } = require(path.join(packageRoot, "dist/src-ts/plugins/dsh/cdp-client.js"));

(async () => {
  assert.match(sourceCommit, /^[0-9a-f]{40}$/);
  await fs.mkdir(dataDir, { recursive: true });
  const resultPath = path.join(dataDir, "result.json");
  const report = { sourceCommit, mocked: false, version: require(path.join(packageRoot, "package.json")).version, startedAt: new Date().toISOString(), logs: [], created: [] };
  const missing = `session-missing-${crypto.randomUUID()}`;
  const marker = `DSH45_${crypto.randomBytes(6).toString("hex")}`;
  let plugin, client, before;
  const connect = async () => {
    client = new DshCdpClient({ port: 9226, connectionTimeoutMs: 5000 });
    const create = client.createSession.bind(client);
    client.createSession = async force => { const id = await create(force); report.created.push(id); return id; };
    plugin = new DshPlugin({ client });
    await plugin.activate({ config: { autoStart: false }, dataDir, logger: {
      info(message, fields) { report.logs.push({ message, ...fields }); },
      error(message) { report.logs.push({ error: message }); },
    } });
  };
  try {
    await fs.writeFile(path.join(dataDir, "desktop-selection.json"), JSON.stringify({ version: 1, bindings: { [missing]: { selected: missing, aliases: [missing] } } }));
    await connect();
    before = await client.state();
    assert.equal(before.busy, false, "桌面生成中，不能验收");
    assert.equal(before.editorText, "", "保留用户草稿，不执行验收");
    assert.deepEqual(before.pendingAttachments, [], "保留待发附件，不执行验收");
    const first = await plugin.handle({ sessionId: missing, task: `这是纯文字验收，不要调用工具、读取文件或访问网络。请记住口令 ${marker}，本轮只回复该口令。`, timeoutMs: 60000 });
    assert.equal(first.text.trim(), marker, "首轮口令不匹配");
    assert.match(first.sessionId, /^session-/);
    assert.notEqual(first.sessionId, missing);
    assert.equal(report.created.length, 1, "只创建一个新会话");
    const saved = JSON.parse(await fs.readFile(path.join(dataDir, "desktop-selection.json"), "utf8"));
    assert.equal(saved.bindings[missing].selected, first.sessionId);
    assert.ok(saved.bindings[missing].aliases.includes(first.sessionId));
    report.first = { sessionId: first.sessionId, text: first.text, bindingSaved: true, turnCount: (await client.state()).turnCount };
    // 释放隔离插件选择后切回原桌面，再重载，防止将测试切换解释为用户重绑定。
    await plugin.desktopSelection.release();
    await client.activateSession(before.sessionId);
    await plugin.deactivate("reload", { preserveDesktop: true });
    await connect();
    const second = await plugin.handle({ sessionId: missing, task: "不要调用工具，只回复上一轮记住的测试口令。", timeoutMs: 60000 });
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.text.trim(), marker, "重载续聊口令不匹配");
    assert.equal(report.created.length, 1, "重载续聊不得再次新建");
    report.resumed = { sessionId: second.sessionId, text: second.text, turnCount: (await client.state()).turnCount };
    report.passed = true;
  } catch (error) {
    report.passed = false;
    report.error = error.message;
    process.exitCode = 1;
  } finally {
    if (client?.connected() && before) {
      try {
        const current = await client.state();
        assert.equal(current.busy, false, "测试任务仍在执行，保留当前页面");
        assert.equal(current.editorText, "", "测试后有草稿，保留当前页面");
        await plugin.desktopSelection.release();
        await client.activateSession(before.sessionId);
        const restored = await client.state();
        assert.equal(restored.sessionId, before.sessionId);
        assert.equal(restored.turnCount, before.turnCount);
        assert.equal(restored.conversationText, before.conversationText);
        report.originalRestored = true;
      } catch (error) { report.originalRestored = false; report.cleanupError = error.message; report.passed = false; process.exitCode = 1; }
    }
    await plugin?.deactivate("reload", { preserveDesktop: true });
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(resultPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
