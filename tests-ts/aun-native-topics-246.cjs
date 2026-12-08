// .246 隔离验收：真实桌面能力与 AUN E2EE，不启动、终止或改绑在线桌面/daemon。
// 用法：MAB_INSTALLED_AUN 指向已安装 AUN；node 本脚本 <候选安装根目录> <40 位源码提交>。
// health/config 不公开 CDP 端口时，先核验现有桌面进程端口，再设置 MAB_<插件名>_CDP_PORT。
// MAB_NATIVE_CREATE=1 时，由真实 AUN 首条话题消息驱动 new/run，再验收切回和重载。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { dirname, join, resolve } = require("node:path");
const { homedir } = require("node:os");
const { randomUUID, createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { Module } = require("node:module");

const root = resolve(process.argv[2] || "."), sourceCommit = process.argv[3];
assert.ok(process.argv[2], "需要候选安装根目录");
assert.match(sourceCommit || "", /^[a-f0-9]{40}$/, "需要完整源码提交");
assert.ok(process.env.MAB_INSTALLED_AUN, "需要 MAB_INSTALLED_AUN");
assert.ok(Number(process.versions.node.split(".")[0]) >= 22, "需要 Node.js 22 或更高版本");
const candidate = join(root, "node_modules/agent-bridge-auncore");
const installedAun = resolve(process.env.MAB_INSTALLED_AUN), installedModules = dirname(installedAun);
process.env.NODE_PATH = [installedModules, process.env.NODE_PATH].filter(Boolean).join(require("node:path").delimiter);
Module._initPaths();
const daemon = "http://127.0.0.1:26107";
const self = "sdk31-246-100932.agentid.cn", owner = "209530905.agentid.cn";
const runId = randomUUID(), isolatedRoot = join(root, "native-topics-isolated"), resultPath = join(root, "native-topics-result.json");
const hash = value => createHash("sha256").update(Buffer.isBuffer(value) ? value : String(value)).digest("hex");
const report = { sourceCommit, mocked: false, hostAbilityRouting: "隔离上下文直调真实插件 handler", self, owner, startedAt: new Date().toISOString(), backends: [], cleanup: [], warningCount: 0 };
const lifecycle = new AbortController(), pending = new Set(), controlIds = new Set(), threads = new Set(), receivedIds = new Set();
let stage = "初始化", sdk, ownerStore, ownerClient, subscription, active, reportCreated = false, aunPath, encryptionSeed;
const logger = { info() {}, warn() { report.warningCount++; }, error() { report.warningCount++; } };
const isPort = value => Number.isInteger(value) && value > 0 && value <= 65535;
const fail = (condition, message) => assert.ok(condition, message);
const failureCategory = text => ["正在生成", "待确认", "不存在", "切换", "身份", "大小", "结构", "超时", "超过", "话题", "无效"].filter(value => String(text).includes(value));

async function api(path) {
  const response = await fetch(`${daemon}${path}`, { signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200, `只读 API 失败：${path}`);
  return response.json();
}

function waitFor(predicate, label, timeout = 180000) {
  let entry;
  const promise = new Promise((accept, reject) => {
    entry = { predicate, accept, timer: setTimeout(() => { pending.delete(entry); reject(new Error(`等待超时：${label}`)); }, timeout) };
    pending.add(entry);
  });
  promise.catch(() => {});
  return { promise, cancel() { clearTimeout(entry.timer); pending.delete(entry); } };
}

async function send(payload, control = false) {
  const receipt = await ownerClient.call("message.send", {
    to: self, payload, encrypt: true, protected_headers: { sdk_version: "0.5.31" },
    ...(control ? { message_class: "control", ttl: 60 } : {}),
  });
  fail(["accepted", "sent", "delivered", "duplicate"].includes(receipt?.status), "真实 AUN 发送未取得确认");
}

async function request(payload) {
  const id = randomUUID();
  controlIds.add(id);
  const response = waitFor(raw => raw.payload?.type === "menu.response" && raw.payload.id === id, "本轮菜单响应", 45000);
  try {
    await send({ ...payload, id, ...(payload.type === "menu.token.request" ? {} : { menu_token: active.token }) }, true);
    const raw = await response.promise;
    assert.equal(raw.from, self, "菜单发送方不符");
    assert.equal(raw.to, owner, "菜单接收方不符");
    assert.equal(raw.encrypted, true, "菜单响应必须加密");
    fail(!raw.payload.error, "真实 AUN 菜单返回错误");
    return raw.payload.data;
  } finally { response.cancel(); }
}

async function invoke(path, params, invocation = {}) {
  const state = active;
  fail(state && !lifecycle.signal.aborted, "隔离运行已结束");
  assert.equal(invocation.providerAid ?? self, self, "Provider 必须为测试身份");
  assert.equal(invocation.callerAid ?? owner, owner, "Caller 必须为真实测试 Owner");
  const ability = state.backend.abilities?.find(item => item.definition.path === path);
  fail(ability, "桌面插件缺少必要任务能力");
  if (invocation.expiresAt !== undefined) fail(Number.isSafeInteger(invocation.expiresAt) && invocation.expiresAt > Date.now(), "能力已过期，未执行");
  assert.equal((await state.backend.health()).status, "ready", "隔离桌面能力未就绪");
  if (invocation.expiresAt !== undefined) fail(invocation.expiresAt > Date.now(), "能力开始前已过期，未执行");
  await invocation.beforeStart?.();
  let result;
  try {
    result = await ability.handler(structuredClone(params), {
      providerAid: self, callerAid: owner, path,
      signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(180000)]),
      uploadAttachments: async () => { throw new Error("纯文本验收不允许上传附件"); },
    });
  } catch (error) {
    const client = state.backend?.client;
    let busy;
    try { busy = await client?.historyAvailability?.(); } catch { busy = undefined; }
    let currentConversation;
    try { currentConversation = await client?.conversationId?.(); } catch { currentConversation = undefined; }
    state.result.backendFailure = { path, code: typeof error.code === "string" ? error.code : "DESKTOP_FAILED",
      message: String(error.message).slice(0, 800),
      categories: failureCategory(error.message), errorHash: hash(error.message),
      busy: busy && { waiting: busy.waiting, generating: busy.generating, conversationId: busy.conversationId === currentConversation ? "current" : "different" },
      pendingInteraction: client?.pendingInteractionSessionId?.() ? "present" : "absent" };
    throw error;
  }
  fail(active === state, "隔离插件实例已变化");
  const observed = { path, sessionId: result?.sessionId, textHash: typeof result?.text === "string" ? hash(result.text) : undefined };
  state.observed.push(observed);
  if (path === "agent/task/recent") {
    fail(Array.isArray(result?.sessions), "真实原生目录无效");
    state.result.directoryCount = result.sessions.length;
    // 仅把本轮创建的真实会话交给候选，避免隔离快照保留已有私人标题。
    const sessions = result.sessions.filter(item => state.nativeIds.has(item.id));
    state.result.testDirectoryCount = sessions.length;
    return { ...result, sessions, complete: false, missingReasons: ["仅保留本轮创建的验收会话"] };
  }
  return result;
}

async function createConversation(label) {
  await waitDesktopIdle();
  const marker = `NATIVE_${label}_${randomUUID().replaceAll("-", "")}`;
  const selection = await invoke("agent/task/new", {});
  fail(typeof selection?.sessionId === "string" && selection.sessionId, "真实 new 未返回会话句柄");
  const text = `这是隔离纯文本测试。不要调用任何工具，不读写用户文件，不访问网络。请记住本会话测试口令 ${marker}，现在只回复该口令。`;
  const response = await invoke("agent/task/run", { task: text });
  fail(typeof response?.sessionId === "string" && response.sessionId && !response.sessionId.includes("pending:"), "首轮任务未返回真实原生 ID");
  fail(typeof response.text === "string" && response.text.includes(marker), "首轮纯文本口令未返回");
  fail(!response.attachments?.length, "纯文本任务不得生成附件");
  active.nativeIds.add(response.sessionId);
  active.result.initial.push({ label, nativeIdHash: hash(response.sessionId), promptHash: hash(text), outputHash: hash(response.text) });
  return { nativeId: response.sessionId, marker };
}

async function createFromTopic(label) {
  await waitDesktopIdle();
  const target = `thread-${randomUUID()}`, marker = `TOPIC_${label}_${randomUUID().replaceAll("-", "")}`;
  active.allowedThreads.add(target); threads.add(target);
  const start = active.observed.length;
  const response = waitFor(raw => raw.payload?.type === "text" && raw.payload.thread_id === target, "新话题真实首轮回复");
  try {
    await send({ type: "text", text: `这是隔离纯文本测试。不要调用工具或读写文件。记住本话题的口令 ${marker}，只回复这个口令。`,
      thread_id: target, topicName: `原生新建验收${label}`, topicStatus: "active" });
    const raw = await response.promise;
    fail(raw.payload.text?.includes(marker), "新话题首轮没有取得实际桌面口令回复");
    assert.equal(raw.encrypted, true);
    const calls = active.observed.slice(start).filter(item => ["agent/task/new", "agent/task/switch", "agent/task/run"].includes(item.path));
    assert.deepEqual(calls.map(item => item.path), ["agent/task/new", "agent/task/run"], "AUN 首条必须直接驱动一次 new/run");
    const nativeId = calls[1].sessionId;
    fail(nativeId && !nativeId.includes("pending:"), "首轮没有真实原生 ID");
    active.nativeIds.add(nativeId);
    const detail = await request({ type: "menu.query", name: "topic", args: { target } });
    assert.equal(detail.agentSessionId, nativeId);
    active.result.initial.push({ label, threadId: target, nativeIdHash: hash(nativeId), outputHash: hash(raw.payload.text), encrypted: true, calls: calls.map(item => item.path) });
    return { target, nativeId, marker };
  } finally { response.cancel(); }
}

async function chat(target, conversation, label) {
  await waitDesktopIdle();
  const text = "这是隔离纯文本续聊测试。不要调用任何工具，不读写用户文件，不访问网络。请只回复本会话第一轮要求记住的测试口令。";
  const start = active.observed.length;
  const response = waitFor(raw => raw.payload?.type === "text" && raw.payload.thread_id === target, "投影话题加密回复");
  try {
    await send({ type: "text", text, thread_id: target });
    const raw = await response.promise;
    assert.equal(raw.from, self, "话题发送方不符");
    assert.equal(raw.to, owner, "话题接收方不符");
    assert.equal(raw.encrypted, true, "话题回复必须加密");
    assert.equal(raw.payload.thread_id, target, "回复不能换话题");
    if (!raw.payload.text?.includes(conversation.marker)) active.result.failedContinuation = {
      label, responseHash: hash(raw.payload.text), errorReply: raw.payload.text?.startsWith("原生话题执行失败：") === true,
      categories: failureCategory(raw.payload.text), calls: active.observed.slice(start).map(item => ({ path: item.path,
        sessionMatched: item.sessionId === conversation.nativeId, textHash: item.textHash })),
    };
    fail(typeof raw.payload.text === "string" && raw.payload.text.includes(conversation.marker), "切回后未保留本会话口令");
    const calls = active.observed.slice(start).filter(item => ["agent/task/switch", "agent/task/run"].includes(item.path));
    assert.deepEqual(calls.map(item => item.path), ["agent/task/switch", "agent/task/run"], "投影必须逐轮精确切换并续聊");
    fail(calls.every(item => item.sessionId === conversation.nativeId), "原生 switch/run 回显 ID 必须等于投影 ID");
    assert.equal(hash(raw.payload.text), calls[1].textHash, "加密回传必须来自本轮真实后端输出");
    active.result.continuations.push({ label, threadHash: hash(target), nativeIdHash: hash(conversation.nativeId), promptHash: hash(text),
      outputHash: hash(raw.payload.text), backendOutputHash: calls[1].textHash, encrypted: true, threadMatched: true, nativeIdMatched: true });
  } finally { response.cancel(); }
}

async function waitDesktopIdle() {
  if (active.id !== "workbuddy") return;
  // 验收观察已安装客户端的只读状态，模拟用户等桌面完成后再切换，不给候选增加重试。
  const client = active.backend.client;
  fail(typeof client?.historyAvailability === "function", "缺少桌面只读空闲状态，停止验收");
  const deadline = Date.now() + 60000;
  let stableSince, polls = 0;
  while (Date.now() < deadline) {
    const state = await client.historyAvailability();
    fail(!state.waiting, "桌面存在待确认操作，不允许自动处理");
    polls++;
    if (state.generating) stableSince = undefined;
    else if (stableSince === undefined) stableSince = Date.now();
    else if (Date.now() - stableSince >= 3000) {
      active.result.idleChecks = (active.result.idleChecks ?? 0) + 1;
      active.result.idlePolls = (active.result.idlePolls ?? 0) + polls;
      return;
    }
    await new Promise(accept => setTimeout(accept, 200));
  }
  throw new Error("等待桌面完成超时，未切换或重发任务");
}

async function startCandidate(aunPath) {
  const state = active;
  const { AunPlugin } = require(join(candidate, "dist/src-ts/plugins/aun/index.js"));
  const IsolatedStore = class extends sdk.AIDStore {
    constructor(settings) { super({ ...settings, slotId: `native-provider-${runId}-${state.id}` }); }
  };
  const IsolatedClient = class extends sdk.AUNClient {
    on(event, handler) {
      return super.on(event, event === "message.received" ? raw => {
        if (raw.from !== owner || raw.to !== self || raw.encrypted !== true) return;
        if (controlIds.has(raw.payload?.id) || state.allowedThreads.has(raw.payload?.thread_id)) return handler(raw);
      } : handler);
    }
  };
  if (!state.server) state.server = createServer((req, res) => {
    const respond = value => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
    if (req.url === "/api/sessions") respond({ sessions: [] });
    else if (req.url === "/api/plugins") respond({ plugins: [{ id: "aun", version: state.plugin?.manifest.version, status: "ready", capabilities: ["cli"] }] });
    else { const handler = state.routes.get(`${req.method} ${req.url}`); if (handler) Promise.resolve(handler(req, res)).catch(() => { res.statusCode = 500; res.end("{}"); }); else { res.statusCode = 404; respond({}); } }
  });
  if (!state.server.listening) await new Promise((accept, reject) => { state.server.once("error", reject); state.server.listen(0, "127.0.0.1", accept); });
  state.plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore, AUNClient: IsolatedClient }, ingress: { publish: async () => { throw new Error("原生投影不得进入普通 ingress"); } } });
  await state.plugin.activate({
    dataDir: join(state.dataDir, "aun"), config: { aun_path: aunPath, encryption_seed: encryptionSeed, created_aids: [self], bindings: { [self]: state.id }, binding_times: { [self]: state.association } },
    logger, managementActor: () => "local", pluginStatus: id => [state.id, "aun"].includes(id) ? "ready" : undefined,
    pluginVersion: id => id === state.id ? state.backend.manifest.version : state.plugin.manifest.version,
    callPlugin: async () => { throw new Error("验收不得调用普通模型入口"); },
    listPluginAbilities: async (id, providerAid) => { assert.equal(id, state.id); assert.equal(providerAid, self); return structuredClone(state.backend.abilities.map(item => item.definition)); },
    callPluginAbility: async (id, path, params, invocation) => {
      assert.equal(id, state.id); assert.equal(invocation?.providerAid, self); assert.equal(invocation?.callerAid, owner);
      return invoke(path, params, invocation);
    },
    runtime: { controlUrl: `http://127.0.0.1:${state.server.address().port}` },
    http: { register(route) { state.routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} },
  });
  assert.equal((await state.plugin.health()).status, "ready", "候选 AUN 未就绪");
  state.result.candidateVersion = state.plugin.manifest.version;
  state.token = (await request({ type: "menu.token.request" }))?.menu_token;
  fail(state.token, "真实 Owner token 未取得");
}

async function cleanupBackend() {
  const state = active;
  if (!state) return;
  let failed = false;
  for (const [name, operation] of [
    ["候选 AUN", () => state.plugin?.deactivate("stop")],
    ["桌面插件连接", () => state.backend?.deactivate("reload", { preserveDesktop: true })],
    ["隔离 HTTP", () => state.server && new Promise((accept, reject) => state.server.close(error => error ? reject(error) : accept()))],
    ["隔离数据", () => fs.rm(state.dataDir, { recursive: true, force: true })],
  ]) {
    try { await operation(); report.cleanup.push({ backend: state.id, item: name, ok: true }); }
    catch (error) { failed = true; report.cleanup.push({ backend: state.id, item: name, ok: false, errorHash: hash(error.message) }); }
  }
  active = undefined;
  fail(!failed, "隔离实例清理失败");
}

async function testBackend(record, aunPath) {
  const id = record.id, dataDir = join(isolatedRoot, id);
  const result = { id, installedVersion: record.version, checks: [], initial: [], continuations: [], ok: false };
  report.backends.push(result);
  active = { id, dataDir, result, association: new Date().toISOString(), routes: new Map(), nativeIds: new Set(), allowedThreads: new Set(), observed: [] };
  try {
    stage = `${id} 读取现有 CDP 配置`;
    const healthValue = await api(`/api/plugins/${id}/health`), configValue = await api(`/api/plugins/${id}/config`);
    const health = healthValue.health ?? healthValue, config = configValue.config ?? configValue;
    assert.equal(health.status, "ready", "在线桌面必须已就绪");
    const verifiedPort = Number(process.env[`MAB_${id.toUpperCase()}_CDP_PORT`]);
    const port = [health.details?.cdpPort, health.details?.port, config.cdpPort, verifiedPort].find(isPort);
    fail(isPort(port), "没有可核验的现有 CDP 端口，拒绝猜测或启动桌面");
    const cdp = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(10000) });
    assert.equal(cdp.status, 200, "现有 CDP 不可读");
    result.cdpPort = port;
    fail(typeof record.path === "string", "daemon 插件清单缺少安装路径");
    const manifest = JSON.parse(await fs.readFile(join(record.path, "plugin.json"), "utf8"));
    assert.equal(manifest.id, id, "已安装插件清单 ID 不符");
    const exports = require(join(record.path, manifest.entry));
    const Constructor = id === "workbuddy" ? exports.WorkbuddyPlugin ?? exports.default : exports.DoubaoPlugin ?? exports.default;
    fail(typeof Constructor === "function", "已安装桌面插件没有可用入口");
    active.backend = new Constructor();
    await fs.mkdir(dataDir, { recursive: true });
    stage = `${id} 连接隔离桌面插件`;
    await active.backend.activate({ dataDir: join(dataDir, "backend"), logger,
      config: { cdpPort: port, autoStart: false, dailyPoints: false, transport: "cdp", timeoutMs: 120000, ...(id === "doubao" ? { mode: "chat", skillDirs: [], pluginList: [] } : {}) },
      runtime: { ports: { [id]: port } }, http: { register() {}, unregister() {} },
      pluginStatus: () => "ready", callPlugin: async () => { throw new Error("桌面验收不允许转派"); },
    });
    assert.equal((await active.backend.health()).status, "ready", "隔离桌面实例未就绪");
    for (const path of ["new", "recent", "switch", "run"]) fail(active.backend.abilities?.some(item => item.definition.path === `agent/task/${path}`), "已安装插件缺少必要真实任务能力");
    result.checks.push("独立桌面插件只连接现有 CDP；禁用自动启动和副作用配置");
    if (process.env.MAB_NATIVE_CREATE === "1") {
      stage = `${id} AUN 首条话题触发原生 new/run`;
      await startCandidate(aunPath);
      assert.ok(!active.observed.some(item => item.path === "agent/task/new"), "只打开菜单 token 不创建任务");
      const alpha = await createFromTopic("甲"), beta = await createFromTopic("乙");
      assert.notEqual(alpha.nativeId, beta.nativeId);
      const entries = await request({ type: "menu.options", name: "topic", args: { metadataOnly: true } });
      assert.deepEqual(entries.map(item => item.value).sort(), [alpha.target, beta.target].sort(), "同一任务不得出现重复投影");
      result.checks.push("真实加密首条话题消息各调用一次 new/run，持久化不同原生 ID，目录不重复投影");
      stage = `${id} 新建后切回甲话题`;
      await chat(alpha.target, alpha, "切回甲");
      stage = `${id} 重载 AUN 后续聊甲`;
      await active.plugin.deactivate("reload");
      await startCandidate(aunPath);
      await chat(alpha.target, alpha, "重载后甲");
      result.checks.push("切回与 AUN 重载后均 switch/run 原生 ID 一致，原话题加密回传正确口令");
      result.ok = true;
      return;
    }
    stage = `${id} 创建两条纯文本测试会话`;
    const alpha = await createConversation("甲"), beta = await createConversation("乙");
    assert.notEqual(alpha.nativeId, beta.nativeId, "两次 new/run 必须创建不同原生会话");
    result.checks.push("真实 new/run 创建两条独立测试会话并返回实际原生 ID");
    stage = `${id} 真实 AUN 目录及详情`;
    await startCandidate(aunPath);
    const options = await request({ type: "menu.options", name: "topic", args: { metadataOnly: true } });
    fail(Array.isArray(options), "候选话题目录必须是数组");
    const projected = [alpha, beta].map(conversation => options.find(item => item.agentSessionId === conversation.nativeId));
    fail(projected.every(Boolean), "本轮真实原生会话没有全部投影");
    assert.notEqual(projected[0].value, projected[1].value, "两个原生会话不能映射到同一话题");
    for (let index = 0; index < projected.length; index++) {
      const item = projected[index];
      fail(/^thread-(?:\d+-[a-f0-9]{4}-[a-f0-9]{4}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(item.value), "投影话题 ID 必须符合协议");
      active.allowedThreads.add(item.value); threads.add(item.value);
      const detail = await request({ type: "menu.query", name: "topic", args: { target: item.value } });
      assert.equal(detail.agentSessionId, [alpha, beta][index].nativeId, "详情必须返回真实原生 ID");
      assert.equal(detail.threadId, item.value, "详情必须保持原投影话题");
    }
    result.checks.push("真实加密 Owner token、目录投影与详情原生 ID 一致");
    stage = `${id} 真实 AUN 甲乙甲续聊`;
    await chat(projected[0].value, alpha, "甲首次续聊");
    await chat(projected[1].value, beta, "乙续聊");
    await chat(projected[0].value, alpha, "切回甲");
    result.checks.push("甲乙甲真实加密续聊；逐轮 switch/run 原生 ID 及回复 thread 一致");
    result.ok = true;
  } finally { await cleanupBackend(); }
}

async function main() {
  try {
    await fs.mkdir(root, { recursive: true });
    const resultHandle = await fs.open(resultPath, "wx");
    await resultHandle.close(); reportCreated = true;
    await fs.mkdir(isolatedRoot);
    stage = "加载候选与真实 SDK";
    const entry = await fs.readFile(join(candidate, "dist/src-ts/plugins/aun/index.js"));
    report.candidateEntrySha256 = hash(entry);
    const { loadAunSdkPackage } = require(join(candidate, "dist/src-ts/plugins/aun/sdk-loader.js"));
    sdk = await loadAunSdkPackage(join(installedModules, "@agentunion/fastaun"));
    const configValue = await api("/api/plugins/aun/config");
    const aunConfig = configValue.config ?? configValue;
    if (aunConfig.bindings && typeof aunConfig.bindings === "object" && Object.hasOwn(aunConfig.bindings, self)) throw new Error("验收身份已在线绑定，拒绝向在线桌面后端发送测试消息");
    aunPath = join(homedir(), "agent-bridge", "aun");
    let evolcoreAgentExists = true;
    try { await fs.stat(join(aunPath, "agents", self)); }
    catch (error) { if (error.code !== "ENOENT") throw error; evolcoreAgentExists = false; }
    fail(!evolcoreAgentExists, "验收身份存在 EvolCore Agent 配置，停止隔离验收");
    report.identityIsolationVerified = true;
    encryptionSeed = typeof aunConfig.encryption_seed === "string" && aunConfig.encryption_seed ? aunConfig.encryption_seed : "evol";
    require(require("node:path").join(candidate, "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
    ownerStore = new sdk.AIDStore({ aunPath, encryptionSeed, verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `native-owner-${runId}` });
    const loaded = ownerStore.load(owner);
    assert.equal(loaded.ok, true, "无法加载真实 Owner 测试身份");
    ownerClient = new sdk.AUNClient(loaded.data.aid);
    subscription = ownerClient.on("message.received", raw => {
      if (raw.from !== self || raw.to !== owner || raw.encrypted !== true) return;
      if (!controlIds.has(raw.payload?.id) && !threads.has(raw.payload?.thread_id)) return;
      if (raw.message_id && receivedIds.has(raw.message_id)) return;
      if (raw.message_id) receivedIds.add(raw.message_id);
      for (const entry of pending) if (entry.predicate(raw)) { clearTimeout(entry.timer); pending.delete(entry); entry.accept(raw); }
    });
    await ownerClient.connect();
    const { readAunOwnership } = require(join(candidate, "dist/src-ts/plugins/aun/ownership.js"));
    const proof = await readAunOwnership(ownerStore, ownerClient, self);
    assert.equal(proof.ownership.status, "consensus", "测试身份 Owner 未达成共识");
    assert.equal(proof.ownership.owner_aid, owner, "测试身份 Owner 不符");
    stage = "读取 daemon 已安装插件";
    const plugins = (await api("/api/plugins")).plugins;
    fail(Array.isArray(plugins), "daemon 插件清单无效");
    const backendIds = (process.env.MAB_NATIVE_BACKENDS || "workbuddy,doubao").split(",").map(value => value.trim()).filter(Boolean);
    assert.ok(backendIds.length && backendIds.every(id => ["workbuddy", "doubao"].includes(id)), "MAB_NATIVE_BACKENDS 只能包含 workbuddy 或 doubao");
    for (const id of backendIds) {
      const record = plugins.find(item => item.id === id);
      fail(record && record.status === "ready", "必要桌面插件尚未安装或未就绪");
      await testBackend(record, aunPath);
    }
    report.ok = true;
  } catch (error) {
    report.ok = false; report.failure = { stage, code: typeof error.code === "string" ? error.code : "VALIDATION_FAILED",
      ...(error instanceof assert.AssertionError ? { check: error.message.split("\n")[0] } : {}), errorHash: hash(error.message) }; process.exitCode = 1;
  } finally {
    lifecycle.abort(new Error("隔离验收结束"));
    for (const entry of pending) clearTimeout(entry.timer); pending.clear(); subscription?.unsubscribe();
    for (const [item, operation] of [["残留隔离实例", cleanupBackend], ["Owner SDK", () => ownerClient?.close()], ["Owner 密钥库", () => ownerStore?.close()]]) {
      try { await operation(); report.cleanup.push({ item, ok: true }); }
      catch (error) { report.cleanup.push({ item, ok: false, errorHash: hash(error.message) }); report.ok = false; process.exitCode = 1; }
    }
    report.desktopTestConversationsRetained = true;
    report.phoneUiVerified = false;
    report.finishedAt = new Date().toISOString();
    if (reportCreated) await fs.writeFile(resultPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report));
  }
}

main().catch(error => { console.error(JSON.stringify({ ok: false, stage, errorHash: hash(error.message) })); process.exitCode = 1; });
