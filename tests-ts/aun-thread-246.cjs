// .246 隔离验收：真实 AUN E2EE、现有宿主会话模块和实际 Claude CLI，不改在线 daemon 配置。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { homedir } = require("node:os");
const { randomUUID } = require("node:crypto");
const { createServer } = require("node:http");
const { Module } = require("node:module");
const root = resolve(process.argv[2]), sourceCommit = process.argv[3];
assert.match(sourceCommit || "", /^[a-f0-9]{40}$/);
for (const name of ["TMPDIR", "MAB_INSTALLED_AUN", "MAB_HOST_ROOT", "MAB_NATIVE_ROOT"]) assert.ok(process.env[name], `需要 ${name}`);
const candidate = join(root, "node_modules/agent-bridge-auncore");
process.env.NODE_PATH = join(process.env.MAB_INSTALLED_AUN, "node_modules"); Module._initPaths();
const self = "sdk31-246-100932.agentid.cn", owner = "209530905.agentid.cn";
const topic = `thread-${randomUUID()}`, other = `thread-${randomUUID()}`;
const report = { sourceCommit, self, owner, startedAt: new Date().toISOString(), checks: [], native: [] };
const pending = new Map(), received = [], events = [], routes = new Map(), warnings = [];
const controlIds = new Set();
let plugin, backend, store, client, subscription, server, host, token;
const logger = { info() {}, warn(message) { warnings.push(message); }, error(message) { warnings.push(message); } };
function waitFor(predicate, label, timeout = 120000) {
  const present = received.find(predicate); if (present) return Promise.resolve(present);
  return new Promise((accept, reject) => {
    const entry = { predicate, accept, timer: setTimeout(() => { pending.delete(entry); reject(new Error(`等待超时：${label}`)); }, timeout) };
    pending.set(entry, entry);
  });
}
async function send(payload, control = false) {
  await client.call("message.send", { to: self, payload, encrypt: true,
    ...(control ? { message_class: "control", ttl: 60 } : {}), protected_headers: { sdk_version: "0.5.31" } });
}
async function request(payload) {
  const id = payload.id || randomUUID();
  controlIds.add(id);
  const start = received.length;
  const response = waitFor(raw => received.indexOf(raw) >= start && raw.payload?.type === "menu.response" && raw.payload.id === id, payload.type, 30000);
  await send({ ...payload, id, ...(payload.type === "menu.token.request" ? {} : { menu_token: token }) }, true);
  const raw = await response; assert.equal(raw.encrypted, true); assert.equal(raw.to, owner); return raw.payload;
}
const directory = args => request({ type: "menu.options", name: "topic", args: { metadataOnly: true, ...args } });
const detail = target => request({ type: "menu.query", name: "topic", args: { target } });
const action = (verb, args, id) => request({ type: "menu.action", name: "topic", action: verb, args: { target: topic, ...args }, ...(id ? { id } : {}) });
async function cli(argv) {
  const response = await fetch(`${host}/api/plugins/aun/commands`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ protocolVersion: 1, argv: ["thread", ...argv, "--self", self] }) });
  const data = await response.json(); assert.equal(data.ok, true, JSON.stringify(data)); return data.data;
}
async function chat(thread, text, expected) {
  const start = received.length;
  const result = waitFor(raw => received.indexOf(raw) >= start && raw.payload?.type === "text" && raw.payload.thread_id === thread, "真实后端回复");
  await send({ type: "text", text, thread_id: thread, topicName: thread === topic ? "隔离话题甲" : "隔离话题乙", topicStatus: "active" });
  const raw = await result;
  assert.equal(raw.encrypted, true); assert.match(raw.payload.text, expected); return raw.payload.text;
}
async function activateAun(sdk, aunPath) {
  const { AunPlugin } = require(join(candidate, "dist/src-ts/plugins/aun/index.js"));
  const IsolatedStore = class extends sdk.AIDStore { constructor(settings) { super({ ...settings, slotId: `thread-provider-${sourceCommit.slice(0, 8)}` }); } };
  // 新 SDK slot 可能补投旧验收消息，只把本次随机话题/请求交给全新隔离实例。
  const IsolatedClient = class extends sdk.AUNClient {
    on(event, handler) {
      return super.on(event, event === "message.received" ? raw => {
        if (raw.from !== owner) return;
        const body = raw.payload;
        if (controlIds.has(body?.id) || [topic, other].includes(body?.thread_id)) return handler(raw);
      } : handler);
    }
  };
  plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore, AUNClient: IsolatedClient }, ingress: { async publish(message) {
    const reply = await sessions.run(message, "claude-cli", async (sessionId, newSession) => {
      const response = await backend.handle({ task: message.text, sessionId, newSession, signal: message.signal, timeoutMs: 90000 });
      assert.ok(response.sessionId);
      // 仅核对验收自身创建的数据；不读取在线宿主的私有绑定文件。
      const mapping = JSON.parse(await fs.readFile(join(root, "native-data/cli-sessions.json"), "utf8"));
      const nativeId = mapping.sessions.find(entry => entry[0] === response.sessionId)?.[1]; assert.ok(nativeId);
      report.native.push({ wireThread: message.threadId, bindingId: response.sessionId, sessionId: nativeId }); return response;
    }, undefined, message.signal);
    if (reply.text) await message.reply(reply.text);
  } } });
  await plugin.activate({ dataDir: join(root, "aun-data"), config: { aun_path: aunPath, created_aids: [self], bindings: { [self]: "claude-cli" } },
    logger, pluginStatus: () => "ready", callPlugin: () => { throw new Error("菜单不能调用后端"); }, managementActor: () => "local",
    runtime: { controlUrl: host }, http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
  assert.equal((await plugin.health()).status, "ready");
  token = (await request({ type: "menu.token.request" })).data?.menu_token; assert.ok(token);
}
let sessions;
async function main() {
  try {
    await fs.mkdir(root, { recursive: true }); await fs.mkdir(process.env.TMPDIR, { recursive: true });
    assert.equal(await fs.stat(join(root, "aun-data")).then(() => true, () => false), false, "每次验收必须使用新目录");
    const { loadAunSdkPackage } = require(join(candidate, "dist/src-ts/plugins/aun/sdk-loader.js"));
    const sdk = await loadAunSdkPackage(join(process.env.MAB_INSTALLED_AUN, "node_modules/@agentunion/fastaun"));
    const aunPath = join(homedir(), "agent-bridge", "aun");
    require(require("node:path").join(candidate, "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `thread-owner-${sourceCommit.slice(0, 8)}` });
    const identity = store.load(owner); assert.equal(identity.ok, true); client = new sdk.AUNClient(identity.data.aid);
    subscription = client.on("message.received", raw => {
      if (raw.from !== self || raw.encrypted !== true) return;
      received.push(raw); if (raw.payload?.event === "topic.renamed") events.push(raw.payload);
      for (const [entry] of pending) if (entry.predicate(raw)) { clearTimeout(entry.timer); pending.delete(entry); entry.accept(raw); }
    });
    await client.connect();
    const { readAunOwnership } = require(join(candidate, "dist/src-ts/plugins/aun/ownership.js"));
    const proof = await readAunOwnership(store, client, self);
    assert.equal(proof.ownership.status, "consensus"); assert.equal(proof.ownership.owner_aid, owner);
    const { ChannelSessions } = require(join(process.env.MAB_HOST_ROOT, "dist/src-ts/channel-sessions.js"));
    sessions = new ChannelSessions(join(root, "host-data"));
    server = createServer((req, res) => {
      const respond = value => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
      if (req.url === "/api/sessions") void sessions.list().then(entries => respond({ sessions: entries }));
      else { const handler = routes.get(`${req.method} ${req.url}`); if (handler) void handler(req, res); else { res.statusCode = 404; respond({}); } }
    });
    await new Promise(accept => server.listen(0, "127.0.0.1", accept)); host = `http://127.0.0.1:${server.address().port}`;
    const { ClaudeCliPlugin } = require(join(process.env.MAB_NATIVE_ROOT, "dist/src-ts/plugins/claude-cli/index.js"));
    backend = new ClaudeCliPlugin();
    const configResponse = await fetch("http://127.0.0.1:26107/api/plugins/claude-cli/config"); assert.equal(configResponse.ok, true);
    const config = await configResponse.json();
    await backend.activate({ config: { ...config, cwd: root }, dataDir: join(root, "native-data"), logger, http: { register() {}, unregister() {} } });
    await activateAun(sdk, aunPath); report.version = plugin.manifest.version;
    assert.deepEqual((await directory()).data, []); assert.equal((await sessions.list()).length, 0);
    report.checks.push("真实加密 token、草稿空目录且不创建后端会话");
    const first = `topicAlpha_${randomUUID().slice(0, 8)}`, second = `topicBeta_${randomUUID().slice(0, 8)}`;
    await chat(topic, `请阅读此 JavaScript 片段，给出函数名及返回值：function ${first}() { return 17 + 25; }`, new RegExp(first));
    await chat(other, `请阅读此 JavaScript 片段，给出函数名及返回值：function ${second}() { return 31 + 12; }`, new RegExp(second));
    await chat(topic, "上一轮展示的 JavaScript 函数叫什么名字？请只给出函数名。", new RegExp(first));
    assert.equal(report.native[0].sessionId, report.native[2].sessionId); assert.notEqual(report.native[0].sessionId, report.native[1].sessionId);
    const before = (await detail(topic)).data; assert.equal(before.agentSessionId, null); assert.equal(before.status, "idle");
    report.checks.push("真实 Claude 两条话题隔离、切回续聊；详情不冒充原生 ID");
    assert.equal((await action("rename", { name: "隔离验收改名" })).data.success, true);
    assert.ok(events.some(e => e.thread_id === topic && e.data.name === "隔离验收改名"));
    assert.equal((await action("label", { label: "验收" })).data.topic.label, "验收");
    assert.equal((await action("status", { topicStatus: "archived" })).data.topic.topicStatus, "archived");
    assert.equal((await directory()).data.length, 1); assert.equal((await directory({ archived: true, label: "验收" })).data.length, 1);
    await action("status", { topicStatus: "completed" }); report.checks.push("改名事件、分类、归档过滤及恢复");
    await cli(["summary", "set", `${owner}/${topic}`, "真实后端验收第一版", "--name", "-"]);
    await cli(["summary", "set", `${owner}/${topic}`, "真实后端验收第二版", "--name", "-", "--if-rev", "1"]);
    const summary = await request({ type: "menu.action", name: "cli", action: "exec", args: { argv: ["thread", "summary", "log", `${owner}/${topic}`, "--self", self, "--format", "json"] } });
    assert.equal(summary.data.exitCode, 0); const log = JSON.parse(summary.data.stdout);
    assert.equal(log.summaries.length, 2); assert.equal(log.thread.threadId, topic); assert.equal(log.currentSummary.rev, 2);
    report.checks.push("本机写入与 Android 摘要 argv/结果封装");
    await plugin.deactivate("reload"); await activateAun(sdk, aunPath);
    assert.equal((await detail(topic)).data.name, "隔离验收改名");
    await chat(topic, "本会话最早展示的 JavaScript 函数叫什么名字？请只给出函数名。", new RegExp(first));
    assert.equal(report.native[3].sessionId, report.native[0].sessionId); report.checks.push("AUN 重载后元数据和真实原生续聊恢复");
    assert.deepEqual((await directory({ mode: "fork-turns", sourceThreadId: topic })).data, []);
    const deletion = randomUUID(); assert.equal((await action("delete", {}, deletion)).data.deleted, true);
    assert.equal((await directory()).data.length, 1);
    await chat(topic, "请解释 JavaScript 中 Math.max(3, 8) 的返回值。", /8/);
    assert.notEqual(report.native[4].sessionId, report.native[0].sessionId);
    await action("delete", {}, deletion); assert.equal((await directory()).data.length, 2);
    assert.equal((await detail(topic)).data.agentSessionId, null);
    report.checks.push("无分叉能力空态、删除后真实新上下文及旧请求重放隔离");
    report.ok = true;
  } catch (error) { report.ok = false; report.error = { code: error.code, message: String(error.message).slice(0, 2000) }; process.exitCode = 1; }
  finally {
    for (const [entry] of pending) clearTimeout(entry.timer); pending.clear(); subscription?.unsubscribe();
    try { await plugin?.deactivate("stop"); await backend?.deactivate("stop"); await client?.close(); await store?.close(); if (server) await new Promise(accept => server.close(accept)); }
    catch (error) { report.cleanupError = error.message; report.ok = false; process.exitCode = 1; }
    report.events = events.map(e => ({ event: e.event, thread_id: e.thread_id, version: e.data?.name_updated_at }));
    report.warnings = warnings; report.finishedAt = new Date().toISOString();
    await fs.writeFile(join(root, "result.json"), `${JSON.stringify(report, null, 2)}\n`); console.log(JSON.stringify(report));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
