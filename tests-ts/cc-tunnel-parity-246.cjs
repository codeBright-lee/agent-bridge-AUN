// .246 真机验收：真实 AUN 加密消息、ChannelSessions 和候选 Claude 交互进程；不修改在线配置。
// 用法：MAB_HOST_ROOT=<已安装daemon> MAB_INSTALLED_AUN=<已安装AUN> node 本脚本 <候选安装根目录> <40位源码提交>。
// 仅新建两个验收话题；清理只允许关闭隔离账本登记且不属于初始快照的会话，保留历史与结果供核查。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve, dirname, delimiter } = require("node:path");
const { homedir } = require("node:os");
const { randomUUID, createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { Module } = require("node:module");

assert.ok(process.argv[2], "需要候选安装根目录");
const root = resolve(process.argv[2]), sourceCommit = process.argv[3];
assert.match(sourceCommit || "", /^[a-f0-9]{40}$/, "需要完整源码提交");
for (const name of ["MAB_HOST_ROOT", "MAB_INSTALLED_AUN"]) assert.ok(process.env[name], `需要 ${name}`);
assert.ok(Number(process.versions.node.split(".")[0]) >= 22, "需要 Node.js 22 或更高版本");
const installedAun = resolve(process.env.MAB_INSTALLED_AUN);
process.env.NODE_PATH = [join(installedAun, "node_modules"), dirname(installedAun), process.env.NODE_PATH].filter(Boolean).join(delimiter);
Module._initPaths();
const aunRoot = join(root, "node_modules/agent-bridge-aun"), ccRoot = join(root, "node_modules/agent-bridge-cc-tunnel");
const runId = randomUUID(), self = "sdk31-246-100932.agentid.cn", owner = "209530905.agentid.cn";
const dataDir = join(root, `cc-parity-${runId}`), resultPath = join(root, "result.json");
const hash = value => createHash("sha256").update(Buffer.isBuffer(value) ? value : String(value)).digest("hex");
const report = { sourceCommit, mocked: false, self, owner, runId, startedAt: new Date().toISOString(), checks: [], messages: [], calls: [], native: [], cleanup: [] };
const topics = ["甲", "乙"].map(label => ({ label, threadId: `thread-${randomUUID()}`, marker: `CC_PARITY_${label}_${randomUUID().replaceAll("-", "")}` }));
const allowedThreads = new Set(topics.map(item => item.threadId)), controlIds = new Set(), seen = new Set(), received = [], pending = new Set(), routes = new Map();
const lifecycle = new AbortController();
let stage = "初始化", sdk, aunPath, encryptionSeed, backend, plugin, ownerStore, ownerClient, subscription, server, host, sessions, port, ccConfig, original = [], token, wroteResult = false, ingressCount = 0;
const association = new Date().toISOString();
const logger = { info() {}, warn() { report.warningCount = (report.warningCount || 0) + 1; }, error() { report.warningCount = (report.warningCount || 0) + 1; } };
const identity = session => ({ pid: session.pid, sessionId: session.sessionId, procStart: session.procStart, cwd: session.cwd });
async function api(path) {
  const response = await fetch(`http://127.0.0.1:26107${path}`, { signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200, `在线只读 API 失败：${path}`);
  const value = await response.json(); return value.config ?? value;
}
function waitFor(predicate, label, timeout = 180000) {
  const present = received.find(predicate);
  if (present) return { promise: Promise.resolve(present), cancel() {} };
  let entry;
  const promise = new Promise((accept, reject) => {
    entry = { predicate, accept, timer: setTimeout(() => { pending.delete(entry); reject(new Error(`等待超时：${label}`)); }, timeout) };
    pending.add(entry);
  });
  promise.catch(() => {});
  return { promise, cancel() { clearTimeout(entry.timer); pending.delete(entry); } };
}
async function send(payload, control = false) {
  const receipt = await ownerClient.call("message.send", { to: self, payload, encrypt: true, protected_headers: { sdk_version: "0.5.31" }, ...(control ? { message_class: "control", ttl: 60 } : {}) });
  assert.ok(["accepted", "sent", "delivered", "duplicate"].includes(receipt?.status), "真实 AUN 发送未获得确认");
  report.messages.push({ direction: "发送", type: payload.type, threadId: payload.thread_id, controlId: payload.id, status: receipt.status, encrypted: true, textHash: payload.text ? hash(payload.text) : undefined });
}
async function request(payload) {
  const id = randomUUID(); controlIds.add(id);
  const waiting = waitFor(raw => raw.payload?.type === "menu.response" && raw.payload.id === id, "真实菜单响应", 45000);
  try {
    await send({ ...payload, id, ...(payload.type === "menu.token.request" ? {} : { menu_token: token }) }, true);
    const raw = await waiting.promise;
    assert.ok(!raw.payload.error, "真实 AUN 菜单返回错误");
    return raw.payload.data;
  } finally { waiting.cancel(); }
}
async function chat(topic, text, predicate = () => true, attachments = []) {
  const start = received.length;
  const waiting = waitFor(raw => received.indexOf(raw) >= start && raw.payload?.type === "text" && raw.payload.thread_id === topic.threadId && predicate(raw.payload.text || ""), `${topic.label}话题回复`);
  try {
    await send({ type: attachments.length ? "file" : "text", text, ...(attachments.length ? { attachments } : {}), thread_id: topic.threadId, topicName: `Claude 隔离验收${topic.label}`, topicStatus: "active" });
    const raw = await waiting.promise;
    assert.equal(raw.from, self); assert.equal(raw.to, owner); assert.equal(raw.encrypted, true);
    return { text: raw.payload.text, start };
  } finally { waiting.cancel(); }
}
async function uploadInput(topic, color, nonce) {
  const { uploadAunAttachments } = require(join(aunRoot, "dist/src-ts/plugins/aun/attachments.js"));
  const images = {"红色": "iVBORw0KGgoAAAANSUhEUgAAAKAAAAB4CAIAAAD6wG44AAABc0lEQVR4nO3OAQkAMBDEsPNv+qeiFEYhArLb8jF/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVD+ICh/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVD+ICh/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVD+ICh/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVD+ICh/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVAPHpK5V6xv4Z0AAAAASUVORK5CYII=", "蓝色": "iVBORw0KGgoAAAANSUhEUgAAAKAAAAB4CAIAAAD6wG44AAABc0lEQVR4nO3OAQkAMBDEsPNv+qeiFEYhArLt8jV/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVD+ICh/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVD+ICh/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVD+ICh/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QVD+ICh/EJQ/CMofBOUPgvIHQfmDoPxBUP4gKH8QlD8Iyh8E5Q+C8gdB+YOg/EFQ/iAofxCUPwjKHwTlD4LyB0H5g6D8QUAPq8i5V3KzndQAAAAASUVORK5CYII="};
  return uploadAunAttachments(ownerClient, owner, self, [
    { kind: "image", filename: `测试图-${topic.label}.png`, contentType: "image/png", data: Buffer.from(images[color], "base64") },
    { kind: "file", filename: `测试正文-${topic.label}.txt`, contentType: "text/plain", data: Buffer.from(nonce) },
  ]);
}
async function verifyInput(topic, nonce, color) {
  const expected = report.native.find(item => item.sessionId === topic.nativeId);
  assert.deepEqual(identity(await port.select(topic.nativeId)), { pid: expected.pid, sessionId: expected.sessionId, procStart: expected.procStart, cwd: expected.cwd });
  const { readFile, readdir } = fs;
  let rows;
  for (const project of await readdir(join(backend.sessionHistory.configRoot, "projects"))) {
    try { rows = (await readFile(join(backend.sessionHistory.configRoot, "projects", project, `${topic.nativeId}.jsonl`), "utf8")).trim().split("\n").map(line => JSON.parse(line)); break; }
    catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
  }
  assert.ok(rows, "缺少本轮原生转录");
  const user = rows.filter(row => row.type === "user" && typeof row.message?.content === "string" && row.message.content.includes("附件已保存到当前 Claude 项目")).at(-1);
  assert.ok(user, "原生进程未收到附件路径");
  const paths = [...user.message.content.matchAll(/附件 \d+ .*?：(".*?")/gu)].map(match => JSON.parse(match[1]));
  assert.equal(paths.length, 2);
  const reads = rows.flatMap(row => Array.isArray(row.message?.content) ? row.message.content : []).filter(item => item.type === "tool_use" && item.name === "Read").map(item => item.input?.file_path);
  for (const path of paths) {
    assert.ok(reads.some(read => typeof read === "string" && resolve(read) === resolve(path)), "Claude 没有通过 Read 读取附件");
    assert.equal(await fs.access(path).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; }), false, "完整回合后附件文件未清理");
  }
  report.checks.push(`${topic.label}话题在原 UUID/PID 用 Read 读取${color}图片和随机正文，并清理临时文件`);
  report.attachments ??= []; report.attachments.push({ threadId: topic.threadId, sessionId: topic.nativeId, nonceHash: hash(nonce), color, filesRead: paths.length, cleaned: true });
}
async function invoke(path, params, invocation = {}) {
  assert.equal(invocation.providerAid ?? self, self, "能力 Provider 不符");
  assert.equal(invocation.callerAid ?? owner, owner, "能力 Caller 不符");
  if (invocation.expiresAt !== undefined) assert.ok(invocation.expiresAt > Date.now(), "能力调用已过期");
  const ability = backend.abilities.find(item => item.definition.path === path);
  assert.ok(ability, `候选 Claude 缺少能力：${path}`);
  invocation.beforeStart?.();
  const result = await ability.handler(structuredClone(params), { providerAid: self, callerAid: owner, path, signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(180000)]), uploadAttachments: async () => { throw new Error("纯文本验收不允许上传附件"); } });
  report.calls.push({ path, sessionId: params.sessionId, count: result.sessions?.length, textHash: result.text ? hash(result.text) : undefined });
  return result;
}
async function ledger() {
  try {
    const value = JSON.parse(await fs.readFile(join(dataDir, "cc/new-topic-sessions.json"), "utf8"));
    assert.equal(value.schemaVersion, 1); assert.ok(Array.isArray(value.entries));
    assert.ok(value.entries.length <= 2, "隔离账本不应创建超过两个会话");
    for (const entry of value.entries) {
      assert.match(entry.sessionId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
      assert.ok(!original.some(item => item.sessionId === entry.sessionId), "账本会话与初始会话冲突，拒绝关闭");
    }
    return value.entries;
  } catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
async function assertOriginals() {
  const current = await port.listActive();
  for (const expected of original) {
    const match = current.find(item => item.pid === expected.pid && item.sessionId === expected.sessionId);
    assert.ok(match, "原有 Claude 进程丢失");
    assert.deepEqual(identity(await port.assertCurrent(match)), identity(expected), "原有 Claude 进程身份发生变化");
  }
}
async function activateBackend() {
  const { CcTunnelPlugin } = require(join(ccRoot, "dist/src-ts/plugins/cc-tunnel/index.js"));
  backend = new CcTunnelPlugin();
  await backend.activate({ dataDir: join(dataDir, "cc"), config: ccConfig, logger, http: { register() {}, unregister() {} }, pluginStatus: () => "ready", callPlugin: async () => { throw new Error("验收禁止转派模型"); } });
  assert.equal((await backend.health()).status, "ready", "候选 Claude 未就绪");
  const { ClaudeRunningSessionBridge } = require(join(ccRoot, "dist/src-ts/plugins/cc-tunnel/running-sessions.js"));
  port = new ClaudeRunningSessionBridge(backend.sessionHistory.configRoot, backend.sessionHistory.projects);
}
async function activateAun() {
  const { AunPlugin } = require(join(aunRoot, "dist/src-ts/plugins/aun/index.js"));
  const IsolatedStore = class extends sdk.AIDStore { constructor(settings) { super({ ...settings, slotId: `cc-provider-${runId}` }); } };
  const IsolatedClient = class extends sdk.AUNClient {
    on(event, handler) { return super.on(event, event === "message.received" ? raw => {
      if (raw.from === owner && raw.to === self && raw.encrypted === true && (controlIds.has(raw.payload?.id) || allowedThreads.has(raw.payload?.thread_id))) return handler(raw);
    } : handler); }
  };
  plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore, AUNClient: IsolatedClient }, ingress: { publish: async message => {
    assert.equal(message.peerId, owner); assert.equal(message.agentPlugin, "cc-tunnel");
    ingressCount++;
    const reply = await sessions.run(message, "cc-tunnel", async (sessionId, newSession) => {
      const result = await backend.handle({ task: message.text, sessionId, newSession, signal: message.signal, attachments: message.attachments, timeoutMs: 120000 });
      assert.match(result.sessionId || "", /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i, "没有返回真实 Claude UUID");
      return result;
    }, undefined, message.signal);
    if (reply.text) await message.reply(reply.text);
  } } });
  await plugin.activate({ dataDir: join(dataDir, "aun"), config: { aun_path: aunPath, encryption_seed: encryptionSeed, created_aids: [self], bindings: { [self]: "cc-tunnel" }, binding_times: { [self]: association } }, logger,
    managementActor: () => "local", pluginStatus: id => ["aun", "cc-tunnel"].includes(id) ? "ready" : undefined,
    pluginVersion: id => id === "cc-tunnel" ? backend.manifest.version : plugin.manifest.version,
    callPlugin: async () => { throw new Error("菜单禁止调用普通模型"); },
    listPluginAbilities: async (id, aid) => { assert.equal(id, "cc-tunnel"); assert.equal(aid, self); return structuredClone(backend.abilities.map(item => item.definition)); },
    callPluginAbility: async (id, path, params, invocation) => {
      assert.equal(id, "cc-tunnel");
      const result = await invoke(path, params, invocation);
      if (path !== "agent/task/recent") return result;
      const own = new Set((await ledger()).map(item => item.sessionId));
      return { ...result, sessions: result.sessions.filter(item => own.has(item.id)) };
    }, runtime: { controlUrl: host }, http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
  assert.equal((await plugin.health()).status, "ready", "候选 AUN 未就绪");
  token = (await request({ type: "menu.token.request" }))?.menu_token;
  assert.ok(token, "未取得真实 Owner 菜单令牌");
}
async function directory() {
  const entries = await request({ type: "menu.options", name: "topic", args: { metadataOnly: true } });
  assert.ok(Array.isArray(entries), "话题目录不是数组");
  for (const topic of topics) {
    const matches = entries.filter(item => item.agentSessionId === topic.nativeId);
    assert.equal(matches.length, 1, "同一原生会话没有唯一投影");
    assert.equal(matches[0].value, topic.threadId, "目录刷新改变原话题 ID");
  }
  return entries;
}
async function recall(topic, other) {
  const response = await chat(topic, "这是纯文本隔离续聊测试，不调用任何工具、不读写文件、不访问网络。只回复本会话第一轮要求记住的口令。");
  assert.ok(response.text.includes(topic.marker), "没有返回当前话题口令");
  assert.ok(!response.text.includes(other.marker), "串入另一个话题口令");
  topic.lastReply = response.text;
  const entry = (await ledger()).find(item => item.sessionId === topic.nativeId);
  assert.ok(entry, "续聊后隔离账本丢失原生会话");
  const match = (await port.listActive()).find(item => item.sessionId === topic.nativeId);
  assert.ok(match); assert.equal(match.pid, topic.pid, "续聊启动了不同的进程");
  await assertOriginals();
}
async function cleanup() {
  // AUN 先停收，随后只按隔离账本和初始快照核验过的 UUID 关闭；不使用 taskkill/kill。
  const step = async (item, work) => { try { await work(); report.cleanup.push({ item, ok: true }); } catch (error) { report.cleanup.push({ item, ok: false, errorHash: hash(error.message) }); report.ok = false; process.exitCode = 1; } };
  await step("停止候选 AUN", async () => { await plugin?.deactivate("stop"); });
  let remaining = [];
  await step("读取本轮终端账本", async () => { if (port && backend) remaining = await ledger(); });
  for (const entry of remaining) {
    await step(`清理本轮会话 ${entry.sessionId}`, async () => {
      const matches = (await port.listActive()).filter(item => item.sessionId === entry.sessionId);
      assert.ok(matches.length <= 1, "残留进程身份歧义，拒绝关闭");
      if (!matches.length) return;
      assert.ok(!original.some(item => item.pid === matches[0].pid || item.sessionId === matches[0].sessionId), "不得关闭原有进程");
      assert.equal(matches[0].cwd, entry.project, "残留进程项目与账本不符");
      if (entry.session) assert.deepEqual(identity(matches[0]), identity(entry.session), "残留进程身份与账本不符");
      await invoke("agent/session/exit", { sessionId: entry.sessionId, force: true });
      assert.ok(!(await port.listActive()).some(item => item.sessionId === entry.sessionId), "本轮残留进程未退出");
      report.cleanup.push({ item: "本轮会话", sessionId: entry.sessionId, pid: matches[0].pid, ok: true });
    });
  }
  await step("复核原有 Claude 进程", async () => { if (port) await assertOriginals(); });
  await step("停止候选 Claude", async () => { await backend?.deactivate("stop"); });
  lifecycle.abort(new Error("验收结束"));
  for (const entry of pending) clearTimeout(entry.timer); pending.clear(); subscription?.unsubscribe();
  await step("关闭 Owner SDK", async () => { await ownerClient?.close(); });
  await step("关闭 Owner 身份库", async () => { await ownerStore?.close(); });
  await step("关闭隔离 HTTP", async () => { if (server?.listening) await new Promise((accept, reject) => server.close(error => error ? reject(error) : accept())); });
  report.isolatedDataRetained = dataDir;
}
async function main() {
  try {
    const handle = await fs.open(resultPath, "wx"); await handle.close(); wroteResult = true;
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    stage = "核对在线身份与项目配置";
    const aunConfig = await api("/api/plugins/aun/config");
    assert.ok(!aunConfig.bindings || !Object.hasOwn(aunConfig.bindings, self), "测试身份已在线绑定，拒绝启动隔离实例");
    aunPath = aunConfig.aun_path?.trim() || process.env.AUN_HOME?.trim() || process.env.EVOLCORE_HOME?.trim() || join(homedir(), ".evolcore");
    assert.equal(await fs.stat(join(aunPath, "agents", self)).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; }), false, "测试身份存在 EvolCore Agent，拒绝启动第二实例");
    encryptionSeed = aunConfig.encryption_seed || "evol";
    const onlineConfig = await api("/api/plugins/cc-tunnel/config");
    assert.ok(Array.isArray(onlineConfig.projects) && onlineConfig.projects.length, "在线 Claude 缺少项目白名单");
    ccConfig = { ...onlineConfig, allowedPeers: [owner], replyTimeoutMs: 120000 };
    stage = "连接候选 Claude 并保存初始进程";
    await activateBackend(); original = await port.listActive();
    report.originalProcesses = original.map(identity);
    report.versions = { cc: backend.manifest.version, aun: JSON.parse(await fs.readFile(join(aunRoot, "plugin.json"), "utf8")).version };
    assert.equal(report.versions.cc, "1.0.4-test.20261125.2", "候选 Claude 版本不符");
    assert.equal(report.versions.aun, "1.0.79-test.20261125.5", "候选 AUN 版本不符");
    report.entries = { cc: hash(await fs.readFile(join(ccRoot, "dist/src-ts/plugins/cc-tunnel/index.js"))), aun: hash(await fs.readFile(join(aunRoot, "dist/src-ts/plugins/aun/index.js"))) };
    stage = "连接真实 AUN Owner";
    const { loadAunSdkPackage } = require(join(aunRoot, "dist/src-ts/plugins/aun/sdk-loader.js"));
    const nestedSdk = join(installedAun, "node_modules/@agentunion/fastaun"), siblingSdk = join(dirname(installedAun), "@agentunion/fastaun");
    sdk = await loadAunSdkPackage(await fs.stat(nestedSdk).then(() => nestedSdk, () => siblingSdk));
    ownerStore = new sdk.AIDStore({ aunPath, encryptionSeed, verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `cc-owner-${runId}` });
    const loaded = ownerStore.load(owner); assert.equal(loaded.ok, true, "无法加载真实 Owner 身份");
    ownerClient = new sdk.AUNClient(loaded.data.aid);
    subscription = ownerClient.on("message.received", raw => {
      if (raw.from !== self || raw.to !== owner || raw.encrypted !== true || (!controlIds.has(raw.payload?.id) && !allowedThreads.has(raw.payload?.thread_id))) return;
      if (raw.message_id && seen.has(raw.message_id)) return;
      if (raw.message_id) seen.add(raw.message_id);
      received.push(raw);
      report.messages.push({ direction: "接收", messageId: raw.message_id, threadId: raw.payload?.thread_id, controlId: raw.payload?.id, type: raw.payload?.type, encrypted: raw.encrypted, textHash: raw.payload?.text ? hash(raw.payload.text) : undefined });
      for (const entry of pending) if (entry.predicate(raw)) { clearTimeout(entry.timer); pending.delete(entry); entry.accept(raw); }
    });
    await ownerClient.connect();
    const { readAunOwnership } = require(join(aunRoot, "dist/src-ts/plugins/aun/ownership.js"));
    const proof = await readAunOwnership(ownerStore, ownerClient, self);
    assert.equal(proof.ownership.status, "consensus"); assert.equal(proof.ownership.owner_aid, owner);
    const { ChannelSessions } = require(join(resolve(process.env.MAB_HOST_ROOT), "dist/src-ts/channel-sessions.js"));
    sessions = new ChannelSessions(join(dataDir, "host"));
    server = createServer((req, res) => {
      const respond = value => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
      const task = req.url === "/api/sessions" ? sessions.list().then(entries => respond({ sessions: entries })) : routes.has(`${req.method} ${req.url}`) ? Promise.resolve().then(() => routes.get(`${req.method} ${req.url}`)(req, res)) : Promise.resolve().then(() => { res.statusCode = 404; respond({}); });
      task.catch(() => { if (!res.headersSent) res.statusCode = 500; res.end("{}"); });
    });
    await new Promise((accept, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", accept); });
    host = `http://127.0.0.1:${server.address().port}`;
    await activateAun();
    for (const topic of topics) {
      stage = `创建${topic.label}话题及独立终端`;
      const attachments = topic === topics[0] ? await uploadInput(topic, "红色", topic.marker) : [];
      const response = await chat(topic, attachments.length ? "请用 Read 工具实际读取两个附件，记住文本文件中的口令，并回复口令和图片的主体颜色。此轮允许读取这些附件。" : `这是隔离纯文本测试。不要调用任何工具、不读写文件、不访问网络。请记住本会话口令 ${topic.marker}，现在只回复该口令。`, () => true, attachments);
      if (attachments.length) assert.match(response.text, /红|red/i, "没有识别附件图片颜色");
      assert.ok(response.text.includes(topic.marker), "首轮没有返回测试口令"); topic.lastReply = response.text;
      const entries = await ledger(); assert.equal(entries.length, topics.indexOf(topic) + 1);
      const assigned = entries.find(entry => !topics.some(other => other.nativeId === entry.sessionId));
      assert.ok(assigned?.session, "账本没有记录新终端的真实进程");
      const current = await port.assertCurrent(assigned.session);
      topic.nativeId = current.sessionId; topic.pid = current.pid;
      assert.ok(!original.some(item => item.pid === current.pid || item.sessionId === current.sessionId), "新话题复用了原有进程");
      report.native.push({ label: topic.label, threadId: topic.threadId, ...identity(current) });
      if (attachments.length) await verifyInput(topic, topic.marker, "红色");
      await assertOriginals();
    }
    assert.notEqual(topics[0].nativeId, topics[1].nativeId); assert.notEqual(topics[0].pid, topics[1].pid);
    assert.equal(ingressCount, 2, "两条首轮消息必须各投递一次");
    report.checks.push("两条真实 AUN 加密首轮，经 ChannelSessions 创建不同原生 UUID/PID");
    stage = "甲乙甲续聊及目录";
    await recall(topics[0], topics[1]); await recall(topics[1], topics[0]); await recall(topics[0], topics[1]);
    await directory(); await directory();
    const all = []; let cursor;
    do { const page = await invoke("agent/task/recent", { limit: 50, ...(cursor ? { cursor } : {}) }); all.push(...page.sessions); cursor = page.nextCursor; } while (cursor);
    assert.equal(new Set(all.map(item => item.id)).size, all.length, "原生目录存在重复会话");
    for (let index = 1; index < all.length; index++) assert.ok((all[index - 1].updatedAt ? Date.parse(all[index - 1].updatedAt) : -Infinity) >= (all[index].updatedAt ? Date.parse(all[index].updatedAt) : -Infinity), "原生目录未按可信时间倒序");
    for (const topic of topics) assert.equal(all.find(item => item.id === topic.nativeId)?.cwd, report.native.find(item => item.sessionId === topic.nativeId).cwd, "目录没有准确完整 cwd");
    report.checks.push("甲乙甲口令隔离、进程保持、目录刷新不重复、完整 cwd 及最近排序");
    stage = "只读历史、状态与不支持命令";
    const before = ingressCount;
    const history = await chat(topics[0], "/hs 1");
    assert.ok(history.text.includes(topics[0].lastReply), "历史首条不是最近可见回答");
    assert.equal((history.text.match(/(?:电脑输入|Claude 回答) · 历史同步/g) || []).length, 1, "历史数量不是一条");
    const pagination = waitFor(raw => received.indexOf(raw) >= history.start && raw.payload?.thread_id === topics[0].threadId && /读取命令：\/hs 20 /.test(raw.payload?.text || ""), "历史更早页游标", 30000);
    let earlier;
    try { earlier = (await pagination.promise).payload.text.match(/\/hs 20 ([A-Za-z0-9_-]+)/)?.[1]; assert.ok(earlier); } finally { pagination.cancel(); }
    const older = await chat(topics[0], `/hs 1 ${earlier}`, text => /历史同步|失败/.test(text));
    assert.ok(older.text.includes("第一轮要求记住的口令"), "更早页没有返回最近用户输入");
    const status = await chat(topics[0], "/status", text => /Claude 会话：|失败/.test(text)); assert.ok(status.text.includes(String(topics[0].pid)), "状态没有匹配当前进程");
    for (const command of ["/goal 测试", "/compact", "/model", "/permissions", "/plan", "/clear", "/cd 不存在目录"]) {
      const rejected = await chat(topics[0], command, text => /Peer socket|失败/.test(text)); assert.match(rejected.text, /Peer socket.*不执行原生斜线命令/, "原生命令没有明确拒绝");
    }
    assert.equal(ingressCount, before, "只读或不支持命令进入了模型投递");
    report.checks.push("/hs 最新一条与更早分页、/status 不投递、不支持原生命令明确拒绝");
    stage = "重载候选 Claude 和 AUN 后续聊";
    await plugin.deactivate("reload"); await backend.deactivate("reload"); routes.clear();
    await activateBackend(); await activateAun(); await recall(topics[0], topics[1]); await directory();
    report.checks.push("重载两个候选插件后甲话题仍用原 UUID/PID 续聊");
    stage = "原生投影话题附件续聊";
    const nonce = `FILE_${randomUUID().replaceAll("-", "")}`;
    const attachmentReply = await chat(topics[1], "本轮允许读取附件。请用 Read 工具实际读取两个附件，只回复文本附件的原文和图片的主体颜色。", () => true, await uploadInput(topics[1], "蓝色", nonce));
    assert.ok(attachmentReply.text.includes(nonce), "Claude 没有读取普通文件正文");
    assert.match(attachmentReply.text, /蓝|blue/i, "Claude 没有识别图片主体颜色");
    await verifyInput(topics[1], nonce, "蓝色");
    stage = "精确退出本轮两个终端";
    for (const topic of topics) {
      const count = ingressCount, result = await chat(topic, "/exit");
      assert.match(result.text, /已退出精确匹配的进程/, "普通退出未完成"); assert.equal(ingressCount, count, "退出命令进入模型");
      assert.ok(!(await port.listActive()).some(item => item.sessionId === topic.nativeId), "退出后进程仍在");
      await assertOriginals();
    }
    report.checks.push("仅关闭本轮两个精确进程，原有全部 PID/会话身份不变"); report.ok = true;
  } catch (error) {
    report.ok = false; process.exitCode = 1;
    report.failure = { stage, code: typeof error.code === "string" ? error.code : "VALIDATION_FAILED", check: error instanceof assert.AssertionError ? error.message.split("\n")[0] : undefined, errorHash: hash(error.message) };
  } finally {
    await cleanup(); report.finishedAt = new Date().toISOString(); report.phoneUiVerified = false;
    if (wroteResult) await fs.writeFile(resultPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report));
  }
}
main().catch(error => { console.error(JSON.stringify({ ok: false, stage, errorHash: hash(error.message) })); process.exitCode = 1; });
