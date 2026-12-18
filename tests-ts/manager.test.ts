import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { RequestManagement, AgentAbility } from "../src-ts/plugin";
import { createTaskAbility, createTaskAliases } from "../src-ts/plugins/agent-task-ability";
import type { AgentRequest } from "../src-ts/agent";

const row = (id: string, callable = true): AgentAbility => ({ id, displayName: id, status: "ready", available: true, reason: "", capabilities: ["chat"], aids: [`${id}.agentid.cn`], callable });
const config = { aid: "manager.agentid.cn", allowedPeers: ["owner.agentid.cn"], allowedAgents: [] };
async function setup(overrides: Partial<RequestManagement> = {}) {
  const { ManagerPlugin } = require("../src-ts/plugins/manager");
  const plugin = new ManagerPlugin();
  await plugin.activate({ config, pluginVersion: () => "1.0.86-test.20261114.1" });
  const management: RequestManagement = {
    getCaller: async () => ({ channel: "aun", peerId: "owner.agentid.cn" }),
    listAgents: async () => [row("workbuddy"), row("hermes", false), row("codex-cli"), row("personal-assistant"), row("manager")],
    callAgent: async (_id, task, _attachments) => ({ text: task }),
    listAunIdentities: async () => ({ aids: [] }), createAunIdentity: async input => input, bindAunIdentity: async input => input,
    runSessionCommand: async command => command, summarizeToday: async () => { throw Error("不得调用模型"); }, ...overrides,
  };
  const handle = (task: string, extra: Partial<AgentRequest> = {}) => plugin.handle({ task, sessionId: "管理会话", management, ...extra });
  return { plugin, management, handle };
}

test("旧后台目录缺少连接字段时管理员每次从宿主本机健康接口读取实际端口", async t => {
  let health: Record<string, unknown> = { status: "ready", details: { transport: "cdp", port: 62660, privateValue: "内部资料" } };
  let relayTarget: string | undefined;
  const reads: string[] = [];
  const server = createServer((req, res) => {
    reads.push(req.url!);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url?.endsWith("/config") ? { relayTarget } : health));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const { plugin, handle } = await setup({ listAgents: async () => [row("workbuddy"), row("qwenwork"), row("zcode")] });
  await plugin.activate({ config, runtime: { controlUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } });
  for (const command of ["/ablist --json", "/abhelp"]) {
    const response = (await handle(command)).text;
    const agents = JSON.parse(response).agents;
    assert.deepEqual(agents.find((item: any) => item.id === "workbuddy").connection, { transport: "cdp", host: "127.0.0.1", port: 62660 });
    assert.equal(agents.find((item: any) => item.id === "zcode").connection, undefined);
    assert.doesNotMatch(response, /内部资料|9229/);
  }
  health = { status: "ready", details: { transport: "cdp", port: 55868 } };
  assert.match((await handle("/ablist")).text, /workbuddy.*127\.0\.0\.1:55868/);
  health = { status: "ready", details: { cdpPort: 55123 } };
  assert.equal(JSON.parse((await handle("/ablist --json")).text).agents.find((item: any) => item.id === "qwenwork").connection.port, 55123);
  relayTarget = "dsh";
  assert.equal(JSON.parse((await handle("/ablist --json")).text).agents.find((item: any) => item.id === "qwenwork").connection, undefined);
  health = { status: "degraded", details: { transport: "cdp", port: 62660 } };
  assert.ok(JSON.parse((await handle("/ablist --json")).text).agents.every((item: any) => item.connection === undefined));
  for (const port of [undefined, 0, "9229"]) {
    health = { status: "ready", details: { transport: "cdp", port } };
    assert.ok(JSON.parse((await handle("/ablist --json")).text).agents.every((item: any) => item.connection === undefined));
  }
  await new Promise<void>(resolve => server.close(() => resolve()));
  assert.match((await handle("/ablist")).text, /端口未知/);
  assert.ok(reads.every(path => /^\/api\/plugins\/(workbuddy|qwenwork)\/(health|config)$/.test(path)), "只读取已授权桌面连接信息");
});

test("管理员无需模型即可启动，帮助完整且列表仅含本机桌面", async () => {
  const { plugin, handle } = await setup();
  assert.equal((await plugin.health()).status, "ready");
  const help = JSON.parse((await handle("/abhelp")).text);
  for (const command of ["/abhelp", "/ablist", "/abstatus", "/abcall", "/abaid list", "/abaid create", "/abaid bind", "/absessions list", "/absessions show", "/absessions native-list", "/absessions native-show", "/absessions today", "/absessions last"]) assert.ok(help.commands.some((entry: any) => entry.command === command), command);
  assert.ok(!help.commands.some((entry: any) => entry.command === "/model"));
  assert.deepEqual(JSON.parse((await handle("/ablist --json")).text).agents.map((item: any) => item.id), ["workbuddy", "hermes"]);
  assert.match((await handle("/abstatus")).text, /不使用模型/);
  for (const task of ["今天工作总结", "/sessions summary --from abc", "/model"]) assert.match((await handle(task)).text, /abhelp/);
});

test("管理员为自然语言和格式错误返回同一份结构化帮助及完整调用示例", async () => {
  let taskCalls = 0;
  const { handle } = await setup({ callAgent: async () => { taskCalls++; return { text: "不应调用" }; }, runSessionCommand: async () => { taskCalls++; return "不应调用"; } });
  const help = JSON.parse((await handle("/abhelp")).text);
  assert.match(help.instructions.join("\n"), /agents\[\]\.id/);
  assert.match(help.instructions.join("\n"), /callable/);
  assert.match(help.instructions.join("\n"), /消息发送|消息正文/);
  assert.ok(help.examples.some((entry: any) => entry.command.startsWith("/abcall workbuddy ") && entry.command.includes("图片")));
  assert.ok(help.examples.some((entry: any) => entry.command.startsWith("/abcall doubao ")));
  assert.ok(help.examples.some((entry: any) => entry.command === "/ablist"));
  for (const task of ["给我生成一张图片", "找你下面的agent去生成啊", "", "/abcall", "/abcall workbuddy", "/abcall workbuddy   \n  ", "/absessions last 25h"]) {
    const { error, ...fallback } = JSON.parse((await handle(task)).text);
    assert.match(error, /不支持|用法/);
    assert.deepEqual(fallback, help);
  }
  const attachment = { kind: "image" as const, filename: "图.png", contentType: "image/png", data: new Uint8Array([1]) };
  const { error, ...fallback } = JSON.parse((await handle("请处理图片", { attachments: [attachment] })).text);
  assert.match(error, /附件/);
  assert.deepEqual(fallback, help);
  assert.equal(taskCalls, 0);
});

test("管理员透传正文及附件并保留管理会话 ID", async () => {
  let captured: unknown;
  const { handle } = await setup({ callAgent: async (id: string, task: string, attachments?: readonly import("../src-ts/agent").AgentAttachment[]) => { captured = { id, task, attachments }; return { text: task, sessionId: "桌面会话", attachments: attachments ? [...attachments] : [] }; } });
  const attachments = [{ kind: "image" as const, filename: "图.png", contentType: "image/png", data: new Uint8Array([1, 2]) }];
  const body = "  原文\n/abhelp\n末尾  ";
  const response = await handle(`/abcall workbuddy ${body}`, { attachments });
  assert.deepEqual(captured, { id: "workbuddy", task: body, attachments });
  assert.equal(response.sessionId, "管理会话");
  assert.equal(response.text, body);
  assert.deepEqual(response.attachments, attachments);
  assert.match((await handle("/ablist", { attachments })).text, /附件/);
});

test("管理员执行前核验来源及桌面目标，不改绑自身或重试失败创建", async () => {
  let created = 0;
  const { handle, management, plugin } = await setup({ createAunIdentity: async () => { created++; throw Error("响应中断"); } });
  assert.match((await handle("/abaid create new.agentid.cn")).text, /先查询/);
  assert.equal(created, 1);
  for (const task of ["/abcall codex-cli 任务", "/abcall hermes 任务", "/abaid bind manager.agentid.cn workbuddy --replace", "/abaid bind target.agentid.cn personal-assistant"]) assert.match((await handle(task)).text, /拒绝|不可调用|不支持|自身/);
  management.getCaller = async () => ({ channel: "feishu", peerId: "other.agentid.cn" } as any);
  assert.match((await handle("/ablist")).text, /授权/);
  for (const peers of [undefined, []]) {
    await plugin.activate({ config: { ...config, allowedPeers: peers } });
    assert.equal((await plugin.health()).status, "ready");
  }
  await plugin.activate({ config: { ...config, allowedPeers: ["*"] } });
  assert.equal((await plugin.health()).status, "degraded");
});

test("管理员会话查询仅接受无模型白名单语法", async () => {
  const calls: string[] = [];
  const { handle } = await setup({ runSessionCommand: async command => { calls.push(command); return command; } });
  for (const task of ["/absessions list workbuddy", "/absessions native-list workbuddy --page 2", "/absessions show abcdef123456.1", "/absessions today workbuddy", "/absessions last 4h"]) assert.match((await handle(task)).text, /sessions/);
  assert.equal(calls.length, 5);
  const before = calls.length;
  for (const task of ["/absessions today --summary", "/absessions summary --from abcdef123456.1", "/absessions list codex-cli", "/absessions last 25h", "/absessions list\n/abcall workbuddy 任务"]) assert.match((await handle(task)).text, /不支持|用法/);
  assert.equal(calls.length, before);
});


test("桌面列表默认表格且 JSON 提供真实能力，不从 chat 猜测生图", async () => {
  const task = createTaskAbility(async () => { throw Error("列目录不得执行任务"); });
  const abilities = [task, ...createTaskAliases(task, ["image", "document"])].map(({ definition: { path, name, summary } }) => ({ path, name, summary }));
  const agents: AgentAbility[] = [
    { ...row("workbuddy"), abilityStatus: "known", abilities },
    { ...row("hermes"), abilityStatus: "known", abilities: [] },
    { ...row("doubao", false), status: "failed" as const, abilityStatus: "unavailable", abilityReason: "插件未就绪", abilities: [] },
    { ...row("qwenwork"), abilityStatus: "error", abilityReason: "能力声明读取失败", abilities: [] },
  ];
  const { handle } = await setup({ listAgents: async () => agents });
  const table = (await handle("/ablist")).text;
  assert.match(table, /\| 桌面ID \|/);
  assert.match(table, /workbuddy.*生成图片/);
  assert.match(table, /hermes.*未声明/);
  assert.match(table, /doubao.*未就绪/);
  assert.match(table, /qwenwork.*读取失败/);
  assert.match(table, /agent\/image\/generate/);
  assert.match(table, /\/ablist --json/);
  assert.deepEqual(JSON.parse((await handle("/ablist --json")).text).agents, agents);
  assert.match((await handle("/ablist --yaml")).text, /abhelp/);
  const help = JSON.parse((await handle("/abhelp")).text);
  assert.match(help.instructions.join("\n"), /agent\/image\/generate/);
  assert.ok(help.examples.some((entry: any) => entry.command === "/ablist --json"));
});

test("旧后台缺少能力字段时明确显示未知，表格单元格支持正常换行和竖线", async () => {
  const { handle } = await setup({ listAgents: async () => [{ ...row("hermes"), displayName: "桌面 | 测试\n第二行" }] });
  const table = (await handle("/ablist")).text;
  assert.match(table, /能力未知/);
  assert.ok(!table.includes("测试\n第二行"));
  assert.ok(!table.includes("桌面 | 测试"));
});

test("旧后台可执行管理文本命令，不静默丢弃附件或扩大历史查询范围", async () => {
  const { plugin, handle } = await setup({ callAgent: async (_id, task) => ({ text: task }) });
  assert.equal((await plugin.health()).status, "ready");
  assert.equal(JSON.parse((await handle("/ablist --json")).text).bridgeAid, config.aid);
  assert.equal((await handle("/abcall workbuddy 请返回兼容验证")).text, "请返回兼容验证");
  assert.match((await handle("/abcall workbuddy 读取附件", { attachments: [{ kind: "file", filename: "验证.txt", contentType: "text/plain", data: new Uint8Array([97]) }] })).text, /旧版后台.*未派发/);
  assert.match((await handle("/absessions today workbuddy")).text, /旧版后台.*未派发/);
});

test("上级通过能力参数指定生图桌面，bridge 只调用该桌面且保留正文和图片", async () => {
  const task = createTaskAbility(async () => { throw Error("不得执行 Ability 处理器"); });
  const abilities = createTaskAliases(task, ["image"]).map(({ definition: { path, name, summary } }) => ({ path, name, summary }));
  const calls: unknown[] = [];
  const image = { kind: "image" as const, filename: "生成.png", contentType: "image/png", data: new Uint8Array([1, 2]) };
  const { handle } = await setup({
    listAgents: async () => ["doubao", "workbuddy"].map(id => ({ ...row(id), abilityStatus: "known", abilities })),
    callAgent: async (id, task, attachments) => { calls.push({ id, task, attachments }); return { text: "图片已生成", attachments: [image] }; },
  });
  const body = "  请画灯塔\n保留这一行  ";
  const attachments = [image];
  const response = await handle(`/abcall doubao --ability agent/image/generate ${body}`, { attachments });
  assert.deepEqual(calls, [{ id: "doubao", task: body, attachments }]);
  assert.deepEqual(response.attachments, [image]);
  assert.equal(response.sessionId, "管理会话");
  const help = JSON.parse((await handle("/abhelp")).text);
  assert.ok(help.examples.some((entry: any) => entry.command.startsWith("/abcall doubao --ability agent/image/generate ")));
});

test("能力未声明、未知、未授权或参数不完整时不派发，也不改投其他桌面", async () => {
  let calls = 0;
  const { handle, management } = await setup({ callAgent: async () => { calls++; return { text: "不应执行" }; } });
  for (const agent of [row("workbuddy"), { ...row("workbuddy"), abilityStatus: "known" as const, abilities: [] }, { ...row("workbuddy"), abilityStatus: "error" as const, abilities: [] }]) {
    management.listAgents = async () => [agent];
    const reply = JSON.parse((await handle("/abcall workbuddy --ability agent/image/generate 请画灯塔")).text);
    assert.ok(JSON.parse((await handle("/abcall workbuddy   --ability agent/image/generate 请画灯塔")).text).error);
    assert.match(reply.error, /未声明|未知|读取失败/);
    assert.ok(reply.instructions.length);
  }
  for (const command of ["/abcall workbuddy --ability\nagent/image/generate 请画灯塔", "/abcall workbuddy --ability", "/abcall workbuddy --ability agent/image/generate", "/abcall workbuddy --ability agent/image/generate   \n  ", "/abcall workbuddy --ability agent/task/switch 切换任务", "/abcall hermes --ability agent/image/generate 请画灯塔"]) {
    assert.ok(JSON.parse((await handle(command)).text).error, command);
  }
  assert.equal(calls, 0);
});

test("管理员明确拒绝把新建会话能力当作任务派发，并说明正确边界", async () => {
  let calls = 0;
  const { handle } = await setup({
    listAgents: async () => [{ ...row("workbuddy"), abilityStatus: "known", abilities: [{ path: "agent/task/new", name: "新建任务", summary: "新建会话" }] }],
    callAgent: async () => { calls++; return { text: "不应调用" }; },
  });
  for (const command of ["/abcall workbuddy --ability agent/task/new", "/abcall workbuddy --ability agent/task/new 新任务"]) {
    const reply = JSON.parse((await handle(command)).text);
    assert.match(reply.error, /agent\/task\/new.*会话/);
    assert.match(reply.error, /agent\/task\/run/);
  }
  const help = JSON.parse((await handle("/abhelp")).text);
  assert.match(help.instructions.join("\n"), /agent\/task\/new.*独立.*Ability/);
  assert.equal(calls, 0);
});

test("指定生图没有实际图片时明确未完成，保留桌面解释且不自动重试", async () => {
  let calls = 0;
  const { handle } = await setup({
    listAgents: async () => [{ ...row("workbuddy"), abilityStatus: "known", abilities: [{ path: "agent/image/generate", name: "生成图片", summary: "生图" }] }],
    callAgent: async () => { calls++; return { text: "当前额度不足" }; },
  });
  const response = await handle("/abcall workbuddy --ability agent/image/generate 请画灯塔");
  assert.match(response.text, /额度不足/);
  assert.match(response.text, /未返回实际图片|未完成/);
  assert.equal(calls, 1);
});

test("桥通过命令帮助与目录返回一致的汇总能力及 CLI 格式", async () => {
  let calls = 0;
  const agents = [
    { ...row("doubao"), abilityStatus: "known" as const, abilities: [{ path: "agent/image/generate", name: "生成图片", summary: "豆包生图" }] },
    { ...row("workbuddy"), abilityStatus: "known" as const, abilities: [{ path: "agent/image/generate", name: "生成图片", summary: "桌面生图" }] },
    { ...row("qwenwork", false), abilityStatus: "known" as const, abilities: [{ path: "agent/video/generate", name: "生成视频", summary: "不可用" }] },
    { ...row("hermes"), abilityStatus: "error" as const, abilities: [{ path: "agent/video/generate", name: "生成视频", summary: "读取失败" }] },
  ];
  const { plugin, management, handle } = await setup({ listAgents: async () => agents, callAgent: async () => { calls++; return { text: "不应执行" }; } });
  assert.equal(plugin.abilities, undefined);
  const catalog = JSON.parse((await handle("/ablist --json")).text);
  assert.equal(catalog.bridgeAid, config.aid);
  assert.equal(catalog.transport, "aun.text");
  assert.match(catalog.taskCommand, /abcall.*桌面ID/);
  assert.deepEqual(catalog.abilities.map((item: any) => ({ path: item.path, agentIds: item.agentIds })), [{ path: "agent/image/generate", agentIds: ["doubao", "workbuddy"] }]);
  assert.deepEqual(catalog.agents, agents);
  assert.deepEqual(JSON.parse((await handle("/ablist --json")).text), catalog);
  const help = JSON.parse((await handle("/abhelp")).text);
  for (const key of Object.keys(catalog)) assert.deepEqual(help[key], catalog[key], key);
  const { error, ...fallback } = JSON.parse((await handle("请生图")).text);
  assert.ok(error);
  assert.deepEqual(fallback, help);
  assert.equal(calls, 0);
});

test("命令目录使用宿主认证的接收 AID，忽略旧绑定配置", async () => {
  const { plugin, handle } = await setup({ getCaller: async () => ({ channel: "aun", peerId: "owner.agentid.cn", recipientId: "bridge246.agentid.cn" }) });
  await plugin.activate({ config: { ...config, aid: "old.agentid.cn" } });
  assert.equal(JSON.parse((await handle("/abhelp")).text).bridgeAid, "bridge246.agentid.cn");
  assert.equal(JSON.parse((await handle("/ablist --json")).text).bridgeAid, "bridge246.agentid.cn");
});
