// 在 .246 已安装的候选包上验证错误读取和 CDP 恢复，不发送任务或操作桌面。
// 用法：node 本脚本 <agent-bridge-dsh 包目录>
const assert = require('node:assert/strict');
const path = require('node:path');
const packageRoot = path.resolve(process.argv[2]);
const { DshCdpClient } = require(path.join(packageRoot, 'dist/src-ts/plugins/dsh/cdp-client.js'));
const client = new DshCdpClient({ port: 9226, connectionTimeoutMs: 2000 });

(async () => {
  const report = { startedAt: new Date().toISOString(), version: require(path.join(packageRoot, 'package.json')).version };
  try {
    await client.connect();
    const before = await client.state();
    assert.match(before.taskError, /ACCOUNT_QUOTA/);
    report.sessionId = before.sessionId;
    report.nativeError = before.taskError;
    // 仅让当前只读调试请求晚于超时返回，验证失效连接的清理。
    await assert.rejects(client.evaluate('new Promise(resolve => setTimeout(() => resolve(true), 3000))'), /DSH CDP Runtime.evaluate 超时/);
    assert.equal(client.connected(), false);
    report.timedOutConnectionClosed = true;
    await client.connect();
    const after = await client.state();
    assert.equal(after.sessionId, before.sessionId);
    assert.equal(after.turnCount, before.turnCount);
    assert.equal(after.conversationText, before.conversationText);
    assert.equal(after.taskError, before.taskError);
    report.readRestored = true;
    report.taskUnchanged = true;
    report.finishedAt = new Date().toISOString();
    console.log(JSON.stringify(report, null, 2));
  } finally { client.close(); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
