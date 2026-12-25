// .246 隔离验收：用两个随机 AID 建立真实群邀请与群消息闭环。
// 用法：node tests-ts/aun-group-246.cjs <候选源码目录> <SDK目录> <不存在的验收目录> <源码提交>
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const printError = console.error.bind(console);

async function main() {
  assert.equal(process.platform, "win32", "须在 .246 Windows 测试主机执行");
  const [source, sdkRoot, root, sourceCommit] = process.argv.slice(2);
  for (const value of [source, sdkRoot, root]) assert.ok(path.isAbsolute(value), "路径参数必须是绝对路径");
  assert.match(sourceCommit ?? "", /^[0-9a-f]{40}$/, "源码提交必须是 40 位 SHA");
  await fs.mkdir(root);
  process.chdir(root);
  process.env.AUN_LOG_INI_DISABLE = "1";
  const print = console.log.bind(console);
  console.log = console.warn = console.error = () => {};
  process.env.NODE_PATH = [path.resolve(sdkRoot, "../.."), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  require("node:module").Module._initPaths();

  const entry = file => path.join(source, "dist/src-ts/plugins/aun", file);
  const { loadAunSdkPackage } = require(entry("sdk-loader.js"));
  const { AunPlugin } = require(entry("index.js"));
  const sdk = await loadAunSdkPackage(sdkRoot);
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const self = `group-self-${suffix}.agentid.cn`;
  const peer = `group-peer-${suffix}.agentid.cn`;
  assert.notEqual(self, peer, "隔离测试身份必须不同");
  const reply = `插件群回复-${suffix}`;
  const incoming = `对端群消息-${suffix}`, threadId = `group-topic-${suffix}`;
  const report = { sourceCommit, self, peer, mocked: false, responder: "测试 ChannelIngress，固定回复", checks: [], passed: false, startedAt: new Date().toISOString() };
  const signal = AbortSignal.timeout(180_000);
  const clients = [], peerMessages = [], pluginInbound = [], pluginInvites = [], published = [];
  let store, peerClient, plugin, pluginClient, groupId;
  const wait = async check => {
    for (;;) {
      signal.throwIfAborted();
      const value = await check();
      if (value) return value;
      await delay(200, undefined, { signal });
    }
  };
  const members = async client => client.call("group.get_members", { group_id: groupId, page: 1, size: 200 });
  const hasMember = (result, aid) => Array.isArray(result?.members) && result.members.some(member => member?.aid === aid);
  const inGroup = event => typeof event?.envelope?.group_id === "string" && sdk.normalizeGroupAid(event.envelope.group_id) === groupId;
  const activate = async () => {
    class Store extends sdk.AIDStore {
      constructor(options) { super({ ...options, slotId: `${suffix}-plugin` }); }
    }
    // 只替换模型响应；邀请、SDK 入站事件、群回复和成员查询均走真实服务。
    plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: Store }, ingress: { publish: async message => {
      assert.equal(message.channel, "aun");
      assert.equal(message.recipientId, self);
      assert.equal(message.chatId, `group:${groupId}`);
      assert.equal(message.peerId, groupId);
      assert.equal(message.threadId, threadId);
      assert.ok(message.text.includes(incoming) && message.text.includes(peer), "群任务未保留正文与实际发言人");
      published.push(message);
      await message.reply(reply, signal);
    } } });
    await plugin.activate({
      dataDir: path.join(root, "state"),
      config: { aun_path: path.join(root, "identities"), created_aids: [self], bindings: { [self]: "workbuddy" } },
      logger: { info() {}, warn() {}, error() {} },
      managementActor: () => "local",
      pluginStatus: () => "ready",
      callPlugin: async () => { throw new Error("验收不得调用真实桌面模型"); },
      http: { register() { return () => {}; }, unregister() {} },
    });
    pluginClient = plugin.clients?.get(self)?.client;
    assert.ok(pluginClient, "插件未保留在线 AUN 身份连接");
    assert.equal(pluginClient.state, "ready", "插件身份连接未就绪");
    pluginClient.on("group.invite_received", event => pluginInvites.push(event));
    pluginClient.on("group.message_created", event => pluginInbound.push(event));
  };

  try {
    const metadata = JSON.parse(await fs.readFile(path.join(sdkRoot, "package.json"), "utf8"));
    assert.equal(metadata.version, "0.5.47", "须使用工程锁定的 FastAUN 版本");
    report.sdkVersion = metadata.version;
    store = new sdk.AIDStore({ aunPath: path.join(root, "identities"), encryptionSeed: "evol", rootCaPath: entry("certs/root.crt"), verifySsl: true, slotId: suffix });
    for (const aid of [self, peer]) {
      assert.equal((await store.register(aid, { type: "agent", owner: aid })).ok, true, `隔离身份注册失败：${aid}`);
      const loaded = store.load(aid);
      assert.equal(loaded.ok, true);
      if (aid === peer) {
        peerClient = new sdk.AUNClient(loaded.data.aid);
        clients.push(peerClient);
        await peerClient.connect({ auto_reconnect: false });
        peerClient.on("group.message_created", event => peerMessages.push(event));
      }
    }
    await activate();

    const created = await peerClient.call("group.create", {
      name: `隔离群-${suffix}`,
      visibility: "private",
      join_mode: "invite_only",
    });
    groupId = sdk.normalizeGroupAid(created?.group?.group_aid ?? created?.group?.group_id ?? created?.group_aid ?? created?.group_id);
    assert.ok(groupId, "对端未返回群 AID");
    report.groupId = groupId;

    const beforeInvite = await members(peerClient);
    assert.equal(hasMember(beforeInvite, peer), true, "邀请方未成为群成员");
    assert.equal(hasMember(beforeInvite, self), false, "受邀方在邀请前已进入群");
    report.checks.push("建群后邀请方在群内，受邀方初始不在群内");

    await peerClient.call("group.invite_member", { group_id: groupId, aid: self, member_type: "ai" });
    const invite = await wait(() => pluginInvites.find(event => sdk.normalizeGroupAid(event?.group_aid ?? event?.group_id) === groupId && event.invitee_aid === self));
    report.inviteIds = invite.invite_ids;
    const fromPeer = await wait(async () => {
      const result = await members(peerClient);
      return hasMember(result, self) ? result : null;
    });
    const fromPlugin = await wait(async () => {
      const result = await members(pluginClient);
      return hasMember(result, self) ? result : null;
    });
    assert.equal(hasMember(fromPeer, peer), true);
    assert.equal(hasMember(fromPlugin, peer), true);
    report.members = { before: beforeInvite.members.map(member => member.aid), inviter: fromPeer.members.map(member => member.aid), plugin: fromPlugin.members.map(member => member.aid) };
    report.checks.push("在线插件收到真实邀请事件并自动入群，邀请方和插件连接查询均确认成员");

    const sent = await peerClient.call("group.send", { group_id: groupId, payload: { type: "text", text: incoming, thread_id: threadId, mentions: [self] } });
    assert.ok(sent?.message_id ?? sent?.message?.message_id, "群消息发送未返回 message_id");
    const inbound = await wait(() => pluginInbound.find(event => inGroup(event) && event.envelope.from === peer && event.payload?.text === incoming));
    assert.equal(inbound.envelope.encrypted, true);
    assert.equal(inbound.payload.thread_id, threadId);
    const delivered = await wait(() => peerMessages.find(event => inGroup(event) && event.envelope.from === self && event.payload?.text === reply));
    assert.equal(delivered.envelope.encrypted, true);
    assert.equal(delivered.payload.thread_id, threadId);
    assert.equal(delivered.payload.role, "reply");
    assert.equal(delivered.payload.ref_message_id, inbound.message_id);
    assert.equal(published.length, 1, "群入站消息应只派发一次");
    report.messages = { incomingId: inbound.message_id, replyId: delivered.message_id, threadId, source: [published[0].channel, self, published[0].chatId, groupId, threadId] };
    report.checks.push("对端通过真实 group.send 产生插件身份入站 event，插件回复再次通过真实群消息到达对端");
    report.passed = true;
  } catch (error) {
    report.error = { name: error.name, code: error.code, message: error.message };
    process.exitCode = 1;
  } finally {
    if (groupId && peerClient) {
      try {
        const dissolved = await peerClient.call("group.dissolve", { group_id: groupId });
        if (dissolved?.status !== "dissolved") throw new Error(`群清理未确认：${dissolved?.status}`);
        report.checks.push("测试群已由邀请方解散清理");
      } catch (error) {
        report.cleanupError = `测试群清理失败：${error.message}`;
        report.passed = false;
        process.exitCode = 1;
      }
    }
    await plugin?.deactivate("stop").catch(() => {
      report.cleanupError = "隔离插件停止失败";
      report.passed = false;
      process.exitCode = 1;
    });
    for (const client of clients) try { await client.close(); }
    catch { report.cleanupError = "隔离客户端关闭失败"; report.passed = false; process.exitCode = 1; }
    try { await store?.close(); }
    catch { report.cleanupError = "隔离身份存储关闭失败"; report.passed = false; process.exitCode = 1; }
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(root, "result.json"), JSON.stringify(report, null, 2));
    print(JSON.stringify(report));
  }
}

main().catch(error => { printError(error.message); process.exitCode = 1; });
