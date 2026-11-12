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
  return { catalog, options, call, sent, bindings, peerMessaging, complete: () => { completed = true; } };
}

test("聚合目录动态汇总本机与跨机 Provider，去重并隔离单个发现失败", async t => {
  const f = await fixture(t);
  const result = await f.call("agent/ability/list", {}) as any;
  assert.equal(result.providers.length, 3);
  const local = result.providers.find((item: any) => item.providerAid === localAid);
  assert.equal(local.pluginId, "doubao");
  assert.equal(local.abilities[0].name, contract.name);
  assert.equal(local.abilities[0].summary, contract.summary);
  assert.deepEqual(local.abilities[0].params_schema, contract.params_schema);
  assert.equal(result.providers.find((item: any) => item.providerAid === remoteAid).abilities[0].definition_id, contract.definition_id);
  assert.match(result.providers.find((item: any) => item.providerAid === "offline.agentid.cn").error.message, /超时/);
  f.bindings.push({ aid: "new.agentid.cn", pluginId: "workbuddy" });
  assert.equal((await f.catalog.list()).providers.length, 4);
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
