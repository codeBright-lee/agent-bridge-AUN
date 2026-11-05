// 在 .246 的隔离安装目录运行；只修改既有测试子 AID 的名片正文，结束时恢复。
const assert = require("node:assert/strict");
const { readFile, writeFile, mkdir } = require("node:fs/promises");
const { resolve, join } = require("node:path");
const { createRequire } = require("node:module");
const { createHash } = require("node:crypto");

const root = resolve(process.argv[2]), dataDir = resolve(process.argv[3]);
const owner = "209530905.agentid.cn", subAid = "sdk31-246-100932.agentid.cn";
const pluginRoot = join(root, "node_modules", "agent-bridge-aun");
const load = createRequire(join(pluginRoot, "package.json"));
const { AunPlugin } = load(join(pluginRoot, "dist/src-ts/plugins/aun/index.js"));
const { loadAunSdkPackage } = load(join(pluginRoot, "dist/src-ts/plugins/aun/sdk-loader.js"));
const { readOwnerDirectory } = load(join(pluginRoot, "dist/src-ts/plugins/aun/owner-directory.js"));
const report = { time: new Date().toISOString(), host: require("node:os").hostname(), owner, subAid, packageVersion: load(join(pluginRoot, "package.json")).version, steps: [], logs: [] };
let plugin, store, audit, original, restored = false;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function checked(result) { assert.equal(result.ok, true, JSON.stringify(result.error)); return result.data; }

async function activate() {
  plugin = new AunPlugin({ ingress: { async publish() { throw new Error("资料监听不应转为桌面任务"); } } });
  const logger = Object.fromEntries(["info", "warn", "error"].map(level => [level, (message, fields) => {
    report.logs.push({ time: new Date().toISOString(), level, message, fields });
    console.log(JSON.stringify({ level, message, fields }));
  }]));
  await plugin.activate({ dataDir, config: { aun_path: join(require("node:os").homedir(), ".evolcore"), owner_watch_aids: [owner] }, logger,
    pluginStatus: () => undefined, callPlugin: async () => { throw new Error("未配置 Agent 路由"); }, http: { register() {}, unregister() {} } });
  assert.deepEqual((await plugin.health()).details.ownerWatchAids, [owner]);
}

async function verifySync(label, uploaded) {
  const start = Date.now();
  while (Date.now() - start < 60000) {
    const ledger = await readFile(join(dataDir, "owned-profiles.json"), "utf8").then(JSON.parse).catch(error => { if (error.code === "ENOENT") return { entries: [] }; throw error; });
    const entry = ledger.entries.find(item => item.ownerAid === owner && item.aid === subAid && item.etag === uploaded.etag && !item.pending);
    if (entry) {
      const directory = await readOwnerDirectory(audit.storage, owner), contact = directory.entries.find(item => item.aid === subAid);
      assert.equal(contact.agent_md_etag, uploaded.etag);
      assert.ok(Number.isSafeInteger(contact.agent_md_signed_at));
      report.steps.push({ label, elapsedMs: Date.now() - start, eventId: entry.event_id, etag: uploaded.etag, contact });
      return contact;
    }
    await wait(500);
  }
  throw new Error(`${label}：60 秒内没有完成真实 SDK 通知及名录同步`);
}

(async () => {
  await mkdir(dataDir, { recursive: true });
  try {
    await activate();
    const sdk = await loadAunSdkPackage(join(root, "node_modules/@agentunion/fastaun"));
    const aunPath = join(require("node:os").homedir(), ".evolcore");
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", slotId: "mab-profile-test-upload", rootCaPath: join(dataDir, "CA/root/root.crt"), verifySsl: true });
    audit = new sdk.AUNClient(checked(store.load(owner)).aid);
    await audit.connect({ connection_kind: "short", background_sync: false, auto_reconnect: false });
    original = checked(await store.downloadAgentMd(subAid)).content;
    await writeFile(join(dataDir, "original-agent.md"), original, { mode: 0o600 });
    const before = await readOwnerDirectory(audit.storage, owner);
    const beforeContact = before.entries.find(item => item.aid === subAid);
    assert.ok(beforeContact, "使用已在名录中的真实测试子 AID");
    const header = original.match(/^\ufeff?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u)[0];
    const uploaded = checked(await store.uploadAgentMd(subAid, `${header}# 名片同步验收\n\n在线通知测试 ${Date.now()}。\n`));
    const after = await verifySync("在线上传后 Owner 名录自动同步", uploaded);
    for (const key of ["remark", "allow_pa_use"]) assert.deepEqual(after[key], beforeContact[key], `保留已有 ${key}`);
    const cardName = load("yaml").parse(header.replace(/^\ufeff?---\r?\n|\r?\n---(?:\r?\n|$)/gu, "")).name;
    const customName = beforeContact.name && beforeContact.name !== subAid && beforeContact.name !== beforeContact.agent_md_name;
    assert.equal(after.name, customName ? beforeContact.name : cardName || beforeContact.name);
    await plugin.deactivate("reload"); plugin = undefined;
    const offline = checked(await store.uploadAgentMd(subAid, `${header}# 名片同步验收\n\nOwner 离线通知测试 ${Date.now()}。\n`));
    await activate();
    await verifySync("Owner 重新上线后接收持久消息", offline);
    const restoredCard = checked(await store.uploadAgentMd(subAid, original));
    restored = true;
    await verifySync("恢复原名片正文后再次同步", restoredCard);
    const finalCard = checked(await store.downloadAgentMd(subAid));
    assert.equal(finalCard.content.split("<!-- AUN-SIGNATURE")[0], original.split("<!-- AUN-SIGNATURE")[0]);
    const persisted = await readFile(join(dataDir, "owned-profiles.json"), "utf8");
    await plugin.deactivate("reload"); plugin = undefined;
    await activate();
    assert.equal(await readFile(join(dataDir, "owned-profiles.json"), "utf8"), persisted, "重载后已完成事件不重复写账本");
    report.health = await plugin.health();
    report.restoredBodySha256 = createHash("sha256").update(finalCard.content.split("<!-- AUN-SIGNATURE")[0]).digest("hex");
    report.success = true;
  } catch (error) {
    report.success = false; report.error = String(error.stack || error);
    process.exitCode = 1;
  } finally {
    if (original && !restored && store) {
      const result = await store.uploadAgentMd(subAid, original);
      report.cleanupRestored = result.ok;
      if (!result.ok) report.cleanupError = result.error;
    }
    if (plugin) await plugin.deactivate("stop");
    if (audit) await audit.close();
    if (store) await store.close();
    await writeFile(join(dataDir, "result.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ success: report.success, steps: report.steps, error: report.error }));
  }
})();
