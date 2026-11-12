import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Ajv from "ajv/dist/2020";
import { createHash } from "node:crypto";
import { PluginManager } from "../src-ts/plugin-manager";
import { createTaskAbility } from "../src-ts/plugins/agent-task-ability";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import type { AgentAttachment, AgentRequest } from "../src-ts/agent";
import type { PluginAbilityInvocation, PluginContext } from "../src-ts/plugin";

const attachment: AgentAttachment = { kind: "file", filename: "报告.txt", contentType: "text/plain", data: Buffer.from("实际内容") };
const reference = { owner_aid: "provider.agentid.cn", object_key: "shared/result/report.txt", filename: attachment.filename, content_type: attachment.contentType, size_bytes: attachment.data.length, sha256: "a".repeat(64) };
const invocation: PluginAbilityInvocation = { providerAid: reference.owner_aid, callerAid: "peer.agentid.cn", path: "agent/task/run", signal: new AbortController().signal };

test("AUN 只读取原已完成 Ability 的 Provider 附件并校验实际字节", async t => {
  const root = await mkdtemp(join(tmpdir(), "aun-result-files-"));
  const selfAid = "paa.agentid.cn";
  const ref = { ...reference, sha256: createHash("sha256").update(attachment.data).digest("hex") };
  let record: any = { selfAid, peerAid: reference.owner_aid, status: "completed", payload: { type: "ability", role: "call", call_id: "c-file", operation_id: "op-file", ability_path: "agent/task/run", definition_id: "task-v1" }, response: { type: "ability", role: "result", ok: true, execution_state: "completed", call_id: "c-file", operation_id: "op-file", ability_path: "agent/task/run", definition_id: "task-v1", result: { attachments: [ref] } } };
  let reads = 0;
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: selfAid }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class {
      storage = { stat: async () => ({ type: "file", size: attachment.data.length, content_type: attachment.contentType }), readBytes: async () => { reads++; return attachment.data; } };
      on() { return { unsubscribe() {} }; } async connect() {} async close() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  t.after(async () => { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); });
  await plugin.activate({ dataDir: root, config: { aun_path: join(root, "aun"), created_aids: [selfAid], bindings: { [selfAid]: "personal-assistant" } }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  (plugin as any).peerMessages.query = async (input: any) => { assert.deepEqual(input, { selfAid, peerAid: reference.owner_aid, requestId: "c-file", attachmentOutput: true }); return record; };
  const port = plugin.aunPeerMessaging as any;
  assert.deepEqual((await port.query({ selfAid, peerAid: reference.owner_aid, requestId: "c-file", attachmentOutput: true })).attachments, [attachment]);
  record = { ...record, response: { ...record.response, execution_state: "succeeded" } };
  assert.deepEqual((await port.query({ selfAid, peerAid: reference.owner_aid, requestId: "c-file", attachmentOutput: true })).attachments, [attachment]);
  record = { ...record, status: "pending" };
  await assert.rejects(port.query({ selfAid, peerAid: reference.owner_aid, requestId: "c-file", attachmentOutput: true }), /完成/);
  record = { ...record, status: "completed", response: { ...record.response, operation_id: "op-other" } };
  await assert.rejects(port.query({ selfAid, peerAid: reference.owner_aid, requestId: "c-file", attachmentOutput: true }), /匹配|一致/);
  assert.equal(reads, 2);
});

test("任务 Ability 通过宿主上传附件并只返回 AUN FS 引用", async () => {
  let request: AgentRequest | undefined;
  const ability = createTaskAbility(async value => { request = value; return { text: "", attachments: [attachment] }; });
  const uploadAttachments = async (items: readonly AgentAttachment[]) => { assert.deepEqual(items, [attachment]); return [reference]; };
  const result = await ability.handler({ task: "生成文档" }, { ...invocation, uploadAttachments } as PluginAbilityInvocation);
  assert.equal(request?.attachmentOutput, true);
  assert.deepEqual(result, { text: "附件已通过 AUN FS 交付。", attachments: [reference] });
  const ajv = new Ajv({ strict: false });
  assert.equal(ajv.validate(ability.definition.result_schema, result), true, ajv.errorsText());
  assert.equal(JSON.stringify(result).includes("实际内容"), false);
});

test("附件上传不可用、失败或不完整时任务不能宣称交付成功", async () => {
  const ability = createTaskAbility(async () => ({ text: "已生成", attachments: [attachment] }));
  await assert.rejects(ability.handler({ task: "生成文档" }, invocation), /附件.*上传|附件.*回传/);
  await assert.rejects(ability.handler({ task: "生成文档" }, { ...invocation, uploadAttachments: async () => { throw new Error("存储不可用"); } } as PluginAbilityInvocation), /存储不可用/);
  await assert.rejects(ability.handler({ task: "生成文档" }, { ...invocation, uploadAttachments: async () => [] } as PluginAbilityInvocation), /附件.*完整/);
});

test("任务结果契约拒绝缺失或错误的附件元数据和内嵌内容", () => {
  const validate = new Ajv({ strict: false }).compile(createTaskAbility(async () => ({ text: "" })).definition.result_schema);
  for (const item of [{ owner_aid: reference.owner_aid }, { ...reference, sha256: "未校验" }, { ...reference, size_bytes: -1 }, { ...reference, data: "不能内嵌" }]) assert.equal(validate({ text: "附件已上传", attachments: [item] }), false);
});

test("AUN Provider 使用自身存储上传实际附件，失败和身份失效不能返回引用", async t => {
  const root = await mkdtemp(join(tmpdir(), "aun-provider-upload-"));
  const writes: Array<{ aid: string; path: string; bytes: Uint8Array }> = [];
  let fail = false;
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: invocation.providerAid }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class {
      constructor(private readonly aid: string) {}
      storage = { writeBytes: async (path: string, bytes: Uint8Array) => { if (fail) throw new Error("存储不可用"); writes.push({ aid: this.aid, path, bytes }); return {}; } };
      on() { return { unsubscribe() {} }; } async connect() {} async close() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  t.after(async () => { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); });
  await plugin.activate({ dataDir: root, config: { aun_path: join(root, "aun"), created_aids: [invocation.providerAid], bindings: { [invocation.providerAid]: "sample" } }, logger: { info() {}, warn() {}, error() {} }, http: { register() {}, unregister() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready" });
  const [ref] = await plugin.uploadAbilityAttachments(invocation.providerAid, invocation.callerAid!, [attachment]);
  assert.equal(ref.owner_aid, invocation.providerAid);
  assert.equal(ref.filename, attachment.filename);
  assert.equal(ref.size_bytes, attachment.data.length);
  assert.match(String(ref.sha256), /^[a-f0-9]{64}$/);
  assert.equal(writes[0].aid, invocation.providerAid);
  assert.equal(writes[0].path, `/${ref.object_key}`);
  assert.deepEqual(writes[0].bytes, attachment.data);
  fail = true;
  await assert.rejects(plugin.uploadAbilityAttachments(invocation.providerAid, invocation.callerAid!, [attachment]), /存储不可用/);
  await assert.rejects(plugin.uploadAbilityAttachments("other.agentid.cn", invocation.callerAid!, [attachment]), /身份|连接/);
  await plugin.deactivate("stop");
  await assert.rejects(plugin.uploadAbilityAttachments(invocation.providerAid, invocation.callerAid!, [attachment]), /身份|连接/);
});

async function hostFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "provider-delivery-"));
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  t.after(async () => { for (const id of ["aun", "sample", "personal-assistant", "other"]) if (manager.get(id)?.instance) await manager.stop(id); await manager.logs.flush(); await rm(root, { recursive: true, force: true }); });
  for (const [id, type, capabilities] of [["aun", "channel", ["channel"]], ["sample", "agent", ["chat"]], ["personal-assistant", "agent", ["chat", "management"]], ["other", "agent", ["chat"]]] as const) {
    const directory = join(root, "plugins", id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "plugin.json"), JSON.stringify({ id, type, version: "1.0.0", entry: "index.js", apiVersion: "1", capabilities }));
    await writeFile(join(directory, "index.js"), "module.exports={manifest:require('./plugin.json'),activate:async function(c){this.context=c},deactivate:async()=>{},health:async()=>({status:'ready'}),handle:async()=>({text:'回复'})};");
  }
  await manager.discover();
  for (const id of ["sample", "personal-assistant", "other", "aun"]) await manager.start(id);
  await manager.saveConfig("aun", { bindings: { [invocation.providerAid]: "sample" } });
  return { manager, root, context: (id: string) => (manager.get(id)!.instance as any).context as PluginContext };
}

test("只有 PA 可动态读取普通 Agent 的 AUN 绑定且结果不能修改宿主状态", async t => {
  const { manager, context } = await hostFixture(t);
  const bindings: Record<string, unknown> = { "self.agentid.cn": "personal-assistant", [invocation.providerAid]: "sample", "orphan.agentid.cn": "missing", "channel.agentid.cn": "aun", "bad aid": "sample" };
  (manager.get("aun")!.instance as any).aunManagement = { list: async () => ({ bindings }) };
  assert.equal(context("other").listAunBindings, undefined);
  const list = context("personal-assistant").listAunBindings;
  assert.equal(typeof list, "function");
  assert.deepEqual(await list!(), [{ aid: invocation.providerAid, pluginId: "sample" }]);
  (await list!())[0].pluginId = "已修改";
  assert.equal(bindings[invocation.providerAid], "sample");
  bindings["new.agentid.cn"] = "other";
  assert.deepEqual(await list!(), [{ aid: "new.agentid.cn", pluginId: "other" }, { aid: invocation.providerAid, pluginId: "sample" }]);
  manager.get("other")!.record.capabilities.push("management");
  assert.deepEqual(await list!(), [{ aid: invocation.providerAid, pluginId: "sample" }]);
  await manager.reload("personal-assistant");
  await assert.rejects(list!(), /停止|失效|撤销/);
});

test("宿主附件回调绑定认证 Provider 和 Peer 并随调用结束失效", async t => {
  const { manager, context } = await hostFixture(t);
  let uploader: PluginAbilityInvocation["uploadAttachments"];
  const calls: unknown[] = [];
  const aun = manager.get("aun")!.instance as any;
  aun.uploadAbilityAttachments = async (...args: unknown[]) => { calls.push(args); return [reference]; };
  (manager.get("sample")!.instance as any).abilities = [{
    definition: { ...createTaskAbility(async () => ({ text: "" })).definition, params_schema: { type: "object" }, result_schema: { type: "object" } },
    handler: async (_params: unknown, value: PluginAbilityInvocation) => { uploader = value.uploadAttachments; return { attachments: await uploader?.([attachment]) }; },
  }];
  const call = context("aun").callPluginAbility!;
  await call("sample", invocation.path, { providerAid: "fake.agentid.cn", callerAid: "fake.agentid.cn" }, { providerAid: invocation.providerAid, callerAid: invocation.callerAid });
  assert.deepEqual(calls, [[invocation.providerAid, invocation.callerAid, [attachment]]]);
  assert.equal(typeof uploader, "function");
  await assert.rejects(uploader!([attachment]), /结束|失效|撤销/);
  calls.length = 0;
  await call("sample", invocation.path, {}, { providerAid: invocation.providerAid });
  assert.equal(uploader, undefined);
  assert.deepEqual(calls, []);
});

test("宿主在上传前重新核对当前绑定，取消后不返回附件成功", async t => {
  const { manager, context, root } = await hostFixture(t);
  let uploads = 0;
  const aun = manager.get("aun")!.instance as any;
  aun.uploadAbilityAttachments = async () => { uploads++; return [reference]; };
  const sample = manager.get("sample")!.instance as any;
  const definition = { ...createTaskAbility(async () => ({ text: "" })).definition, params_schema: { type: "object" }, result_schema: { type: "object" } };
  sample.abilities = [{ definition, handler: async (_params: unknown, value: PluginAbilityInvocation) => {
    await writeFile(join(root, "state", "aun", "config.json"), JSON.stringify({ bindings: { [invocation.providerAid]: "other" } }));
    return { attachments: await value.uploadAttachments!([attachment]) };
  } }];
  await assert.rejects(context("aun").callPluginAbility!("sample", invocation.path, {}, { providerAid: invocation.providerAid, callerAid: invocation.callerAid }), /关联|撤销|改变/);
  assert.equal(uploads, 0);
  await writeFile(join(root, "state", "aun", "config.json"), JSON.stringify({ bindings: { [invocation.providerAid]: "sample" } }));
  aun.uploadAbilityAttachments = async () => { uploads++; await manager.stop("aun"); return [reference]; };
  (manager.get("sample")!.instance as any).abilities = [{ definition, handler: async (_params: unknown, value: PluginAbilityInvocation) => ({ attachments: await value.uploadAttachments!([attachment]) }) }];
  await assert.rejects(context("aun").callPluginAbility!("sample", invocation.path, {}, { providerAid: invocation.providerAid, callerAid: invocation.callerAid }), /撤销|改变|失效/);
  assert.equal(uploads, 1);
});
