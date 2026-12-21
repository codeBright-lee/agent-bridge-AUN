import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { createTaskAbility, createTaskAliases } from "../src-ts/plugins/agent-task-ability";
import { PluginManager } from "../src-ts/plugin-manager";

test("管理员回复使用每次读取的 CDP 实际端口，离线不回退默认端口", async t => {
  const root = await mkdtemp(join(tmpdir(), "manager-cdp-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const runtime = globalThis as any;
  runtime.managerCdpHealth = { status: "ready", details: { transport: "cdp", port: 62660, privateValue: "不得透传" } };
  t.after(async () => {
    for (const id of ["aun", "manager", "workbuddy", "qwenwork", "zcode"]) await manager.stop(id).catch(() => {});
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
    delete runtime.managerCdpHealth; delete runtime.managerCdpIngress;
  });
  const fixtures = [
    ["aun", "channel", ["channel"], `module.exports={activate:async c=>{globalThis.managerCdpIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready',details:{bindings:{'manager.agentid.cn':'manager'}}})};`],
    ["manager", "agent", ["chat", "management"], `module.exports=new (require(${JSON.stringify(resolve("dist/src-ts/plugins/manager"))}).ManagerPlugin)();`],
    ...["workbuddy", "qwenwork"].map(id => [id, "agent", ["chat"], `module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>{if(globalThis.managerCdpHealth instanceof Error)throw globalThis.managerCdpHealth;return globalThis.managerCdpHealth},handle:async()=>{throw Error('查询不得执行任务')}};`] as const),
    ["zcode", "agent", ["chat"], `module.exports={activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready',details:{transport:'cdp',port:9231}})};`],
  ] as const;
  for (const [id, type, capabilities, code] of fixtures) {
    const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, capabilities, version: "1.0.0", entry: "index.js", apiVersion: "1" }));
    await writeFile(join(dir, "index.js"), code);
  }
  await manager.discover();
  await manager.saveConfig("manager", { aid: "manager.agentid.cn", allowedPeers: ["owner.agentid.cn"], allowedAgents: [] });
  // 使用已有文件满足可执行路径校验，不启动桌面进程。
  for (const id of ["workbuddy", "qwenwork"]) await manager.saveConfig(id, { executablePath: process.execPath, cdpPort: id === "workbuddy" ? 9229 : 9228 });
  for (const id of ["workbuddy", "qwenwork", "zcode", "manager", "aun"]) await manager.start(id);
  const send = async (text: string) => {
    const replies: string[] = [];
    await runtime.managerCdpIngress.publish({ channel: "aun", recipientId: "manager.agentid.cn", peerId: "owner.agentid.cn", agentPlugin: "manager", text, reply: async (text: string) => { replies.push(text); } });
    return replies.join("\n");
  };
  for (const command of ["/ablist --json", "/abhelp"]) {
    const response = await send(command);
    const agent = JSON.parse(response).agents.find((item: any) => item.id === "workbuddy");
    assert.deepEqual(agent.connection, { transport: "cdp", host: "127.0.0.1", port: 62660 });
    assert.equal(JSON.parse(response).agents.find((item: any) => item.id === "zcode").connection, undefined, "ZCode 委托健康端口未随恢复同步，不能声明为实际连接地址");
    assert.ok(!response.includes("不得透传"));
    assert.ok(!response.includes("9229"));
  }
  assert.match(await send("/ablist"), /workbuddy.*127\.0\.0\.1:62660/);
  runtime.managerCdpHealth.details.port = 55868;
  assert.equal(JSON.parse(await send("/ablist --json")).agents.find((item: any) => item.id === "workbuddy").connection.port, 55868);
  runtime.managerCdpHealth = { status: "ready", details: { cdpPort: 55123 } };
  assert.equal(JSON.parse(await send("/ablist --json")).agents.find((item: any) => item.id === "qwenwork").connection.port, 55123);
  for (const health of [
    { status: "degraded", details: { transport: "cdp", port: 62660 } },
    { status: "ready", details: { transport: "cdp" } },
    { status: "ready", details: { transport: "cdp", port: 0 } },
    { status: "ready", details: { cdpPort: 9228, relayTarget: "dsh" } },
    Error("健康读取失败"),
  ]) {
    runtime.managerCdpHealth = health;
    assert.ok(JSON.parse(await send("/ablist --json")).agents.every((item: any) => item.connection === undefined));
    assert.match(await send("/ablist"), /端口未知/);
  }
});

async function managerHostFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "manager-host-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const global = globalThis as any;
  global.managerHostIngress = {};
  global.managerHostCalls = 0;
  global.managerHostAbilityReads = {};
  global.managerHostAbility = createTaskAbility(async () => { throw Error("列目录不得执行任务"); });
  global.managerHostBindings = { "hermes.agentid.cn": "hermes", "doubao.agentid.cn": "doubao", "qwenwork.agentid.cn": "qwenwork" };
  global.managerHostOwners = { "owner.agentid.cn": "owner.agentid.cn", "manager.agentid.cn": "owner.agentid.cn", "internal.agentid.cn": "owner.agentid.cn", "visitor.agentid.cn": "visitor.agentid.cn", "second.agentid.cn": "second-owner.agentid.cn" };
  t.after(async () => {
    for (const id of ["aun", "feishu", "manager", "hermes", "doubao", "codex-cli"]) await manager.stop(id).catch(() => {});
    await manager.logs.flush();
    await rm(root, { recursive: true, force: true });
    for (const key of ["managerHostIngress", "managerHostCalls", "managerHostAbilityReads", "managerHostAbility", "managerHostBindings", "managerHostOwners", "managerHostHealthError", "managerHostHealthStatus"]) delete global[key];
  });
  const fixtures = [
    ...["aun", "feishu"].map(id => [id, "channel", ["channel"], `module.exports={manifest:require('./plugin.json'),resolveAunOwner:async aid=>globalThis.managerHostOwners[aid]||'',activate:async c=>{globalThis.managerHostIngress[${JSON.stringify(id)}]=c.ingress},deactivate:async()=>{},health:async()=>{if(globalThis.managerHostHealthError)throw Error('管理身份读取失败');return {status:globalThis.managerHostHealthStatus||'ready',details:{bindings:globalThis.managerHostBindings}}}};`] as const),
    ["manager", "agent", ["chat", "management"], `module.exports={manifest:require('./plugin.json'),activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async r=>{globalThis.managerHostCalls++;return {text:r.management?JSON.stringify(await r.management.listAgents()):'未签发管理能力'}}};`] as const,
    ...["hermes", "doubao", "qwenwork", "codex-cli"].map(id => [id, "agent", ["chat"], `module.exports={manifest:require('./plugin.json'),get abilities(){const id=${JSON.stringify(id)};globalThis.managerHostAbilityReads[id]=(globalThis.managerHostAbilityReads[id]||0)+1;return [globalThis.managerHostAbility]},activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'桌面响应'})};`] as const),
  ];
  for (const [id, type, capabilities, code] of fixtures) {
    const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities }));
    await writeFile(join(dir, "index.js"), code);
  }
  await manager.discover();
  const config = { aid: "manager.agentid.cn", allowedPeers: ["owner.agentid.cn"], allowedAgents: ["hermes", "qwenwork"] };
  await manager.saveConfig("manager", config);
  await manager.sessionManagement.saveConfig({ enabled: true, allowFrom: [], grants: [] });
  for (const id of ["hermes", "doubao", "codex-cli", "manager", "aun", "feishu"]) await manager.start(id);
  const send = async (extra: Record<string, unknown> = {}) => {
    const replies: string[] = [];
    const message = { channel: "aun", recipientId: config.aid, peerId: "owner.agentid.cn", agentPlugin: "manager", text: "/ablist --json", reply: async (text: string) => { replies.push(text); }, ...extra };
    await global.managerHostIngress[message.channel].publish(message);
    return replies;
  };
  return { root, manager, global, config, send };
}

// 只验证普通授权行为，不构造攻击性输入。
test("管理员宿主按同 Owner 默认准入并拒绝未授权消息，不留失败会话", async t => {
  const { root, manager, global, config, send } = await managerHostFixture(t);
  for (const extra of [
    { peerId: "visitor.agentid.cn" },
    { recipientId: "desktop.agentid.cn" },
    { recipientId: undefined },
    { channel: "feishu" },
  ]) {
    const replies = await send(extra);
    assert.equal(global.managerHostCalls, 0, "未授权消息不得调用管理员处理器");
    assert.match(replies.join("\n"), /无权|授权|管理身份/);
    assert.deepEqual(await manager.sessions.list(), []);
    assert.deepEqual((await manager.sessionManagement.archive.snapshotSessions()).sessions, []);
  }
  assert.equal(JSON.parse((await send())[0])[0].id, "hermes");
  assert.equal(global.managerHostCalls, 1);
  assert.equal((await manager.sessions.list()).length, 1);
  assert.equal((await manager.sessionManagement.archive.snapshotSessions()).sessions.length, 1);

  // 直接更新配置，确保宿主读取当前授权而非启动时快照。
  await writeFile(join(root, "state", "manager", "config.json"), JSON.stringify({ ...config, allowedPeers: ["second.agentid.cn"], aid: "new-manager.agentid.cn" }));
  const sessions = await manager.sessions.list();
  for (const extra of [{ peerId: "owner.agentid.cn", recipientId: "new-manager.agentid.cn" }, { peerId: "second.agentid.cn" }]) {
    assert.match((await send(extra)).join("\n"), /无权|授权|管理身份/);
    assert.equal(global.managerHostCalls, 1);
    assert.deepEqual(await manager.sessions.list(), sessions);
  }
  await send({ peerId: "second.agentid.cn", recipientId: "new-manager.agentid.cn" });
  assert.equal(global.managerHostCalls, 2);
  await manager.saveConfig("manager", { ...config, allowedPeers: [] });
  await send();
  assert.equal(global.managerHostCalls, 3, "同 Owner 来源无需写入额外名单");
  delete global.managerHostOwners["manager.agentid.cn"];
  assert.match((await send()).join("\n"), /无权|授权/);
  assert.equal(global.managerHostCalls, 3, "管理身份归属未知时不沿用旧共识");
  global.managerHostOwners["manager.agentid.cn"] = "owner.agentid.cn";
  assert.match((await send({ peerId: "visitor.agentid.cn" })).join("\n"), /无权|授权/);
  assert.equal(global.managerHostCalls, 3, "空数组不向其他 Owner 开放");
  await manager.saveConfig("manager", { ...config, allowedPeers: ["second.agentid.cn"] });
  await send({ peerId: "second.agentid.cn" });
  assert.equal(global.managerHostCalls, 4, "allowedPeers 仍允许额外来源");
  await manager.saveConfig("manager", { ...config, allowedPeers: ["*"] });
  assert.match((await send({ peerId: "second.agentid.cn" })).join("\n"), /无权|授权|配置无效/);
  assert.equal(global.managerHostCalls, 4, "通配符配置拒绝放行");
});

test("同 Owner 的其他 Agent 无需额外名单，归属变更后立即拒绝", async t => {
  const { manager, global, config, send } = await managerHostFixture(t);
  await manager.saveConfig("manager", { ...config, allowedPeers: [] });
  await send({ peerId: "internal.agentid.cn" });
  assert.equal(global.managerHostCalls, 1);
  global.managerHostOwners["internal.agentid.cn"] = "other-owner.agentid.cn";
  assert.match((await send({ peerId: "internal.agentid.cn" })).join("\n"), /无权|授权/);
  assert.equal(global.managerHostCalls, 1);
});

test("管理员允许白名单 Bridge 的直属 Agent，并逐次校验 Owner 与名单", async t => {
  const { manager, global, config, send } = await managerHostFixture(t);
  const peerId = "workbuddy.agentid.cn";
  const bridge = "bridge-friend.agentid.cn";
  await manager.saveConfig("manager", { ...config, allowedPeers: [bridge, "external.agentid.cn"] });
  global.managerHostOwners[peerId] = bridge;
  assert.equal(JSON.parse((await send({ peerId }))[0])[0].id, "hermes");
  assert.equal(global.managerHostCalls, 1);

  global.managerHostOwners["bridge-other.agentid.cn"] = bridge;
  for (const owner of ["bridge-other.agentid.cn", "external.agentid.cn", ""]) {
    global.managerHostOwners[peerId] = owner;
    assert.match((await send({ peerId }))[0], /无权/);
  }
  global.managerHostOwners[peerId] = bridge;
  await manager.saveConfig("manager", { ...config, allowedPeers: [] });
  assert.match((await send({ peerId }))[0], /无权/);
  assert.equal(global.managerHostCalls, 1);
});

test("管理员缺省 AID 时只读校验 AUN 唯一管理绑定，显式 AID 不扩大范围", async t => {
  const { root, manager, global, config, send } = await managerHostFixture(t);
  const { aid, ...withoutAid } = config;
  await writeFile(join(root, "state", "manager", "config.json"), JSON.stringify(withoutAid));
  global.managerHostBindings[aid] = "manager";
  assert.equal(JSON.parse((await send())[0])[0].id, "hermes");
  assert.equal(global.managerHostCalls, 1);
  assert.deepEqual(await manager.config("manager"), withoutAid, "兼容查询不得自动写入配置");
  const sessions = await manager.sessions.list();
  for (const extra of [{ recipientId: "desktop.agentid.cn" }, { recipientId: undefined }]) {
    assert.match((await send(extra)).join("\n"), /管理身份/);
    assert.equal(global.managerHostCalls, 1);
    assert.deepEqual(await manager.sessions.list(), sessions);
  }
  global.managerHostBindings["other-manager.agentid.cn"] = "manager";
  assert.match((await send()).join("\n"), /管理身份/);
  assert.equal(global.managerHostCalls, 1, "多个管理绑定不能自动选择");
  assert.equal((await manager.sessions.list()).length, sessions.length);
  assert.equal((await manager.sessionManagement.archive.snapshotSessions()).sessions.length, 1);
  delete global.managerHostBindings[aid];
  delete global.managerHostBindings["other-manager.agentid.cn"];
  assert.match((await send()).join("\n"), /管理身份/);
  assert.equal(global.managerHostCalls, 1, "没有管理绑定时必须拒绝");
  assert.equal((await manager.sessions.list()).length, sessions.length);
  assert.equal((await manager.sessionManagement.archive.snapshotSessions()).sessions.length, 1);
  global.managerHostBindings["new-manager.agentid.cn"] = "manager";
  await send({ recipientId: "new-manager.agentid.cn" });
  assert.equal(global.managerHostCalls, 2, "每次检查当前 AUN 管理绑定");
  const acceptedSessions = await manager.sessions.list();
  const acceptedArchiveCount = (await manager.sessionManagement.archive.snapshotSessions()).sessions.length;
  global.managerHostHealthError = true;
  assert.match((await send({ recipientId: "new-manager.agentid.cn" })).join("\n"), /管理身份/);
  assert.equal(global.managerHostCalls, 2);
  assert.deepEqual(await manager.sessions.list(), acceptedSessions);
  assert.equal((await manager.sessionManagement.archive.snapshotSessions()).sessions.length, acceptedArchiveCount);
  delete global.managerHostHealthError;
  global.managerHostHealthStatus = "degraded";
  assert.match((await send({ recipientId: "new-manager.agentid.cn" })).join("\n"), /管理身份/);
  assert.equal(global.managerHostCalls, 2);
  assert.deepEqual(await manager.sessions.list(), acceptedSessions);
  assert.equal((await manager.sessionManagement.archive.snapshotSessions()).sessions.length, acceptedArchiveCount);
  delete global.managerHostHealthStatus;
  await manager.saveConfig("manager", config);
  await send();
  assert.equal(global.managerHostCalls, 3);
  assert.match((await send({ recipientId: "new-manager.agentid.cn" })).join("\n"), /管理身份/);
  assert.equal(global.managerHostCalls, 3, "已有显式 AID 时不接受额外的管理绑定");
});

test("管理员目录遍历前裁剪桌面白名单，保留授权未就绪桌面的诊断", async t => {
  const { manager, global, send } = await managerHostFixture(t);
  const configReads: string[] = [];
  const originalConfig = manager.config.bind(manager);
  manager.config = async id => { configReads.push(id); return originalConfig(id); };
  const agents = JSON.parse((await send())[0]);
  assert.deepEqual(agents.map((item: any) => item.id), ["hermes", "qwenwork"]);
  assert.deepEqual(agents[0].abilities.map((item: any) => item.path), ["agent/task/run"]);
  assert.equal(agents[1].abilityStatus, "unavailable");
  assert.equal(agents[1].callable, false);
  assert.deepEqual(global.managerHostAbilityReads, { hermes: 1 });
  assert.ok(!configReads.includes("doubao"), "名单外桌面不得进入配置及能力遍历");
  assert.ok(!configReads.includes("codex-cli"));
  for (const allowedAgents of [[], ["*"]]) {
    await manager.saveConfig("manager", { allowedAgents });
    const openAgents = JSON.parse((await send())[0]);
    assert.deepEqual(openAgents.map((item: any) => item.id), ["doubao", "hermes", "qwenwork"]);
  }
});

// 只验证普通授权行为，不构造攻击性输入。
test("真实管理员入口绕过通用总结和会话命令，透传附件且请求结束后撤销能力", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-ingress-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const global = globalThis as any;
  try {
    const task = createTaskAbility(async () => { throw Error("列目录不得执行能力处理器"); });
    global.managerAbilities = [task, ...createTaskAliases(task, ["image"])];
    const fixtures = [
      ["aun", "channel", ["channel"], `module.exports={manifest:require('./plugin.json'),activate:async c=>{globalThis.managerIngress=c.ingress},deactivate:async()=>{},health:async()=>({status:'ready',details:{bindings:{'desktop.agentid.cn':'hermes','manager.agentid.cn':'manager'}}})};`],
      ["hermes", "agent", ["chat"], `module.exports={manifest:require('./plugin.json'),attachmentInput:true,get abilities(){return globalThis.managerAbilities},activate:async()=>{},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async r=>{globalThis.managerDesktopRequest=r;if(r.task==='增量'){await r.onMessage?.('重复',{delta:true});await r.onMessage?.('重复',{delta:true});return {text:'重复重复尾部',sessionId:'桌面会话'}}await r.onMessage?.('中间');return {text:r.task,sessionId:'桌面会话',attachments:r.attachments}}};`],
      ["manager", "agent", ["chat", "management"], `const {ManagerPlugin}=require(${JSON.stringify(resolve("dist/src-ts/plugins/manager"))});module.exports=new ManagerPlugin();`],
    ] as const;
    for (const [id, type, capabilities, code] of fixtures) {
      const dir = join(root, "plugins", id); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0-test.20261114.1", entry: "index.js", apiVersion: "1", capabilities }));
      await writeFile(join(dir, "index.js"), code);
    }
    await manager.discover();
    await manager.saveConfig("manager", { aid: "manager.agentid.cn", allowedPeers: ["owner.agentid.cn"], allowedAgents: [] });
    for (const id of ["hermes", "manager", "aun"]) await manager.start(id);
    let summaryCalls = 0;
    const original = manager.sessionManagement.command.bind(manager.sessionManagement);
    manager.sessionManagement.command = async (text, context) => { if (!text.startsWith("/sessions list")) { summaryCalls++; throw Error("不得走通用总结"); } return original(text, context); };
    const send = async (text: string, extra = {}) => {
      const replies: string[] = []; const attachments: unknown[] = [];
      await global.managerIngress.publish({ channel: "aun", recipientId: "manager.agentid.cn", peerId: "owner.agentid.cn", agentPlugin: "manager", text, reply: async (text: string) => { replies.push(text); }, replyAttachments: async (items: unknown, text: string) => { attachments.push(items); replies.push(text); }, ...extra });
      return { replies, attachments };
    };
    const help = JSON.parse((await send("/abhelp")).replies[0]);
    for (const text of ["给我生成一张图片", "找你下面的agent去生成啊", "今日工作总结", "/sessions summary --from abc", "/session switch 1", "/new", "/help", "/abcall workbuddy"]) {
      const { error, ...fallback } = JSON.parse((await send(text)).replies[0]);
      assert.match(error, /不支持/);
      assert.deepEqual(fallback, help);
      assert.ok(fallback.examples.some((entry: any) => entry.command.startsWith("/abcall workbuddy ")));
      assert.equal(global.managerDesktopRequest, undefined);
    }
    assert.equal(summaryCalls, 0);
    const list = async () => JSON.parse((await send("/ablist --json")).replies[0]).agents[0];
    const declared = await list();
    assert.equal(declared.abilityStatus, "known");
    assert.deepEqual(declared.abilities, global.managerAbilities.map(({ definition: { path, name, summary } }: any) => ({ path, name, summary })));
    assert.equal(global.managerDesktopRequest, undefined);
    global.managerAbilities = [];
    assert.deepEqual((await list()).abilities, []);
    assert.equal((await list()).abilityStatus, "known");
    global.managerAbilities = [{}];
    assert.equal((await list()).abilityStatus, "error");
    assert.deepEqual((await list()).abilities, []);
    await manager.stop("hermes");
    assert.equal((await list()).abilityStatus, "unavailable");
    assert.equal((await list()).callable, false);
    await manager.start("hermes");
    global.managerAbilities = [task, ...createTaskAliases(task, ["image"])];
    assert.match((await send("/ablist")).replies[0], /hermes.*生成图片/);
    const picture = [{ kind: "image", filename: "参考.png", contentType: "image/png", data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5X8AAAAASUVORK5CYII=", "base64") }];
    const explicit = await send("/abcall hermes --ability agent/image/generate 请画灯塔", { attachments: picture });
    assert.equal(global.managerDesktopRequest.task, "请画灯塔");
    assert.deepEqual(explicit.attachments, [picture]);
    const previous = global.managerDesktopRequest;
    global.managerAbilities = [];
    assert.match(JSON.parse((await send("/abcall hermes --ability agent/image/generate 请画灯塔")).replies[0]).error, /未声明/);
    assert.equal(global.managerDesktopRequest, previous);
    global.managerAbilities = [task, ...createTaskAliases(task, ["image"])];
    assert.deepEqual((await send('/abcall hermes 增量')).replies, ['重复', '重复', '尾部']);
    const missingImage = await send('/abcall hermes --ability agent/image/generate 增量');
    assert.deepEqual(missingImage.replies.slice(0, 2), ['重复', '重复']);
    assert.match(missingImage.replies[2], /^尾部[\s\S]*未返回实际图片/);
    assert.deepEqual(missingImage.attachments, []);
    const attachments = [{ kind: "file", filename: "说明.txt", contentType: "text/plain", data: new Uint8Array([97]) }];
    const body = "原文\n  第二行  ";
    const response = await send(`/abcall hermes ${body}`, { attachments });
    assert.deepEqual(response.replies, ["中间", body]);
    assert.deepEqual(response.attachments, [attachments]);
    assert.equal(global.managerDesktopRequest.task, body);
    assert.deepEqual(global.managerDesktopRequest.attachments, attachments);
    assert.equal(global.managerDesktopRequest.management, undefined);
    assert.ok(global.managerDesktopRequest.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse((await send("/ablist --json")).replies[0]).agents.map((item: any) => item.id), ["hermes"]);
    await assert.rejects(manager.handle("manager", { task: "/ablist", management: {} as never }), /无效或已撤销/);
  } finally {
    for (const id of ["aun", "manager", "hermes"]) await manager.stop(id).catch(() => {});
    await manager.logs.flush(); await rm(root, { recursive: true, force: true });
    delete global.managerIngress; delete global.managerDesktopRequest; delete global.managerAbilities;
  }
});
