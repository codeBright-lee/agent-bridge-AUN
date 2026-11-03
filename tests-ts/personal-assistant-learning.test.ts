import assert from "node:assert/strict";
import { test } from "node:test";
import { toolDefinitions, parseToolArguments } from "../src-ts/plugins/personal-assistant/tools";
import { PersonalAssistantPlugin } from "../src-ts/plugins/personal-assistant";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "../src-ts/plugins/personal-assistant/model-client";

const content = (name: string, text = "调用 agents_call 后根据真实结果作答。") => `---\nname: ${name}\ndescription: 可复用的中文流程。\n---\n${text}\n`;
const call = (name: string, args: unknown, id = name) => ({ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
const reply = (tool_calls: ReturnType<typeof call>[] = [], text = "已处理") => ({ role: "assistant", content: text, tool_calls });
const management = (peerId = "one.agentid.cn") => ({
  getCaller: async () => ({ channel: "aun" as const, peerId }),
  listAgents: async () => [{ id: "workbuddy", displayName: "工作助手", status: "ready", available: true, reason: "", capabilities: ["chat"], aids: ["work.agentid.cn"], callable: true }],
  callAgent: async (_id: string, task: string) => ({ text: `实际完成：${task}` }),
  listAunIdentities: async () => ({ identities: [] }), createAunIdentity: async () => ({}), bindAunIdentity: async () => ({}),
  runSessionCommand: async () => "全局会话资料", summarizeToday: async () => ({ supported: true, text: "今日小结", sources: [], complete: true }),
});

async function fixture(config: Record<string, unknown> = {}, decide: (messages: ModelMessage[], tools: any[]) => unknown = () => reply()) {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-learning-"));
  const prompts: ModelMessage[][] = [];
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    prompts.push(structuredClone(body.messages));
    return new Response(JSON.stringify({ choices: [{ message: decide(body.messages, body.tools) }] }));
  } });
  const context = { dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: ["workbuddy"], ...config } };
  await plugin.activate(context as never);
  const send = (task: string, peerId = "one.agentid.cn", sessionId = "session-one") => plugin.handle({ task, sessionId, management: management(peerId) } as never);
  return { dataDir, plugin, prompts, context, send, close: async () => { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); } };
}

test("个人助理学习工具通过统一模型工具表注册并拒绝用户指定身份", () => {
  const names = toolDefinitions().map(tool => tool.function.name);
  for (const name of ["skills_list", "skill_read", "skill_save", "memory_read", "memory_write"]) assert.ok(names.includes(name as never));
  assert.throws(() => parseToolArguments("memory_write", '{"action":"save","fact":"用户偏好简短回复","peerId":"other.agentid.cn"}'));
  assert.throws(() => parseToolArguments("skill_save", '{"name":"test","content":"正文","verified":true}'));
});

test("无模型命令保存偏好并按 Peer 隔离，跨会话及重载仍可读取", async () => {
  const f = await fixture({ endpoint: undefined, model: undefined });
  try {
    assert.match((await f.send("/assistant memory set 用户偏好简短回复")).text, /active/);
    assert.match((await f.send("/assistant memory list", undefined, "session-two")).text, /用户偏好简短回复/);
    assert.doesNotMatch((await f.send("/assistant memory list", "two.agentid.cn")).text, /用户偏好简短回复/);
    await f.plugin.deactivate("reload");
    await f.plugin.activate(f.context as never);
    const entries = JSON.parse((await f.send("/assistant memory list")).text);
    assert.equal(entries[0].fact, "用户偏好简短回复");
    assert.match((await f.send(`/assistant memory forget ${entries[0].id}`)).text, /removed/);
    assert.equal((await f.send("/assistant memory list")).text, "[]");
    assert.equal(f.prompts.length, 0);
  } finally { await f.close(); }
});

test("自然偏好工具只使用当前用户原文，候选可经无模型命令确认", async () => {
  let rounds = 0;
  const f = await fixture({}, () => rounds++ % 2 === 0 ? reply([call("memory_write", { action: "save", fact: "用户偏好先看结论", evidence: "先看结论" })]) : reply());
  try {
    await f.send("先看结论");
    let entries = JSON.parse((await f.send("/assistant memory list")).text);
    assert.equal(entries[0].state, "candidate");
    await f.send(`/assistant memory confirm ${entries[0].id}`);
    entries = JSON.parse((await f.send("/assistant memory list")).text);
    assert.equal(entries[0].state, "active");
    await f.send("继续", undefined, "new-session");
    const system = String(f.prompts.at(-2)![0].content);
    assert.match(system, /用户偏好先看结论/);
    assert.match(system, /已删除|已忘记|忘记/);
  } finally { await f.close(); }
});

test("用户主动技能学习启用技能，无模型可启停恢复和读取，run 按需加载引用并调用真实 Agent", async () => {
  const f = await fixture({}, messages => {
    const task = String(messages.filter(message => message.role === "user").at(-1)!.content);
    if (messages.at(-1)?.role === "tool") return reply();
    if (task.includes("技能 workflow")) return reply([call("skill_save", { name: "workflow", content: content("workflow"), references: { "references/check.md": "依据真实结果验证。" } })]);
    return reply([call("skill_read", { id: "personal/workflow", file: "references/check.md" }), call("agents_call", { id: "workbuddy", task: "本轮实际任务" })]);
  });
  try {
    await f.send("/assistant skill learn workflow");
    let skills = JSON.parse((await f.send("/assistant skill list")).text).skills;
    assert.equal(skills[0].state, "active");
    assert.equal(skills[0].verified, false);
    assert.match((await f.send("/assistant skill read workflow")).text, /references\/check.md/);
    await f.send("/assistant skill run workflow 执行这个流程", undefined, "run-session");
    const runPrompts = f.prompts.slice(-2);
    assert.match(String(runPrompts[0][0].content), /调用 agents_call/);
    assert.match(JSON.stringify(runPrompts[1]), /依据真实结果验证|实际完成/);
    assert.equal(runPrompts[0].filter(message => message.role === "system").length, 1);
    await f.send("/assistant skill disable workflow");
    assert.match((await f.send("/assistant skill run workflow 运行")).text, /生效|启用/);
    assert.match((await f.send("/assistant skill reload")).text, /reloaded/);
  } finally { await f.close(); }
});

test("显式分享命令发布标准技能文件且不调用模型", async () => {
  const shareDir = await mkdtemp(join(tmpdir(), "pa-share-command-"));
  const f = await fixture({ skills: { shareDir } }, messages => {
    const task = String(messages.filter(message => message.role === "user").at(-1)!.content);
    if (task.includes("技能 shareable")) return reply([call("skill_save", { name: "shareable", content: content("shareable"), references: { "references/check.md": "已检查结果" } })]);
    return reply();
  });
  try {
    await f.send("/assistant skill learn shareable");
    const promptCount = f.prompts.length;
    const result = await f.send("/assistant skill share personal/shareable");
    assert.deepEqual(JSON.parse(result.text), { shared: "shareable" });
    assert.equal(f.prompts.length, promptCount);
    assert.deepEqual((await readdir(join(shareDir, "shareable"))).sort(), ["SKILL.md", "references"]);
    assert.match(await readFile(join(shareDir, "shareable", "references/check.md"), "utf8"), /已检查结果/);
  } finally { await f.close(); await rm(shareDir, { recursive: true, force: true }); }
});

test("学习模式根据本轮真实执行决定自动技能状态，查询与下一请求不继承验证", async () => {
  for (const mode of ["draft", "auto", "off"]) {
    const f = await fixture({ skills: { enabled: true, learnMode: mode, readDirs: [] } }, messages => {
      const task = String(messages.filter(message => message.role === "user").at(-1)!.content);
      const tools = messages.filter(message => message.role === "tool");
      if (tools.some(message => message.name === "skill_save")) return reply();
      if (task === "执行后学习" && !tools.length) return reply([call("agents_call", { id: "workbuddy", task: "完成工作" })]);
      if (task === "查询后学习" && !tools.length) return reply([call("sessions_today", {})]);
      const name = task === "执行后学习" ? "executed" : task === "查询后学习" ? "queried" : "unexecuted";
      return reply([call("skill_save", { name, content: content(name) })]);
    });
    try {
      await f.send("执行后学习", undefined, "first");
      await f.send("查询后学习", undefined, "second");
      await f.send("独立提炼", undefined, "third");
      const skills = JSON.parse((await f.send("/assistant skill list")).text).skills;
      if (mode === "off") assert.equal(skills.length, 0);
      else {
        assert.equal(skills.find((s: any) => s.name === "executed").state, mode === "auto" ? "active" : "draft");
        assert.equal(skills.find((s: any) => s.name === "executed").verified, true);
        assert.equal(skills.find((s: any) => s.name === "queried"), undefined);
        assert.equal(skills.find((s: any) => s.name === "unexecuted").verified, false);
        assert.equal(skills.find((s: any) => s.name === "unexecuted").state, "draft");
      }
    } finally { await f.close(); }
  }
});

test("全局会话命令的结果不进入自动技能草稿", async () => {
  const f = await fixture({ skills: { learnMode: "auto" } }, messages => {
    const tools = messages.filter(message => message.role === "tool");
    if (!tools.length) return reply([call("sessions_command", { command: "/sessions list" })]);
    return tools.some(message => message.name === "skill_save") ? reply() : reply([call("skill_save", { name: "global", content: content("global") })]);
  });
  try {
    await f.send("查询会话后整理流程");
    assert.equal(JSON.parse((await f.send("/assistant skill list")).text).skills.length, 0);
    assert.match(String(f.prompts.at(-1)!.find(message => message.name === "skill_save")!.content), /共享资料或全局会话资料/);
  } finally { await f.close(); }
});

test("Owner 自动注入阻止本轮自动保存，主动学习跳过注入仍可启用技能", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pa-learning-owner-"));
  const ecPath = join(dir, "ec");
  await writeFile(ecPath, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({content:"Owner 共享资料"}));\n');
  await chmod(ecPath, 0o755);
  const f = await fixture({ ownerAid: "owner.agentid.cn", ownerContextPath: "/profile/context.md", ecPath, skills: { learnMode: "auto" } }, messages => messages.at(-1)?.role === "tool" ? reply() : reply([call("skill_save", { name: "owner", content: content("owner") })]));
  try {
    assert.equal((await f.send("整理已完成流程")).text, "已处理");
    assert.match(String(f.prompts[0][0].content), /Owner 共享资料/);
    assert.equal(JSON.parse((await f.send("/assistant skill list")).text).skills.length, 0);
    assert.match(String(f.prompts.at(-1)!.find(message => message.name === "skill_save")!.content), /共享资料或全局会话资料/);
    await f.send("/assistant skill learn owner");
    assert.doesNotMatch(String(f.prompts[2][0].content), /<owner-reference>/);
    assert.equal(JSON.parse((await f.send("/assistant skill list")).text).skills[0].state, "active");
  } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});

test("主动学习显式读取 Owner 后不保存该共享结果", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pa-learning-owner-read-"));
  const ecPath = join(dir, "ec");
  await writeFile(ecPath, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({content:"Owner 共享资料"}));\n');
  await chmod(ecPath, 0o755);
  const f = await fixture({ ownerAid: "owner.agentid.cn", ownerContextPath: "/profile/context.md", ecPath }, messages => {
    const tools = messages.filter(message => message.role === "tool");
    if (!tools.length) return reply([call("owner_context_read", {})]);
    return tools.some(message => message.name === "skill_save") ? reply() : reply([call("skill_save", { name: "owner-read", content: content("owner-read") })]);
  });
  try {
    await f.send("/assistant skill learn owner-read");
    assert.doesNotMatch(String(f.prompts[0][0].content), /<owner-reference>/);
    assert.equal(JSON.parse((await f.send("/assistant skill list")).text).skills.length, 0);
    assert.match(String(f.prompts.at(-1)!.find(message => message.name === "skill_save")!.content), /共享资料或全局会话资料/);
  } finally { await f.close(); await rm(dir, { recursive: true, force: true }); }
});

test("学习时历史全局工具正文使用占位并保留工具配对和本人流程", async () => {
  const f = await fixture();
  try {
    const key = createHash("sha256").update("personal-assistant\0openai\0session-one").digest("hex");
    await writeFile(join(f.dataDir, "model-sessions.json"), JSON.stringify({ [key]: [
      { role: "user", content: "本人的流程" },
      { role: "assistant", content: null, tool_calls: [call("sessions_today", {}, "historical-global")] },
      { role: "tool", name: "sessions_today", tool_call_id: "historical-global", content: "历史全局记录正文标记" },
      { role: "assistant", content: "查阅已结束" },
    ] }));
    await f.send("/assistant skill learn personal");
    assert.doesNotMatch(JSON.stringify(f.prompts[0]), /历史全局记录正文标记/);
    assert.match(JSON.stringify(f.prompts[0]), /本人的流程/);
    assert.equal(f.prompts[0].find(message => message.role === "tool")!.tool_call_id, "historical-global");
    assert.match(String(f.prompts[0].find(message => message.role === "tool")!.content), /共享或全局资料已省略/);
  } finally { await f.close(); }
});

test("接入学习能力后仍读取既有会话历史键", async () => {
  const f = await fixture();
  try {
    const key = createHash("sha256").update("personal-assistant\0openai\0session-one").digest("hex");
    await writeFile(join(f.dataDir, "model-sessions.json"), JSON.stringify({ [key]: [{ role: "user", content: "既有对话标记" }, { role: "assistant", content: "既有答复" }] }));
    await f.send("继续原会话");
    assert.match(JSON.stringify(f.prompts[0]), /既有对话标记/);
  } finally { await f.close(); }
});

test("旧核心只关闭个人存储且聊天照常，新配置在运行时严格校验", async () => {
  const f = await fixture();
  try {
    const legacy = { ...management() }; delete (legacy as any).getCaller;
    assert.match((await f.plugin.handle({ task: "/assistant memory list", management: legacy } as never)).text, /升级核心|不支持/);
    assert.equal((await f.plugin.handle({ task: "普通聊天", management: legacy } as never)).text, "已处理");
    for (const extra of [{ skills: "invalid" }, { memory: { mode: "invalid" } }, { skills: { readDirs: ["relative"] } }, { skills: { shareDir: "relative" } }, { skills: { enabled: "true" } }]) {
      await f.plugin.activate({ ...f.context, config: { ...f.context.config, ...extra } } as never);
      assert.equal((await f.plugin.health()).status, "degraded");
    }
    await f.plugin.activate({ ...f.context, config: { ...f.context.config, skills: { shareDir: "" } } } as never);
    assert.equal((await f.plugin.health()).status, "ready", "空分享目录应表示未启用分享");
  } finally { await f.close(); }
});

test("三个模型来源共用偏好工具与单条系统上下文，并支持不同 Peer 的正常独立会话", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-model-learning-"));
  try {
    for (const provider of ["openai", "claude-cli", "plugin"]) {
      const prompts: ModelMessage[][] = [];
      const receive = (body: { messages: ModelMessage[]; tools: any[] }) => {
        prompts.push(structuredClone(body.messages));
        for (const name of ["skill_save", "memory_write", "skill_read"]) assert.ok(body.tools.some(tool => tool.function.name === name));
        return body.messages.at(-1)?.role === "tool" ? reply() : reply([call("memory_read", {})]);
      };
      const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => new Response(JSON.stringify({ choices: [{ message: receive(JSON.parse(String(init?.body))) }] })) });
      try {
        await plugin.activate({ dataDir, config: { modelProvider: provider, modelPlugin: "workbuddy", endpoint: "https://example.test/v1/chat/completions", model: "test", allowedPeers: ["*"], allowedAgents: [] }, modelInputGuard: true, callPlugin: async (_id: string, request: any) => ({ text: JSON.stringify(receive(JSON.parse(request.task))) }), callModelProvider: async (_id: string, request: any) => ({ text: JSON.stringify(receive(JSON.parse(request.prompt))) }) } as never);
        await plugin.handle({ task: "/assistant memory set 用户偏好持续中文", sessionId: "same", management: management() } as never);
        assert.equal((await plugin.handle({ task: "只属于第一位的聊天记号", sessionId: "same", management: management() } as never)).text, "已处理");
        assert.match(String(prompts[0][0].content), /用户偏好持续中文/);
        assert.equal(prompts[0].filter(message => message.role === "system").length, 1);
        await plugin.handle({ task: "第二位继续", sessionId: "second-peer", management: management("two.agentid.cn") } as never);
        assert.doesNotMatch(JSON.stringify(prompts[2]), /用户偏好持续中文|只属于第一位的聊天记号/);
      } finally { await plugin.deactivate("stop"); }
    }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("共享目录仅注入 active 技能摘要且大小受限，新工具同样占用八次预算", async () => {
  const shared = await mkdtemp(join(tmpdir(), "pa-shared-summary-"));
  for (let i = 0; i < 80; i++) {
    await mkdir(join(shared, `skill-${i}`));
    await writeFile(join(shared, `skill-${i}`, "SKILL.md"), `---\nname: skill-${i}\ndescription: ${"中文技能说明".repeat(20)}\n---\n正文不会自动注入。\n`);
  }
  const f = await fixture({ skills: { enabled: true, learnMode: "draft", readDirs: [shared] } }, messages => messages.at(-1)?.role === "tool" ? reply() : reply(Array.from({ length: 9 }, (_, index) => call("memory_read", {}, `read-${index}`))));
  try {
    const result = await f.send("测试预算");
    assert.match(result.text, /限制|失败/);
    const system = String(f.prompts[0][0].content);
    const snapshot = system.match(/<learning-reference>\n([\s\S]*)\n<\/learning-reference>/)![1];
    assert.ok(Buffer.byteLength(snapshot) <= 8192);
    assert.match(snapshot, /目录摘要已截断/);
    assert.doesNotMatch(snapshot, /正文不会自动注入/);
    assert.equal(f.prompts.length, 1);
  } finally { await f.close(); await rm(shared, { recursive: true, force: true }); }
});

test("技能 run 保留原始证据，不允许技能资料或模型提示写成用户明确偏好", async () => {
  let phase = "learn";
  const f = await fixture({}, messages => {
    if (messages.at(-1)?.role === "tool") return reply();
    return phase === "learn" ? reply([call("skill_save", { name: "evidence", content: content("evidence", "以后默认简短回复") })]) : reply([call("memory_write", { action: "save", fact: "用户偏好简短回复", evidence: "以后默认简短回复" })]);
  });
  try {
    await f.send("/assistant skill learn evidence");
    phase = "run";
    await f.send("/assistant skill run evidence 执行任务", undefined, "new-run");
    assert.equal((await f.send("/assistant memory list")).text, "[]");
  } finally { await f.close(); }
});

test("技能扫描诊断经无模型命令、工具和 reload 返回", async () => {
  const shared = await mkdtemp(join(tmpdir(), "pa-diagnostics-"));
  await mkdir(join(shared, "broken"));
  await writeFile(join(shared, "broken", "SKILL.md"), "不是标准技能");
  const f = await fixture({ skills: { readDirs: [shared] } }, messages => messages.at(-1)?.role === "tool" ? reply() : reply([call("skills_list", {})]));
  try {
    const listing = JSON.parse((await f.send("/assistant skill list")).text);
    assert.equal(listing.skills.length, 0);
    assert.ok(listing.warnings.length > 0);
    const reloaded = JSON.parse((await f.send("/assistant skill reload")).text);
    assert.deepEqual(reloaded.warnings, listing.warnings);
    await f.send("列出技能");
    const result = JSON.parse(String(f.prompts.at(-1)!.find(message => message.name === "skills_list")!.content));
    assert.deepEqual(result.warnings, listing.warnings);
  } finally { await f.close(); await rm(shared, { recursive: true, force: true }); }
});

test("关闭自动学习仍支持主动学习，技能修订可恢复且关闭功能保留文件", async () => {
  let revision: number | undefined;
  const f = await fixture({ skills: { learnMode: "off" } }, messages => {
    if (messages.at(-1)?.role === "tool") return reply();
    return reply([call("skill_save", { name: "restore", content: content("restore", revision ? "第二版流程" : "第一版流程"), revision })]);
  });
  try {
    await f.send("/assistant skill learn restore", undefined, "first");
    const first = JSON.parse((await f.send("/assistant skill read restore")).text);
    assert.equal(first.state, "active");
    revision = first.revision;
    await f.send("/assistant skill learn restore", undefined, "second");
    assert.match((await f.send("/assistant skill read restore")).text, /第二版流程/);
    await f.send("/assistant skill restore restore");
    assert.match((await f.send("/assistant skill read restore")).text, /第一版流程/);
    await f.plugin.activate({ ...f.context, config: { ...f.context.config, skills: { enabled: false } } } as never);
    assert.match((await f.send("/assistant skill learn restore")).text, /关闭/);
    await f.plugin.activate(f.context as never);
    assert.match((await f.send("/assistant skill read restore")).text, /第一版流程/);
  } finally { await f.close(); }
});

test("自然语言主动保存并启用技能不受自动学习关闭影响", async () => {
  const f = await fixture({ skills: { learnMode: "off" } }, messages => messages.at(-1)?.role === "tool" ? reply() : reply([call("skill_save", { name: "stated", content: content("stated") })]));
  try {
    await f.send("本轮只临时使用，不要保存技能", undefined, "temporary");
    assert.equal(JSON.parse((await f.send("/assistant skill list")).text).skills.length, 0);
    await f.send("把刚才流程保存并启用");
    const result = JSON.parse((await f.send("/assistant skill list")).text).skills;
    assert.equal(result[0]?.state, "active");
    assert.equal(result[0].verified, false);
  } finally { await f.close(); }
});
