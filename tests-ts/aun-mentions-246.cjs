// .246 提及专项：真实 SDK 0.5.47、三个随机 AID、两个独立绑定的真实 AUN 插件。
// 用法：node tests-ts/aun-mentions-246.cjs <source> <sdkRoot> <root> <sourceCommit>
// 三个路径须为绝对路径，root 须不存在；source 须已有 dist，sourceCommit 为 40 位源码提交。
// 新群在邀请成员前设置并回读 mention-only；固定回复 ChannelIngress 仅隔离桌面模型。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const print = console.log.bind(console);
const printError = console.error.bind(console);

async function main() {
  assert.equal(process.platform, "win32", "须在 .246 Windows 测试主机执行");
  assert.equal(process.argv.length, 6, "需要 source/sdkRoot/root/sourceCommit 四个参数");
  const [source, sdkRoot, root, sourceCommit] = process.argv.slice(2);
  for (const value of [source, sdkRoot, root]) assert.ok(path.isAbsolute(value), "路径参数必须是绝对路径");
  assert.match(sourceCommit, /^[0-9a-f]{40}$/, "源码提交必须是 40 位 SHA");
  await fs.mkdir(root);
  process.chdir(root);
  process.env.AUN_LOG_INI_DISABLE = "1";
  console.log = console.warn = console.error = console.debug = console.info = () => {};
  process.env.NODE_PATH = [path.resolve(sdkRoot, "../.."), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  require("node:module").Module._initPaths();

  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const sender = `mentions-sender-${suffix}.agentid.cn`;
  const one = `mentions-one-${suffix}.agentid.cn`, two = `mentions-two-${suffix}.agentid.cn`;
  const receivers = [one, two], bindings = { [one]: "workbuddy", [two]: "qwenwork" };
  assert.equal(new Set([sender, one, two]).size, 3, "三个隔离 AID 必须互不相同");
  const report = {
    sourceCommit, sender, one, two, bindings, sdkVersion: null, passed: false,
    responder: "固定回复 ChannelIngress；非桌面模型验证", desktopModelVerified: false, desktopModelCalls: 0,
    assertionScope: "真实 SDK 送达、插件自动接受邀请、目标过滤及回复关联；mention-only 出现路由差异即失败",
    mentionContract: "mentions 位于加密 payload；SDK 群投递为 fanout，targetOnly 指应用层 ingress 和回复过滤",
    timeoutMs: 240_000, observationWindowMs: 3000, expectedCaseCount: 14, startedAt: new Date().toISOString(),
    steps: [], logs: [], issues: [], failures: [], cleanup: [],
  };
  const resultFile = path.join(root, "result.json"), deadline = Date.now() + report.timeoutMs;
  // 预留 30 秒关闭资源；硬超时也保存已有白名单证据，不把挂起误报为通过。
  const signal = AbortSignal.timeout(210_000);
  const hardTimer = setTimeout(() => {
    report.passed = false;
    report.failures.push({ stage: "总超时", message: "240 秒总时限已到，资源清理可能尚未完成" });
    report.finishedAt = new Date().toISOString();
    try { writeFileSync(resultFile, JSON.stringify(report, null, 2)); }
    finally { print(JSON.stringify({ passed: false, result: resultFile, timedOut: true })); process.exit(1); }
  }, report.timeoutMs);
  const plugins = [], clients = new Set(), stores = new Set(), groups = new Set();
  const cases = [], ingress = [], replies = [], invites = [];
  let sdk, senderClient, groupId;
  const entry = file => path.join(source, "dist/src-ts/plugins/aun", file);
  const save = () => fs.writeFile(resultFile, JSON.stringify(report, null, 2));
  const errorEvidence = error => ({
    name: /^[A-Za-z]+Error$/.test(error?.name) ? error.name : "Error",
    code: typeof error?.code === "number" || /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code ?? "") ? error.code : undefined,
    // SDK 错误可能带身份材料；只保留脚本断言的首行，绝不展开 cause、RPC 原包或堆栈。
    message: error instanceof assert.AssertionError ? error.message.split("\n")[0] : "SDK 或资源操作失败（原文未记录）",
  });
  const bounded = async (operation, budget = signal) => {
    budget.throwIfAborted();
    let abort;
    try {
      return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
        abort = () => reject(budget.reason);
        budget.addEventListener("abort", abort, { once: true });
      })]);
    } finally { budget.removeEventListener("abort", abort); }
  };
  const wait = async (check, label, timeoutMs = 15_000) => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      signal.throwIfAborted();
      const value = await bounded(check);
      if (value) return value;
      assert.ok(Date.now() < until, `等待超时：${label}`);
      await delay(150, undefined, { signal });
    }
  };
  const step = (rpc, fields = {}) => {
    const item = { rpc, time: new Date().toISOString(), messageId: null, groupId: null, mentions: null,
      sdkInbound: [], ingress: [], replies: [], ...fields };
    report.steps.push(item);
    return item;
  };
  const rpc = async (client, method, params, item = step(method, { groupId: params.group_id ?? null }), budget = signal) => {
    try {
      const value = await bounded(() => client.call(method, params), budget);
      item.messageId = value?.message_id ?? value?.message?.message_id ?? item.messageId;
      item.status = typeof value?.status === "string" ? value.status : "returned";
      item.finishedAt = new Date().toISOString();
      return value;
    } catch (error) { item.error = errorEvidence(error); throw error; }
  };
  const mentionsOf = value => Array.isArray(value) ? value.map(item => ({
    ...(typeof item?.aid === "string" ? { aid: item.aid } : {}),
    ...(typeof item?.scope === "string" ? { scope: item.scope } : {}),
  })) : null;
  const eventEvidence = (event, receiverAid, isGroup) => ({
    time: new Date().toISOString(), receiverAid, messageId: event?.message_id ?? null,
    from: isGroup ? event?.envelope?.from : event?.from, to: isGroup ? undefined : event?.to,
    groupId: isGroup ? sdk.normalizeGroupAid(event?.envelope?.group_id) : null,
    encrypted: isGroup ? event?.envelope?.encrypted : event?.encrypted,
    threadId: event?.payload?.thread_id ?? null, mentions: mentionsOf(event?.payload?.mentions),
    mentionMode: event?.payload?.mention_mode ?? event?.mention_mode ?? null,
    role: event?.payload?.role ?? null, refMessageId: event?.payload?.ref_message_id ?? null,
    wireRefMessageId: event?.payload?.ref_message_id ?? null,
  });
  const replyText = (aid, messageId) => `提及专项固定回复-${suffix}-${aid}-${messageId}`;
  const receive = (event, receiverAid, isGroup) => {
    const from = isGroup ? event?.envelope?.from : event?.from;
    if (![sender, ...receivers].includes(from)) return;
    if (isGroup && (!groupId || sdk.normalizeGroupAid(event?.envelope?.group_id) !== groupId)) return;
    if (from === sender && receivers.includes(receiverAid)) {
      const test = cases.find(test => test.text === event?.payload?.text && test.isGroup === isGroup);
      if (test) test.item.sdkInbound.push(eventEvidence(event, receiverAid, isGroup));
    } else if (receiverAid === sender && receivers.includes(from) && event?.payload?.type === "text") {
      const evidence = eventEvidence(event, receiverAid, isGroup);
      const matchedCase = cases.find(test => !test.isGroup && event?.payload?.text === replyText(from, test.item.messageId));
      evidence.correlation = isGroup ? "wire-ref-message-id" : "fixed-response-text";
      evidence.correlationMessageId = matchedCase?.item.messageId ?? null;
      evidence.fixedReplyMatches = isGroup
        ? event?.payload?.text === replyText(from, evidence.wireRefMessageId)
        : Boolean(matchedCase);
      replies.push(evidence);
    }
  };
  const logNames = new Set(["AUN 群邀请已自动接受", "AUN 收到任务", "AUN 开始调用 Agent", "AUN 任务处理完成",
    "AUN 文本已发送", "AUN 群处理失败", "AUN 群邀请处理失败", "AUN 群消息处理失败", "AUN 消息处理失败",
    "AUN 群入站回调", "AUN 群消息已忽略", "AUN 群消息开始路由", "AUN 群回复开始发送", "AUN 群回复发送已确认",
    "AUN 群回复发送失败", "AUN 回复或通知已跳过任务路由"]);
  const logger = aid => Object.fromEntries(["info", "warn", "error"].map(level => [level, (message, fields = {}) => {
    if (!logNames.has(message)) return;
    const record = { time: new Date().toISOString(), aid, level, event: message };
    for (const key of ["groupAid", "inviteId", "messageId", "threadId", "traceId", "agentPlugin", "stage",
      "senderAid", "rpc", "status", "replyMessageId", "mentionMode", "reason"])
      if (typeof fields[key] === "string") record[key] = fields[key];
    report.logs.push(record);
  }]));
  const refresh = test => {
    test.item.ingress = ingress.filter(item => item.messageId === test.item.messageId);
    test.item.replies = replies.filter(item => test.isGroup
      ? item.wireRefMessageId === test.item.messageId
      : item.correlation === "fixed-response-text" && item.correlationMessageId === test.item.messageId);
    const actual = [...new Set(test.item.ingress.map(event => event.recipientId))].sort(), expected = [...test.expected].sort();
    test.item.routing = { status: test.mode === "mention-only" ? "observed" : "asserted",
      expected: test.expectation, expectedRecipients: expected, actualRecipients: actual,
      replyAids: [...new Set(test.item.replies.map(reply => reply.from))].sort(),
      matchesExpected: JSON.stringify(actual) === JSON.stringify(expected),
      observationWindowMs: report.observationWindowMs };
  };
  const validate = test => {
    refresh(test);
    const item = test.item, expectedRecipients = test.isGroup ? receivers : [one];
    for (const event of item.sdkInbound) {
      assert.ok(expectedRecipients.includes(event.receiverAid), "SDK 消息送达了非目标接收者");
      assert.equal(event.groupId, test.isGroup ? groupId : null, "SDK 入站原群关联不符");
    }
    for (const aid of expectedRecipients) {
      const events = item.sdkInbound.filter(event => event.receiverAid === aid);
      assert.ok(events.length, "目标 SDK 未收到测试消息");
      for (const event of events) {
        assert.equal(event.messageId, item.messageId, "SDK 入站消息号不符");
        assert.equal(event.encrypted, true, "SDK 入站必须经过真实加密");
        assert.equal(event.from, sender, "SDK 入站发送者不符");
        assert.equal(event.threadId, test.threadId ?? null, "SDK 入站话题不符");
        assert.deepEqual(event.mentions, item.mentions, "SDK 入站结构化 mentions 未保留");
        if (!test.isGroup) assert.equal(event.to, one, "私聊接收 AID 不符");
      }
    }
    for (const aid of test.required) {
      assert.ok(item.ingress.some(event => event.recipientId === aid), "必需接收者未进入 ChannelIngress");
      assert.ok(item.replies.some(event => event.from === aid && event.fixedReplyMatches), "必需接收者未回传固定回复");
    }
    const dispatched = new Set();
    for (const event of item.ingress) {
      assert.equal(dispatched.has(event.recipientId), false, "同一消息重复进入接收插件");
      dispatched.add(event.recipientId);
      assert.ok(expectedRecipients.includes(event.recipientId), "消息进入了非目标接收插件");
      assert.equal(event.channel, "aun", "入口通道不符");
      assert.equal(event.agentPlugin, bindings[event.recipientId], "入口未保留独立插件绑定");
      assert.equal(event.peerId, test.isGroup ? groupId : sender, "入口对端关联不符");
      assert.equal(event.chatId, test.isGroup ? `group:${groupId}` : null, "入口群关联不符");
      if (test.isGroup) assert.equal(event.threadId, test.threadId ?? null, "群入口话题不符");
      assert.equal(event.textMatches, true, "入口未保留本轮测试正文");
      assert.equal(event.replyCompleted, true, "固定回复入口尚未完成");
      assert.ok(item.replies.some(reply => reply.from === event.recipientId && reply.fixedReplyMatches), "已派发任务缺少回传回复");
    }
    for (const reply of item.replies) {
      assert.ok(dispatched.has(reply.from), "回复缺少对应 ingress");
      assert.equal(reply.encrypted, true, "回复必须经过真实加密");
      assert.equal(reply.role, "reply", "回复缺少 role=reply");
      if (test.isGroup) assert.equal(reply.wireRefMessageId, item.messageId, "群回复未关联原消息");
      else {
        assert.equal(reply.correlation, "fixed-response-text", "私聊回复关联方式不符");
        assert.equal(reply.correlationMessageId, item.messageId, "私聊固定回复正文未关联原消息");
      }
      assert.equal(reply.groupId, test.isGroup ? groupId : null, "回复原群关联不符");
      assert.equal(reply.threadId, test.threadId ?? null, "回复原话题关联不符");
      assert.equal(reply.fixedReplyMatches, true, "回复不是本轮固定回复");
      if (!test.isGroup) assert.equal(reply.to, sender, "私聊回复收件人不符");
    }
    // 不因 mention-only 单人提及被两端响应而停止后续用例；差异明确进入问题报告。
    if (item.routing.status === "asserted") assert.equal(item.routing.matchesExpected, true, "基础路由与期望不符");
    item.deliveryAndReplyPassed = true;
  };

  try {
    const metadata = JSON.parse(await fs.readFile(path.join(sdkRoot, "package.json"), "utf8"));
    assert.equal(metadata.name, "@agentunion/fastaun", "需要真实 FastAUN SDK 包");
    assert.equal(metadata.version, "0.5.47", "本专项必须使用 SDK 0.5.47");
    report.sdkVersion = metadata.version;
    const { loadAunSdkPackage } = require(entry("sdk-loader.js"));
    const { AunPlugin } = require(entry("index.js"));
    sdk = await bounded(() => loadAunSdkPackage(sdkRoot));
    const homes = new Map([sender, one, two].map(aid => [aid, path.join(root, aid, "identities")]));
    for (const aid of [sender, one, two]) {
      const item = step("AIDStore.register", { aid });
      const store = new sdk.AIDStore({ aunPath: homes.get(aid), encryptionSeed: "evol", rootCaPath: entry("certs/root.crt"),
        verifySsl: true, debug: false, slotId: `${suffix}-register-${aid === sender ? "sender" : aid === one ? "one" : "two"}` });
      stores.add(store);
      const registered = await bounded(() => store.register(aid, { type: "agent", owner: aid }));
      assert.equal(registered.ok, true, "随机隔离身份注册失败，禁止改用在线 AID");
      item.status = "registered";
      if (aid === sender) {
        const loaded = store.load(aid);
        assert.equal(loaded.ok, true, "隔离发送者身份加载失败");
        senderClient = new sdk.AUNClient(loaded.data.aid);
        clients.add(senderClient);
        senderClient.on("message.received", event => receive(event, sender, false));
        senderClient.on("group.message_created", event => receive(event, sender, true));
        await bounded(() => senderClient.connect({ auto_reconnect: false }));
        assert.equal(senderClient.state, "ready", "隔离发送者连接未就绪");
      } else {
        await bounded(() => store.close()); stores.delete(store);
      }
    }
    for (const aid of receivers) {
      class Store extends sdk.AIDStore {
        constructor(options) { super({ ...options, debug: false, slotId: `${suffix}-${bindings[aid]}` }); stores.add(this); }
        close() { super.close(); stores.delete(this); }
      }
      // 仅注入隔离 slot 和固定响应；邀请接受、加密收信及回复发送均由真实插件完成。
      const plugin = new AunPlugin({ sdk: { ...sdk, AIDStore: Store }, ingress: { publish: async message => {
        const test = cases.find(test => test.text && message.text.includes(test.text));
        const evidence = { time: new Date().toISOString(), recipientId: message.recipientId, agentPlugin: message.agentPlugin,
          channel: message.channel, chatId: message.chatId ?? null, peerId: message.peerId,
          threadId: message.threadId ?? null, messageId: message.messageId,
          textMatches: Boolean(test), replyCompleted: false };
        ingress.push(evidence);
        try {
          assert.ok(test, "固定回复入口收到非本轮测试任务");
          assert.equal(message.recipientId, aid, "插件接收身份与独立绑定不符");
          await message.reply(replyText(aid, message.messageId), signal);
          evidence.replyCompleted = true;
        } catch (error) { evidence.error = errorEvidence(error); throw error; }
      } } });
      plugins.push(plugin);
      await bounded(() => plugin.activate({
        dataDir: path.join(root, aid, "state"),
        config: { aun_path: homes.get(aid), created_aids: [aid], bindings: { [aid]: bindings[aid] }, allow_from: sender },
        logger: logger(aid), managementActor: () => "local", pluginStatus: () => "ready",
        callPlugin: async () => { report.desktopModelCalls++; assert.fail("固定回复专项不得调用桌面模型"); },
        http: { register() { return () => {}; }, unregister() {} },
      }));
      assert.deepEqual([...plugin.clients.keys()], [aid], "隔离插件不得连接其他 AID");
      const client = plugin.clients.get(aid)?.client;
      assert.equal(client?.state, "ready", "隔离接收插件连接未就绪");
      clients.add(client);
      client.on("message.received", event => receive(event, aid, false));
      client.on("group.message_created", event => receive(event, aid, true));
      client.on("group.invite_received", event => {
        const invitedGroup = sdk.normalizeGroupAid(event?.group_aid ?? event?.group_id);
        if (invitedGroup === groupId && event?.invitee_aid === aid)
          invites.push({ time: new Date().toISOString(), receiverAid: aid, groupId: invitedGroup });
      });
    }

    const createdStep = step("group.create");
    const created = await rpc(senderClient, "group.create", { name: `提及专项隔离群-${suffix}`, visibility: "private", join_mode: "invite_only" }, createdStep);
    groupId = sdk.normalizeGroupAid(created?.group?.group_aid ?? created?.group?.group_id ?? created?.group_aid ?? created?.group_id);
    assert.ok(groupId, "专用测试群创建未返回群 AID");
    groups.add(groupId); createdStep.groupId = groupId; report.groupId = groupId;
    // group.create 不接收群设置，创建流程必须在邀请成员前单独写入并核对。
    const initialSettings = step("group.set_settings", { groupId, stage: "创建后邀请前", settings: { mention_mode: "mention-only" } });
    await rpc(senderClient, "group.set_settings", { group_id: groupId, settings: initialSettings.settings }, initialSettings);
    const initialRead = step("group.get_settings", { groupId, stage: "创建后邀请前" });
    const initialValue = await rpc(senderClient, "group.get_settings", { group_id: groupId }, initialRead);
    initialRead.mentionMode = Array.isArray(initialValue?.settings)
      ? initialValue.settings.find(row => row?.key === "mention_mode")?.value : initialValue?.settings?.mention_mode;
    assert.equal(initialRead.mentionMode, "mention-only", "新群在邀请前未确认提及模式");
    const members = async client => {
      const item = step("group.get_members", { groupId });
      const value = await rpc(client, "group.get_members", { group_id: groupId, page: 1, size: 200 }, item);
      assert.ok(Array.isArray(value?.members), "群成员响应缺少 members");
      item.memberAids = value.members.map(member => member.aid);
      return item.memberAids;
    };
    const before = await members(senderClient);
    assert.ok(before.includes(sender) && receivers.every(aid => !before.includes(aid)), "邀请前专用群成员不符");
    for (const [index, aid] of receivers.entries()) {
      const item = step("group.invite_member", { groupId, aid, acceptance: "真实接收插件自动接受，脚本不调用 acceptInvite" });
      await rpc(senderClient, "group.invite_member", { group_id: groupId, aid, member_type: "ai" }, item);
      await wait(() => invites.find(event => event.receiverAid === aid), "插件收到真实群邀请");
      await wait(async () => (await members(senderClient)).includes(aid), "插件自动接受邀请并入群");
      assert.ok((await members(plugins[index].clients.get(aid).client)).includes(aid), "接收插件成员回读未确认入群");
      await wait(() => report.logs.some(log => log.aid === aid && log.event === "AUN 群邀请已自动接受" && log.groupAid === groupId), "真实插件自动接受邀请日志");
      item.sdkInbound = invites.filter(event => event.receiverAid === aid);
      item.status = "auto-accepted";
    }

    const runCase = async (mode, kind, withThread, isGroup = true) => {
      const mentions = kind === "one" ? [{ aid: one }] : kind === "all" ? [{ scope: "all" }] : undefined;
      const name = `${isGroup ? mode : "private"}-${kind}-${withThread ? "thread" : "no-thread"}`;
      const threadId = withThread ? `mentions-${suffix}-${name}` : undefined;
      const text = `提及专项消息-${suffix}-${name}`;
      const required = !isGroup || mode === "mention-only" && kind === "one" ? [one]
        : mode === "mention-only" && kind === "none" ? [] : receivers;
      const item = step(isGroup ? "group.send" : "message.send", { name, groupId: isGroup ? groupId : null,
        mentions: mentions ?? null, threadId: threadId ?? null, mentionMode: isGroup ? mode : null });
      const test = { item, text, threadId, isGroup, mode: isGroup ? mode : "private", required,
        expected: required, expectation: !isGroup || mode === "mention-only" && kind === "one" ? "targetOnly"
          : mode === "mention-only" && kind === "none" ? "noMentionNoIngress" : "broadcast" };
      cases.push(test);
      const payload = { type: "text", text, ...(mentions ? { mentions } : {}), ...(threadId ? { thread_id: threadId } : {}) };
      try {
        await rpc(senderClient, item.rpc, isGroup ? { group_id: groupId, payload }
          : { to: one, encrypt: true, payload, protected_headers: { sdk_version: "0.5.47" } }, item);
        assert.ok(item.messageId, "消息发送未返回 message_id");
        await wait(() => {
          refresh(test);
          return (isGroup ? receivers : [one]).every(aid => item.sdkInbound.some(event => event.receiverAid === aid))
            && required.every(aid => item.ingress.some(event => event.recipientId === aid && event.replyCompleted)
              && item.replies.some(event => event.from === aid));
        }, `消息送达和必需回复：${name}`);
        await delay(report.observationWindowMs, undefined, { signal });
        await wait(() => {
          refresh(test);
          return item.ingress.every(event => event.replyCompleted && item.replies.some(reply => reply.from === event.recipientId));
        }, `已观察入口回复完成：${name}`);
        validate(test);
      } catch (error) {
        refresh(test); item.deliveryAndReplyPassed = false; item.error = errorEvidence(error);
        report.failures.push({ stage: name, ...errorEvidence(error) });
        signal.throwIfAborted();
      }
      await save();
    };
    for (const mode of ["mention-only", "disabled"]) {
      // Kite acc35c1a 文档及 SDK：业务参数用 settings 对象，不传原始数据库行或扁平 mention_mode。
      if (mode === "disabled") {
        const item = step("group.set_settings", { groupId, settings: { mention_mode: mode } });
        await rpc(senderClient, "group.set_settings", { group_id: groupId, settings: { mention_mode: mode } }, item);
      }
      const readStep = step("group.get_settings", { groupId });
      const settings = await rpc(senderClient, "group.get_settings", { group_id: groupId }, readStep);
      readStep.mentionMode = Array.isArray(settings?.settings)
        ? settings.settings.find(row => row?.key === "mention_mode")?.value : settings?.settings?.mention_mode;
      assert.equal(readStep.mentionMode, mode, "群设置回读未确认 mention_mode");
      for (const kind of ["one", "all", "none"]) for (const withThread of [false, true]) await runCase(mode, kind, withThread);
    }
    for (const withThread of [false, true]) await runCase("private", "one", withThread, false);
    for (const plugin of plugins) await bounded(() => plugin.waitForPendingMessages("aun", signal));
  } catch (error) {
    report.failures.push({ stage: "初始化或群设置", ...errorEvidence(error) });
  } finally {
    const cleanupSignal = AbortSignal.timeout(Math.max(1, deadline - Date.now() - 100));
    const cleanup = async (resource, operation) => {
      const item = { resource, time: new Date().toISOString(), closed: false };
      report.cleanup.push(item);
      try { await bounded(operation, AbortSignal.any([cleanupSignal, AbortSignal.timeout(5000)])); item.closed = true; }
      catch (error) { item.error = errorEvidence(error); report.failures.push({ stage: "清理", resource, ...item.error }); }
    };
    // 只解散本进程成功创建并登记的专用群，不清空线上身份、好友、配置或历史。
    for (const id of groups) await cleanup(`专用群 ${id}`, async () => {
      const result = await rpc(senderClient, "group.dissolve", { group_id: id }, step("group.dissolve", { groupId: id }), cleanupSignal);
      assert.equal(result?.status, "dissolved", "专用群解散未确认");
    });
    for (const [index, plugin] of plugins.entries()) await cleanup(`接收插件 ${receivers[index]}`, async () => {
      const ownedClients = [...plugin.clients.values()].map(connection => connection.client);
      await plugin.deactivate("stop");
      for (const client of ownedClients) clients.delete(client);
    });
    for (const client of clients) await cleanup("隔离客户端", () => client.close());
    for (const store of [...stores]) await cleanup("隔离身份存储", () => store.close());
    for (const test of cases) {
      try { validate(test); }
      catch (error) {
        test.item.deliveryAndReplyPassed = false;
        report.failures.push({ stage: `最终回读 ${test.item.name}`, ...errorEvidence(error) });
      }
      if (test.item.routing?.status === "observed" && !test.item.routing.matchesExpected)
        report.issues.push({ case: test.item.name, messageId: test.item.messageId, groupId: test.item.groupId,
          expected: test.expectation, expectedRecipients: test.expected, observed: test.item.routing,
          message: "mention-only 应用层过滤与期望不符；已继续执行后续用例，SDK 群广播不作为过滤失败依据" });
    }
    report.unassociatedReplies = replies.filter(reply => !cases.some(test => test.item.messageId === (reply.correlation === "fixed-response-text"
      ? reply.correlationMessageId : reply.wireRefMessageId)));
    report.unassociatedIngress = ingress.filter(event => !cases.some(test => test.item.messageId === event.messageId));
    if (report.unassociatedReplies.length || report.unassociatedIngress.length)
      report.failures.push({ stage: "关联检查", message: "存在无法关联本轮原消息的入口或回复" });
    if (report.desktopModelCalls) report.failures.push({ stage: "模型隔离", message: "插件尝试调用桌面模型，已被固定回复专项拒绝" });
    report.routingStatus = report.issues.length ? "observed-issues"
      : cases.length === report.expectedCaseCount && cases.every(test => test.item.deliveryAndReplyPassed)
        ? "matched-in-observation-window" : "incomplete";
    report.caseCount = cases.length;
    report.passed = report.failures.length === 0 && report.issues.length === 0 && cases.length === report.expectedCaseCount;
    report.finishedAt = new Date().toISOString();
    // 保留 result 和隔离身份目录；只关闭存储，避免 SDK 残留 SQLite 句柄影响证据保存。
    try { await save(); }
    finally { clearTimeout(hardTimer); }
    print(JSON.stringify({ passed: report.passed, routingStatus: report.routingStatus, issues: report.issues.length,
      failures: report.failures.length, cases: report.caseCount, result: resultFile, desktopModelVerified: false }));
    if (!report.passed) process.exitCode = 1;
  }
}

main().catch(() => { printError("提及专项验收启动或结果写入失败，请核对 Windows 平台、四个参数及验收目录权限。"); process.exitCode = 1; });
