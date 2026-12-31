// .246 联系人隔离验收：两个随机自归属身份、真实 SDK、独立后台；保留身份与证据，不触碰在线服务。
// 用法：node 本脚本 <候选源码目录> <SDK目录> <不存在的验收目录> <源码提交>。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
const { hostname } = require("node:os");
const { randomUUID, createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const print = console.log.bind(console), printError = console.error.bind(console);

async function main() {
  assert.equal(process.platform, "win32", "须在 .246 Windows 测试主机执行");
  assert.equal(process.argv.length, 6, "需要候选源码、SDK、验收目录和源码提交四个参数");
  const [source, sdkRoot, root, sourceCommit] = process.argv.slice(2);
  for (const value of [source, sdkRoot, root]) assert.ok(path.isAbsolute(value), "三个目录必须使用绝对路径");
  assert.match(sourceCommit, /^[0-9a-f]{40}$/, "源码提交必须是 40 位 SHA");
  await fs.mkdir(root);
  process.chdir(root);
  process.env.AUN_LOG_INI_DISABLE = "1";
  process.env.AGENT_BRIDGE_PLUGIN_PACKAGES = "";
  process.env.NODE_PATH = [path.resolve(sdkRoot, "../.."), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  require("node:module").Module._initPaths();
  console.log = console.warn = console.error = console.debug = console.info = () => {};

  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const bridge = `contacts-bridge-${suffix}.agentid.cn`, peer = `contacts-peer-${suffix}.agentid.cn`;
  const report = { sourceCommit, source, sdkRoot, root, host: hostname(), platform: process.platform, nodeVersion: process.version, bridge, peer,
    mocked: false, isolated: true, passed: false, timeoutMs: 300_000, observationWindowMs: 1500,
    scope: "真实加密邀请、后台审批、联系人持久化、删除撤权及黑名单；未覆盖桌面 UI、远端 Owner 或 t3code-aun 页面",
    identityCleanup: "保留本轮专用身份和隔离状态，仅关闭客户端、存储与隔离后台", startedAt: new Date().toISOString(),
    checks: [], contactOperations: [], pluginControlSends: [], bridgeInbound: [], peerInbound: [], cleanupErrors: [] };
  const resultFile = path.join(root, "result.json"), deadline = Date.now() + report.timeoutMs;
  const signal = AbortSignal.timeout(report.timeoutMs - 30_000), clients = new Set();
  let store, client, host, server, base, PluginManager, ControlServer, request, initialGeneration;
  const received = [];
  const entry = file => path.join(source, "dist/src-ts", file);
  const read = async file => JSON.parse(await fs.readFile(file, "utf8"));
  const save = () => fs.writeFile(resultFile, JSON.stringify(report, null, 2));
  const errorEvidence = error => ({ name: error?.name ?? "Error",
    code: /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code ?? "") ? error.code : undefined,
    // SDK 异常可能含身份材料；只保存本脚本断言的首行，不展开 RPC、cause 或堆栈。
    message: error instanceof assert.AssertionError ? error.message.split("\n")[0] : "SDK 或资源操作失败，原文未记录" });
  const hardTimer = setTimeout(() => {
    report.passed = false; report.error = { message: "300 秒总时限已到，资源清理可能尚未完成" };
    report.finishedAt = new Date().toISOString();
    try { writeFileSync(resultFile, JSON.stringify(report, null, 2)); }
    finally { print(JSON.stringify({ passed: false, timedOut: true, result: resultFile })); process.exit(1); }
  }, report.timeoutMs);
  const bounded = async (operation, budget = signal) => {
    budget.throwIfAborted();
    let abort;
    try { return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      abort = () => reject(budget.reason); budget.addEventListener("abort", abort, { once: true });
    })]); } finally { budget.removeEventListener("abort", abort); }
  };
  const wait = async (check, label, timeoutMs = 25_000) => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const value = await bounded(check); if (value) return value;
      assert.ok(Date.now() < until, `等待超时：${label}`);
      await delay(150, undefined, { signal });
    }
  };
  const check = async (name, operation) => {
    const item = { name, passed: false, startedAt: new Date().toISOString() }; report.checks.push(item);
    try { const evidence = await bounded(operation); if (evidence !== undefined) item.evidence = evidence; item.passed = true; }
    catch (error) { item.error = errorEvidence(error); throw error; }
    finally { item.finishedAt = new Date().toISOString(); await save(); }
  };
  const api = async (route, body) => {
    const response = await fetch(base + route, { signal, ...(body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }) });
    const result = await response.json();
    assert.ok(response.ok && result.ok !== false, `隔离维护命令失败：${result.data?.code ?? response.status}，${route}`);
    return result;
  };
  const command = async argv => (await api("/api/plugins/aun/commands", { protocolVersion: 1, argv })).data;
  const view = async () => {
    const list = await command(["friends", "list", "--self", bridge]);
    assert.equal(list.agents.length, 1, "自身 AID 查询必须只返回一个身份");
    const row = list.agents[0]; assert.equal(row.aid, bridge); assert.equal(row.ownerAid, bridge);
    assert.equal(row.canApprove, true); assert.equal(row.contactManagementSupported, true); assert.equal(row.error, undefined);
    assert.ok(Number.isSafeInteger(row.relationVersion) && row.relationVersion > 0);
    assert.ok(row.association && row.accessRevision); assert.ok(Array.isArray(row.contacts)); return row;
  };
  const contact = row => row.contacts.find(item => item.aid === peer);
  const noPending = row => assert.equal(row.requests.some(item => item.peer === peer && ["pending", "processing"].includes(item.state)), false, "屏蔽或旧申请不能成为 Owner 待办");
  const aun = () => host.get("aun").instance;
  const relationshipSends = () => report.pluginControlSends.filter(item => ["friend.invite.v1", "friend.invite.proof.v1", "friend.invite.result.v1", "friend.request.v1"].includes(item.type));
  const metadata = raw => ({ time: new Date().toISOString(), from: raw.from, to: raw.to, encrypted: raw.encrypted === true,
    messageId: raw.message_id, type: raw.payload?.type, inviteId: raw.payload?.invite_id,
    status: raw.payload?.status, threadId: raw.payload?.thread_id });
  const closeHost = async budget => {
    if (host) for (const id of ["aun", "manager"]) if (host.get(id)?.instance) await bounded(() => host.stop(id, "reload"), budget);
    if (server) await bounded(() => server.stop(), budget);
    if (host) await bounded(() => host.logs.flush(), budget);
    host = server = undefined;
  };
  const launch = async () => {
    host = new PluginManager({ pluginsDir: path.join(root, "plugins"), stateDir: path.join(root, "state") });
    server = new ControlServer({ manager: host, host: "127.0.0.1", port: 0 });
    const address = await bounded(() => server.start()); base = `http://127.0.0.1:${address.port}`; host.setControlUrl(base);
    const records = await bounded(() => host.discover()); assert.deepEqual(records.map(item => item.id).sort(), ["aun", "manager"]);
    for (const id of ["manager", "aun"]) { await bounded(() => host.start(id)); assert.equal(host.get(id).record.status, "ready"); }
  };
  const invite = async label => {
    const now = Date.now(), inviteId = randomUUID();
    await bounded(() => client.call("message.send", { to: bridge, encrypt: true, message_class: "control",
      protected_headers: { message_class: "control" }, ttl: 0, message_id: randomUUID(),
      payload: { type: "friend.invite.v1", schema_version: 1, invite_id: inviteId, applicant_aid: peer, target_aid: bridge,
        created_at_ms: now, expires_at_ms: now + 3 * 86400000, introduction: `联系人隔离验收：${label}` } }));
    await wait(() => report.bridgeInbound.find(item => item.inviteId === inviteId && item.encrypted), "真实邀请到达隔离 Bridge");
    return inviteId;
  };
  const pending = async inviteId => wait(async () => {
    const row = await view(), disk = await read(path.join(root, "state/aun/friends.json"));
    const saved = disk.requests.find(item => item.invite.invite_id === inviteId && item.peer === peer);
    return saved && row.requests.find(item => item.id === saved.id && item.state === "pending");
  }, "新邀请进入当前 Owner 待办");
  const decision = async (inviteId, status) => {
    const raw = await wait(() => received.find(item => item.payload?.type === "friend.invite.result.v1" && item.payload.invite_id === inviteId), `${status} 正式回执`);
    assert.equal(raw.encrypted, true); assert.equal(raw.payload.status, status); assert.equal(raw.payload.applicant_aid, peer);
    assert.equal(raw.payload.target_aid, bridge); assert.equal(raw.payload.responder_aid, bridge);
    assert.equal(raw.payload.relation_version, (await view()).relationVersion);
    assert.ok(raw.payload.decision_id && Number.isSafeInteger(raw.payload.decided_at_ms)); return metadata(raw);
  };
  const managerConfig = () => read(path.join(root, "state/manager/config.json"));
  const grants = async () => (await read(path.join(root, "state/aun/friend-management-grants.json"))).records.find(row => row.binding.aid === bridge && row.peer === peer);
  const change = async (action, state, generation) => {
    const before = await view(), argv = ["friends", action, peer, "--self", bridge, "--owner", before.ownerAid,
      "--relation-version", String(before.relationVersion), "--association", before.association, "--revision", before.accessRevision];
    const submitted = await command(argv);
    const evidence = { argv, submitted }; report.contactOperations.push(evidence); await save();
    assert.ok(submitted.operationId, "联系人操作必须返回原操作 ID");
    const receipt = submitted.phase === "completed" ? submitted : await wait(async () => {
      const operation = (await view()).contactOperations?.find(item => item.operationId === submitted.operationId);
      assert.equal(operation?.error, undefined, `原联系人操作待恢复：${operation?.error ?? submitted.error ?? "未知原因"}`);
      return operation?.phase === "completed" && operation.result;
    }, "原联系人操作完成");
    evidence.receipt = receipt;
    assert.equal(receipt.aid, bridge); assert.equal(receipt.peerAid, peer); assert.equal(receipt.state, state); assert.equal(receipt.phase, "completed");
    assert.ok(["revoked", "retained", "none", "not_applicable"].includes(receipt.managementState), "回执必须是四种管理终态之一");
    assert.ok(["revoked", "none"].includes(receipt.managementState), "专用身份没有独立管理来源，不能保留或跳过撤权");
    assert.equal(receipt.contactGeneration, generation); assert.equal(receipt.ownerAid, before.ownerAid);
    assert.equal(receipt.relationVersion, before.relationVersion); assert.equal(receipt.association, before.association);
    assert.equal(receipt.expectedAccessRevision, before.accessRevision); assert.ok(receipt.accessRevision);
    assert.equal((await managerConfig()).allowedPeers.includes(peer), false);
    return { argv, receipt };
  };
  const status = async allowed => {
    const threadId = randomUUID(), messageId = randomUUID();
    await bounded(() => client.call("message.send", { to: bridge, encrypt: true, message_id: messageId,
      payload: { type: "text", text: "/abstatus", thread_id: threadId } }));
    await wait(() => report.bridgeInbound.some(item => item.messageId === messageId && item.encrypted), "管理查询真实到达隔离 Bridge");
    const success = () => received.find(item => item.payload?.thread_id === threadId && item.payload?.text?.includes("桌面 Agent 管理员：就绪"));
    if (allowed) assert.equal((await wait(success, "管理查询成功回包")).encrypted, true);
    else {
      assert.equal(await bounded(() => aun().menu.allowsChat(bridge, peer)), false, "删除后聊天准入必须关闭");
      const row = await view();
      assert.equal(await bounded(() => aun().friendManagement.allows({ aid: bridge, pluginId: "manager", ownerAid: row.ownerAid,
        relationVersion: row.relationVersion, association: row.association, canApprove: row.canApprove }, peer)), false, "好友来源管理准入必须撤销");
      await delay(report.observationWindowMs, undefined, { signal }); assert.equal(Boolean(success()), false, "撤权后不能收到管理成功回包");
    }
    return { threadId, messageId, allowed, observationWindowMs: allowed ? undefined : report.observationWindowMs };
  };
  try {
    await check("核对候选源码与 SDK", async () => {
      const build = await read(entry("build-source.json")); assert.equal(build.commit, sourceCommit); assert.equal(build.dirty, false, "候选必须来自已提交源码");
      report.buildSource = build; report.fileHashes = {};
      for (const file of ["plugin-manager.js", "control-server.js", "plugins/aun/index.js", "plugins/aun/menu.js", "plugins/aun/friends.js",
        "plugins/aun/friend-management-grants.js", "plugins/aun/contact-owner-policies.js", "plugins/aun/friend-auto-rejections.js"])
        report.fileHashes[file] = createHash("sha256").update(await fs.readFile(entry(file))).digest("hex");
      const sdkMetadata = await read(path.join(sdkRoot, "package.json")); assert.equal(sdkMetadata.name, "@agentunion/fastaun");
      assert.equal(typeof sdkMetadata.version, "string"); report.sdkVersion = sdkMetadata.version;
      ({ PluginManager } = require(entry("plugin-manager.js"))); ({ ControlServer } = require(entry("control-server.js")));
      const { loadAunSdkPackage } = require(entry("plugins/aun/sdk-loader.js")); const sdk = await bounded(() => loadAunSdkPackage(sdkRoot));
      class Store extends sdk.AIDStore { constructor(options) { super({ ...options, slotId: `${suffix}-plugin` }); } }
      // 仅观察真实 SDK 的消息元数据；所有传输、归属核验与加密保持原实现。
      class Client extends sdk.AUNClient {
        constructor(...args) { super(...args); clients.add(this); this.on("message.received", raw => {
          if (raw.from === peer && raw.to === bridge) report.bridgeInbound.push(metadata(raw));
        }); }
        async close(...args) { await super.close(...args); clients.delete(this); }
        async call(method, params) {
          if (method === "message.send" && params?.payload?.type?.startsWith("friend.")) report.pluginControlSends.push({
            time: new Date().toISOString(), to: params.to, encrypted: params.encrypt === true,
            type: params.payload.type, inviteId: params.payload.invite_id ?? params.payload.invite?.invite_id, status: params.payload.status, messageId: params.message_id });
          return super.call(method, params);
        }
      }
      globalThis.__aunContacts246Sdk = { ...sdk, AIDStore: Store, AUNClient: Client };
      store = new sdk.AIDStore({ aunPath: path.join(root, "identities"), encryptionSeed: "evol", verifySsl: true,
        rootCaPath: entry("plugins/aun/certs/root.crt"), slotId: suffix });
      for (const aid of [bridge, peer]) {
        assert.equal((await bounded(() => store.register(aid, { type: "agent", owner: aid }))).ok, true, "随机专用身份注册失败");
        const loaded = store.load(aid); assert.equal(loaded.ok, true); const setup = new sdk.AUNClient(loaded.data.aid); clients.add(setup);
        if (aid === peer) { client = setup; client.on("message.received", raw => {
          if (raw.from === bridge && raw.to === peer) { received.push(raw); report.peerInbound.push(metadata(raw)); }
        }); }
        await bounded(() => setup.connect({ auto_reconnect: false }));
        let proof = await bounded(() => setup.checkOwnershipConsensus(aid, true));
        if (proof.status !== "consensus" || proof.owner_aid !== aid) {
          await bounded(() => setup.bindOwneraid(aid));
          proof = await wait(async () => { const row = await setup.checkOwnershipConsensus(aid, true); return row.status === "consensus" && row.owner_aid === aid && row; }, "随机身份自归属共识");
        }
        assert.equal(proof.lock, "locked"); assert.ok(Number.isSafeInteger(proof.relation_version) && proof.relation_version > 0);
        if (aid === bridge) { await bounded(() => setup.close()); clients.delete(setup); }
      }
    });
    await check("启动专用插件、配置、状态与控制端口", async () => {
      for (const id of ["aun", "manager"]) {
        const directory = path.join(root, "plugins", id); await fs.mkdir(directory, { recursive: true });
        const manifest = await read(path.join(source, "plugins", id, "plugin.json"));
        await fs.writeFile(path.join(directory, "plugin.json"), JSON.stringify({ ...manifest, entry: "entry.cjs" }));
        await fs.copyFile(path.join(source, "plugins", id, "config.schema.json"), path.join(directory, "config.schema.json"));
        await fs.writeFile(path.join(directory, "entry.cjs"), id === "aun"
          ? `module.exports=new(require(${JSON.stringify(entry("plugins/aun/index.js"))}).AunPlugin)({sdk:globalThis.__aunContacts246Sdk});`
          : `module.exports=new(require(${JSON.stringify(entry("plugins/manager/index.js"))}).ManagerPlugin)();`);
      }
      for (const [id, config] of Object.entries({ aun: { aun_path: path.join(root, "identities"), created_aids: [bridge],
        bindings: { [bridge]: "manager" }, binding_times: { [bridge]: `联系人专用验收-${suffix}` } },
        manager: { aid: bridge, allowedPeers: [], allowedAgents: ["workbuddy"] } })) {
        const directory = path.join(root, "state", id); await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, "config.json"), JSON.stringify(config));
      }
      await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "aun-contacts-verification", version: "0.0.0", private: true }));
      await launch(); assert.equal(contact(await view()), undefined); assert.deepEqual((await managerConfig()).allowedPeers, []);
    });
    let firstInvite;
    await check("真实加密申请进入 Owner 待办并批准为已有好友", async () => {
      firstInvite = await invite("首次建立关系"); request = await pending(firstInvite);
      assert.equal((await command(["friends", "approve", request.id, "--self", bridge])).state, "approved");
      const receipt = await decision(firstInvite, "accepted"), row = await view(), friend = contact(row);
      assert.equal(friend?.state, "friend"); assert.equal(row.contacts.filter(item => item.aid === peer).length, 1);
      assert.ok(friend.sources.includes("explicit") && friend.sources.includes("approved")); initialGeneration = friend.contactGeneration;
      assert.deepEqual((await managerConfig()).allowedPeers, [peer]); assert.deepEqual((await managerConfig()).allowedAgents, ["workbuddy"]);
      const record = await grants(); assert.ok(record?.grants.some(item => item.source === "friend" && item.sourceId === request.id && item.phase === "applied"));
      assert.equal(record.grants.some(item => item.source !== "friend" && ["intent", "applied"].includes(item.phase)), false, "专用关系不应生成 legacy 或独立授权");
      await wait(async () => (await read(path.join(root, "state/aun/friends.json"))).outbox.every(item => item.sent), "批准结果和反向邀请完成真实投递");
      return { inviteId: firstInvite, requestId: request.id, receipt, contact: friend, management: await status(true) };
    });
    await check("重启后已有好友仍显示，重复读取不重发邀请或补写关系", async () => {
      const beforeSends = relationshipSends().length;
      const files = ["state/aun/access-policy.json", "state/aun/friends.json", "state/aun/friend-management-grants.json", "state/manager/config.json"];
      const before = await Promise.all(files.map(file => fs.readFile(path.join(root, file), "utf8")));
      await closeHost(signal); await launch();
      for (let index = 0; index < 3; index++) assert.equal(contact(await view())?.state, "friend");
      await delay(report.observationWindowMs, undefined, { signal });
      assert.equal(relationshipSends().length, beforeSends, "重启和只读查询不得重发历史好友邀请、申请或决定");
      assert.deepEqual(await Promise.all(files.map(file => fs.readFile(path.join(root, file), "utf8"))), before, "只读展示不得重写关系、申请或管理授权");
      return { contact: contact(await view()), management: await status(true), unchangedFiles: files };
    });
    await check("删除好友并撤销原代次好友管理来源", async () => {
      const result = await change("remove", "removed", initialGeneration + 1); assert.equal(result.receipt.managementState, "revoked");
      const row = await view(); assert.equal(contact(row)?.state, "removed"); assert.equal(row.allowedAids.includes(peer), false);
      const record = await grants(); assert.ok(record.grants.some(item => item.source === "friend" && item.sourceId === request.id && item.phase === "revoked"));
      assert.equal(record.grants.some(item => item.source === "friend" && ["intent", "applied"].includes(item.phase)), false);
      return { ...result, communication: await status(false) };
    });
    let afterRemoveInvite;
    await check("删除后新的好友申请仍可进入待办", async () => {
      afterRemoveInvite = await invite("删除后重新申请"); request = await pending(afterRemoveInvite);
      assert.equal(contact(await view())?.state, "removed"); return { inviteId: afterRemoveInvite, requestId: request.id };
    });
    await check("拉黑撤销待办，已有申请得到自动拒绝", async () => {
      const result = await change("block", "blocked", initialGeneration + 2), row = await view();
      assert.equal(contact(row)?.state, "blocked"); assert.ok(row.deniedAids.includes(peer)); noPending(row);
      return { ...result, rejected: await decision(afterRemoveInvite, "rejected") };
    });
    await check("黑名单中的另一条真实新邀请自动拒绝且 Owner 无待办", async () => {
      const inviteId = await invite("黑名单内再次申请"), rejected = await decision(inviteId, "rejected");
      const list = await command(["friends", "list"]); assert.deepEqual(list.agents.map(item => item.aid), [bridge]);
      noPending(list.agents[0]); assert.equal(contact(list.agents[0])?.state, "blocked");
      assert.equal(report.pluginControlSends.some(item => item.type === "friend.request.v1" && item.inviteId === inviteId), false, "自动拒绝不能转发为 Owner 人工申请");
      return { inviteId, rejected, ownerPending: 0 };
    });
    await check("解除黑名单仍为非好友且不恢复旧申请", async () => {
      const result = await change("unblock", "unblocked", initialGeneration + 2), row = await view();
      assert.equal(row.deniedAids.includes(peer), false); assert.equal(row.allowedAids.includes(peer), false);
      assert.equal(contact(row)?.state, "removed"); noPending(row); return { ...result, communication: await status(false) };
    });
    await check("解除后新申请恢复正常审批并重新建立好友", async () => {
      const inviteId = await invite("解除黑名单后的新申请"), fresh = await pending(inviteId);
      assert.notEqual(fresh.id, request.id); assert.equal((await command(["friends", "approve", fresh.id, "--self", bridge])).state, "approved");
      const accepted = await decision(inviteId, "accepted"), row = await view(); assert.equal(contact(row)?.state, "friend"); noPending(row);
      assert.equal(contact(row)?.contactGeneration, initialGeneration + 2); assert.deepEqual((await managerConfig()).allowedPeers, [peer]);
      const record = await grants(); assert.ok(record.grants.some(item => item.source === "friend" && item.sourceId === fresh.id && item.phase === "applied" && item.contactGeneration === initialGeneration + 2));
      return { inviteId, requestId: fresh.id, accepted, contact: contact(row), management: await status(true) };
    });
    report.passed = true;
  } catch (error) { report.error = errorEvidence(error); process.exitCode = 1; }
  finally {
    const cleanupBudget = AbortSignal.timeout(Math.max(1, deadline - Date.now() - 500));
    const cleanup = async (resource, operation) => {
      try { await bounded(operation, AbortSignal.any([cleanupBudget, AbortSignal.timeout(5000)])); }
      catch (error) { report.cleanupErrors.push({ resource, ...errorEvidence(error) }); report.passed = false; process.exitCode = 1; }
    };
    if (host) for (const id of ["aun", "manager"]) if (host.get(id)?.instance) await cleanup(`隔离插件 ${id}`, () => host.stop(id, "reload"));
    if (server) await cleanup("隔离控制端口", () => server.stop());
    if (host) await cleanup("隔离后台日志", () => host.logs.flush());
    for (const item of clients) await cleanup("专用 SDK 客户端", () => item.close());
    if (store) await cleanup("专用身份存储", () => store.close());
    delete globalThis.__aunContacts246Sdk;
    report.finishedAt = new Date().toISOString();
    try { await save(); } finally { clearTimeout(hardTimer); }
    print(JSON.stringify({ passed: report.passed, checks: report.checks.length, cleanupErrors: report.cleanupErrors.length, result: resultFile }));
  }
}

main().catch(() => { printError("联系人验收启动或结果写入失败，请核对 Windows 平台、四个参数与验收目录权限。"); process.exitCode = 1; });
