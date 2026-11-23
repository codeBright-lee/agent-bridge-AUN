// 验收原任务有草稿时的新建与恢复，清理仅限本脚本写入且内容仍完全相同的测试草稿。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

async function main() {
  const [packageDir, dataDir, outputPath] = process.argv.slice(2);
  const metadata = require(path.join(packageDir, 'package.json'));
  const Plugin = require(path.join(packageDir, metadata.main)).default;
  const cdpPath = path.join(packageDir, 'dist/src-ts/plugins/zcode/cdp-client.js');
  const { ZcodeCdpClient, zcodeSnapshotScript } = require(cdpPath);
  const client = new ZcodeCdpClient({ port: 9231, attachmentDirectory: path.join(dataDir, 'attachments') });
  const plugin = new Plugin({ client });
  const result = { startedAt: new Date().toISOString(), version: metadata.version, rounds: [] };
  const drafts = new Map();
  let previous;
  const snapshot = () => client.evaluate(zcodeSnapshotScript);
  async function clearOwnDraft(id, text) {
    await client.activateConversation(id);
    const state = await snapshot();
    if (state.draft !== text) return;
    await client.evaluate(`(() => {
      const state = ${zcodeSnapshotScript};
      if (state.sessionId !== ${JSON.stringify(id)} || state.draft !== ${JSON.stringify(text)} || state.running || state.interaction) throw Error('测试草稿已变化，不清理');
      const editor = document.querySelector('[data-testid="v4-pane-shell-workspace-main"] [data-testid="v4-composer-input"]');
      editor.focus(); window.getSelection().selectAllChildren(editor); return document.execCommand('delete');
    })()`);
    assert.equal((await snapshot()).draft, '');
  }
  try {
    assert.equal(metadata.version, '1.0.23');
    assert.equal(require(path.join(packageDir, 'plugin.json')).version, metadata.version);
    assert.equal(plugin.manifest.version, metadata.version);
    result.cdpSha256 = createHash('sha256').update(await fs.readFile(cdpPath)).digest('hex');
    await fs.mkdir(dataDir, { recursive: true });
    await plugin.activate({ dataDir, config: { cdpPort: 9231, autoStart: false, timeoutMs: 180000 }, logger: { info() {}, warn() {}, error() {} }, http: { register() { return () => {}; }, unregister() {} } });
    previous = await snapshot();
    result.before = { sessionId: previous.sessionId, draftLength: previous.draft.length, running: previous.running, waiting: !!previous.interaction };
    assert.equal(previous.running, false); assert.equal(!!previous.interaction, false);
    const marker = 'ZC23_' + Date.now().toString(36).toUpperCase();
    const sessionA = 'zcode-draft-a-' + marker, sessionB = 'zcode-draft-b-' + marker;
    async function send(sessionId, expected) {
      const response = await plugin.handle({ task: `不要使用工具，只回复：${expected}`, sessionId, timeoutMs: 180000 });
      const nativeId = await client.conversationId();
      result.rounds.push({ text: response.text, nativeId });
      console.log(JSON.stringify(result.rounds.at(-1)));
      assert.equal(response.text.trim(), expected);
      return nativeId;
    }
    async function addDraft(id) {
      const text = marker + '_测试草稿_' + id;
      const state = await snapshot(); assert.equal(state.draft, '');
      await client.evaluate("document.querySelector('[data-testid=\"v4-pane-shell-workspace-main\"] [data-testid=\"v4-composer-input\"]').focus()");
      await client.cdp('Input.insertText', { text });
      assert.equal((await snapshot()).draft, text);
      drafts.set(id, text);
    }
    const nativeA = await send(sessionA, marker + '；42');
    await addDraft(nativeA);
    const nativeB = await send(sessionB, marker + '_NEW；42');
    assert.notEqual(nativeA, nativeB);
    result.newWithDraft = true;
    await addDraft(nativeB);
    await client.activateConversation(nativeA);
    assert.equal(await client.conversationId(), nativeA);
    result.restoreWithDraft = true;
    result.nativePreservedDraftA = (await snapshot()).draft === drafts.get(nativeA);
    await clearOwnDraft(nativeA, drafts.get(nativeA)); drafts.delete(nativeA);
    assert.equal(await send(sessionA, marker + '_CONTINUE；42'), nativeA);
    result.healthAfter = await plugin.health(); assert.equal(result.healthAfter.status, 'ready');
    result.ok = true;
  } catch (error) {
    result.ok = false; result.error = error.stack || String(error); throw error;
  } finally {
    try {
      for (const [id, text] of drafts) await clearOwnDraft(id, text);
      if (previous?.sessionId) {
        await client.activateConversation(previous.sessionId);
        const restored = await snapshot();
        result.previousSessionRestored = restored.sessionId === previous.sessionId;
        result.previousDraftUnchanged = restored.draft === previous.draft;
      }
    } catch (error) { result.cleanupError = String(error); result.ok = false; }
    await plugin.deactivate('stop', { preserveDesktop: true });
    result.finishedAt = new Date().toISOString();
    await fs.writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({ ok: result.ok, outputPath, error: result.error, cleanupError: result.cleanupError }));
    if (!result.ok) process.exitCode = 1;
  }
}

main().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
