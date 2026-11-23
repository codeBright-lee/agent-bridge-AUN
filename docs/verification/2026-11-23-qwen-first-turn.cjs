// 使用指定插件包的公开模型接口验收首轮、续聊和第二个新任务，不启动或升级桌面程序。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

async function main() {
  const [packageDir, dataDir, outputPath] = process.argv.slice(2);
  const metadata = require(path.join(packageDir, 'package.json'));
  const manifest = require(path.join(packageDir, 'plugin.json'));
  const Plugin = require(path.join(packageDir, metadata.main)).default;
  const cdpPath = path.join(packageDir, 'dist/src-ts/plugins/qwenwork/cdp-client.js');
  const { QwenCdpClient } = require(cdpPath);
  const client = new QwenCdpClient({ port: 9228, dataDir });
  const plugin = new Plugin({ client, httpPort: 0 });
  const result = { startedAt: new Date().toISOString(), version: metadata.version, rounds: [], bindings: [], submitClicks: 0 };
  const evaluate = client.evaluate.bind(client);
  client.evaluate = async expression => {
    const value = await evaluate(expression);
    if (expression.includes('return { state, ready:')) result.bindings.push(value);
    if (expression.includes('reservation.submitting = true') && value === true) result.submitClicks++;
    return value;
  };
  await fs.mkdir(dataDir, { recursive: true });
  try {
    assert.equal(metadata.version, '1.0.42');
    assert.equal(manifest.version, metadata.version);
    assert.equal(plugin.manifest.version, metadata.version);
    result.cdpSha256 = createHash('sha256').update(await fs.readFile(cdpPath)).digest('hex');
    await plugin.activate({ dataDir, config: { cdpPort: 9228, httpPort: 0, autoStart: false } });
    result.healthBefore = await plugin.health();
    assert.equal(result.healthBefore.status, 'ready');
    result.startup = await client.evaluate('globalThis.__localIdentityStartup ? { version: globalThis.__localIdentityStartup.version, mode: globalThis.__localIdentityStartup.mode } : null');
    const previousSession = await client.currentSessionId();
    const marker = 'QW42_' + Date.now().toString(36).toUpperCase();
    const sessionId = 'qwenwork-first-turn-' + marker;
    const cases = [
      { sessionId, prompt: `请记住验收码 ${marker}，计算 17 加 25。不要使用工具，只回复：${marker}；42`, expected: marker + '；42' },
      { sessionId, prompt: '请回忆上一轮的验收码与计算结果。不要使用工具，只回复验收码、中文分号、计算结果。', expected: marker + '；42' },
      { sessionId: sessionId + '-new', prompt: `不要使用工具，只回复：${marker}_NEW；42`, expected: marker + '_NEW；42' },
    ];
    for (const [index, item] of cases.entries()) {
      const began = Date.now();
      const response = await plugin.modelProvider.complete({ prompt: item.prompt, sessionId: item.sessionId, timeoutMs: 180000, signal: new AbortController().signal });
      const sessions = JSON.parse(await fs.readFile(path.join(dataDir, 'model-provider-sessions.json'), 'utf8'));
      const round = { round: index + 1, text: response.text, nativeSessionId: sessions[item.sessionId], elapsedMs: Date.now() - began };
      result.rounds.push(round);
      console.log(JSON.stringify(round));
      assert.equal(response.text.trim(), item.expected);
      assert.ok(round.nativeSessionId);
    }
    assert.equal(result.submitClicks, 3);
    assert.equal(result.rounds[0].nativeSessionId, result.rounds[1].nativeSessionId);
    assert.notEqual(result.rounds[0].nativeSessionId, result.rounds[2].nativeSessionId);
    result.previousSessionRestored = (await client.currentSessionId()) === previousSession;
    assert.equal(result.previousSessionRestored, true);
    result.healthAfter = await plugin.health();
    assert.equal(result.healthAfter.status, 'ready');
    assert.equal(result.healthAfter.details.restarts, 0);
    result.ok = true;
  } catch (error) {
    result.ok = false;
    result.error = error.stack || String(error);
    throw error;
  } finally {
    await plugin.deactivate('stop', { preserveDesktop: true });
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({ ok: result.ok, version: result.version, outputPath, error: result.error }));
  }
}

main().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
