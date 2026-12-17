// .246 隔离验收：真实邀请、审批、配置保存及管理命令；不修改在线身份或后台。
// 用法：node 本脚本 <候选源码目录> <SDK目录> <不存在的验收目录> <源码提交>。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const printError = console.error.bind(console);

async function main() {
  assert.equal(process.platform, "win32", "须在 .246 Windows 测试主机执行");
  const [source, sdkRoot, root, sourceCommit] = process.argv.slice(2);
  for (const value of [source, sdkRoot, root]) assert.ok(path.isAbsolute(value));
  assert.match(sourceCommit, /^[0-9a-f]{40}$/);
  await fs.mkdir(root);
  process.chdir(root);
  process.env.AUN_LOG_INI_DISABLE = "1";
  process.env.AGENT_BRIDGE_PLUGIN_PACKAGES = "";
  const print = console.log.bind(console);
  console.log = console.warn = console.error = () => {};
  const read = async file => JSON.parse(await fs.readFile(file, "utf8"));
  const entry = file => path.join(source, "dist/src-ts", file);
  const { loadAunSdkPackage } = require(entry("plugins/aun/sdk-loader.js"));
  const { PluginManager } = require(entry("plugin-manager.js"));
  const { ControlServer } = require(entry("control-server.js"));
  const sdk = await loadAunSdkPackage(sdkRoot);
  const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
  const bridge = `friend-bridge-${suffix}.agentid.cn`, peer = `friend-peer-${suffix}.agentid.cn`;
  const report = { sourceCommit, bridge, peer, checks: [], passed: false, startedAt: new Date().toISOString() };
  let store, client, host, server, base, peerRelationVersion, outgoingId;
  const clients = [], received = [];
  const signal = AbortSignal.timeout(240_000);
  const wait = async (check, label) => {
    for (;;) { signal.throwIfAborted(); const value = await check(); if (value) return value; await delay(200, undefined, { signal }); }
  };
  const api = async (route, body) => {
    const response = await fetch(base + route, { signal, ...(body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }) });
    const result = await response.json();
    assert.ok(response.ok && result.ok !== false, result.message || result.error || route); return result;
  };
  const command = argv => api("/api/plugins/aun/commands", { protocolVersion: 1, argv });
  const closeHost = async () => {
    if (!host) return;
    for (const id of ["aun", "manager"]) if (host.get(id)?.instance) await host.stop(id, "reload");
    await server.stop(); await host.logs.flush(); host = undefined;
  };
  const launch = async () => {
    host = new PluginManager({ pluginsDir: path.join(root, "plugins"), stateDir: path.join(root, "state") });
    server = new ControlServer({ manager: host, host: "127.0.0.1", port: 0 });
    const address = await server.start(); base = `http://127.0.0.1:${address.port}`; host.setControlUrl(base);
    const records = await host.discover(); assert.deepEqual(records.map(item => item.id).sort(), ["aun", "manager"]);
    for (const id of ["manager", "aun"]) { await host.start(id); assert.equal(host.get(id).record.status, "ready"); }
  };
  try {
    const rootCaPath = entry("plugins/aun/certs/root.crt"), aunPath = path.join(root, "identities");
    store = new sdk.AIDStore({ aunPath, encryptionSeed: "evol", rootCaPath, verifySsl: true, slotId: suffix });
    for (const aid of [bridge, peer]) {
      const result = await store.register(aid, { type: "agent", owner: aid }); assert.equal(result.ok, true, "随机测试身份注册失败");
      const loaded = store.load(aid); assert.equal(loaded.ok, true);
      const setup = new sdk.AUNClient(loaded.data.aid); clients.push(setup);
      if (aid === peer) { client = setup; client.on("message.received", raw => { if (raw.from === bridge && raw.to === peer && raw.encrypted === true) received.push(raw); }); }
      await setup.connect({ auto_reconnect: false });
      let proof = await setup.checkOwnershipConsensus(aid, true);
      if (proof.status !== "consensus" || proof.owner_aid !== aid) {
        await setup.bindOwneraid(aid);
        proof = await wait(async () => { const value = await setup.checkOwnershipConsensus(aid, true); return value.status === "consensus" && value.owner_aid === aid && value; });
      }
      assert.equal(proof.lock, "locked");
      if (aid === peer) { assert.ok(Number.isSafeInteger(proof.relation_version)); peerRelationVersion = proof.relation_version; }
      if (aid === bridge) await setup.close();
    }
    // 插件与外部申请人分别使用自己的存储上下文，生产代码保持真实入站链路。
    globalThis.__friendManagementSdk = sdk;
    for (const id of ["aun", "manager"]) {
      const directory = path.join(root, "plugins", id); await fs.mkdir(directory, { recursive: true });
      const manifest = await read(path.join(source, "plugins", id, "plugin.json"));
      await fs.writeFile(path.join(directory, "plugin.json"), JSON.stringify({ ...manifest, entry: "entry.cjs" }));
      await fs.copyFile(path.join(source, "plugins", id, "config.schema.json"), path.join(directory, "config.schema.json"));
      const code = id === "aun"
        ? `const sdk=globalThis.__friendManagementSdk; class Store extends sdk.AIDStore { constructor(options){super({...options,slotId:${JSON.stringify(suffix + "-plugin")}})} } module.exports=new(require(${JSON.stringify(entry("plugins/aun/index.js"))}).AunPlugin)({sdk:{...sdk,AIDStore:Store}});`
        : `module.exports=new(require(${JSON.stringify(entry("plugins/manager/index.js"))}).ManagerPlugin)();`;
      await fs.writeFile(path.join(directory, "entry.cjs"), code);
    }
    for (const [id, config] of Object.entries({
      aun: { aun_path: aunPath, created_aids: [bridge], bindings: { [bridge]: "manager" }, binding_times: { [bridge]: "好友管理准入真机验收" } },
      manager: { aid: bridge, allowedPeers: [], allowedAgents: ["workbuddy"] },
    })) {
      const directory = path.join(root, "state", id); await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, "config.json"), JSON.stringify(config));
    }
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "friend-management-verification", version: "0.0.0", private: true }));
    await launch();
    assert.deepEqual((await command(["friends", "list", "--self", bridge])).data.agents[0].allowedAids, []);
    for (const state of ["rejected", "accepted"]) {
      const outgoing = (await command(["friends", "invite", peer, "--self", bridge, "--note", "隔离验收：零好友主动邀请"])).data;
      const delivered = await wait(() => received.find(raw => raw.payload.type === "friend.invite.v1" && raw.payload.invite_id === outgoing.inviteId));
      assert.equal(delivered.payload.applicant_aid, bridge); assert.equal(delivered.payload.target_aid, peer);
      await wait(async () => (await command(["friends", "status", outgoing.inviteId, "--self", bridge])).data.state === "pending");
      const duplicate = (await command(["friends", "invite", peer, "--self", bridge])).data;
      assert.equal(duplicate.inviteId, outgoing.inviteId);
      await client.call("message.send", { to: bridge, encrypt: true, message_class: "control", protected_headers: { message_class: "control" }, ttl: 0,
        message_id: randomUUID(), payload: { type: "friend.invite.result.v1", schema_version: 1, invite_id: outgoing.inviteId,
          applicant_aid: bridge, target_aid: peer, responder_aid: peer, relation_version: peerRelationVersion,
          status: state, decision_id: randomUUID(), decided_at_ms: Date.now() } });
      await wait(async () => (await command(["friends", "status", outgoing.inviteId, "--self", bridge])).data.state === state);
      outgoingId = outgoing.inviteId;
      report.checks.push(`零好友主动邀请真实送达，重复邀请沿用原 ID，对方 ${state} 结果完成归属核验`);
    }
    assert.deepEqual((await command(["friends", "list", "--self", bridge])).data.agents[0].allowedAids, []);
    report.checks.push("对方接受不会自动写本地入站白名单");
    const now = Date.now(), inviteId = randomUUID();
    await client.call("message.send", { to: bridge, encrypt: true, message_class: "control", protected_headers: { message_class: "control" }, ttl: 0,
      message_id: randomUUID(), payload: { type: "friend.invite.v1", schema_version: 1, invite_id: inviteId, applicant_aid: peer, target_aid: bridge,
        created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: "隔离验收：批准 Bridge 好友后验证管理名单自动保存" } });
    const request = await wait(async () => {
      const list = (await command(["friends", "list"])).data;
      return list.agents.find(item => item.aid === bridge)?.requests.find(item => item.peer === peer && item.state === "pending");
    });
    assert.deepEqual((await read(path.join(root, "state/manager/config.json"))).allowedPeers, []);
    report.requestId = request.id; report.checks.push("真实加密邀请生成待办，审批前管理名单为空");
    assert.equal((await command(["friends", "approve", request.id, "--self", bridge])).data.state, "approved");
    const saved = await read(path.join(root, "state/manager/config.json"));
    assert.deepEqual(saved.allowedPeers, [peer]); assert.deepEqual(saved.allowedAgents, ["workbuddy"]);
    await wait(() => received.find(raw => raw.payload.type === "friend.invite.result.v1" && raw.payload.invite_id === inviteId && raw.payload.status === "accepted"));
    report.checks.push("原申请批准后实际配置追加 Peer、保留桌面范围，并收到正式 accepted 结果");
    const status = async () => {
      const thread = randomUUID();
      await client.call("message.send", { to: bridge, encrypt: true, message_id: randomUUID(), payload: { type: "text", text: "/abstatus", thread_id: thread } });
      const reply = await wait(() => received.find(raw => raw.payload.thread_id === thread && raw.payload.text?.includes("桌面 Agent 管理员：就绪")));
      assert.ok(reply.encrypted); return reply;
    };
    await status(); report.checks.push("外部 Peer 无需人工配置即可经真实 AUN 和宿主管理鉴权调用 /abstatus");
    const helpThread = randomUUID();
    await client.call("message.send", { to: bridge, encrypt: true, message_id: randomUUID(), payload: { type: "text", text: "/abhelp --json", thread_id: helpThread } });
    const helpReply = await wait(() => received.find(raw => raw.payload.thread_id === helpThread && raw.payload.text));
    const help = JSON.parse(helpReply.payload.text);
    assert.equal(help.aunFriends.discovery, "aba aun help friends");
    assert.ok(help.aunFriends.localCli.invite.includes("--self <自身AID>"));
    report.checks.push("已准入 Peer 从真实 Bridge 完整帮助发现好友 CLI、身份边界及审批入口");
    await closeHost(); await launch();
    assert.equal((await command(["friends", "status", outgoingId, "--self", bridge])).data.state, "accepted");
    await status(); report.checks.push("隔离宿主重新创建后名单及管理命令恢复");
    report.configSha256 = createHash("sha256").update(await fs.readFile(path.join(root, "state/manager/config.json"))).digest("hex");
    report.passed = true;
  } catch (error) { report.error = { name: error.name, code: error.code, message: error.message }; process.exitCode = 1; }
  finally {
    await closeHost().catch(error => { report.cleanupError = error.message; report.passed = false; process.exitCode = 1; });
    for (const item of clients) try { await item.close(); } catch { /* 其余资源继续清理。 */ }
    try { await store?.close(); } catch { /* 报告仍需保存。 */ }
    delete globalThis.__friendManagementSdk;
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(root, "result.json"), JSON.stringify(report, null, 2)); print(JSON.stringify(report));
  }
}
main().catch(error => { printError(error.message); process.exitCode = 1; });
