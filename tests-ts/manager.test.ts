import assert from "node:assert/strict";
import test from "node:test";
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
    callAgent: async (_id, task) => ({ text: task }),
    listAunIdentities: async () => ({ aids: [] }), createAunIdentity: async input => input, bindAunIdentity: async input => input,
    runSessionCommand: async command => command, summarizeToday: async () => { throw Error("不得调用模型"); }, ...overrides,
  };
  const handle = (task: string, extra: Partial<AgentRequest> = {}) => plugin.handle({ task, sessionId: "管理会话", management, ...extra });
  return { plugin, management, handle };
}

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
  management.getCaller = async () => ({ channel: "aun", peerId: "other.agentid.cn" });
  assert.match((await handle("/ablist")).text, /授权/);
  for (const peers of [[], ["*"]]) {
    await plugin.activate({ config: { ...config, allowedPeers: peers } });
    assert.notEqual((await plugin.health()).status, "ready");
  }
});

test("管理员会话查询仅接受无模型白名单语法", async () => {
  const calls: string[] = [];
  const { handle } = await setup({ runSessionCommand: async command => { calls.push(command); return command; } });
  for (const task of ["/absessions list workbuddy", "/absessions native-list workbuddy --page 2", "/absessions show abcdef123456.1", "/absessions today workbuddy", "/absessions last 4h"]) assert.match((await handle(task)).text, /sessions/);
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
