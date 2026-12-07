// 在线手机验收：仅撤销指定 Peer/能力的许可并新发一次申请，审批由真实 Owner 在 App 完成。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { homedir } = require("node:os");
const { randomUUID, createHash } = require("node:crypto");
const root = resolve(process.argv[2]), installed = resolve(process.argv[3]);
const caller = "pa246.agentid.cn", provider = "workbuddy246.agentid.cn", abilityPath = "agent/chat/run";
const report = { caller, provider, abilityPath, mocked: false, startedAt: new Date().toISOString(), revoked: [], phoneUiVerified: false };
let store, client, subscription;
const received = [];
async function api(route, body) {
  const r = await fetch(`http://127.0.0.1:26107${route}`, { method: body ? "POST" : "GET", headers: body ? { "content-type": "application/json" } : {}, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000) });
  const value = await r.json(); assert.equal(r.status, 200, JSON.stringify(value)); return value;
}
async function main() {
  try {
    await fs.mkdir(root, { recursive: true });
    assert.equal(await fs.stat(join(root, "result.json")).then(() => true, () => false), false, "不能复用已发送申请的验收目录");
    const plugins = (await api("/api/plugins")).plugins;
    const aun = plugins.find(item => item.id === "aun"); assert.equal(aun.status, "ready"); report.aunVersion = aun.version;
    const ability = (await api("/api/plugins/aun/abilities")).abilities[provider];
    assert.equal(ability.ownerAid, "lihui7.agentid.cn"); assert.equal(ability.ownerVerified, true); assert.ok(ability.selected.includes(abilityPath));
    report.owner = ability.ownerAid;
    const definition = ability.definitions.find(item => item.path === abilityPath); assert.ok(definition);
    const { abilityDefinitionId } = require(join(installed, "dist/src-ts/plugins/aun/ability-publication.js"));
    const definitionId = abilityDefinitionId(definition);
    const entryFile = await fs.readFile(join(installed, "dist/src-ts/plugins/aun/index.js"));
    report.installedEntrySha256 = createHash("sha256").update(entryFile).digest("hex");
    assert.ok(entryFile.includes(Buffer.from('type: "action_card"')), "在线文件必须包含审批卡片实现");
    const { loadAunSdkPackage } = require(join(installed, "dist/src-ts/plugins/aun/sdk-loader.js"));
    const sdk = await loadAunSdkPackage(join(installed, "node_modules/@agentunion/fastaun"));
    const aunPath = join(homedir(), "agent-bridge", "aun");
    require(require("node:path").join(installed, "dist/src-ts/plugins/aun/identity-paths.js")).assertIndependentAunStore(require("node:path").join(require("node:os").homedir(), "agent-bridge", "aun"));
    process.env.AUN_LOG_INI_DISABLE = "1";
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", verifySsl: true, rootCaPath: join(aunPath, "CA/root/root.crt"), slotId: `phone-notice-${randomUUID()}` });
    const loaded = store.load(caller); assert.equal(loaded.ok, true, "无法加载真实调用方身份");
    client = new sdk.AUNClient(loaded.data.aid);
    subscription = client.on("message.received", raw => { if (raw.from === provider && raw.encrypted === true && raw.payload?.type === "ability") received.push(raw.payload); });
    await client.connect();
    const grants = (await api("/api/plugins/aun/abilities/grants")).grants.filter(g => g.providerAid === provider && g.authenticatedCaller === caller && g.path === abilityPath);
    report.previousGrants = grants.map(({ id, createdAt, expiresAt, revokedAt, executionTarget }) => ({ id, createdAt, expiresAt, revokedAt, executionTarget }));
    for (const grant of grants) {
      if (grant.revokedAt !== undefined || grant.expiresAt !== null && grant.expiresAt <= Date.now()) continue;
      const r = await api("/api/plugins/aun/abilities/grants/revoke", { aid: provider, grantId: grant.id });
      assert.ok(r.grant.revokedAt); report.revoked.push(grant.id);
    }
    const active = (await api("/api/plugins/aun/abilities/grants")).grants.filter(g => g.providerAid === provider && g.authenticatedCaller === caller && g.path === abilityPath && g.revokedAt === undefined && (g.expiresAt === null || g.expiresAt > Date.now()));
    assert.equal(active.length, 0, "新申请前不能存在持续许可");
    const operationId = `phone-notice-${randomUUID()}`;
    report.operationId = operationId;
    const call = { type: "ability", role: "call", operation_id: operationId, call_id: randomUUID(), ability_path: abilityPath, definition_id: definitionId,
      params: { task: "这是权限通知真机测试。仅回复 WB_PERMISSION_NOTIFY_20261114_OK，不调用工具、不读写文件、不访问网络。" }, sent_at: Date.now(), ttl: 3600 };
    report.request = call;
    await fs.writeFile(join(root, "request.json"), JSON.stringify(report, null, 2) + "\n");
    const sent = await client.call("message.send", { to: provider, encrypt: true, payload: call });
    report.sendStatus = sent?.status;
    const end = Date.now() + 45000;
    while (Date.now() < end) {
      const pending = (await api("/api/plugins/aun/abilities/pending")).operations.find(item => item.operationId === operationId);
      if (pending) { report.operation = { key: pending.key, state: pending.state, confirmationExpiresAt: pending.confirmationExpiresAt, expiresAt: pending.expiresAt }; break; }
      const result = received.find(item => item.operation_id === operationId && item.role === "result");
      assert.ok(!result, `申请未进入待确认：${JSON.stringify(result)}`);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.equal(report.operation?.state, "pending_confirmation", "未确认待审批申请已保存");
    report.ack = received.find(item => item.operation_id === operationId && item.role === "ack");
    report.ok = true;
  } catch (error) { report.ok = false; report.error = error.message; process.exitCode = 1; }
  finally {
    subscription?.unsubscribe();
    try { await client?.close(); await store?.close(); } catch (error) { report.cleanupError = error.message; report.ok = false; process.exitCode = 1; }
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(join(root, "result.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
