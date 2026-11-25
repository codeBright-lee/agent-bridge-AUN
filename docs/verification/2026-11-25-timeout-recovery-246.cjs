// 隔离候选包连接真实桌面，纯文字验证，不启动、重启或升级桌面。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
async function main() {
  const [kind, packageDir, dataDir, outputPath] = process.argv.slice(2);
  const metadata = require(path.join(packageDir, 'package.json'));
  const Plugin = require(path.join(packageDir, metadata.main)).default;
  const result = { startedAt: new Date().toISOString(), kind, version: metadata.version, rounds: [] };
  await fs.mkdir(dataDir, { recursive: true });
  let plugin, client, previous;
  const began = Date.now();
  try {
    if (kind === 'qwenwork') {
      const { QwenCdpClient } = require(path.join(packageDir, 'dist/src-ts/plugins/qwenwork/cdp-client.js'));
      client = new QwenCdpClient({ port: 9228, dataDir });
      plugin = new Plugin({ client, httpPort: 0, healthIntervalMs: 600000 });
      await plugin.activate({ dataDir, config: { cdpPort: 9228, httpPort: 0, autoStart: false } });
      await client.healthCheck();
      const before = await client.readTaskState();
      assert.equal(before.generating, false, '生成中不能接管');
      assert.equal(before.input.trim(), '', '保留用户草稿');
      previous = before.chatId;
      result.before = { chatId: previous, generating: before.generating, draftLength: before.input.length };
      await client.createSession(undefined, true, true);
      const originalMessage = client.onMessage.bind(client);
      const droppedId = client.sequence + 1;
      client.onMessage = raw => {
        let value; try { value = JSON.parse(raw); } catch { return originalMessage(raw); }
        if (value.id === droppedId) { result.droppedReadResponse = true; return; }
        return originalMessage(raw);
      };
      await assert.rejects(client.cdp('Runtime.evaluate', { expression: '1', returnByValue: true }, 100), /超时/);
      client.onMessage = originalMessage;
      result.discardedConnection = !client.connected();
      assert.equal(result.discardedConnection, true);
      let submissions = 0;
      const evaluate = client.evaluate.bind(client);
      client.evaluate = async expression => {
        const value = await evaluate(expression);
        if (expression.includes('reservation.submitting = true') && value === true) submissions++;
        return value;
      };
      const marker = 'QW43_' + Date.now().toString(36).toUpperCase() + ';42';
      const start = Date.now();
      const response = await plugin.handle({ task: '这是纯文字验收，不要使用工具，只回复：' + marker, timeoutMs: 180000, signal: new AbortController().signal });
      result.rounds.push({ text: response.text, sessionId: response.sessionId, elapsedMs: Date.now() - start });
      result.submitClicks = submissions;
      assert.equal(response.text.trim(), marker);
      assert.equal(submissions, 1);
      const state = await client.readTaskState();
      assert.equal(state.generating, false);
      assert.equal(state.input.trim(), '');
      if (previous) await client.activateSession(previous);
      result.previousSessionRestored = (await client.currentSessionId()) === previous;
      assert.equal(result.previousSessionRestored, true);
      result.healthAfter = await plugin.health();
      assert.equal(result.healthAfter.status, 'ready');
    } else {
      // 官方 Gateway 按 Windows 登录会话隔离，SSH 验证不得抢占线上单实例。
      if (process.platform === 'win32') {
        const command = `$owner = Get-NetTCPConnection -LocalPort 26107 -State Listen | Select-Object -First 1 -ExpandProperty OwningProcess; if (!$owner) { throw '找不到后台监听进程' }; @{self=(Get-Process -Id ${process.pid}).SessionId; daemon=(Get-Process -Id $owner).SessionId} | ConvertTo-Json -Compress`;
        const sessions = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' }));
        result.windowsSessions = sessions;
        assert.equal(sessions.self, sessions.daemon, 'Hermes 验证必须在后台所在的 Windows 登录会话运行，禁止通过 SSH 创建另一会话的 Gateway');
      }
      const { HermesGatewayClient } = require(path.join(packageDir, 'dist/src-ts/plugins/hermes/client.js'));
      client = new HermesGatewayClient();
      plugin = new Plugin({ client });
      await plugin.activate({ dataDir, config: {}, logger: { info() {}, warn() {}, error() {} } });
      const marker = 'HMS106_' + Date.now().toString(36).toUpperCase() + ';42';
      const start = Date.now();
      const first = await plugin.handle({ task: '这是纯文字验收，不要使用工具，只回复：' + marker, newSession: true, timeoutMs: 180000, signal: new AbortController().signal });
      result.rounds.push({ text: first.text, sessionId: first.sessionId, elapsedMs: Date.now() - start });
      assert.equal(first.text.trim(), marker);
      const next = Date.now();
      const second = await plugin.handle({ task: '回忆上一轮的验收码和结果，不要使用工具，只回复上一轮的完整字符串。', sessionId: first.sessionId, timeoutMs: 180000, signal: new AbortController().signal });
      result.rounds.push({ text: second.text, sessionId: second.sessionId, elapsedMs: Date.now() - next });
      assert.equal(second.text.trim(), marker);
      assert.equal(second.sessionId, first.sessionId);
      result.healthAfter = await plugin.health();
      assert.equal(result.healthAfter.status, 'ready');
    }
    result.ok = true;
  } catch (error) {
    result.ok = false;
    result.error = error.stack || String(error);
    process.exitCode = 1;
  } finally {
    if (plugin) await plugin.deactivate('stop', { preserveDesktop: true });
    else client?.close();
    result.elapsedMs = Date.now() - began;
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
  }
}
main().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
