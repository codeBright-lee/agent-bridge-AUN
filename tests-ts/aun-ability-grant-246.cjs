// .246 隔离验收：真实 AUN 加密卡片和 App 同格式回调；只执行测试就绪查询，不接触在线授权账本。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { dirname, join, resolve } = require("node:path");
const { homedir } = require("node:os");
const { randomUUID } = require("node:crypto");
const root = resolve(process.argv[2]), installed = resolve(process.argv[3]), sourceCommit = process.argv[4];
assert.match(sourceCommit || "", /^[a-f0-9]{40}$/);
const provider = "bridge-home-bfdc66de.agentid.cn", owner = "bridge-owner-bfdc66de.agentid.cn", caller = "bridge-http-bfdc66de.agentid.cn";
const topic = `grant-test-${randomUUID()}`, operations = new Set(), received = [], routes = new Map();
const report = { sourceCommit, provider, owner, caller, startedAt: new Date().toISOString(), checks: [] };
let plugin, store, client, callerClient, subscriptions = [], executions = 0, chats = 0;
async function poll(check, label) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 150)); }
  throw new Error(`等待超时：${label}`);
}
async function http(method, path, body) {
  const handler = routes.get(`${method} /api/plugins/aun/abilities${path}`);
  assert.ok(handler, `缺少验收路由：${path}`);
  const request = Object.assign((async function* () { if (body) yield Buffer.from(JSON.stringify(body)); })(), { socket: { remoteAddress: "127.0.0.1" } });
  const response = { statusCode: 0, setHeader() {}, end(raw) { this.body = JSON.parse(raw); } };
  await handler(request, response);
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  return response.body;
}
async function send(payload, asOwner = false) { await (asOwner ? client : callerClient).call("message.send", { to: provider, encrypt: true, payload }); }
async function main() {
  try {
    await fs.mkdir(root, { recursive: true });
    const dataDir = join(root, "isolated-data");
    assert.equal(await fs.stat(dataDir).then(() => true, () => false), false, "每次验收必须使用新目录");
    const { AunPlugin } = require(join(installed, "dist/src-ts/plugins/aun/index.js"));
    const { abilityDefinitionId } = require(join(installed, "dist/src-ts/plugins/aun/ability-publication.js"));
    const { loadAunSdkPackage } = require(join(installed, "dist/src-ts/plugins/aun/sdk-loader.js"));
    const sdkPath = [join(installed, "node_modules/@agentunion/fastaun"), join(dirname(installed), "@agentunion/fastaun")].find(path => require("node:fs").existsSync(path));
    assert.ok(sdkPath, "候选包缺少 AUN SDK 依赖");
    const sdk = await loadAunSdkPackage(sdkPath);
    const aunPath = join(homedir(), "agent-bridge", "aun");
    require(require("node:path").join(installed, "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `${topic}-owner` });
    const identity = store.load(owner), callerIdentity = store.load(caller);
    assert.equal(identity.ok, true); assert.equal(callerIdentity.ok, true);
    client = new sdk.AUNClient(identity.data.aid);
    callerClient = new sdk.AUNClient(callerIdentity.data.aid);
    const collect = raw => { if (raw.from === provider && raw.encrypted === true) received.push(raw); };
    subscriptions.push(client.on("message.received", collect), callerClient.on("message.received", collect));
    await client.connect(); await callerClient.connect();
    const IsolatedStore = class extends sdk.AIDStore { constructor(options) { super({ ...options, slotId: `${topic}-provider` }); } };
    const IsolatedClient = class extends sdk.AUNClient {
      on(event, handler) { return super.on(event, event === "message.received" ? raw => {
        if ([owner, caller].includes(raw.from) && (operations.has(raw.payload?.operation_id) || raw.payload?.thread_id === topic)) return handler(raw);
      } : handler); }
    };
    const definition = { contract_revision: "1", path: "agent/status/readiness", name: "隔离就绪查询", summary: "仅返回测试状态，不调用桌面任务。",
      params_schema: { type: "object", additionalProperties: false }, result_schema: { type: "object", required: ["status"], properties: { status: { const: "ready" } }, additionalProperties: false },
      effects: ["state.read"], auth_required: true, require_confirm: true, idempotency: "keyed", allowed_modes: ["explicit"], aggregation: "none", dedupe_retention_seconds: 3600 };
    const definitionId = abilityDefinitionId(definition);
    const initial = { aun_path: aunPath, created_aids: [provider], bindings: { [provider]: "approval-test" }, ability_owners: { [provider]: owner },
      ability_selections: { [provider]: [definition.path] }, ability_ledgers: { [provider]: { [definition.path]: { definition_id: definitionId, release_id: topic, plugin_id: "approval-test", plugin_version: "1.0.0" } } } };
    const activate = async () => {
      const config = await fs.readFile(join(dataDir, "config.json"), "utf8").then(JSON.parse, () => initial);
      plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: IsolatedStore, AUNClient: IsolatedClient }, ingress: { async publish() { chats++; } } });
      await plugin.activate({ dataDir, config, logger: { info() {}, warn() {}, error() {} }, pluginStatus: () => "ready", pluginVersion: () => "1.0.0",
        managementActor: () => "local", managementSession: () => ({ id: topic, expiresAt: Date.now() + 60000 }),
        listPluginAbilities: async () => [definition], callPlugin: async () => { throw new Error("不得调用桌面任务"); },
        callPluginAbility: async (id, path, params, invocation) => { assert.equal(id, "approval-test"); assert.equal(path, definition.path); assert.deepEqual(params, {}); await invocation.beforeStart(); executions++; return { status: "ready" }; },
        http: { register(route) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
      assert.equal((await plugin.health()).status, "ready");
    };
    await activate();
    await send({ type: "text", text: "/ability help", thread_id: topic }, true);
    await poll(async () => (await http("GET", "")).abilities[provider].ownerVerified, "真实测试 Owner 验证");
    const call = async (collaboration = false) => {
      const id = randomUUID(); operations.add(id);
      await send({ type: "ability", role: "call", call_id: id, operation_id: id, ability_path: definition.path, definition_id: definitionId, params: {}, sent_at: Date.now(), ttl: 300,
        ...(collaboration ? { agent_bridge_collaboration: { version: 1, rootRequestId: id, parentRequestId: id, ancestors: [caller], deadlineAt: Date.now() + 600000, maxDepth: 3 } } : {}) });
      return id;
    };
    const pending = id => poll(async () => (await http("GET", "/pending")).operations.find(item => item.operationId === id), "待确认申请");
    const card = id => poll(() => received.find(raw => raw.payload?.type === "action_card" && raw.payload.text.includes(id)), "真实加密审批卡片");
    const approveOnce = entry => http("POST", "/confirm", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved: true });
    const click = async (raw, label) => {
      const button = raw.payload.actions.find(item => item.label === label); assert.ok(button);
      const messageId = raw.message_id; assert.ok(messageId, "SDK 必须返回原卡片消息标识");
      const start = received.length;
      await send({ type: "action_card_reply", card_message_id: messageId, ref_message_id: messageId, action_value: button.value, value: button.value,
        action_label: label, label, behavior: "reply", thread_id: topic }, true);
      return poll(() => received.slice(start).find(item => item.payload?.type === "text" && item.payload.thread_id === topic && /Ability 操作状态/.test(item.payload.text)), "卡片审批回执");
    };
    const firstId = await call(), first = await pending(firstId); await card(firstId); await approveOnce(first);
    assert.equal(executions, 1);
    const latestId = await call(), latest = await pending(latestId), latestCard = await card(latestId);
    assert.equal(latestCard.payload.attention, "required"); assert.equal(latestCard.payload.terminal, false);
    assert.equal(latestCard.payload.expiresAt, latest.confirmationExpiresAt);
    assert.equal(received.some(raw => raw.payload?.type === "text" && raw.payload.text?.includes("有新的远程 Ability")), false);
    const reply = await click(latestCard, "永久允许"); assert.match(reply.payload.text, /已永久授权/);
    assert.equal(executions, 2); assert.equal((await http("GET", "/pending")).operations.length, 0);
    let grants = (await http("GET", "/grants")).grants; assert.equal(grants.length, 1); assert.equal(grants[0].operationKey, latest.key);
    report.checks.push("真实加密 action_card、App 提醒字段、原键永久批准且无普通申请文本");
    await click(latestCard, "永久允许"); assert.equal(executions, 2); assert.equal((await http("GET", "/grants")).grants.length, 1);
    const notices = received.filter(raw => raw.payload?.type === "action_card").length;
    const autoId = await call(); await poll(() => received.find(raw => raw.payload?.operation_id === autoId && raw.payload.role === "result"), "授权后自动执行");
    assert.equal(executions, 3); assert.equal(received.filter(raw => raw.payload?.type === "action_card").length, notices);
    await plugin.deactivate("reload"); await activate();
    const reloadId = await call(); await poll(() => received.find(raw => raw.payload?.operation_id === reloadId && raw.payload.role === "result"), "重载后自动执行");
    assert.equal(executions, 4); assert.equal(received.filter(raw => raw.payload?.type === "action_card").length, notices);
    report.checks.push("卡片重复点击幂等，后续自动执行及重载保留授权且不重复通知");
    await http("POST", "/grants/revoke", { aid: provider, grantId: grants[0].id });
    const lateId = await call(), late = await pending(lateId), lateCard = await card(lateId); await approveOnce(late);
    assert.equal(executions, 5);
    const lateReply = await click(lateCard, "永久允许"); assert.match(lateReply.payload.text, /已永久授权/); assert.equal(executions, 5);
    grants = (await http("GET", "/grants")).grants; assert.equal(grants.length, 2); assert.equal(grants[1].operationKey, late.key);
    const finalId = await call(); await poll(() => received.find(raw => raw.payload?.operation_id === finalId && raw.payload.role === "result"), "补存后自动执行");
    assert.equal(executions, 6); assert.equal(chats, 0);
    report.checks.push("旧授权撤销后新申请可单次完成再补永久授权，补存不重跑，审批未进入模型");
    for (const grant of grants) await http("POST", "/grants/revoke", { aid: provider, grantId: grant.id });
    assert.deepEqual((await http("GET", "/grants")).grants, []);
    const noticesBeforeCollaboration = received.filter(raw => raw.payload?.type === "action_card").length;
    const internalId = await call(true);
    const internalResult = await poll(() => received.find(raw => raw.payload?.operation_id === internalId && raw.payload.role === "result"), "同 Owner 协作自动确认");
    assert.equal(internalResult.payload.ok, true); assert.equal(internalResult.payload.execution_state, "completed");
    assert.deepEqual(internalResult.payload.result, { status: "ready" });
    assert.equal(executions, 7); assert.equal(chats, 0);
    assert.equal(received.filter(raw => raw.payload?.type === "action_card").length, noticesBeforeCollaboration);
    assert.deepEqual((await http("GET", "/pending")).operations, []);
    assert.deepEqual((await http("GET", "/grants")).grants, []);
    report.checks.push("同 Owner 内部联系人协作调用真实加密回包、自动逐次确认，无审批卡片和持续授权");
    report.ok = true;
  } catch (error) { report.ok = false; report.error = error.stack || error.message; process.exitCode = 1; }
  finally {
    for (const subscription of subscriptions) subscription?.unsubscribe();
    try { await plugin?.deactivate("stop"); await client?.close(); await callerClient?.close(); await store?.close(); }
    catch (error) { report.ok = false; report.cleanupError = error.message; process.exitCode = 1; }
    report.executions = executions; report.chats = chats; report.finishedAt = new Date().toISOString();
    await fs.writeFile(join(root, "result.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
