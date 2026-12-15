// Windows 真机验收：先部署已提交候选，再验证共享聊天草稿拒绝、原话题重试与旧话题恢复。
// 用法：node 本脚本 <deploy|rollback|chat> <验收目录>；目录预置 candidate 及 artifact.json。
const fs = require("node:fs/promises"), path = require("node:path"), assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const root = path.resolve(process.argv[3] || "."), mode = process.argv[2];
const install = ["agent-bridge-aun", "mu-agent-bridge"].map(name => path.join(process.env.LOCALAPPDATA, name))
  .find(directory => require("node:fs").existsSync(path.join(directory, "node/common.js")));
assert.ok(install, "未找到桌面安装目录");
const state = path.join(process.env.USERPROFILE, ".agent-bridge", "state");
const live = path.join(state, "npm/agent-bridge-auncore/node_modules/agent-bridge-auncore");
const prefix = path.resolve(live, "../..");
const candidate = path.join(root, "candidate"), backup = path.join(root, "original-package");
process.env.NODE_PATH = [path.join(live, "node_modules"), path.dirname(live), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
require("node:module").Module._initPaths();
const read = async file => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const sha = value => createHash("sha256").update(value).digest("hex");
const save = (file, value) => fs.writeFile(path.join(root, file), JSON.stringify(value, null, 2) + "\n");
async function api(route, body) {
  const address = await read(path.join(state, "daemon-address.json"));
  const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
    ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(120000),
  });
  const result = await response.json();
  assert.ok(response.ok, `后台接口失败：${route}，HTTP ${response.status}，${result.error || ""}`);
  return result;
}
async function digest(directory) {
  const entries = [];
  async function walk(relative = "") {
    for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      if (!relative && entry.name === "node_modules") continue;
      const file = relative + entry.name;
      if (entry.isDirectory()) await walk(file + "/");
      else { assert.ok(entry.isFile(), "候选含不支持的文件类型"); entries.push([file, sha(await fs.readFile(path.join(directory, file)))]); }
    }
  }
  await walk();
  entries.sort((a, b) => a[0].localeCompare(b[0], "en-US"));
  return sha(JSON.stringify(entries));
}
async function snapshot() {
  assert.equal((await api("/api/health")).status, "ok");
  const plugins = (await api("/api/plugins")).plugins;
  const aun = plugins.find(item => item.id === "aun");
  assert.equal(aun.status, "ready"); assert.equal(path.resolve(aun.path), live);
  return { pid: (await read(path.join(state, "daemon-address.json"))).pid, version: aun.version,
    config: sha(await fs.readFile(path.join(state, "aun/config.json"))),
    others: plugins.filter(item => item.id !== "aun").map(({ id, version, status }) => ({ id, version, status })), package: await digest(live),
    dependencies: await fs.access(path.join(live, "node_modules")).then(() => digest(path.join(live, "node_modules")), () => null) };
}
async function deploy() {
  const artifact = await read(path.join(root, "artifact.json")), before = await snapshot();
  assert.equal(await digest(candidate), artifact.packageDigest);
  for (const file of ["package.json", "plugin.json"]) assert.equal((await read(path.join(candidate, file))).version, artifact.version);
  const entry = require(path.join(candidate, "dist/src-ts/plugins/aun/index.js"));
  assert.equal(new entry.default().manifest.version, artifact.version);
  assert.equal(await fs.access(backup).then(() => true, () => false), false, "备份已存在，拒绝覆盖");
  await fs.cp(prefix, backup, { recursive: true });
  const cache = path.join(state, "downloads/agent-bridge-auncore", artifact.version);
  assert.equal(await fs.access(cache).then(() => true, () => false), false, "升级缓存已存在，拒绝覆盖");
  await fs.cp(prefix, cache, { recursive: true });
  const staged = path.join(cache, "node_modules/agent-bridge-auncore");
  for (const file of await fs.readdir(staged)) if (file !== "node_modules") await fs.rm(path.join(staged, file), { recursive: true, force: true });
  await fs.cp(candidate, staged, { recursive: true });
  assert.equal(await digest(staged), artifact.packageDigest);
  await save("deploy.json", { artifact, before, passed: false });
  try {
    await api("/api/plugins/aun/update", { packageName: "agent-bridge-auncore", version: artifact.version });
    const after = await snapshot();
    assert.equal(after.version, artifact.version); assert.equal(after.package, artifact.packageDigest);
    assert.equal(after.pid, before.pid); assert.equal(after.config, before.config); assert.deepEqual(after.others, before.others);
    assert.equal(after.dependencies, before.dependencies);
    await save("deploy.json", { artifact, before, after, passed: true, at: new Date().toISOString() });
    console.log(JSON.stringify({ deployed: true, version: after.version, sourceCommit: artifact.sourceCommit, packageDigest: after.package }));
  } catch (error) {
    if ((await snapshot()).package !== before.package) await rollback();
    throw error;
  }
}
async function rollback() {
  const record = await read(path.join(root, "deploy.json"));
  const cache = path.join(state, "downloads/agent-bridge-auncore", record.before.version);
  assert.equal(await fs.access(cache).then(() => true, () => false), false, "回滚缓存已存在，拒绝覆盖");
  await fs.cp(backup, cache, { recursive: true });
  await api("/api/plugins/aun/update", { packageName: "agent-bridge-auncore", version: record.before.version });
  const after = await snapshot(); assert.equal(after.package, record.before.package); assert.equal(after.version, record.before.version);
  console.log(JSON.stringify({ rolledBack: true }));
}
async function chat() {
  const { paths, BridgeApi } = require(path.join(install, "node/common.js"));
  const { DesktopChat } = require(path.join(install, "node/desktop-chat.js"));
  const { DesktopAcp } = require(path.join(install, "node/desktop-acp.js"));
  const context = paths(install), address = await read(path.join(state, "daemon-address.json"));
  const port = (await read(path.join(state, "doubao/desktop-cdp.json"))).port;
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find(item => item.type === "page" && item.url?.includes("/chat"));
  assert.ok(page, "未发现现有豆包聊天页");
  const ws = new WebSocket(page.webSocketDebuggerUrl), pending = new Map(); let id = 0;
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = event => { const message = JSON.parse(event.data); pending.get(message.id)?.(message); pending.delete(message.id); };
  async function evaluate(expression) {
    const current = ++id, task = new Promise(resolve => pending.set(current, resolve));
    ws.send(JSON.stringify({ id: current, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    const message = await Promise.race([task, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("桌面读取超时")), 10000); timer.unref(); })]);
    assert.ok(!message.error && !message.result.exceptionDetails, "豆包页面检查失败");
    return message.result.result.value;
  }
  const capture = `(()=>{const root=document.querySelector('[data-testid="chat_input_input"]'),editor=root?.querySelector('[contenteditable="true"]')?.editor;if(!editor?.getJSON||!editor.commands?.setContent)throw Error('编辑器不支持备份');return {url:location.href,doc:editor.getJSON(),html:editor.getHTML(),text:root.innerText,messages:document.querySelectorAll('[data-testid="send_message"],[data-testid="receive_message"]').length}})()`;
  const before = await evaluate(capture), peer = process.env.BRIDGE_TEST_PEER;
  assert.ok(peer, "需要 BRIDGE_TEST_PEER");
  assert.ok(before.url.endsWith("/chat") && before.messages === 0, "验收前应停留在空白页，保留已有会话");
  await fs.writeFile(path.join(root, "draft-before.json"), JSON.stringify(before, null, 2), { flag: "wx" });
  assert.deepEqual(await read(path.join(root, "draft-before.json")), before);
  const desktop = new DesktopChat(new BridgeApi(address.port), context);
  const acp = new DesktopAcp(desktop, context, peer, { pollMs: 750, maxWaitMs: 120000 });
  const report = { passed: false, peer, startedAt: new Date().toISOString(), turns: [] };
  let cleared = false, temporaryDraft;
  async function prompt(sessionId, text) {
    const events = [], result = await acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, event => events.push(event));
    const reply = events.map(event => event.params?.update?.content?.text || "").join("");
    report.turns.push({ sessionId, text, reply, result }); await save("chat.json", report);
    return reply;
  }
  try {
    if (!before.text.trim()) {
      await evaluate(`(()=>{const e=document.querySelector('[data-testid="chat_input_input"] [contenteditable="true"]').editor;e.commands.setContent('<p>共享聊天草稿保护验证-${randomUUID()}</p>',true);return true})()`);
      temporaryDraft = await evaluate(capture);
    }
    const session = await acp.request("session/new", {}); report.sessionId = session.sessionId;
    const marker = "共享恢复-" + randomUUID().slice(0, 8);
    const task = `这是共享聊天连通性测试。请记住口令“${marker}”，现在只回复该口令，不执行其他操作。`;
    const automatic = process.env.BRIDGE_TEST_AUTO_DRAFT === "1";
    if (automatic) {
      cleared = true;
      assert.ok((await prompt(session.sessionId, task)).includes(marker), "自动清理草稿后没有收到本次口令");
      const expected = temporaryDraft || before;
      const backups = (await fs.readFile(path.join(state, "doubao/draft-recovery.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
      assert.ok(backups.some(item => item.url === expected.url && item.html === expected.html
        && JSON.stringify(item.doc) === JSON.stringify(expected.doc) && item.text === expected.text), "未找到完整原草稿备份");
      report.automaticDraftBackedUp = true;
    } else {
      const refused = await prompt(session.sessionId, "这是草稿保护验收，请只回复测试通过。");
      assert.ok(refused.includes("NATIVE_TASK_NOT_STARTED") && refused.includes("草稿"), "没有收到明确未启动回执");
    }
    const selected = await acp.session(session.sessionId), thread = selected.targets[0].threadId;
    if (!automatic) {
      const stored = (await read(path.join(state, "aun/threads.json"))).records.find(item => item.self === peer && item.threadId === thread);
      assert.equal(stored.nativeTask.state, "unstarted");
      await evaluate(`(()=>{const e=document.querySelector('[data-testid="chat_input_input"] [contenteditable="true"]').editor;e.commands.clearContent(true);if(!e.isEmpty)throw Error('草稿未清空');return true})()`); cleared = true;
      assert.ok((await prompt(session.sessionId, task)).includes(marker));
    }
    const mapped = (await read(path.join(state, "aun/threads.json"))).records.find(item => item.self === peer && item.threadId === thread);
    assert.equal(mapped.nativeTask.state, "ready"); report.threadId = thread; report.nativeSessionId = mapped.nativeTask.sessionId;
    await api("/api/plugins/aun/stop", {}); await api("/api/plugins/aun/start", {});
    assert.ok((await prompt(session.sessionId, "请只回复刚才要求记住的口令，不执行其他操作。")).includes(marker));
    const after = (await read(path.join(state, "aun/threads.json"))).records.find(item => item.self === peer && item.threadId === thread);
    assert.equal(after.nativeTask.sessionId, report.nativeSessionId);
    if (process.env.BRIDGE_TEST_OLD_THREAD) {
      const old = process.env.BRIDGE_TEST_OLD_THREAD, batchId = randomUUID(), marker = "旧话题恢复-" + randomUUID().slice(0, 8);
      const request = await desktop.run("chat-send", { batchId, text: `这是修复验收，请只回复“${marker}”，不要执行其他操作。`, targets: [{ peerAid: peer, threadId: old }] });
      assert.ok(request.results.every(item => item.status !== "failed"));
      let reply = "";
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        const history = await desktop.run("chat-read", { peerAid: peer, threadId: old });
        reply = history.messages.filter(item => item.role === "assistant").map(item => item.text).join("\n");
        if (reply.includes(marker)) break;
        await new Promise(resolve => setTimeout(resolve, 750));
      }
      assert.ok(reply.includes(marker), "原故障话题没有返回本次口令"); report.originalThreadRecovered = old;
    }
    report.passed = true;
  } finally {
    acp.close();
    try {
      if (!cleared && temporaryDraft) {
        const current = await evaluate(capture);
        assert.deepEqual(current.doc, temporaryDraft.doc, "测试草稿已变化，未覆盖");
        await evaluate(`(()=>{const e=document.querySelector('[data-testid="chat_input_input"] [contenteditable="true"]').editor;e.commands.setContent(${JSON.stringify(before.doc)},true);return true})()`);
        assert.deepEqual((await evaluate(capture)).doc, before.doc); report.draftRestored = true;
      }
      if (cleared) {
        const current = await evaluate(capture); assert.equal(current.text.trim(), "", "桌面出现新草稿，未覆盖");
        if (current.url !== before.url) {
          await evaluate(`(()=>{const b=document.querySelector('[data-testid="create_conversation_button"] [role="button"]');if(!b)throw Error('新对话入口不可用');b.click();return true})()`);
          for (let i = 0; i < 40; i++) { if ((await evaluate(capture)).url === before.url) break; await new Promise(resolve => setTimeout(resolve, 100)); }
        }
        await evaluate(`(()=>{const e=document.querySelector('[data-testid="chat_input_input"] [contenteditable="true"]').editor;if(location.href!==${JSON.stringify(before.url)}||!e.isEmpty)throw Error('页面已变化');e.commands.setContent(${JSON.stringify(before.doc)},true);return true})()`);
        const restored = await evaluate(capture); assert.deepEqual(restored.doc, before.doc); assert.equal(restored.html, before.html); report.draftRestored = true;
      }
    } finally { ws.close(); report.finishedAt = new Date().toISOString(); await save("chat.json", report); }
  }
  console.log(JSON.stringify({ passed: report.passed, threadId: report.threadId, nativeSessionId: report.nativeSessionId, originalThreadRecovered: report.originalThreadRecovered, draftRestored: report.draftRestored }));
}
(async () => {
  assert.equal(process.platform, "win32"); await fs.mkdir(root, { recursive: true });
  if (mode === "deploy") await deploy(); else if (mode === "rollback") await rollback(); else if (mode === "chat") await chat(); else throw new Error("需要 deploy、rollback 或 chat");
})().catch(error => { console.error(JSON.stringify({ passed: false, error: error.message, stack: error.stack })); process.exitCode = 1; });
