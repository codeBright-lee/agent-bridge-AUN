import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { AgentMdMenu, type AgentMdMenuPort } from "../src-ts/plugins/aun/agentmd-menu";
import { AunPlugin } from "../src-ts/plugins/aun";
import { loadAunSdkPackage } from "../src-ts/plugins/aun/sdk-loader";
import { createServer } from "node:http";
import { runPluginCommand } from "../src-ts/cli-commands";
import { parseAgentMdCommand } from "../src-ts/plugins/aun/agentmd-command";
import { parseNaturalProfileCommand } from "../src-ts/plugins/aun/agentmd-natural";
import { AunMenu } from "../src-ts/plugins/aun/menu";

test("主线权限菜单与名片编辑共用手机授权，未授权请求不能进入名片处理器", async () => {
  const f = await fixture();
  const sent: any[] = [];
  let calls = 0;
  const menu = new AunMenu(process.env.TMPDIR!, {
    target: () => "qwenwork", baseagent: () => "qwenwork", owner: async () => owner,
    directory: async () => ({}), allowFrom: () => undefined, log: () => {},
    send: async (_aid, params) => { sent.push(params); },
    agentmd: async (_aid, raw) => { calls++; return (await f.menu.handle(raw, aid, f.port, true))!; },
  });
  const request = async (payload: Record<string, unknown>) => {
    await menu.accept(aid, { from: owner, to: aid, encrypted: true, payload: { id: `shared-${sent.length}`, ...payload } });
    return sent.at(-1).payload;
  };
  assert.equal((await request({ type: "menu.query", name: "aid", args: { view: "agentmd" } })).error.code, "MENU_TOKEN_REQUIRED");
  assert.equal(calls, 0);
  const token = (await request({ type: "menu.token.request" })).data.menu_token;
  assert.equal((await request({ type: "menu.query", name: "baseagent", menu_token: token })).data.baseagent, "qwenwork");
  const card = await request({ type: "menu.query", name: "aid", menu_token: token, args: { view: "agentmd" } });
  assert.equal(card.data.content, original);
  const result = await request({ type: "menu.action", name: "aid", menu_token: token, action: "agentmd.publish", args: { content: original + "\n支持聊天与文档整理。\n", expectedEtag: card.data.etag, expectedRelationVersion: card.data.relationVersion } });
  assert.equal(result.data.published, true);
  assert.equal(f.writes, 1);
});

const aid = "profile.agentid.cn", owner = "owner.agentid.cn";
const original = `---\naid: ${aid}\nname: 桌面代码助手\ntype: agent\nversion: 1.0.0\nowner: ${owner}\ndescription: 代码阅读与修改\ntags: [代码]\nownership:\n  statement:\n    owner_aid: ${owner}\n    sub_aid: ${aid}\n---\n# 桌面代码助手\n`;

async function fixture() {
  const sdk = await loadAunSdkPackage(join(process.cwd(), "node_modules/@agentunion/fastaun"));
  let content = original, etag = '"v1"', current = true, writes = 0;
  const ownership = () => ({ status: "consensus", sub_aid: aid, owner_aid: owner, cached: false, lock: "locked", relation_version: 1, agent_md_etag: etag });
  const port: AgentMdMenuPort = {
    current: () => current,
    read: async () => ({ content, etag, ownership: ownership() }),
    parse: value => sdk.validateAgentMdDocument!(value, { expectedAid: aid, validateOwnership: false }),
    upload: async (value, guard) => { guard(); writes++; content = value; etag = '"v2"'; },
  };
  const menu = new AgentMdMenu();
  let token: unknown;
  let sequence = 0;
  const event = (payload: Record<string, unknown>) => ({ from: owner, to: aid, encrypted: true, sender_device_id: "android-test", payload: { id: `request-${++sequence}`, menu_token: token, ...payload } });
  const call = async (payload: Record<string, unknown>) => menu.handle(event(payload), aid, port) as Promise<any>;
  token = (await call({ type: "menu.token.request" })).data.menu_token;
  return { sdk, port, menu, call, event, ownership, get content() { return content; }, get etag() { return etag; }, get writes() { return writes; }, change: () => { etag = '"changed"'; }, stop: () => { current = false; } };
}

test("AUN 名片 Menu 完成 App 授权、目录发现、读取和发布读回闭环", async () => {
  const f = await fixture();
  const catalog = await f.call({ type: "menu.list", name: "menu", args: { view: "catalog", context: { kind: "agent" } } });
  assert.equal(catalog.data.kind, "menu.catalog");
  assert.equal(catalog.data.$schema_version, 1);
  assert.equal(catalog.data.context.self, aid);
  assert.deepEqual(catalog.data.entries[0].operations.query.allowed, true);
  assert.deepEqual(catalog.data.entries[0].operations.action.allowed, true);
  const baseline = await f.call({ type: "menu.query", name: "aid", args: { view: "agentmd", protocolVersion: 1 } });
  assert.equal(baseline.type, "menu.response");
  assert.equal(baseline.name, "aid");
  assert.equal(baseline.data.protocol, "evol.agentmd");
  assert.equal(baseline.data.content, original);
  assert.equal(baseline.data.limits.maxPayloadBytes, 4096);
  assert.ok(baseline.data.protectedFields.includes("ownership"));
  const candidate = original + "\n## 能力介绍\n支持代码阅读、修改与验证。\n";
  const published = await f.call({ type: "menu.action", name: "aid", action: "agentmd.publish", args: { protocolVersion: 1, content: candidate, expectedEtag: baseline.data.etag, expectedRelationVersion: baseline.data.relationVersion } });
  assert.equal(published.error, undefined);
  assert.equal(published.data.published, true);
  assert.equal(published.data.content, candidate);
  assert.equal(published.data.etag, '"v2"');
  assert.equal(published.data.versionChecked, true);
  assert.equal(published.data.atomicVersionCheck, false);
  assert.equal(f.writes, 1);
  // 同一发布请求再次到达时，旧版本不能覆盖新的远端名片。
  const replay = await f.call({ type: "menu.action", name: "aid", action: "agentmd.publish", args: { content: candidate, expectedEtag: baseline.data.etag, expectedRelationVersion: 1 } });
  assert.equal(replay.error.code, "REMOTE_VERSION_CONFLICT");
  assert.equal(f.writes, 1);
});

test("AUN 名片编辑器在远端版本改变时提示重读，停用后不发布", async () => {
  const f = await fixture();
  f.change();
  const result = await f.call({ type: "menu.action", name: "aid", action: "agentmd.publish", args: { content: original, expectedEtag: '"v1"', expectedRelationVersion: 1 } });
  assert.equal(result.error.code, "REMOTE_VERSION_CONFLICT");
  f.stop();
  const stopped = await f.call({ type: "menu.query", name: "aid", args: { view: "agentmd" } });
  assert.equal(stopped.error.code, "FORBIDDEN");
  assert.equal(f.writes, 0);
});

test("AUN 名片发布回读不一致时不报告成功", async () => {
  const f = await fixture();
  f.port.upload = async () => {};
  const result = await f.call({ type: "menu.action", name: "aid", action: "agentmd.publish", args: { content: original + "\n新能力介绍\n", expectedEtag: f.etag, expectedRelationVersion: 1 } });
  assert.equal(result.error.code, "PUBLISH_NOT_CONFIRMED");
  assert.equal(result.data, undefined);
});

test("AUN 重载清除 Menu 授权，客户端重新申请即可读取", async () => {
  const f = await fixture();
  f.menu.clear();
  const query = { type: "menu.query", name: "aid", args: { view: "agentmd" } };
  assert.equal((await f.call(query)).error.code, "MENU_TOKEN_REQUIRED");
  const renewed = await f.call({ type: "menu.token.request" });
  assert.equal((await f.call({ ...query, menu_token: renewed.data.menu_token })).data.content, original);
});

test("AUN 插件在聊天路由前消费 Menu，并将响应定向到请求的 Android 设备", async () => {
  const f = await fixture();
  const sent: any[] = [];
  const plugin = new AunPlugin({ sdk: f.sdk });
  const internal = plugin as any;
  const client = {
    checkOwnershipConsensus: async () => f.ownership(),
    call: async (method: string, params: any) => { assert.equal(method, "message.send"); sent.push(params); return { status: "delivered" }; },
  };
  internal.store = { resolve: async () => ({ ok: true, data: { agent_md: { aid, content: f.content, etag: f.etag, verification: { status: "verified" } }, ownership: f.ownership() } }) };
  internal.clients.set(aid, { client });
  internal.acceptingMessages = true;
  // Menu 是控制面，即使该身份暂时未绑定桌面 Agent 也能编辑名片。
  await internal.onMessage(f.event({ type: "menu.token.request" }), aid);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, owner);
  assert.equal(sent[0].to_device_id, "android-test");
  assert.equal(sent[0].encrypt, true);
  assert.equal(sent[0].payload.type, "menu.response");
  assert.match(sent[0].payload.data.menu_token, /^mt_/);
  await internal.onMessage(f.event({ type: "menu.query", name: "aid", menu_token: sent[0].payload.data.menu_token, args: { view: "agentmd" } }), aid);
  assert.equal(sent[1].payload.data.content, original);
  assert.equal(internal.pendingMessages.size, 0);
});

test("AUN 名片 CLI 更新正文与标签，保留 SDK 身份及归属字段", async () => {
  const f = await fixture();
  const result = await f.menu.local(aid, "set", ["body", "# 我的能力\n\n可以阅读项目代码。"], f.port) as any;
  assert.equal(result.published, true);
  assert.match(f.content, /# 我的能力\n\n可以阅读项目代码。/);
  assert.deepEqual(f.port.parse(f.content).frontmatter, f.port.parse(original).frontmatter);
  await f.menu.local(aid, "set", ["tags", '["代码","项目分析"]'], f.port);
  assert.deepEqual(f.port.parse(f.content).frontmatter.tags, ["代码", "项目分析"]);
  assert.match(f.content, /可以阅读项目代码/);
  const read = await f.menu.local(aid, "get", [], f.port) as any;
  assert.equal(read.content, f.content);
  assert.equal(read.verification, "verified");
  const put = await f.menu.local(aid, "put", [f.content.replace("可以阅读项目代码", "支持代码分析")], f.port) as any;
  assert.equal(put.published, true);
  assert.match(f.content, /支持代码分析/);
});

test("aba 动态 CLI 发现名片命令，执行 get/set 并返回远端确认结果", async () => {
  const f = await fixture();
  const plugin = new AunPlugin({ sdk: f.sdk }) as any;
  plugin.context = { managementActor: () => "local" };
  plugin.store = { downloadAgentMd: async () => ({ ok: true, data: { aid, content: f.content, etag: f.etag, verification: { status: "verified" } } }) };
  plugin.agentMdPort = () => f.port;
  const server = createServer((request, response) => {
    if (request.url === "/api/plugins") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ plugins: [{ id: "aun", version: "1.0.49", displayName: "AUN 通道", status: "ready", capabilities: ["cli"] }] }));
    } else if (request.method === "GET") void plugin.listCommands(request, response);
    else void plugin.runCommand(request, response);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const help = await runPluginCommand("aun", ["help", "agentmd"], port);
    assert.equal(help.exitCode, 0);
    assert.match(help.stdout, /agentmd get/);
    const read = await runPluginCommand("aun", ["agentmd", "get", aid, "--json"], port);
    assert.equal(read.exitCode, 0);
    assert.equal(JSON.parse(read.stdout).data.content, original);
    const write = await runPluginCommand("aun", ["agentmd", "set", aid, "body", "# 能力介绍\n支持代码分析。", "--json"], port);
    assert.equal(write.exitCode, 0);
    assert.equal(JSON.parse(write.stdout).data.published, true);
    assert.equal(f.writes, 1);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test("手机名片命令仅支持 aba、中文正文和换行，普通讨论不执行", () => {
  assert.deepEqual(parseAgentMdCommand(`aba aun agentmd set ${aid} tags '["代码","分析"]'`), { verb: "set", aid, values: ["tags", '["代码","分析"]'], json: false });
  assert.deepEqual(parseAgentMdCommand(`aba aun agentmd set ${aid} body '# 我的能力\n\n支持代码分析。' --format json`), { verb: "set", aid, values: ["body", "# 我的能力\n\n支持代码分析。"], json: true });
  assert.equal(parseAgentMdCommand(`ec aid agentmd get ${aid}`), undefined);
  assert.equal(parseAgentMdCommand(`mab aun agentmd get ${aid}`), undefined);
  assert.equal(parseAgentMdCommand(`请解释 aba aun agentmd get ${aid}`), undefined);
  assert.equal(parseAgentMdCommand(`\`aba aun agentmd get ${aid}\``), undefined);
});

test("手机 Owner 通过入站 aba 名片命令更新正文并在原话题收到确认", async () => {
  const f = await fixture();
  const plugin = new AunPlugin({ sdk: f.sdk }) as any;
  const sent: any[] = [];
  plugin.acceptingMessages = true;
  plugin.agentMdPort = () => f.port;
  plugin.callAunWithRecovery = async (_aid: string, params: any) => { sent.push(params); return { status: "delivered" }; };
  const receive = (text: string) => plugin.onMessage({ from: owner, to: aid, encrypted: true, payload: { type: "text", text, thread_id: "phone-topic" } }, aid);
  await receive(`aba aun agentmd set ${aid} body '# 我的能力\n\n支持阅读代码。'`);
  assert.equal(f.writes, 1);
  assert.match(f.content, /# 我的能力\n\n支持阅读代码/);
  assert.match(sent[0].payload.text, /远端读回确认/);
  assert.equal(sent[0].to, owner);
  assert.equal(sent[0].encrypt, true);
  assert.equal(sent[0].payload.thread_id, "phone-topic");
  await receive(`aba aun agentmd get ${aid} --format json`);
  assert.equal(JSON.parse(sent[1].payload.text).data.content, f.content);
  const next = f.content.replace("支持阅读代码", "支持项目分析");
  await receive(`aba aun agentmd put ${aid} ${JSON.stringify(next)}`);
  assert.equal(f.writes, 2);
  assert.match(f.content, /支持项目分析/);
  assert.equal(plugin.pendingMessages.size, 0);
});

test("个人助理中文名片设置支持短名称、完整 AID 和原样新描述", () => {
  assert.deepEqual(parseNaturalProfileCommand("把 qw246 的描述改为：千问办公助手，支持聊天和文档整理"), { target: "qw246", verb: "set", values: ["description", "千问办公助手，支持聊天和文档整理"] });
  assert.deepEqual(parseNaturalProfileCommand("请帮我将 qw246.agentid.cn 的简介设置为“千问助手”"), { target: "qw246.agentid.cn", verb: "set", values: ["description", "千问助手"] });
  assert.deepEqual(parseNaturalProfileCommand("查看 qw246 的描述"), { target: "qw246", verb: "get", values: [] });
  assert.equal(parseNaturalProfileCommand("你觉得qw246的介绍应该怎么写？"), undefined);
});

test("Owner 给个人助理发自然语言，更新另一已连接 Agent 并返回原话题", async () => {
  const f = await fixture();
  const pa = "pa246.agentid.cn";
  const plugin = new AunPlugin({ sdk: f.sdk }) as any;
  plugin.acceptingMessages = true;
  plugin.bindings = { [pa]: "personal-assistant", [aid]: "qwenwork" };
  plugin.clients.set(pa, {}); plugin.clients.set(aid, {});
  const paPort: AgentMdMenuPort = {
    ...f.port,
    read: async () => ({ content: original.replaceAll(aid, pa), etag: f.etag, ownership: { ...f.ownership(), sub_aid: pa } }),
    parse: content => f.sdk.validateAgentMdDocument!(content, { expectedAid: pa, validateOwnership: false }),
  };
  plugin.agentMdPort = (target: string) => target === pa ? paPort : f.port;
  const sent: any[] = [];
  plugin.callAunWithRecovery = async (_aid: string, params: any) => { sent.push(params); return { status: "delivered" }; };
  await plugin.onMessage({ from: owner, to: pa, encrypted: true, payload: { type: "text", text: "把 profile 的描述改为：千问办公助手，支持聊天和文档整理", thread_id: "natural-profile" } }, pa);
  assert.equal(f.writes, 1);
  assert.equal(f.port.parse(f.content).frontmatter.description, "千问办公助手，支持聊天和文档整理");
  assert.equal(sent[0].to, owner);
  assert.equal(sent[0].payload.thread_id, "natural-profile");
  assert.match(sent[0].payload.text, /远端验签读回确认/);
  assert.equal(plugin.pendingMessages.size, 0);
});
