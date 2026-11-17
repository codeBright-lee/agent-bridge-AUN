const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const root = __dirname;
const installed = path.join(root, 'candidate-final', 'node_modules', 'agent-bridge-workbuddy');
const expected = require('./candidate.json');
for (const [file, hash] of Object.entries(expected.files)) assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(installed, file))).digest('hex'), hash, file);
const entry = require(installed);
const Plugin = entry.default ?? entry;
const state = path.join(process.env.APPDATA, 'agent-bridge', 'state');
const port = JSON.parse(fs.readFileSync(path.join(state, 'workbuddy', 'desktop-cdp.json'), 'utf8')).port;
const marker = 'WB_DRAFT_246_' + randomUUID().slice(0, 8).toUpperCase();
const knownPath = path.join(state, 'workbuddy', 'known-sessions.json');
const knownBefore = fs.readFileSync(knownPath);
const result = { startedAt: new Date().toISOString(), sourceCommit: '93a379cbc657d3d9d906235e410baa24b829011d', version: '1.1.47', port, marker, stages: [], ok: false };
const save = () => fs.writeFileSync(path.join(root, 'real-result.json'), JSON.stringify(result, null, 2) + '\n');
const record = (name, fields = {}) => { result.stages.push({ name, at: new Date().toISOString(), ...fields }); save(); console.log(JSON.stringify(result.stages.at(-1))); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let client, original;
const plugin = new Plugin({ cdpPort: port, expertSelection: false });
async function setInput(text, skill = false) {
  const value = await client.evaluate(`(() => {
    const element = document.querySelector('[data-slate-editor][contenteditable="true"]');
    for (let fiber = element?.[Object.keys(element).find(key => key.startsWith('__reactFiber'))], depth = 0; fiber && depth < 32; fiber = fiber.return, depth++) {
      const editor = fiber.memoizedProps?.editor;
      if (!editor || typeof editor.start !== 'function' || typeof editor.insertNodes !== 'function') continue;
      element.focus();
      editor.select({ anchor: editor.start([]), focus: editor.end([]) });
      editor.insertText(${JSON.stringify(text)});
      if (${skill}) {
        editor.insertNodes({ type: 'phrase', character: 'Excel 表格处理', trigger: '@', children: [{ text: '' }], id: ${JSON.stringify(marker)}, _contentBlock: { type: 'resource_link', name: 'Excel 表格处理', uri: 'skill://workbuddy-draft-regression', _meta: { displayAsContext: false, displayAsPhrase: true, icon: 'skill', type: 'skill', mentionType: 'skill', displayText: 'Excel 表格处理' } } });
        editor.select(editor.end([]));
        editor.insertText('\\u200B\\u200B');
      }
      return true;
    }
    return false;
  })()`);
  assert.equal(value, true, '通过真实 Slate 编辑器准备输入状态');
  await wait(250);
}
async function main() {
  assert.equal(require(path.join(installed, 'package.json')).version, result.version);
  await plugin.activate({ config: { transport: 'cdp', autoStart: false, dailyPoints: false }, dataDir: path.join(root, 'test-state'), logger: { info() {}, warn() {}, error() {} } });
  client = plugin.client;
  assert.equal((await plugin.health()).status, 'ready');
  const initial = await client.historyAvailability();
  assert.equal(Boolean(initial.waiting || initial.generating || initial.draft), false, '开始前桌面须空闲');
  original = await client.conversationId();
  record('候选包已连接真实桌面', { original, initial });
  await client.createTask();
  await setInput('', true);
  const raw = await client.evaluate(`(() => { const editor = document.querySelector('[data-slate-editor][contenteditable="true"]'); const copy = editor.cloneNode(true); copy.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(item => item.remove()); return { oldText: copy.textContent.replace(/[\\uFEFF\\u200B]/g, '').trim(), skills: editor.querySelectorAll('[data-slate-void="true"]').length }; })()`);
  assert.equal(raw.oldText, 'Excel 表格处理');
  assert.equal((await client.historyAvailability()).draft, false);
  record('仅技能标签时旧读取非空而新正文为空', raw);
  const sessionId = 'draft-regression-' + marker;
  const first = await plugin.handle({ task: `请只回复：${marker}_NEW_42`, sessionId, timeoutMs: 90000 });
  assert.ok(first.text.includes(marker + '_NEW_42'), '真实新建回复标记');
  const nativeId = await client.conversationId();
  assert.ok(nativeId);
  record('技能标签不阻止真实新建和首轮回复', { nativeId, text: first.text });
  await setInput('不会提交的旧草稿_' + marker);
  assert.equal((await client.historyAvailability()).draft, true);
  const second = await plugin.handle({ task: `请只回复：${marker}_CONTINUE_43`, sessionId, timeoutMs: 90000 });
  assert.ok(second.text.includes(marker + '_CONTINUE_43'));
  assert.equal(await client.conversationId(), nativeId);
  record('普通续聊替换已有正文并保持原生任务', { nativeId, text: second.text });
  const invoke = async (action, params) => {
    const ability = plugin.abilities.find(item => item.definition.path === 'agent/task/' + action);
    assert.ok(ability);
    return ability.handler(params, { providerAid: 'local-verification.agentid.cn', callerAid: 'local-verification-peer.agentid.cn', path: ability.definition.path, signal: new AbortController().signal });
  };
  await setInput('不会提交的远程旧草稿_' + marker);
  await invoke('switch', { sessionId: nativeId });
  const third = await invoke('run', { task: `请只回复：${marker}_NATIVE_44` });
  assert.ok(third.text.includes(marker + '_NATIVE_44'));
  assert.equal(third.sessionId, nativeId);
  const userMessages = await client.evaluate(`[...document.querySelectorAll('[data-user-message-id] .cr-user-content')].map(item => item.innerText.trim())`);
  assert.deepEqual(userMessages, [`请只回复：${marker}_NEW_42`, `请只回复：${marker}_CONTINUE_43`, `请只回复：${marker}_NATIVE_44`]);
  record('远程任务使用 Slate 替换正文且没有提交旧草稿', { nativeId, text: third.text, userMessages, checkedFiles: Object.keys(expected.files).length, integrity: expected.integrity });
  assert.ok(fs.readFileSync(knownPath).equals(knownBefore));
  record('正式 daemon 会话映射保持原样');
  result.ok = true;
}
main().catch(error => { result.error = { message: error.message, code: error.code, stage: error.stage }; console.error(JSON.stringify(result.error)); process.exitCode = 1; }).finally(async () => {
  try { if (original && client?.connected()) { await client.activateConversation(original, true); assert.equal(await client.conversationId(), original); record('已恢复原桌面任务', { original }); } await plugin.deactivate('reload'); }
  catch (error) { result.ok = false; result.cleanupError = error.message; process.exitCode = 1; }
  result.finishedAt = new Date().toISOString(); save(); console.log(JSON.stringify({ ok: result.ok, resultPath: path.join(root, 'real-result.json') }));
});
