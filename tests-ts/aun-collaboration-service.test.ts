import type { AgentAttachment } from "../src-ts/agent";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { AunCollaborationService } from "../src-ts/plugins/aun/collaboration-service";
import { CollaborationContextStore, type CollaborationSessionHandle } from "../src-ts/plugins/aun/collaboration-context";
import { AunPeerMessagingStore, type AunPeerMessageRequest, type AunPeerMessagingPort, type AunPeerMessageRecord } from "../src-ts/plugins/aun/peer-messaging";

type Json = Record<string, any>;
const selfAid = "desktop.agentid.cn", managerAid = "manager.agentid.cn", provider = "provider.agentid.cn", abilityPath = "agent/task/run";
const definition = { path: abilityPath, definition_id: "task-v1", name: "文字任务", summary: "处理文字", effects: ["state.write"], auth_required: true, require_confirm: false, allowed_modes: ["explicit"],
  params_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  result_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } };
const capability = { ...definition, detail_ref: `${provider}:/ability/task.json` };
const catalog = { bridgeAid: managerAid, taskCommand: "管理命令", commands: ["管理说明"], agents: [{ id: "workbuddy", displayName: "工作助理", status: "ready", callable: true,
  aids: [provider, "other.agentid.cn"], abilities: [{ path: abilityPath, name: "文字任务", summary: "处理文字", detail: "内部说明" }], abilityStatus: "known", reason: "已就绪", internal: "内部资料" }] };
async function fixture(options: { attachments?: Json[]; attachmentError?: boolean; contractError?: boolean; catalogText?: string; onSend?: (input: AunPeerMessageRequest, record: AunPeerMessageRecord) => void; onQuery?: (input: { requestId: string; attachmentOutput?: boolean }) => void; unknown?: boolean; queryMessage?: (requestId: string) => Promise<AunPeerMessageRecord | undefined> } = {}) {
  assert.ok(process.env.TMPDIR, "专项测试须设置当前会话 TMPDIR");
  const dataDir = await mkdtemp(join(process.env.TMPDIR, "aun-collaboration-")), instance = {};
  const bindings = [{ pluginId: "workbuddy", instance, selfAid, managerAid, bindingVersion: "one" }];
  const contexts = new CollaborationContextStore(() => bindings);
  const issue = (session: string) => contexts.issue(instance, { pluginId: "workbuddy", nativeSessionId: session, toolCallId: "tool-one" });
  const handle = issue("first"), sends: AunPeerMessageRequest[] = [], queries: string[] = [];
  const store = await AunPeerMessagingStore.open(join(dataDir, "peer.json"));
  const attachmentQueries: string[] = [];
  const selectedDefinition = options.attachments ? { ...definition, result_schema: { type: "object", properties: { text: { type: "string" }, attachments: { type: "array" } }, required: ["text", "attachments"], additionalProperties: false } } : definition;
  const selectedCapability = { ...capability, result_schema: selectedDefinition.result_schema };
  const port: AunPeerMessagingPort = {
    async send(input) {
      sends.push(structuredClone(input));
      if (options.unknown && input.payload.type === "ability" && input.payload.ability_path !== "protocol/discover") throw new Error("受控发送状态未知");
      const result = await store.send({ ...input, waitMs: 0 }, async params => {
        assert.equal(params.encrypt, true);
        const payload = input.payload;
        const reply = payload.type === "text" ? { type: "text", request_id: input.requestId, thread_id: payload.thread_id, text: options.catalogText ?? JSON.stringify(catalog) }
          : { type: "ability", role: "result", call_id: payload.call_id, operation_id: payload.operation_id, ability_path: payload.ability_path, definition_id: payload.definition_id,
            ok: true, execution_state: "completed", result: payload.ability_path === "protocol/discover"
              ? { protocol: { spec_version: "aid-ability/2", agent_bridge_collaboration: { versions: [1] } }, capabilities: [selectedCapability] } : { text: "已完成", ...(options.attachments ? { attachments: options.attachments } : {}) } };
        await store.accept(selfAid, { from: input.peerAid, to: selfAid, encrypted: true, sender_device_id: "device-one", payload: reply });
        return { status: "delivered" };
      });
      // 在线发现的收集窗口结束后才能生成可供调用的证据。
      if (input.payload.ability_path === "protocol/discover") result.status = "completed";
      options.onSend?.(input, result);
      return result;
    },
    async query(input) {
      queries.push(input.requestId);
      const record = await store.query(input);
      if (input.attachmentOutput) {
        attachmentQueries.push(input.requestId);
        if (options.attachmentError) throw new Error("受控附件下载失败");
        record.attachments = [{ kind: "file", filename: "result.txt", contentType: "text/plain", data: Buffer.from("受控文件内容") }];
      }
      options.onQuery?.(input);
      return record;
    },
  };
  const create = (current: CollaborationSessionHandle = handle, readContext = () => contexts.read(current)) => new AunCollaborationService({ dataDir, readContext, peerMessaging: port,
    queryMessage: options.queryMessage, readAunFile: async (aid, path, readOptions) => {
      assert.equal(aid, provider); assert.equal(readOptions?.sourceAid, selfAid);
      if (path === "/.well-known/ability/index.json") return JSON.stringify({ schema: "aun.ability.index.v2", publisher: provider, capabilities: [selectedCapability] });
      assert.equal(path, "/ability/task.json"); return JSON.stringify(options.contractError ? { ...selectedDefinition, definition_id: "task-v2" } : selectedDefinition);
    } });
  return { service: create(), create, contexts, bindings, handle, issue, sends, queries, attachmentQueries, store, cleanup: () => rm(dataDir, { recursive: true, force: true }) };
}

test("固定自身身份并严格限制六动作字段，不接受身份、管理或文件参数", async () => {
  const f = await fixture();
  try {
    const own = await f.service.execute({ action: "self" });
    assert.equal(own.ok, true); assert.equal(own.data.selfAid, selfAid);
    assert.equal(own.data.pluginId, "workbuddy"); assert.equal(own.data.bindingVersion, "one");
    for (const input of [{ action: "self", selfAid }, { action: "catalog", text: "普通文本" }, { action: "info", providerAid: provider },
      { action: "call", providerAid: provider, abilityPath, discoveryId: "found-one", params: {}, paramsFile: "fixture.json" },
      { action: "discover", providerAid: [provider, "other.agentid.cn"] }]) {
      const reply = await f.service.execute(input);
      assert.equal(reply.ok, false); assert.equal(reply.data.code, "COLLABORATION_INPUT_INVALID");
      assert.doesNotMatch(JSON.stringify(reply), /mab aun|--self|--params-file/);
    }
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("目录固定加密文本与双重关联，pending 文本账本的有效 JSON 仍完成并只返回白名单", async () => {
  const f = await fixture();
  try {
    const reply = await f.service.execute({ action: "catalog" });
    assert.equal(reply.ok, true);
    const input = f.sends[0];
    assert.equal(input.selfAid, selfAid); assert.equal(input.peerAid, managerAid);
    assert.equal(input.payload.text, "/ablist --json");
    assert.equal(input.payload.request_id, input.requestId); assert.equal(input.payload.thread_id, input.requestId);
    assert.equal((await f.store.query({ selfAid, peerAid: managerAid, requestId: input.requestId! })).status, "pending");
    assert.deepEqual(reply.data.agents, [{ id: "workbuddy", displayName: "工作助理", status: "ready", callable: true, aids: [provider, "other.agentid.cn"],
      abilities: [{ path: abilityPath, name: "文字任务", summary: "处理文字" }], abilityStatus: "known", reason: "已就绪" }]);
    assert.equal(reply.data.bridgeAid, managerAid); assert.equal(typeof reply.data.observedAt, "number");
    assert.doesNotMatch(JSON.stringify(reply), /taskCommand|commands|internal|管理命令|内部/);
    const restored = await f.create().execute({ action: "result", requestId: reply.data.request_id });
    assert.equal(restored.ok, true); assert.equal(f.sends.length, 1);
    const foreign = await f.create(f.issue("second")).execute({ action: "result", requestId: reply.data.request_id });
    assert.equal(foreign.ok, false); assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("目录及原请求查询保留管理员实际 CDP 地址，仅透传连接白名单", async () => {
  for (const port of [62660, 55868]) {
    const connection = { transport: "cdp", host: "127.0.0.1", port };
    const f = await fixture({ catalogText: JSON.stringify({ ...catalog, agents: [{ ...catalog.agents[0], connection: { ...connection, internal: "内部资料" } }] }) });
    try {
      const reply = await f.service.execute({ action: "catalog" });
      assert.equal(reply.ok, true);
      assert.deepEqual((reply.data.agents as Json[])[0].connection, connection);
      const restored = await f.create().execute({ action: "result", requestId: reply.data.request_id });
      assert.deepEqual((restored.data.agents as Json[])[0].connection, connection);
      assert.doesNotMatch(JSON.stringify(reply), /内部资料/);
      assert.equal(f.sends.length, 1, "查询原请求不能重新发送目录请求");
    } finally { await f.cleanup(); }
  }
});

test("目录拒绝错误帮助、错误管理员与关联，保留原请求而不透传帮助", async () => {
  for (const options of [{ catalogText: JSON.stringify({ error: "无权限", commands: ["管理命令"] }) },
    { catalogText: JSON.stringify({ ...catalog, bridgeAid: "other.agentid.cn" }) },
    { onSend(_input: AunPeerMessageRequest, record: AunPeerMessageRecord) { record.peerAid = "other.agentid.cn"; } },
    { onSend(_input: AunPeerMessageRequest, record: AunPeerMessageRecord) { record.response!.thread_id = "different-topic"; } }]) {
    const f = await fixture(options);
    try {
      const reply = await f.service.execute({ action: "catalog" });
      assert.equal(reply.ok, false); assert.equal(reply.data.code, "COLLABORATION_CATALOG_INVALID");
      assert.equal(typeof reply.data.request_id, "string"); assert.doesNotMatch(JSON.stringify(reply), /管理命令|commands|mab aun/);
    } finally { await f.cleanup(); }
  }
});

test("目录不把无效连接地址当成实际监听端口", async () => {
  for (const connection of [null, { transport: "cdp", host: "127.0.0.1", port: 0 }, { transport: "cdp", host: "127.0.0.1", port: "62660" }]) {
    const f = await fixture({ catalogText: JSON.stringify({ ...catalog, agents: [{ ...catalog.agents[0], connection }] }) });
    try {
      const reply = await f.service.execute({ action: "catalog" });
      assert.equal(reply.ok, false);
      assert.equal(reply.data.code, "COLLABORATION_CATALOG_INVALID");
    } finally { await f.cleanup(); }
  }
});

test("发现、契约、设备与结果按同 AID 原生会话隔离，恢复会话可查询", async () => {
  const f = await fixture();
  try {
    const discovery = await f.service.execute({ action: "discover", providerAid: provider, abilityPath });
    assert.equal(discovery.ok, true); assert.deepEqual(discovery.data.definition, definition);
    assert.doesNotMatch(JSON.stringify(discovery), /next_command|mab aun/);
    const discoveryId = discovery.data.discovery_id;
    const devices = await f.service.execute({ action: "devices", providerAid: provider, abilityPath, discoveryId });
    assert.equal(devices.ok, true); assert.equal((devices.data.devices as Json[])[0].device_id, "device-one");
    const other = f.create(f.issue("second"));
    assert.equal((await other.execute({ action: "devices", providerAid: provider, abilityPath, discoveryId })).ok, false);
    const called = await f.service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId, params: { text: "受控文字任务" } });
    assert.equal(called.ok, true); assert.equal(f.sends.length, 2);
    assert.ok(f.sends[1].payload.agent_bridge_collaboration);
    assert.equal((await other.execute({ action: "result", requestId: called.data.request_id })).ok, false);
    assert.equal((await f.create().execute({ action: "result", requestId: called.data.request_id })).ok, true);
    assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

test("发送未知后保留原 requestId，result 只查询且隐藏管理 CLI 指令", async () => {
  const f = await fixture({ unknown: true });
  try {
    const found = await f.service.execute({ action: "discover", providerAid: provider });
    const called = await f.service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId: found.data.discovery_id, params: { text: "受控文字任务" } });
    assert.equal(called.ok, false); assert.equal(called.data.code, "EXECUTION_UNKNOWN");
    assert.equal(typeof called.data.request_id, "string"); assert.doesNotMatch(JSON.stringify(called), /mab aun|next_command/);
    const queried = await f.create().execute({ action: "result", requestId: called.data.request_id });
    assert.equal(queried.data.request_id, called.data.request_id); assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

test("绑定变化撤销旧上下文，操作开始及返回前均核验", async () => {
  const f = await fixture({ onSend() { f.bindings[0].bindingVersion = "changed"; } });
  try {
    const catalogReply = await f.service.execute({ action: "catalog" });
    assert.equal(catalogReply.ok, false); assert.equal(catalogReply.data.code, "COLLABORATION_CONTEXT_EXPIRED");
    assert.equal(catalogReply.data.request_id, f.sends[0].requestId);
    assert.notEqual(catalogReply.data.sent, false);
    assert.equal(catalogReply.data.may_have_executed, true);
    assert.deepEqual(catalogReply.data.next_action, { action: "result", requestId: f.sends[0].requestId, resend_allowed: false });
    assert.equal(catalogReply.data.agents, undefined); assert.equal(catalogReply.attachments, undefined);
    assert.match(catalogReply.message, /恢复同一原绑定及原会话范围后查询/);
    assert.match(catalogReply.message, /已解绑或改绑时由运维按原身份账本核对，勿重新派发/);
    assert.equal((await f.service.execute({ action: "self" })).ok, false);
    const beforeSend = await f.service.execute({ action: "discover", providerAid: provider });
    assert.equal(beforeSend.data.sent, false); assert.equal(beforeSend.data.request_id, undefined); assert.equal(f.sends.length, 1);
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});


test("同一管理员的关联目录回包必须一致，字段类型不符时拒绝而不转交对象", async () => {
  for (const options of [{ catalogText: JSON.stringify({ ...catalog, agents: [{ ...catalog.agents[0], reason: { text: "普通对象" } }] }) },
    { onSend(_input: AunPeerMessageRequest, record: AunPeerMessageRecord) { record.replies!.push({ ...record.replies![0], payload: { ...record.response, text: JSON.stringify({ ...catalog, agents: [] }) } }); } }]) {
    const f = await fixture(options);
    try {
      const reply = await f.service.execute({ action: "catalog" });
      assert.equal(reply.ok, false); assert.equal(reply.data.code, "COLLABORATION_CATALOG_INVALID");
    } finally { await f.cleanup(); }
  }
});


test("已完成附件通过原请求受控下载返回独立附件，正文不包含二进制", async () => {
  const refs = [{ owner_aid: provider, object_key: "collaboration/result.txt", filename: "result.txt", content_type: "text/plain" }];
  const f = await fixture({ attachments: refs });
  try {
    const found = await f.service.execute({ action: "discover", providerAid: provider });
    const called = await f.service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId: found.data.discovery_id, params: { text: "受控文件任务" } });
    assert.equal(called.ok, true); assert.equal(called.data.attachment_state, "downloaded");
    const attachments = (called as typeof called & { attachments?: AgentAttachment[] }).attachments;
    assert.equal(attachments?.[0].filename, "result.txt"); assert.equal(Buffer.from(attachments![0].data).toString(), "受控文件内容");
    assert.doesNotMatch(JSON.stringify(called.data), /受控文件内容/);
    assert.deepEqual(f.attachmentQueries, [called.data.request_id]); assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

test("附件归属错误或下载失败保留生成成功与原请求，查询不重跑生成任务", async () => {
  for (const [owner, attachmentError] of [["other.agentid.cn", false], [provider, true]] as const) {
    const f = await fixture({ attachmentError, attachments: [{ owner_aid: owner, object_key: "collaboration/result.txt", filename: "result.txt" }] });
    try {
      const found = await f.service.execute({ action: "discover", providerAid: provider });
      const called = await f.service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId: found.data.discovery_id, params: { text: "受控文件任务" } });
      assert.equal(called.ok, false); assert.equal(called.data.business_ok, true); assert.equal(called.data.result_validated, true);
      assert.equal(called.data.attachment_state, "failed"); assert.equal(called.data.code, "COLLABORATION_ATTACHMENT_FAILED");
      const queried = await f.create().execute({ action: "result", requestId: called.data.request_id });
      assert.equal(queried.data.request_id, called.data.request_id); assert.equal(f.sends.length, 2);
    } finally { await f.cleanup(); }
  }
});


test("新建可信上下文服务可恢复原会话范围，发现后契约失败仍保留发现原请求", async () => {
  const f = await fixture();
  try {
    const calledCatalog = await f.service.execute({ action: "catalog" });
    const found = await f.service.execute({ action: "discover", providerAid: provider, abilityPath });
    const called = await f.service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId: found.data.discovery_id, params: { text: "受控文字任务" } });
    const freshContexts = new CollaborationContextStore(() => f.bindings);
    const handle = freshContexts.issue(f.bindings[0].instance, { pluginId: "workbuddy", nativeSessionId: "first", toolCallId: "new-tool" });
    const restored = f.create(handle, () => freshContexts.read(handle));
    assert.equal((await restored.execute({ action: "result", requestId: called.data.request_id })).ok, true);
    assert.equal((await restored.execute({ action: "result", requestId: calledCatalog.data.request_id })).ok, true);
    assert.equal(f.sends.length, 3);
  } finally { await f.cleanup(); }
  const broken = await fixture({ contractError: true });
  try {
    const found = await broken.service.execute({ action: "discover", providerAid: provider, abilityPath });
    assert.equal(found.ok, false); assert.equal(found.data.code, "CONTRACT_CHANGED");
    assert.equal(found.data.request_id, broken.sends[0].requestId); assert.equal(found.data.sent, true);
    assert.equal(found.data.stage, "contract"); assert.equal(broken.sends.length, 1);
  } finally { await broken.cleanup(); }
});


test("业务发送后绑定失效仍保留原请求且隐藏业务内容，不会误报未发送或重发", async () => {
  const f = await fixture({ onSend(input) { if (input.payload.ability_path === abilityPath) f.bindings[0].bindingVersion = "changed"; } });
  try {
    const found = await f.service.execute({ action: "discover", providerAid: provider });
    const called = await f.service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId: found.data.discovery_id, params: { text: "受控文字任务" } });
    assert.equal(called.ok, false); assert.equal(called.data.code, "COLLABORATION_CONTEXT_EXPIRED");
    assert.equal(called.data.request_id, f.sends[1].requestId); assert.notEqual(called.data.sent, false); assert.equal(called.data.may_have_executed, true);
    assert.deepEqual(called.data.next_action, { action: "result", requestId: f.sends[1].requestId, resend_allowed: false });
    assert.equal(called.data.result, undefined); assert.equal(called.data.business_ok, undefined); assert.equal(called.attachments, undefined);
    const retry = await f.service.execute({ action: "result", requestId: called.data.request_id });
    assert.equal(retry.data.sent, false); assert.equal(f.sends.length, 2);
    const freshContexts = new CollaborationContextStore(() => f.bindings);
    const newHandle = freshContexts.issue(f.bindings[0].instance, { pluginId: "workbuddy", nativeSessionId: "first", toolCallId: "new-binding-tool" });
    const current = f.create(newHandle, () => freshContexts.read(newHandle));
    const queried = await current.execute({ action: "result", requestId: called.data.request_id });
    assert.equal(queried.ok, false); assert.equal(queried.data.result, undefined); assert.equal(queried.attachments, undefined);
    assert.equal(f.bindings[0].bindingVersion, "changed"); assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

test("附件读取后绑定失效只返回安全原请求状态，不返回业务结果和附件", async () => {
  const f = await fixture({ attachments: [{ owner_aid: provider, object_key: "collaboration/result.txt", filename: "result.txt" }],
    onQuery(input) { if (input.attachmentOutput) f.bindings[0].bindingVersion = "changed"; } });
  try {
    const found = await f.service.execute({ action: "discover", providerAid: provider });
    const called = await f.service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId: found.data.discovery_id, params: { text: "受控文件任务" } });
    assert.equal(called.data.code, "COLLABORATION_CONTEXT_EXPIRED"); assert.equal(called.data.request_id, f.sends[1].requestId);
    assert.equal(called.data.sent, true); assert.equal(called.data.may_have_executed, true);
    assert.equal(called.data.result, undefined); assert.equal(called.attachments, undefined); assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

test("宿主上下文读取失败同样保留已发送请求，不依赖异常携带字段", async () => {
  const f = await fixture({ onSend(input) { if (input.payload.ability_path === abilityPath) f.bindings[0].bindingVersion = "changed"; } });
  try {
    const service = f.create(f.handle, () => {
      if (f.bindings[0].bindingVersion !== "one") throw new Error("宿主原生会话已结束");
      return f.contexts.read(f.handle);
    });
    const found = await service.execute({ action: "discover", providerAid: provider });
    const called = await service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId: found.data.discovery_id, params: { text: "受控文字任务" } });
    assert.equal(called.data.code, "COLLABORATION_CONTEXT_EXPIRED"); assert.equal(called.data.request_id, f.sends[1].requestId);
    assert.notEqual(called.data.sent, false); assert.equal(called.data.result, undefined); assert.equal(called.attachments, undefined);
  } finally { await f.cleanup(); }
});


test("永久改绑后的新句柄和新范围不能读取旧结果或附件，查询不增加发送", async () => {
  const f = await fixture({ attachments: [{ owner_aid: provider, object_key: "collaboration/result.txt", filename: "result.txt" }] });
  try {
    const oldScope = f.contexts.read(f.handle).scopeId;
    const catalogReply = await f.service.execute({ action: "catalog" });
    const found = await f.service.execute({ action: "discover", providerAid: provider });
    const called = await f.service.execute({ action: "call", providerAid: provider, abilityPath, discoveryId: found.data.discovery_id, params: { text: "受控文件任务" } });
    assert.equal(called.ok, true); assert.equal(called.attachments?.length, 1);
    const sendCount = f.sends.length, attachmentQueryCount = f.attachmentQueries.length;
    f.bindings[0].bindingVersion = "permanent-binding-two";
    const freshContexts = new CollaborationContextStore(() => f.bindings);
    const newHandle = freshContexts.issue(f.bindings[0].instance, { pluginId: "workbuddy", nativeSessionId: "first", toolCallId: "new-binding-tool" });
    assert.notEqual(freshContexts.read(newHandle).scopeId, oldScope);
    const current = f.create(newHandle, () => freshContexts.read(newHandle));
    for (const requestId of [called.data.request_id, catalogReply.data.request_id]) {
      const queried = await current.execute({ action: "result", requestId });
      assert.equal(queried.ok, false); assert.equal(queried.data.result, undefined); assert.equal(queried.data.agents, undefined); assert.equal(queried.attachments, undefined);
    }
    assert.equal(f.bindings[0].bindingVersion, "permanent-binding-two");
    assert.equal(f.sends.length, sendCount); assert.equal(f.attachmentQueries.length, attachmentQueryCount);
  } finally { await f.cleanup(); }
});


test("WorkBuddy 原生普通消息自动记录真实发起会话且不等待终态回包", async () => {
  const f = await fixture();
  try {
    const own = await f.service.execute({ action: "self" });
    assert.equal(own.data.nativeSessionId, "first");
    const result = await f.service.execute({ action: "message", peerAid: provider, text: "只回复测试文字" });
    assert.equal(result.ok, true, result.message); assert.equal(result.data.sent, true);
    assert.equal(result.data.native_session_id, "first"); assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0].selfAid, selfAid); assert.equal(f.sends[0].originSessionId, "first");
    assert.equal(f.sends[0].payload.request_id, result.data.request_id);
    assert.match(String(f.sends[0].payload.thread_id), /^thread-[0-9a-f-]{36}$/);
    assert.equal(f.sends[0].waitMs, undefined);
    for (const input of [{ action: "message", peerAid: selfAid, text: "自身" },
      { action: "message", peerAid: provider, text: " ", nativeSessionId: "other" },
      { action: "message", peerAid: provider, text: "x", selfAid: provider }]) {
      assert.equal((await f.service.execute(input)).ok, false);
    }
    const snapshot = f.contexts.read(f.handle);
    const inbound = f.create(f.handle, () => ({ ...snapshot, requestId: "remote-request" }));
    assert.equal((await inbound.execute({ action: "message", peerAid: provider, text: "禁止嵌套" })).ok, false);
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("WorkBuddy 原生普通消息发送异常保留原请求，禁止自动重新派发", async () => {
  const f = await fixture({ onSend: () => { throw new Error("投递状态未知"); } });
  try {
    const result = await f.service.execute({ action: "message", peerAid: provider, text: "只回复测试文字" });
    assert.equal(result.ok, false); assert.equal(result.data.sent, null);
    assert.equal(result.data.request_id, f.sends[0].requestId); assert.equal(f.sends.length, 1);
    assert.match(result.message, /勿重新派发/);
  } finally { await f.cleanup(); }
});


test("原生 aun_result 仅查询相同 WorkBuddy 原生会话的普通消息账本", async () => {
  let queryMessage!: (requestId: string) => Promise<AunPeerMessageRecord | undefined>;
  const f = await fixture({ queryMessage: requestId => queryMessage(requestId) });
  try {
    const origin = { agentPlugin: "workbuddy" as const, nativeSessionId: "first", bindingTime: "one" };
    const sent = await f.store.send({ selfAid, peerAid: provider, requestId: "task-native-result", origin,
      payload: { type: "text", request_id: "task-native-result", thread_id: "thread-query", text: "读取" } }, async () => ({ status: "sent" }));
    await f.store.accept(selfAid, { from: provider, encrypted: true, payload: { type: "text", role: "reply", reply_state: "completed",
      request_id: sent.requestId, thread_id: "thread-query", text: "只读结果" } });
    queryMessage = requestId => f.store.queryOrigin(selfAid, requestId, origin);
    const result = await f.service.execute({ action: "result", requestId: sent.requestId });
    const data = result.data as { status?: string; reply_delivery?: { status?: string }; replies?: Array<{ payload: Json }>; origin?: unknown };
    assert.equal(result.ok, true); assert.equal(data.status, "completed"); assert.equal(data.reply_delivery?.status, "pending");
    assert.equal(data.replies?.[0].payload.text, "只读结果"); assert.equal("origin" in data, false);
    queryMessage = requestId => f.store.queryOrigin(selfAid, requestId, { ...origin, nativeSessionId: "other" });
    assert.equal((await f.create(f.issue("second")).execute({ action: "result", requestId: sent.requestId })).data.code, "REQUEST_NOT_FOUND");
    assert.equal((await f.service.execute({ action: "result", requestId: "task-missing" })).data.code, "REQUEST_NOT_FOUND");
  } finally { await f.cleanup(); }
});
