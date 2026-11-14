import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Ajv from "ajv/dist/2020";
import { AggregateAbilityCatalog } from "../src-ts/plugins/personal-assistant/aggregate-ability";
import { RemoteAbilityClient } from "../src-ts/plugins/personal-assistant/remote-ability";
import { PersonalAssistantPlugin } from "../src-ts/plugins/personal-assistant";
import { executeTool, stringifyToolResult } from "../src-ts/plugins/personal-assistant/tools";
import type { PluginAbilityInvocation } from "../src-ts/plugin";
import type { AunPeerMessageRecord, AunPeerMessagingPort } from "../src-ts/plugins/aun/peer-messaging";

const selfAid = "pa.agentid.cn", localAid = "doubao.agentid.cn", remoteAid = "dsh-linux.agentid.cn";
const contract = { path: "agent/task/run", name: "执行任务和返回文件", summary: "处理文档并通过 AUN FS 返回。", definition_id: "task-v1", detail_ref: "/ability/task.json", params_schema: { type: "object", required: ["task"], properties: { task: { type: "string" } }, additionalProperties: false }, result_schema: { type: "object" }, effects: ["state.write"], auth_required: true, require_confirm: true, allowed_modes: ["explicit"] };
const invocation: PluginAbilityInvocation = { providerAid: selfAid, callerAid: "devproj.agentid.cn", path: "agent/ability/list", signal: new AbortController().signal };

async function fixture(t: test.TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "pa-aggregate-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const bindings = [{ aid: localAid, pluginId: "doubao" }];
  const sent: Array<{ peer: string; payload: Record<string, unknown> }> = [];
  const records = new Map<string, AunPeerMessageRecord>();
  let completed = false;
  const readAunFile = async (aid: string, path: string) => {
    if (aid === "offline.agentid.cn") throw new Error("连接超时");
    return JSON.stringify(path.endsWith("index.json") ? { schema: "aun.ability.index.v1", publisher: aid, capabilities: [contract] } : contract);
  };
  const peerMessaging: AunPeerMessagingPort = {
    async send(input) {
      sent.push({ peer: input.peerAid, payload: input.payload });
      const record: AunPeerMessageRecord = { selfAid, peerAid: input.peerAid, requestId: String(input.payload.call_id), payload: input.payload, status: "pending", createdAt: Date.now(), expiresAt: Date.now() + 3600000 };
      if (input.payload.ability_path === "protocol/discover") {
        record.status = "completed";
        record.replies = [{ senderDeviceId: "device-real", receivedAt: Date.now(), payload: { ...input.payload, role: "result", ok: true, execution_state: "completed", result: { spec_version: "aid-ability/2", capabilities: [contract] } } }];
      }
      records.set(record.requestId, record);
      return record;
    },
    async query(input) {
      const record = records.get(input.requestId)!;
      if (!record) throw new Error("请求不存在");
      if (!completed || record.payload.ability_path === "protocol/discover") return record;
      return { ...record, status: "completed", response: { ...record.payload, role: "result", ok: true, execution_state: "completed", result: { text: "已完成", attachments: [{ owner_aid: input.peerAid, object_key: "shared/report.docx", filename: "报告.docx" }] } } };
    },
  };
  const client = new RemoteAbilityClient({ selfAid, readAunFile, peerMessaging });
  const options = { selfAid, dataDir, client, listBindings: async () => bindings, providerAids: [remoteAid, localAid, "offline.agentid.cn"] };
  const catalog = new AggregateAbilityCatalog(options);
  const call = (path: string, params: unknown, context = invocation, target = catalog) => target.abilities.find(item => item.definition.path === path)!.handler(params, { ...context, path });
  return { catalog, options, call, sent, bindings, peerMessaging, readAunFile, complete: () => { completed = true; } };
}

test("自然语言 Ability 结果附件随最终回复交付，重复查询去重且后续聊天不重发", async t => {
  const f = await fixture(t);
  f.complete();
  const attachment = { kind: "file" as const, filename: "报告.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: Buffer.from("只交给通道的文件正文") };
  let reads = 0, round = 0;
  const inputs: any[] = [];
  const query = f.peerMessaging.query;
  f.peerMessaging.query = async (input: any) => {
    const record = await query(input);
    if (!input.attachmentOutput) return record;
    reads++;
    assert.equal(input.selfAid, selfAid);
    assert.equal(input.peerAid, localAid);
    assert.ok(f.sent.some(item => item.payload.call_id === input.requestId));
    return { ...record, attachments: [attachment] };
  };
  const plugin = new PersonalAssistantPlugin({ fetch: async (_input, init) => {
    const input = JSON.parse(String(init?.body)); inputs.push(input); round++;
    let message: any = { role: "assistant", content: "完成", tool_calls: [] };
    if (round === 1) message = { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "ability_call", arguments: JSON.stringify({ providerAid: localAid, path: contract.path, definition_id: contract.definition_id, params: { task: "生成文档" } }) } }] };
    if (round === 2 || round === 3) {
      const receipt = JSON.parse(input.messages.at(-1).content);
      message = { role: "assistant", tool_calls: [{ id: `query-${round}`, type: "function", function: { name: "ability_request_get", arguments: JSON.stringify({ providerAid: localAid, requestId: receipt.requestId }) } }] };
    }
    return new Response(JSON.stringify({ choices: [{ message }] }));
  } });
  await plugin.activate({ dataDir: f.options.dataDir, config: { endpoint: "https://example.test/v1/chat/completions", model: "test", selfAid, allowedPeers: [], allowedAgents: [] }, readAunFile: f.readAunFile, aunPeerMessaging: f.peerMessaging, listAunBindings: f.options.listBindings } as never);
  t.after(() => plugin.deactivate("stop"));
  const management = { getCaller: async () => ({ channel: "aun", peerId: invocation.callerAid! }) };
  const response = await plugin.handle({ task: "生成文档", sessionId: "file-session", management } as never);
  assert.deepEqual(response.attachments, [attachment]);
  assert.equal(reads, 1);
  assert.equal(f.sent.filter(item => item.payload.ability_path === contract.path).length, 1);
  assert.match(inputs.at(-1).messages.at(-1).content, /附件.*最终回复/);
  assert.doesNotMatch(JSON.stringify(inputs), /只交给通道的文件正文/);
  assert.equal((await plugin.handle({ task: "谢谢", sessionId: "file-session", management } as never)).attachments, undefined);
});

test("附件读取失败保留原业务结果，查询原请求可重试而不重发任务", async t => {
  const f = await fixture(t); f.complete();
  const caller = { channel: "aun" as const, peerId: invocation.callerAid! };
  const pending = await f.catalog.call(localAid, contract.path, { task: "生成文件" }, caller, contract.definition_id);
  let reads = 0, collected = 0;
  const readQuery = f.peerMessaging.query;
  f.peerMessaging.query = async (input: any) => {
    const record = await readQuery(input);
    if (!input.attachmentOutput) return record;
    if (++reads === 1) throw new Error("文件下载连接中断");
    return { ...record, attachments: [{ kind: "file", filename: "报告.txt", contentType: "text/plain", data: Buffer.from("正文") }] };
  };
  const runtime = { selfAid, abilityCatalog: f.catalog, remoteAbility: f.options.client, peerMessaging: f.peerMessaging, onAttachments: () => { collected++; }, deliveredAttachmentRequests: new Set<string>() };
  const query = () => executeTool("ability_request_get", { providerAid: localAid, requestId: pending.requestId }, { getCaller: async () => caller } as never, [], runtime) as Promise<any>;
  const failed = await query();
  assert.equal(failed.status, "completed");
  assert.equal(failed.requestId, pending.requestId);
  assert.equal(failed.attachmentDelivery.status, "failed");
  assert.equal(failed.attachmentDelivery.code, "PA_ABILITY_ATTACHMENT_READ_FAILED");
  const succeeded = await query();
  assert.equal(succeeded.attachmentDelivery.status, "collected");
  assert.equal(collected, 1);
  assert.equal(reads, 2);
  assert.equal(f.sent.filter(item => item.payload.ability_path === contract.path).length, 1);
});

test("插件模型误用宿主原生工具时纠正一次并查询原任务，不重复生成文件", async t => {
  const f = await fixture(t);
  const attachment = { kind: "file" as const, filename: "报告.txt", contentType: "text/plain", data: Buffer.from("已生成的文件") };
  const query = f.peerMessaging.query;
  f.peerMessaging.query = async input => ({ ...await query(input), ...(input.attachmentOutput ? { attachments: [attachment] } : {}) });
  let round = 0, requestId = "", saved: any[] = [];
  const plugin = new PersonalAssistantPlugin();
  await plugin.activate({ dataDir: f.options.dataDir, config: { modelProvider: "plugin", modelPlugin: "claude-cli", selfAid, allowedPeers: [], allowedAgents: [] }, readAunFile: f.readAunFile, aunPeerMessaging: f.peerMessaging, listAunBindings: f.options.listBindings, callModelProvider: async (_id: string, request: any) => {
    const { messages } = JSON.parse(request.prompt); round++;
    let message: any = { role: "assistant", content: "完成", tool_calls: [] };
    if (round === 1) message.tool_calls = [{ id: "generate", type: "function", function: { name: "ability_call", arguments: JSON.stringify({ providerAid: localAid, path: contract.path, definition_id: contract.definition_id, params: { task: "生成文件" } }) } }];
    if (round === 2) { requestId = JSON.parse(messages.at(-1).content).requestId; message.content = "Error: No such tool available: ability_request_get"; }
    if (round === 3) {
      assert.match(messages[0].content, /宿主.*tool_calls/);
      assert.match(messages[0].content, /原请求.*不要重新/);
      f.complete();
      message.tool_calls = [{ id: "query-original", type: "function", function: { name: "ability_request_get", arguments: JSON.stringify({ providerAid: localAid, requestId }) } }];
    }
    assert.ok(round <= 4);
    return { text: JSON.stringify(message) };
  } } as never);
  (plugin as any).client.config.sessionMemory = { load: async () => [], save: async (_id: string, messages: any[]) => { saved = messages; } };
  t.after(() => plugin.deactivate("stop"));
  const response = await plugin.handle({ task: "生成文件", sessionId: "correction-session", management: { getCaller: async () => ({ channel: "aun", peerId: invocation.callerAid! }) } } as never);
  assert.equal(round, 4);
  assert.deepEqual(response.attachments, [attachment]);
  assert.equal(f.sent.filter(item => item.payload.ability_path === contract.path).length, 1);
  assert.ok(saved.length > 0);
  assert.equal(saved.some(message => message.role === "system"), false);
  assert.ok(JSON.stringify(saved).includes(requestId));
});

test("聚合目录动态汇总本机与跨机 Provider，去重并隔离单个发现失败", async t => {
  const f = await fixture(t);
  const result = await f.call("agent/ability/list", {}) as any;
  assert.equal(result.providers.length, 3);
  const local = result.providers.find((item: any) => item.providerAid === localAid);
  assert.equal(local.pluginId, "doubao");
  assert.equal(local.abilities[0].name, contract.name);
  assert.equal(local.abilities[0].summary, contract.summary);
  assert.equal(local.abilities[0].params_schema, undefined);
  assert.equal(local.abilities[0].detail_ref, contract.detail_ref);
  assert.equal(result.providers.find((item: any) => item.providerAid === remoteAid).abilities[0].definition_id, contract.definition_id);
  assert.match(result.providers.find((item: any) => item.providerAid === "offline.agentid.cn").error.message, /超时/);
  f.bindings.push({ aid: "new.agentid.cn", pluginId: "workbuddy" });
  assert.equal((await f.catalog.list()).providers.length, 4);
});

test("聚合目录列表只读取轻量摘要，完整契约留给选中的 Provider", async t => {
  const f = await fixture(t);
  const client = f.options.client as any;
  let summaries = 0, fullDiscoveries = 0;
  client.summarize = async (aid: string) => {
    summaries++;
    if (aid === "offline.agentid.cn") throw new Error("连接超时");
    return [{ path: contract.path, name: contract.name, summary: contract.summary, definition_id: contract.definition_id, effects: contract.effects, auth_required: true, require_confirm: true }];
  };
  const discover = client.discover.bind(client);
  client.discover = async (...args: unknown[]) => { fullDiscoveries++; return discover(...args); };
  const result = await f.catalog.list();
  assert.equal(result.providers.length, 3);
  assert.equal(summaries, 3);
  assert.equal(fullDiscoveries, 0);
  assert.equal(result.providers.find(item => item.providerAid === localAid)?.abilities[0].params_schema, undefined);
});

test("聚合调用使用真实 Provider 与精确契约，pending 查询不重发且只允许原 Peer", async t => {
  const f = await fixture(t);
  const pending = await f.call("agent/ability/call", { providerAid: remoteAid, path: contract.path, definition_id: contract.definition_id, params: { task: "生成报告" } }) as any;
  assert.equal(pending.status, "pending");
  assert.equal(pending.providerAid, remoteAid);
  const business = () => f.sent.filter(item => item.payload.ability_path === contract.path);
  assert.equal(business().length, 1);
  assert.equal(business()[0].peer, remoteAid);
  assert.equal(business()[0].payload.definition_id, contract.definition_id);
  await assert.rejects(f.call("agent/ability/request", { providerAid: remoteAid, requestId: pending.requestId }, { ...invocation, callerAid: "other.agentid.cn" }), /不属于|不存在/);
  f.complete();
  const reloaded = new AggregateAbilityCatalog(f.options);
  const result = await f.call("agent/ability/request", { providerAid: remoteAid, requestId: pending.requestId }, invocation, reloaded) as any;
  assert.equal(result.status, "completed");
  assert.equal(result.result.attachments[0].owner_aid, remoteAid);
  assert.equal(business().length, 1);
});

test("聚合调用拒绝过时契约、未登记 Provider 和自身循环", async t => {
  const f = await fixture(t);
  for (const [providerAid, definition_id, reason] of [[remoteAid, "old-v0", /契约.*变更|definition_id/], ["unknown.agentid.cn", contract.definition_id, /未登记/], [selfAid, contract.definition_id, /自身|未登记/]] as const) {
    await assert.rejects(f.call("agent/ability/call", { providerAid, path: contract.path, definition_id, params: { task: "处理文档" } }), reason);
  }
  assert.equal(f.sent.filter(item => item.payload.ability_path === contract.path).length, 0);
});

test("聚合入口复用 Peer 与 Provider 白名单，旧调用取消后不能再发送", async t => {
  const f = await fixture(t);
  const limited = new AggregateAbilityCatalog({ ...f.options, allowedPeers: [invocation.callerAid!], allowedProviders: [localAid], allowedAgents: ["doubao"] });
  assert.deepEqual((await limited.list()).providers.map(item => item.providerAid), [localAid]);
  await assert.rejects(f.call("agent/ability/list", {}, { ...invocation, callerAid: "other.agentid.cn" }, limited), /权限|白名单/);
  await assert.rejects(f.call("agent/ability/list", {}, { ...invocation, callerAid: undefined }), /身份/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.call("agent/ability/list", {}, { ...invocation, signal: controller.signal }), /abort/i);
  assert.equal(f.sent.length, 0);
});

test("三个聚合 Ability 契约可以编译并拒绝缺少精确 definition_id 的调用", async t => {
  const f = await fixture(t), ajv = new Ajv({ strict: false });
  assert.deepEqual(f.catalog.abilities.map(item => item.definition.path), ["agent/ability/list", "agent/ability/call", "agent/ability/request"]);
  for (const item of f.catalog.abilities) { ajv.compile(item.definition.params_schema); ajv.compile(item.definition.result_schema); }
  await assert.rejects(f.call("agent/ability/call", { providerAid: remoteAid, path: contract.path, params: { task: "文档" } }), /参数|definition_id/);
  assert.equal(f.sent.length, 0);
});

test("模型工具和公开入口使用同一 Peer 归属，不能读取其他 Peer 的结果", async t => {
  const f = await fixture(t);
  const pending = await f.call("agent/ability/call", { providerAid: remoteAid, path: contract.path, definition_id: contract.definition_id, params: { task: "生成报告" } }) as any;
  const runtime = { remoteAbility: f.options.client, abilityCatalog: f.catalog } as never;
  const management = (peerId: string) => ({ getCaller: async () => ({ channel: "aun", peerId }) }) as never;
  await assert.rejects(executeTool("ability_request_get", { providerAid: remoteAid, requestId: pending.requestId }, management("other.agentid.cn"), [], runtime), /不属于|不存在/);
  f.complete();
  assert.equal((await executeTool("ability_request_get", { providerAid: remoteAid, requestId: pending.requestId }, management(invocation.callerAid!), [], runtime) as any).status, "completed");
  const modelCall = await executeTool("ability_call", { providerAid: "outside.agentid.cn", path: contract.path, definition_id: contract.definition_id, params: { task: "继续工作" } }, management(invocation.callerAid!), [], runtime) as any;
  assert.equal((await executeTool("ability_request_get", { providerAid: "outside.agentid.cn", requestId: modelCall.requestId }, management(invocation.callerAid!), [], runtime) as any).status, "completed");
  await assert.rejects(executeTool("ability_request_get", { providerAid: remoteAid, requestId: pending.requestId }, {} as never, [], runtime), /身份|调用者/);
});

test("业务调用发出前保存归属，等待取消后重载仍可查询且不会重发", async t => {
  const f = await fixture(t), controller = new AbortController();
  const send = f.peerMessaging.send.bind(f.peerMessaging);
  f.peerMessaging.send = async input => {
    const record = await send(input);
    if (input.payload.ability_path === contract.path) {
      controller.abort();
      return new Promise(() => undefined);
    }
    return record;
  };
  await assert.rejects(f.call("agent/ability/call", { providerAid: remoteAid, path: contract.path, definition_id: contract.definition_id, params: { task: "生成报告" } }, { ...invocation, signal: controller.signal }), /abort/i);
  const business = f.sent.filter(item => item.payload.ability_path === contract.path);
  assert.equal(business.length, 1);
  f.complete();
  const result = await f.call("agent/ability/request", { providerAid: remoteAid, requestId: business[0].payload.call_id }, invocation, new AggregateAbilityCatalog(f.options)) as any;
  assert.equal(result.status, "completed");
  assert.equal(f.sent.filter(item => item.payload.ability_path === contract.path).length, 1);
});

test("PA 没有配置模型仍公开聚合能力，模型工具复用目录且重载后旧入口失效", async t => {
  const f = await fixture(t), plugin = new PersonalAssistantPlugin();
  t.after(() => plugin.deactivate("stop"));
  await plugin.activate({ dataDir: f.options.dataDir, config: { selfAid, allowedPeers: [], allowedAgents: [], abilityProviderAids: [remoteAid] }, listAunBindings: f.options.listBindings } as never);
  assert.equal((await plugin.health()).status, "ready");
  assert.equal(plugin.abilities.length, 3);
  const list = plugin.abilities[0];
  await plugin.deactivate("reload");
  assert.equal(plugin.abilities.length, 0);
  await assert.rejects(list.handler({}, invocation), /abort|停止|失效/i);
  const modelList = await executeTool("ability_list", {}, {} as never, [], { abilityCatalog: f.catalog }) as any;
  assert.deepEqual(modelList.providers.map((item: any) => item.providerAid), (await f.catalog.list()).providers.map(item => item.providerAid));
  await assert.rejects(executeTool("ability_list", {}, {} as never), /聚合|selfAid/);
});

test("模型聚合目录先返回全部能力用途，再按 Provider 获取完整契约，避免大目录截断丢失目标", async () => {
  const providers = Array.from({ length: 7 }, (_, index) => ({
    providerAid: `desktop-${index}.agentid.cn`, pluginId: `desktop-${index}`,
    abilities: Array.from({ length: 10 }, (_, ability) => ({ ...contract, path: `agent/action-${ability}/run`,
      params_schema: { type: "object", description: "完整参数契约".repeat(200) }, result_schema: { type: "object", description: "完整结果契约".repeat(200) } })),
  }));
  const catalog = { list: async () => ({ providers }) };
  assert.ok(JSON.stringify(providers).length > 64_000);
  const result = await executeTool("ability_list", {}, {} as never, [], { abilityCatalog: catalog as never }) as any;
  const parsed = JSON.parse(stringifyToolResult(result));
  assert.equal(parsed.providers.length, 7);
  for (const [index, provider] of parsed.providers.entries()) {
    assert.equal(provider.providerAid, providers[index].providerAid);
    assert.equal(provider.abilities.length, 10);
    for (const entry of provider.abilities) {
      assert.equal(entry.name, contract.name);
      assert.equal(entry.summary, contract.summary);
      assert.equal(entry.definition_id, contract.definition_id);
      assert.equal(entry.require_confirm, true);
      assert.equal(entry.params_schema, undefined);
      assert.equal(entry.result_schema, undefined);
    }
  }
  assert.match(parsed.next, /ability_discover/);
  assert.ok(providers[0].abilities[0].params_schema.description, "模型摘要不能修改公开目录中的原始契约");
});
