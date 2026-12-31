// .246 隔离验收：用三个随机 AID 验证真实群邀请、消息路由和会话恢复。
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
  const { channelSourceKey, ChannelSessions } = require(path.join(source, "dist/src-ts/channel-sessions.js"));
  const sdk = await loadAunSdkPackage(sdkRoot);
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const self = `group-self-${suffix}.agentid.cn`;
  const peer1 = `group-peer1-${suffix}.agentid.cn`;
  const peer2 = `group-peer2-${suffix}.agentid.cn`;
  assert.equal(new Set([self, peer1, peer2]).size, 3, "隔离测试身份必须互不相同");
  const url = `https://example.com/report/${suffix}?week=2&source=chat`;
  const reply = `验收报告：${url}。\n\n`;
  const inlineReply = `另见 ${url}，已有 [帮助](https://example.com/help) 和 \`curl ${url}\`。`;
  const expectedInlineReply = `另见 [${url}](${url})，已有 [帮助](https://example.com/help) 和 \`curl ${url}\`。`;
  const threadId = `group-topic-${suffix}`;
  const report = { sourceCommit, self, peer1, peer2, mocked: false, responder: "测试 ChannelIngress，固定回复", checks: [], passed: false, startedAt: new Date().toISOString() };
  const signal = AbortSignal.timeout(240_000);
  const clients = [], peerMessages = new Map(), pluginInbound = [], pluginInvites = [], published = [], ingressErrors = [];
  const groups = new Set();
  const sessionDirectory = path.join(root, "channel-sessions");
  let store, plugin, pluginClient, peer1Client, peer2Client, sessions = new ChannelSessions(sessionDirectory);
  const wait = async check => {
    for (;;) {
      signal.throwIfAborted();
      const value = await check();
      if (value) return value;
      await delay(200, undefined, { signal });
    }
  };
  const members = async (client, groupId) => client.call("group.get_members", { group_id: groupId, page: 1, size: 200 });
  const hasMember = (result, aid) => Array.isArray(result?.members) && result.members.some(member => member?.aid === aid);
  const inGroup = (event, groupId) => typeof event?.envelope?.group_id === "string" && sdk.normalizeGroupAid(event.envelope.group_id) === groupId;
  const createGroup = async name => {
    const created = await peer1Client.call("group.create", { name: `${name}-${suffix}`, visibility: "private", join_mode: "invite_only" });
    const groupId = sdk.normalizeGroupAid(created?.group?.group_aid ?? created?.group?.group_id ?? created?.group_aid ?? created?.group_id);
    assert.ok(groupId, "对端未返回群 AID");
    groups.add(groupId);
    return groupId;
  };
  const invite = (groupId, aid) => peer1Client.call("group.invite_member", { group_id: groupId, aid, member_type: "ai" });
  const activate = async () => {
    class Store extends sdk.AIDStore {
      constructor(options) { super({ ...options, slotId: `${suffix}-plugin` }); }
    }
    // 只替换模型响应；邀请、SDK 入站事件、群回复、成员和会话均使用真实实现。
    plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: Store }, ingress: { publish: async message => {
      try {
        assert.equal(message.channel, "aun");
        assert.equal(message.recipientId, self);
        assert.equal(message.chatId, `group:${message.peerId}`);
        const session = await sessions.current(message, "workbuddy");
        published.push({ message, session });
        await message.reply(reply, signal);
        await message.reply(inlineReply, signal);
      } catch (error) { ingressErrors.push(error); throw error; }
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
  const deactivate = async () => {
    await plugin?.deactivate("stop");
    plugin = undefined;
    pluginClient = undefined;
  };
  const sendAndCheck = async ({ sender, senderAid, groupId, thread, text, index }) => {
    const sent = await sender.call("group.send", { group_id: groupId, payload: { type: "text", text, thread_id: thread, mentions: [{ aid: self }] } });
    assert.ok(sent?.message_id ?? sent?.message?.message_id, "群消息发送未返回 message_id");
    const inbound = await wait(() => {
      if (ingressErrors.length) throw ingressErrors[0];
      return pluginInbound.find(event => inGroup(event, groupId) && event.envelope.from === senderAid && event.payload?.text === text);
    });
    assert.equal(inbound.envelope.encrypted, true);
    assert.equal(inbound.payload.thread_id, thread);
    const delivered = await wait(() => peerMessages.get(senderAid)?.find(event => inGroup(event, groupId)
      && event.envelope.from === self && event.payload?.ref_message_id === inbound.message_id && event.payload?.text === reply));
    assert.equal(delivered.payload.type, "link");
    assert.equal(delivered.payload.url, url);
    assert.equal(delivered.payload.title, "验收报告");
    assert.equal(delivered.envelope.encrypted, true);
    assert.equal(delivered.payload.thread_id, thread);
    assert.equal(delivered.payload.role, "reply");
    assert.equal(delivered.payload.ref_message_id, inbound.message_id);
    const inline = await wait(() => peerMessages.get(senderAid)?.find(event => inGroup(event, groupId)
      && event.envelope.from === self && event.payload?.ref_message_id === inbound.message_id && event.payload?.type === "text"));
    assert.equal(inline.envelope.encrypted, true);
    assert.equal(inline.payload.thread_id, thread);
    assert.equal(inline.payload.format, "markdown");
    assert.equal(inline.payload.text, expectedInlineReply);
    const item = published[index];
    assert.ok(item, "群任务未进入 ChannelIngress");
    assert.ok(item.message.text.includes(senderAid) && item.message.text.includes(text), "群任务未保留真实发言人和正文");
    assert.equal(channelSourceKey(item.message), JSON.stringify(["aun", self, `group:${groupId}`, groupId, thread]));
    return { inbound, delivered, item };
  };

  try {
    const metadata = JSON.parse(await fs.readFile(path.join(sdkRoot, "package.json"), "utf8"));
    const candidate = JSON.parse(await fs.readFile(path.join(source, "package.json"), "utf8"));
    assert.equal(metadata.version, candidate.dependencies["@agentunion/fastaun"], "须使用候选包锁定的 FastAUN 版本");
    report.sdkVersion = metadata.version;
    store = new sdk.AIDStore({ aunPath: path.join(root, "identities"), encryptionSeed: "evol", rootCaPath: entry("certs/root.crt"), verifySsl: true, slotId: suffix });
    for (const aid of [self, peer1, peer2]) assert.equal((await store.register(aid, { type: "agent", owner: aid })).ok, true, `隔离身份注册失败：${aid}`);
    for (const aid of [peer1, peer2]) {
      const loaded = store.load(aid);
      assert.equal(loaded.ok, true);
      const client = new sdk.AUNClient(loaded.data.aid);
      clients.push(client);
      peerMessages.set(aid, []);
      if (aid === peer1) peer1Client = client; else peer2Client = client;
      await client.connect({ auto_reconnect: false });
      client.on("group.message_created", event => peerMessages.get(aid).push(event));
    }
    await activate();

    const group1 = await createGroup("隔离群一");
    report.group1 = group1;
    const beforeInvite = await members(peer1Client, group1);
    assert.equal(hasMember(beforeInvite, peer1), true, "邀请方未成为群成员");
    assert.equal(hasMember(beforeInvite, self), false, "受邀方在邀请前已进入群");
    assert.equal(hasMember(beforeInvite, peer2), false, "第三身份在邀请前已进入群");
    await invite(group1, self);
    const onlineInvite = await wait(() => pluginInvites.find(event => sdk.normalizeGroupAid(event?.group_aid ?? event?.group_id) === group1 && event.invitee_aid === self));
    report.onlineInviteIds = onlineInvite.invite_ids;
    const onlineMembers = await wait(async () => {
      const result = await members(peer1Client, group1);
      return hasMember(result, self) ? result : null;
    });
    assert.equal(hasMember(onlineMembers, peer1), true);
    assert.equal(hasMember(await members(pluginClient, group1), self), true);
    report.checks.push("在线插件收到真实群邀请并自动入群，双方成员查询确认");

    await invite(group1, peer2);
    const peer2Invite = await wait(async () => {
      const result = await peer2Client.call("group.list_my_invites", { page: 1, size: 200 });
      const rows = result?.items ?? result?.invites ?? result?.data?.items;
      return Array.isArray(rows) ? rows.find(row => sdk.normalizeGroupAid(row?.group_aid ?? row?.group_id) === group1 && row.invitee_aid === peer2) : null;
    });
    const peer2InviteId = peer2Invite.invite_ids?.[0] ?? peer2Invite.invite_id;
    assert.ok(peer2InviteId, "第三身份未收到可接受的真实群邀请");
    await peer2Client.group.acceptInvite({ invite_id: peer2InviteId });
    await wait(async () => hasMember(await members(peer1Client, group1), peer2));
    report.checks.push("第二个独立 AID 通过真实 SDK 接受邀请并成为同群成员");

    const group2 = await createGroup("隔离群二");
    report.group2 = group2;
    await deactivate();
    await invite(group2, self);
    assert.equal(hasMember(await members(peer1Client, group2), self), false, "self 离线期间不应已进入第二群");
    await activate();
    const recoveredMembers = await wait(async () => {
      const result = await members(peer1Client, group2);
      return hasMember(result, self) ? result : null;
    });
    assert.equal(hasMember(recoveredMembers, peer1), true);
    assert.equal(hasMember(await members(pluginClient, group2), self), true);
    report.checks.push("self 离线时收到第二群邀请，插件重新激活后自动补收并入群");

    const first = await sendAndCheck({ sender: peer1Client, senderAid: peer1, groupId: group1, thread: threadId, text: `同群同话题发言一-${suffix}`, index: 0 });
    const second = await sendAndCheck({ sender: peer2Client, senderAid: peer2, groupId: group1, thread: threadId, text: `同群同话题发言二-${suffix}`, index: 1 });
    const otherGroup = await sendAndCheck({ sender: peer1Client, senderAid: peer1, groupId: group2, thread: threadId, text: `另群同话题发言-${suffix}`, index: 2 });
    const otherThread = await sendAndCheck({ sender: peer1Client, senderAid: peer1, groupId: group1, thread: `${threadId}-other`, text: `同群另话题发言-${suffix}`, index: 3 });
    assert.equal(channelSourceKey(first.item.message), channelSourceKey(second.item.message), "同群同话题不能按发言人拆分来源");
    assert.notEqual(channelSourceKey(first.item.message), channelSourceKey(otherGroup.item.message), "不同群必须隔离来源");
    assert.notEqual(channelSourceKey(first.item.message), channelSourceKey(otherThread.item.message), "不同话题必须隔离来源");
    assert.equal(published.length, 4, "四条群消息应各派发一次");
    report.messages = [first, second, otherGroup, otherThread].map(({ inbound, delivered, item }) => ({
      incomingId: inbound.message_id, replyId: delivered.message_id, sourceKey: channelSourceKey(item.message),
      logicalSessionId: item.session.logicalSessionId, sessionId: item.session.sessionId,
    }));
    report.checks.push("真实群消息确认同群同话题跨发言人共享来源，跨群和跨话题来源隔离；每条回复带原群、话题、role 和 ref_message_id");
    report.checks.push("真实加密群消息收件端收到链接卡片和 Markdown 正文，网址、标题、标点和原有链接及代码均符合预期");

    await deactivate();
    sessions = new ChannelSessions(sessionDirectory);
    await activate();
    const afterRestart = await sendAndCheck({ sender: peer1Client, senderAid: peer1, groupId: group1, thread: threadId, text: `重启后续用会话-${suffix}`, index: 4 });
    assert.equal(afterRestart.item.session.logicalSessionId, first.item.session.logicalSessionId, "重启后逻辑会话 ID 改变");
    assert.equal(afterRestart.item.session.sessionId, first.item.session.sessionId, "重启后实际 Agent 会话 ID 改变");
    report.restartSession = { logicalSessionId: afterRestart.item.session.logicalSessionId, sessionId: afterRestart.item.session.sessionId };
    report.checks.push("ChannelSessions 落盘后重建实例，插件重新激活仍恢复同群话题原会话");
    report.passed = true;
  } catch (error) {
    report.error = { name: error.name, code: error.code, message: error.message };
    process.exitCode = 1;
  } finally {
    for (const groupId of groups) {
      try {
        const dissolved = await peer1Client.call("group.dissolve", { group_id: groupId });
        if (dissolved?.status !== "dissolved") throw new Error(`群清理未确认：${dissolved?.status}`);
      } catch (error) {
        report.cleanupError = `测试群清理失败（${groupId}）：${error.message}`;
        report.passed = false;
        process.exitCode = 1;
      }
    }
    try { await deactivate(); }
    catch (error) { report.cleanupError = `隔离插件停止失败：${error.message}`; report.passed = false; process.exitCode = 1; }
    for (const client of clients) try { await client.close(); }
    catch { report.cleanupError = "隔离客户端关闭失败"; report.passed = false; process.exitCode = 1; }
    try { await store?.close(); }
    catch { report.cleanupError = "隔离身份存储关闭失败"; report.passed = false; process.exitCode = 1; }
    if (report.passed) report.checks.push("所有专用测试群均已解散，已调用测试连接和身份存储关闭接口");
    // SDK 仍可能持有 SQLite 句柄；由调用方在本进程退出后清理隔离存储。
    report.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(root, "result.json"), JSON.stringify(report, null, 2));
    print(JSON.stringify(report));
  }
}

main().catch(error => { printError(error.message); process.exitCode = 1; });
