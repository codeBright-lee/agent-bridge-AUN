import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { CodexTunnelPlugin } from "../src-ts/plugins/codex-tunnel";
import { CodexAppServerClient } from "../src-ts/plugins/codex-tunnel/app-server-client";
import type { PluginContext } from "../src-ts/plugin";
import { receiveAunMessage } from "./aun-test-helpers";

const self = "local.agentid.cn", owner = "owner.agentid.cn", pa = "assistant.agentid.cn";
function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
async function fixture(allowFrom = "", agent = "workbuddy", callPluginAbility?: PluginContext["callPluginAbility"]) {
  const root = await mkdtemp(join(tmpdir(), "aun-menu-"));
  const sent: Array<Record<string, any>> = [];
  const notified: Array<{ method: string; params: Record<string, unknown> }> = [];
  const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  let receive!: (value: unknown) => Promise<void>;
  let chats = 0, failSend = false, directoryAvailable = true, currentOwner = owner, sendStatus = "delivered", ownerLocked = false;
  let onChat = async () => {};
  const directory: any = { schema_version: 3, scope: "contacts", owner: { aid: owner }, personal_assistant: { aid: pa },
    entries: [{ aid: "internal.agentid.cn", owner_aid: owner }, { aid: "external.agentid.cn", owner_aid: "other.agentid.cn" }],
    groups: [], blocked_aids: [], total: 2, group_total: 0 };
  const sdk: AunSdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: self }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      async resolve() { return { ok: true, data: { agent_md: { aid: self, verification: { status: "verified" }, content: `---\naid: ${self}\ntype: agent\nowner: ${currentOwner}\nownership:\n  statement:\n    owner_aid: ${currentOwner}\n    sub_aid: ${self}\n---\n` }, ownership: { status: "consensus", ...(ownerLocked ? { lock: "locked", relation_version: 1 } : {}), sub_aid: self, owner_aid: currentOwner, cached: false } } }; }
      close() {}
    } as any,
    AUNClient: class {
      storage = { lowlevel: { async call(_method: string, params: Record<string, unknown>) {
        if (!directoryAvailable) throw new Error("名录不可用");
        const { entries, groups, blocked_aids, owner, personal_assistant } = directory;
        directory.content_digest = createHash("sha256").update(canonical({ entries, groups, blocked_aids, owner, personal_assistant })).digest("hex");
        const bytes = Buffer.from(JSON.stringify(directory));
        return { owner_aid: params.owner_aid, bucket: "default", object_key: params.object_key, version: 1,
          content: bytes.toString("base64"), size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      } } };
      async checkOwnershipConsensus() { return { status: "consensus", ...(ownerLocked ? { lock: "locked", relation_version: 1 } : {}), sub_aid: self, owner_aid: currentOwner, cached: false }; }
      on(event: string, listener: (value: unknown) => void | Promise<void>) { if (event === "message.received") receive = value => receiveAunMessage(plugin, listener, value); return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async call(_method: string, params: Record<string, any>) { sent.push(params); if (failSend) throw new Error("发送失败"); return { status: sendStatus }; }
      async notify(method: string, params: Record<string, unknown>) { notified.push({ method, params }); }
    } as any,
  };
  const plugin = new AunPlugin({ sdk, ingress: { async publish() { chats++; await onChat(); } } });
  const activate = () => plugin.activate({ dataDir: root, config: { created_aids: [self], bindings: { [self]: agent }, allow_from: allowFrom }, callPluginAbility,
    logger: { info(message: string, fields: Record<string, unknown>) { logs.push({ message, fields }); }, warn() {}, error() {} }, pluginStatus: () => "ready", callPlugin: async () => ({ text: "完成" }),
    http: { register() {}, unregister() {} } } as any);
  await activate();
  const request = async (payload: Record<string, unknown>, raw: Record<string, unknown> = {}) => {
    const id = typeof payload.id === "string" ? payload.id : randomUUID();
    await receive({ from: owner, to: self, encrypted: true, payload: { ...payload, id }, ...raw });
    return sent.filter(item => item.payload?.id === id).at(-1)?.payload;
  };
  return { root, plugin, sent, notified, logs, request, directory, receive: (raw: unknown) => receive(raw), chats: () => chats,
    token: async () => { const reply = await request({ type: "menu.token.request" }); assert.ok(reply?.data?.menu_token, "应返回菜单 token"); return reply.data.menu_token as string; },
    chat: (from: string, text = "你好", threadId?: string) => receive({ from, to: self, encrypted: true, message_id: randomUUID(), payload: { type: "text", text, ...(threadId ? { thread_id: threadId } : {}) } }),
    setSendFailure(value: boolean) { failSend = value; }, setDirectoryAvailable(value: boolean) { directoryAvailable = value; }, setOwner(value: string) { currentOwner = value; },
    setSendStatus(value: string) { sendStatus = value; },
    setOwnerLocked(value: boolean) { ownerLocked = value; },
    setChatHandler(handler: () => Promise<void>) { onChat = handler; },
    async restart() { await plugin.deactivate("reload"); await activate(); },
    async close() { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); } };
}
const query = (token: string) => ({ type: "menu.query", name: "connect", menu_token: token, args: { self, view: "access" } });
const update = (token: string, revision: string, resource: string, value: unknown, id = randomUUID()) => ({ type: "menu.update", id, name: "connect", menu_token: token, value: JSON.stringify(value), args: { self, resource, expectedAccessRevision: revision } });

async function restrict(f: Awaited<ReturnType<typeof fixture>>) {
  const token = await f.token(), state = (await f.request(query(token))).data;
  await f.request(update(token, state.accessRevision, "allowAllContacts", false));
  f.setDirectoryAvailable(false);
}
async function accessFile(f: Awaited<ReturnType<typeof fixture>>) {
  return JSON.parse(await readFile(join(f.root, "access-policy.json"), "utf8"));
}

test("AUN 准入：名录不可读时显式允许名单生效，可读的全局屏蔽仍优先", async () => {
  const f = await fixture();
  try {
    await restrict(f);
    const token = await f.token(), state = (await f.request(query(token))).data;
    await f.request(update(token, state.accessRevision, "allowedAids", ["external.agentid.cn"]));
    await f.chat("external.agentid.cn"); assert.equal(f.chats(), 1);
    f.setDirectoryAvailable(true);
    f.directory.entries = f.directory.entries.filter((entry: any) => entry.aid !== "external.agentid.cn");
    f.directory.total = f.directory.entries.length;
    f.directory.blocked_aids.push({ target_type: "aid", target_id: "external.agentid.cn" });
    await f.chat("external.agentid.cn"); assert.equal(f.chats(), 1);
  } finally { await f.close(); }
});

test("AUN 准入：申请加密通知、去重、重启及批准持久化，批准不重放任务", async () => {
  const f = await fixture();
  try {
    await restrict(f);
    await f.chat("external.agentid.cn", "原任务不能自动执行");
    const [request] = (await accessFile(f)).requests ?? [];
    assert.ok(request?.id, "被阻止的 Peer 应创建申请");
    const notifications = () => f.sent.filter(item => item.to === owner && item.payload?.text?.includes(`/access approve ${request.id}`));
    assert.equal(notifications().length, 1);
    assert.equal(notifications()[0].encrypt, true);
    assert.equal(notifications()[0].payload.thread_id, `access-${request.id}`);
    await f.chat("external.agentid.cn"); await f.restart(); await f.chat("external.agentid.cn");
    assert.equal(notifications().length, 1);
    await f.chat(owner, `/access approve ${request.id}`);
    assert.equal(f.chats(), 0);
    const file = await accessFile(f);
    assert.deepEqual(file.records[self].policy.allowedAids, ["external.agentid.cn"]);
    assert.equal(file.requests[0].state, "approved");
    assert.ok(f.sent.some(item => item.to === "external.agentid.cn" && item.payload?.text?.includes("重发")));
    await f.restart(); await f.chat("external.agentid.cn"); assert.equal(f.chats(), 1);
    await f.chat(owner, `/access approve ${request.id}`); assert.equal(f.chats(), 1);
  } finally { await f.close(); }
});

test("AUN 准入：申请话题的拒绝及 pending 不进入 Agent，菜单更新不丢申请", async () => {
  const f = await fixture();
  try {
    await restrict(f); await f.chat("external.agentid.cn");
    const [request] = (await accessFile(f)).requests ?? []; assert.ok(request);
    const token = await f.token(), state = (await f.request(query(token))).data;
    await f.request(update(token, state.accessRevision, "allowInternalContacts", false));
    await f.chat(owner, "/access pending");
    assert.ok(f.sent.at(-1)?.payload.text.includes(request.id));
    await f.chat(owner, "拒绝", `access-${request.id}`);
    await f.restart(); const count = f.sent.length;
    await f.chat("external.agentid.cn");
    assert.equal(f.sent.length, count); assert.equal(f.chats(), 0);
    assert.equal((await accessFile(f)).requests[0].state, "rejected");
  } finally { await f.close(); }
});

test("AUN 准入：Peer 申请和允许名单均可重启加载", async () => {
  const f = await fixture();
  try {
    await restrict(f); await f.chat("dev-peer.agentid.cn");
    const [request] = (await accessFile(f)).requests; assert.ok(request);
    await f.restart();
    await f.chat(owner, `/access approve ${request.id}`);
    await f.restart(); await f.chat(request.peer);
    assert.equal(f.chats(), 1);
  } finally { await f.close(); }
});

test("AUN 准入：发给 Peer 的批准通知不会触发另一个 Agent 执行任务", async () => {
  const f = await fixture();
  try {
    await restrict(f); await f.chat("external.agentid.cn");
    const [request] = (await accessFile(f)).requests;
    await f.chat(owner, `/access approve ${request.id}`);
    const notice = f.sent.find(item => item.to === request.peer);
    assert.ok(notice);
    await f.receive({ from: owner, to: self, encrypted: true, payload: notice.payload });
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN 准入：非 Owner、明文、附件或失效申请不能批准", async () => {
  const f = await fixture();
  try {
    await restrict(f); await f.chat("external.agentid.cn");
    const file = await accessFile(f), [request] = file.requests ?? []; assert.ok(request);
    const payload = { type: "text", text: `/access approve ${request.id}` };
    await f.chat("external.agentid.cn", payload.text);
    await f.receive({ from: owner, to: self, encrypted: false, payload });
    await f.receive({ from: owner, to: self, encrypted: true, payload: { ...payload, attachments: [] } });
    assert.deepEqual((await accessFile(f)).records[self].policy.allowedAids, []);
    request.expiresAt = Date.now() - 1;
    await writeFile(join(f.root, "access-policy.json"), JSON.stringify(file)); await f.restart();
    await f.chat(owner, payload.text);
    assert.deepEqual((await accessFile(f)).records[self].policy.allowedAids, []);
    assert.ok(f.sent.at(-1)?.payload.text.includes("过期")); assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN 准入：显式禁止及 allow_from 不产生申请，批准时重新检查屏蔽", async () => {
  const f = await fixture();
  const restricted = await fixture(owner);
  try {
    await restrict(f); await f.chat("external.agentid.cn");
    const [request] = (await accessFile(f)).requests ?? []; assert.ok(request);
    f.setDirectoryAvailable(true);
    f.directory.entries = f.directory.entries.filter((entry: any) => entry.aid !== "external.agentid.cn");
    f.directory.total = f.directory.entries.length;
    f.directory.blocked_aids.push({ target_type: "aid", target_id: "external.agentid.cn" });
    await f.chat(owner, `/access approve ${request.id}`);
    assert.deepEqual((await accessFile(f)).records[self].policy.allowedAids, []);
    const token = await f.token(), state = (await f.request(query(token))).data;
    await f.request(update(token, state.accessRevision, "deniedAids", ["internal.agentid.cn"]));
    await f.chat("internal.agentid.cn"); assert.equal((await accessFile(f)).requests.length, 1);
    await restrict(restricted); await restricted.chat("external.agentid.cn");
    assert.equal((await accessFile(restricted)).requests?.length ?? 0, 0);
  } finally { await f.close(); await restricted.close(); }
});

test("AUN 准入：Owner 或绑定变化使旧申请失效", async () => {
  const f = await fixture();
  try {
    await restrict(f); await f.chat("external.agentid.cn");
    const [request] = (await accessFile(f)).requests ?? []; assert.ok(request);
    (f.plugin as any).bindingTimes[self] = "changed";
    await f.chat(owner, `/access approve ${request.id}`);
    assert.deepEqual((await accessFile(f)).records[self].policy.allowedAids, []);
    f.setOwner("newowner.agentid.cn");
    await f.chat("newowner.agentid.cn", `/access approve ${request.id}`);
    assert.deepEqual((await accessFile(f)).records[self].policy.allowedAids, []);
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN 准入：通知失败保留申请并冷却重试，不谎报已经投递", async () => {
  const f = await fixture();
  try {
    await restrict(f); f.setSendFailure(true); await f.chat("external.agentid.cn");
    const file = await accessFile(f), [request] = file.requests ?? []; assert.ok(request);
    assert.equal(request.notifiedAt, undefined);
    f.setSendFailure(false); const count = f.sent.length;
    await f.chat("external.agentid.cn"); assert.equal(f.sent.length, count);
    request.nextNotifyAt = 0;
    await writeFile(join(f.root, "access-policy.json"), JSON.stringify(file)); await f.restart();
    await f.chat("external.agentid.cn");
    assert.ok((await accessFile(f)).requests[0].notifiedAt);
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN 准入：并发申请只通知一次，过期后可以重新申请并批准", async () => {
  const f = await fixture();
  try {
    await restrict(f);
    await Promise.all([f.chat("external.agentid.cn"), f.chat("external.agentid.cn")]);
    const file = await accessFile(f); assert.equal(file.requests.length, 1);
    assert.equal(f.sent.filter(item => item.payload?.text?.includes("普通聊天准入申请（")).length, 1);
    const previousId = file.requests[0].id;
    file.requests[0].expiresAt = Date.now() - 1;
    await writeFile(join(f.root, "access-policy.json"), JSON.stringify(file)); await f.restart();
    await f.chat("external.agentid.cn");
    const requests = (await accessFile(f)).requests;
    assert.equal(requests.length, 1); assert.notEqual(requests[0].id, previousId);
    await f.chat(owner, "批准", `access-${requests[0].id}`);
    await f.chat("external.agentid.cn"); assert.equal(f.chats(), 1);
  } finally { await f.close(); }
});

test("AUN 准入：审批落盘失败不放行，策略版本冲突不会覆盖已批准名单", async () => {
  const f = await fixture();
  try {
    await restrict(f); await f.chat("external.agentid.cn");
    const file = await accessFile(f), [request] = file.requests;
    const token = await f.token(), state = (await f.request(query(token))).data;
    await rm(join(f.root, "access-policy.json")); await mkdir(join(f.root, "access-policy.json"));
    await f.chat(owner, `/access approve ${request.id}`);
    assert.equal(await (f.plugin as any).menu.allowsChat(self, request.peer), false);
    await rm(join(f.root, "access-policy.json"), { recursive: true });
    await writeFile(join(f.root, "access-policy.json"), JSON.stringify(file));
    await f.chat(owner, `/access approve ${request.id}`);
    const reply = await f.request(update(token, state.accessRevision, "allowedAids", []));
    assert.equal(reply.error.code, "CONFLICT");
    assert.deepEqual((await accessFile(f)).records[self].policy.allowedAids, [request.peer]);
  } finally { await f.close(); }
});

test("AUN 准入：非成功回执不标记已通知，pending 可以找回完整批准命令", async () => {
  const f = await fixture();
  try {
    await restrict(f); f.setSendStatus("failed"); await f.chat("external.agentid.cn");
    const [request] = (await accessFile(f)).requests;
    assert.equal(request.notifiedAt, undefined);
    f.setSendStatus("delivered"); await f.chat(owner, "/access pending");
    assert.ok(f.sent.at(-1)?.payload.text.includes(`/access approve ${request.id}`));
    assert.ok((await accessFile(f)).requests[0].notifiedAt);
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN 准入：已处理的申请话题不抢占 Ability 的拒绝回复", async () => {
  const f = await fixture();
  try {
    await restrict(f); await f.chat("external.agentid.cn");
    const [request] = (await accessFile(f)).requests;
    await f.chat(owner, `/access approve ${request.id}`);
    const consumed = await (f.plugin as any).menu.acceptAccess(self, { from: owner, to: self, encrypted: true,
      payload: { type: "text", text: "拒绝", thread_id: `access-${request.id}` } });
    assert.equal(consumed, false);
  } finally { await f.close(); }
});

test("AUN 准入：批准已保存但 Owner 回执失败时仍通知 Peer", async () => {
  const f = await fixture();
  try {
    await restrict(f); await f.chat("external.agentid.cn");
    const [request] = (await accessFile(f)).requests;
    const menu = (f.plugin as any).menu, send = menu.port.send;
    menu.port.send = (aid: string, params: any) => {
      if (params.to === owner) throw new Error("Owner 回执暂不可达");
      return send(aid, params);
    };
    await f.chat(owner, `/access approve ${request.id}`);
    assert.equal((await accessFile(f)).requests[0].state, "approved");
    assert.ok(f.sent.some(item => item.to === request.peer && item.payload?.text?.includes("重发")));
  } finally { await f.close(); }
});

test("AUN Menu：App 的模型、强度、对话模式与关系策略可以读取，修改明确不支持", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    for (const name of ["model", "effort"]) {
      const data = (await f.request({ type: "menu.query", name, menu_token: token, args: { scope: "agent", self, baseagent: "workbuddy" } })).data;
      assert.match(data[name], /客户端管理/);
      assert.equal(data.writable, false);
      assert.equal((await f.request({ type: "menu.update", name, value: "other", menu_token: token, args: { scope: "agent", self } })).error.code, "NOT_SUPPORTED");
    }
    const mode = await f.request({ type: "menu.query", name: "chatmode", menu_token: token, args: { scope: "relation", self, field: "private", peerKey: `aun#${owner}` } });
    assert.equal(mode.data.mode, "interactive");
    const relation = await f.request({ type: "menu.query", name: "role", menu_token: token, args: { view: "target", target: { kind: "private", peerAid: owner } } });
    assert.equal(relation.data.effectiveRole.roleId, "owner");
    assert.equal(relation.data.relationConfig.fields[0].effectiveValue, "interactive");
    assert.ok(relation.data.relationConfig.fields.every((field: any) => field.readable && !field.writable));
    const definition = await f.request({ type: "menu.query", name: "role", menu_token: token, args: { view: "role", roleId: "owner" } });
    assert.equal(definition.data.meta.editable, false);
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：codex-tunnel 对 ACP-APP 映射为 codex 并回传原生模型信息", async t => {
  const client = new CodexAppServerClient({ socketPath: "unused" });
  const codex = new CodexTunnelPlugin() as any;
  codex.client = client;
  t.mock.method(client, "connected", () => true);
  const methods: string[] = [];
  t.mock.method(client, "request", async (method: string, params: { cursor?: string }) => {
    methods.push(method);
    if (method === "config/read") return { config: { model: "example-codex", model_provider: "openai", model_reasoning_effort: "high", apiKey: "私密配置不可返回" } };
    if (method === "modelProvider/list") return { data: [{ id: "openai", name: "OpenAI" }, { id: "configured", name: "已配置服务商", baseUrl: "https://private.invalid" }], defaultProviderId: "openai" };
    assert.equal(method, "model/list");
    return params.cursor ? { data: [{ model: "example-other", displayName: "另一模型" }] }
      : { data: [{ model: "example-codex", displayName: "示例模型", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }, { model: "hidden", hidden: true }], nextCursor: "second" };
  });
  const f = await fixture("", "codex-tunnel", async (pluginId, path, params, invocation) => {
    assert.equal(pluginId, "codex-tunnel");
    assert.equal(invocation?.providerAid, self);
    return codex.abilities.find((ability: any) => ability.definition.path === path).handler(params, {
      providerAid: self, callerAid: owner, path, signal: invocation?.signal ?? new AbortController().signal,
    });
  });
  try {
    const token = await f.token();
    const base = await f.request({ type: "menu.query", name: "baseagent", menu_token: token, args: { aid: self, scope: "agent" } });
    assert.deepEqual(base.data, { baseagent: "codex", scope: "agent", override: null, source: "agent" });
    const agent = await f.request({ type: "menu.query", name: "agent", menu_token: token, args: { aid: self } });
    assert.equal(agent.data.baseagent, "codex");
    assert.deepEqual(agent.data.config.baseagents.codex, { model: "example-codex", effort: "high" });
    assert.equal(agent.data.config.baseagents["codex-tunnel"], undefined);
    const batch = await f.request({ type: "menu.query", name: "menu", menu_token: token, args: { view: "queries", schemaVersion: 1, consistency: "best-effort", items: [
      { itemId: "backend", name: "baseagent", args: { aid: self, scope: "agent" } },
      { itemId: "effort", name: "effort", args: { aid: self, scope: "agent" }, argsFrom: { baseagent: { itemId: "backend", path: "/baseagent" } } },
      { itemId: "model", name: "model", args: { aid: self, scope: "agent" }, argsFrom: { baseagent: { itemId: "backend", path: "/baseagent" } } },
      { itemId: "other", name: "model", args: { aid: pa } },
    ] } });
    assert.equal(batch.data.kind, "menu.query_batch");
    const [backend, effort, model, other] = batch.data.items;
    assert.equal(backend.data.baseagent, "codex");
    assert.equal(effort.data.field, "baseagents.codex.effort");
    assert.equal(effort.data.effort, "high");
    assert.equal(model.data.model, "example-codex");
    assert.equal(other.ok, false);
    const page = await f.request({ type: "menu.query", name: "model", menu_token: token, args: { view: "page", scope: "agent" } });
    assert.equal(page.data.provider.selected.id, "openai");
    assert.equal(page.data.selectedModel, "example-codex");
    assert.deepEqual(page.data.provider.options, [{ id: "openai", name: "OpenAI" }, { id: "configured", name: "已配置服务商" }]);
    assert.deepEqual(page.data?.permissions, { canRead: true, canWrite: true });
    assert.deepEqual(page.data.provider.catalog.models.map((option: any) => option.value), ["example-codex", "example-other"]);
    assert.doesNotMatch(JSON.stringify([agent, batch, page]), /私密配置不可返回|codex-tunnel/);
    const options = await f.request({ type: "menu.options", name: "effort", menu_token: token, args: { baseagent: "codex", scope: "agent" } });
    assert.deepEqual(options.data, [{ value: "high", label: "high", selected: true }]);
    const catalog = await f.request({ type: "menu.query", name: "model", menu_token: token, args: { view: "catalog", scope: "agent", providerId: "configured" } });
    assert.equal(catalog.error, undefined);
    assert.equal(catalog.data.providerId, "configured");
    assert.equal(catalog.data.models.length, 2);
    assert.deepEqual([...new Set(methods)], ["config/read", "modelProvider/list", "model/list"]);
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：按 App 协议保存 Codex 模型和强度，重复动作只写一次", async () => {
  const writes: any[] = [];
  let model = "example-codex", effort = "high";
  const f = await fixture("", "codex-tunnel", async (_id, path, params: any, invocation) => {
    if (path === "agent/model/write") {
      assert.equal(invocation?.callerAid, owner);
      writes.push(params);
      model = params.model ?? model; effort = params.effort ?? effort;
    } else assert.equal(path, "agent/model/read");
    return { provider: "openai", model, effort, writable: true, models: [
      { value: "example-codex", label: "当前模型", efforts: ["high"] },
      { value: "example-other", label: "另一模型", efforts: ["high", "low"] },
    ] };
  });
  try {
    const token = await f.token();
    const request = { id: randomUUID(), type: "menu.action", name: "agent", action: "update", menu_token: token,
      args: { scope: "agent", patch: { provider: "openai", model: "example-other" } } };
    const saved = await f.request(request);
    assert.equal(saved.error, undefined);
    assert.deepEqual(saved.data, { aid: self, baseagent: "codex", provider: "openai", model: "example-other", saved: true });
    await f.request(request);
    assert.equal(writes.length, 1);
    const changed = await f.request({ type: "menu.update", name: "effort", value: "low", menu_token: token,
      args: { self, baseagent: "codex", scope: "agent" } });
    assert.equal(changed.error, undefined);
    assert.equal(changed.data.effort, "low");
    assert.equal(changed.data.field, "baseagents.codex.effort");
    const page = await f.request({ type: "menu.query", name: "model", menu_token: token, args: { view: "page", scope: "agent" } });
    assert.equal(page.data.selectedModel, "example-other");
    assert.equal(writes.length, 2);
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：活跃对端跨话题按 AID 去重，任务结束后归零", async () => {
  const f = await fixture();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  f.setChatHandler(() => gate);
  const tasks = [f.chat(owner, "任务一", "topic-one"), f.chat(owner, "任务二", "topic-two"), f.chat("internal.agentid.cn")];
  try {
    while (f.chats() < 3) await new Promise(resolve => setTimeout(resolve, 1));
    const token = await f.token();
    const read = () => f.request({ type: "menu.query", name: "agent", menu_token: token, args: { aid: self } });
    const active = (await read()).data.sessions;
    assert.equal(active.active_peers, 2);
    assert.equal(active.active, 3);
    finish(); await Promise.all(tasks);
    assert.equal((await read()).data.sessions.active_peers, 0);
  } finally { finish(); await Promise.allSettled(tasks); await f.close(); }
});

test("AUN Menu：手机 Owner 前置查询和初始化白名单形成完整链路", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    const base = await f.request({ type: "menu.query", name: "baseagent", menu_token: token });
    assert.deepEqual(base.data, { baseagent: "workbuddy", scope: "agent", override: null, source: "agent" });
    const agent = await f.request({ type: "menu.query", name: "agent", menu_token: token, args: { aid: self } });
    assert.equal(agent.data.aid, self);
    assert.equal(agent.data.config.owner, owner);
    assert.deepEqual(agent.data.config.owners, [owner]);
    assert.equal(agent.data.config.active_baseagent, "workbuddy");
    assert.equal(agent.data.status, "running");
    assert.equal(agent.data.sessions.active_peers, 0);
    assert.match(agent.data.config.baseagents.workbuddy.model, /由桌面客户端管理/);
    assert.deepEqual(agent.data.safeConfig, agent.data.config);
    assert.equal((await f.request({ type: "menu.query", name: "agent", menu_token: token, args: { aid: pa } })).error.code, "NOT_ALLOWED");
    let state = (await f.request(query(token))).data;
    state = (await f.request(update(token, state.accessRevision, "allowedAids", [owner, pa]))).data;
    assert.deepEqual(state.policy.allowedAids, [owner, pa]);
    for (const resource of ["allowInternalContacts", "allowExternalContacts", "allowAllContacts"]) {
      state = (await f.request(update(token, state.accessRevision, resource, false))).data;
      assert.equal(state.policy[resource], false);
    }
    const read = (await f.request(query(token))).data;
    assert.deepEqual(read.policy, state.policy); assert.equal(read.accessRevision, state.accessRevision);
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：access 资源共用版本，远端Owner旧黑名单修改要求同步且不落盘", async () => {
  const f = await fixture();
  try {
    const token = await f.token(); let state = (await f.request(query(token))).data;
    for (const [resource, value] of [["allowedAids", [owner, pa, "a.agentid.cn", "ab.agentid.cn"]], ["requestLimit", { maxTimes: 10, coolDown: 30 }]] as const) {
      const request = update(token, state.accessRevision, resource, value);
      const next = await f.request(request);
      assert.ok(next.data, JSON.stringify(next.error)); assert.deepEqual(next.data.policy[resource], value);
      assert.equal(next.data.resource, resource); assert.equal(next.data.changed, true);
      assert.deepEqual((await f.request(request)).data, next.data);
      assert.equal((await f.request(update(token, state.accessRevision, resource, value))).error.code, "CONFLICT");
      state = next.data;
    }
    const original = await readFile(join(f.root, "access-policy.json"), "utf8");
    f.setOwnerLocked(true);
    const blocked = await f.request(update(token, state.accessRevision, "deniedAids", ["external.agentid.cn"]));
    assert.equal(blocked.error.code, "CONTACT_OWNER_SYNC_REQUIRED"); assert.equal(blocked.data, undefined);
    assert.equal(await readFile(join(f.root, "access-policy.json"), "utf8"), original);
    assert.deepEqual((await f.request(query(token))).data.policy, state.policy);
    f.setOwnerLocked(false);
    const unchanged = await f.request(update(token, state.accessRevision, "requestLimit", { coolDown: 30, maxTimes: 10 }));
    assert.equal(unchanged.data.changed, false); assert.equal(unchanged.data.accessRevision, state.accessRevision);
    for (const [resource, value] of [["allowedAids", [owner, owner]], ["deniedAids", ["非 AID"]], ["requestLimit", { maxTimes: 0, coolDown: 30 }], ["requestLimit", { maxTimes: 10, coolDown: 86401 }], ["requestLimit", { maxTimes: 10.5, coolDown: 30 }], ["requestLimit", { maxTimes: 10, coolDown: 30, other: 1 }]] as const) {
      assert.equal((await f.request(update(token, state.accessRevision, resource, value))).error.code, "INVALID_ARGUMENT");
    }
    await f.restart();
    const restored = await f.request(query(await f.token()));
    assert.deepEqual(restored.data.policy, state.policy); assert.equal(restored.data.accessRevision, state.accessRevision);
  } finally { await f.close(); }
});

test("AUN Menu：按请求端 SDK 选择兼容回复，日志不包含授权和更新内容", async () => {
  const f = await fixture();
  try {
    for (const version of [undefined, "0.5.16", "0.5.17", "0.5.31", "1.0.0"]) {
      const raw = { sender_device_id: "手机设备", protected_headers: { sdk_version: version } };
      const reply = await f.request({ type: "menu.token.request" }, raw);
      const sent = f.sent.at(-1)!;
      const modern = version !== undefined && version !== "0.5.16";
      assert.equal(sent.message_class, "control"); assert.equal(sent.encrypt, true);
      assert.equal(sent.ttl, modern ? 60 : undefined); assert.equal(sent.to_device_id, modern ? "手机设备" : undefined);
      assert.ok(Number.isSafeInteger(reply.processing_ms));
      const logs = f.logs.filter(item => item.fields?.id === reply.id);
      for (const message of ["AUN 菜单请求已收到", "AUN 菜单请求已处理", "AUN 菜单响应已发送"]) assert.ok(logs.some(item => item.message === message), message);
      assert.equal(JSON.stringify(logs).includes(reply.data.menu_token), false);
    }
    const token = await f.token();
    const reply = await f.request({ type: "menu.query", name: "session", menu_token: token });
    assert.ok(f.logs.some(item => item.fields?.id === reply.id && item.fields?.code === "NOT_SUPPORTED"));
    f.setSendFailure(true);
    await assert.rejects(f.request(query(token)), /发送失败/);
    assert.ok(f.logs.some(item => item.message === "AUN 菜单响应发送失败"));
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：Owner 获取 token、查询及按版本更新，不进入聊天", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    const first = await f.request(query(token));
    assert.equal(first.type, "menu.response"); assert.equal(first.name, "connect");
    assert.equal(first.data.self, self); assert.equal(first.data.view, "access");
    assert.equal(first.data.policy.allowAllContacts, true);
    await assert.rejects(readFile(join(f.root, "access-policy.json")), { code: "ENOENT" });
    const changed = await f.request(update(token, first.data.accessRevision, "allowAllContacts", false));
    assert.equal(changed.data.resource, "allowAllContacts"); assert.equal(changed.data.changed, true);
    assert.equal(changed.data.policy.allowAllContacts, false);
    assert.notEqual(changed.data.accessRevision, first.data.accessRevision);
    const second = await f.request(query(token));
    assert.equal(second.data.accessRevision, changed.data.accessRevision);
    assert.equal(f.chats(), 0);
    assert.ok(f.sent.every(item => item.encrypt === true && item.message_class === "control"));
  } finally { await f.close(); }
});

test("AUN Menu：并发更新只成功一次，重复请求返回原结果，重启保留版本", async () => {
  const f = await fixture();
  try {
    const token = await f.token(), first = await f.request(query(token));
    const request = update(token, first.data.accessRevision, "allowAllContacts", false);
    const [one, two] = await Promise.all([f.request(request), f.request(update(token, first.data.accessRevision, "allowExternalContacts", false))]);
    assert.equal(one.data?.changed, true); assert.equal(two.error?.code, "CONFLICT");
    assert.deepEqual(await f.request(request), one);
    const saved = await readFile(join(f.root, "access-policy.json"), "utf8");
    await f.restart();
    const nextToken = await f.token(), current = await f.request(query(nextToken));
    assert.equal(current.data.accessRevision, one.data.accessRevision);
    assert.equal(await readFile(join(f.root, "access-policy.json"), "utf8"), saved);
    assert.equal((await f.request(query(token))).error.code, "MENU_TOKEN_REQUIRED");
  } finally { await f.close(); }
});

test("AUN Menu：旧身份准入不变，开关按 Owner 名录控制联系人", async () => {
  const f = await fixture();
  try {
    await f.chat("unknown.agentid.cn"); assert.equal(f.chats(), 1);
    const token = await f.token(); let state = (await f.request(query(token))).data;
    for (const resource of ["allowAllContacts", "allowExternalContacts"]) state = (await f.request(update(token, state.accessRevision, resource, false))).data;
    const check = async (aid: string, allowed: boolean) => { const previous = f.chats(); await f.chat(aid); assert.equal(f.chats() - previous, allowed ? 1 : 0, aid); };
    await check("internal.agentid.cn", true); await check("external.agentid.cn", false); await check("unknown.agentid.cn", false);
    await check(owner, true); await check(pa, true);
    state = (await f.request(update(token, state.accessRevision, "allowInternalContacts", false))).data;
    await check("internal.agentid.cn", false);
    state = (await f.request(update(token, state.accessRevision, "allowExternalContacts", true))).data;
    await check("external.agentid.cn", true);
    state = (await f.request(update(token, state.accessRevision, "allowAllContacts", true))).data;
    await check("unknown.agentid.cn", true);
    f.directory.blocked_aids.push({ target_type: "aid", target_id: "unknown.agentid.cn" });
    await check("unknown.agentid.cn", false);
    f.setDirectoryAvailable(false); await check("external.agentid.cn", false); await check(owner, true);
    assert.ok((await f.request(query(token))).data, "Owner 查询策略不应依赖名录可读");
  } finally { await f.close(); }
});

test("AUN Menu：allow_from 保持额外约束，身份归属变化撤销菜单与聊天授权", async () => {
  const f = await fixture(owner);
  try {
    const token = await f.token(), state = (await f.request(query(token))).data;
    await f.request(update(token, state.accessRevision, "allowAllContacts", true));
    await f.chat("internal.agentid.cn"); assert.equal(f.chats(), 0);
    f.setOwner("newowner.agentid.cn");
    assert.equal((await f.request(query(token))).error.code, "NOT_ALLOWED");
    await f.chat(owner); assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：目录只声明已实现菜单，其余操作结构化返回不支持", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    const list = await f.request({ type: "menu.list", menu_token: token });
    assert.deepEqual(list.data.flatMap((group: any) => group.commands.map((command: any) => command.cmd)), ["/agent", "/baseagent", "/connect", "/topic", "/ability", "/aid", "/model", "/effort", "/chatmode"]);
    for (const type of ["menu.options", "menu.action", "menu.query"]) {
      const reply = await f.request({ type, name: "session", action: "new", menu_token: token });
      assert.equal(reply.error.code, "NOT_SUPPORTED");
    }
    await f.request({ type: "menu.event", text: "进度通知" });
    await f.request({ type: "menu.response", text: "响应通知" });
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：传输、Owner、token 和 self 都必须匹配", async () => {
  const f = await fixture();
  try {
    const token = await f.token();
    assert.equal((await f.request(query(token), { from: "peer.agentid.cn" })).error.code, "NOT_ALLOWED");
    assert.equal((await f.request(query(token), { encrypted: false })).error.code, "NOT_ALLOWED");
    assert.equal((await f.request(query(token), { group_aid: "group.agentid.cn" })).error.code, "NOT_ALLOWED");
    assert.equal((await f.request({ ...query(token), menu_token: undefined })).error.code, "MENU_TOKEN_REQUIRED");
    assert.equal((await f.request({ ...query(token), args: { self: "other.agentid.cn", view: "access" } })).error.code, "NOT_ALLOWED");
    const scoped = await f.request({ type: "menu.token.request" }, { sender_device_id: "设备一" });
    assert.equal((await f.request(query(scoped.data.menu_token))).error.code, "MENU_TOKEN_REQUIRED");
    const state = (await f.request(query(token))).data;
    const invalid = update(token, state.accessRevision, "allowAllContacts", false);
    assert.equal((await f.request({ ...invalid, value: false })).error.code, "INVALID_ARGUMENT");
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：回复失败后重发同请求不重复更新", async () => {
  const f = await fixture();
  try {
    const token = await f.token(), state = (await f.request(query(token))).data;
    const request = update(token, state.accessRevision, "allowAllContacts", false);
    f.setSendFailure(true); await assert.rejects(f.request(request), /发送失败/); f.setSendFailure(false);
    const saved = await readFile(join(f.root, "access-policy.json"), "utf8");
    const reply = await f.request(request);
    assert.equal(reply.data.changed, true);
    assert.equal(await readFile(join(f.root, "access-policy.json"), "utf8"), saved);
    assert.equal(f.sent.filter(item => item.payload.id === request.id).length, 2);
  } finally { await f.close(); }
});

test("AUN Menu：落盘失败不会改变策略或丢失旧版本", async () => {
  const f = await fixture();
  try {
    const token = await f.token(), state = (await f.request(query(token))).data;
    await mkdir(join(f.root, "access-policy.json"));
    const reply = await f.request(update(token, state.accessRevision, "allowAllContacts", false));
    assert.equal(reply.error.code, "INTERNAL_ERROR");
    const current = await f.request(query(token));
    assert.equal(current.data.accessRevision, state.accessRevision);
    assert.equal(current.data.policy.allowAllContacts, true);
  } finally { await f.close(); }
});

test("AUN Menu：新 Owner 读取到关闭的准入策略，显式更新后才能放行", async () => {
  const f = await fixture();
  try {
    const token = await f.token(), state = (await f.request(query(token))).data;
    await f.request(update(token, state.accessRevision, "allowAllContacts", true));
    f.setOwner("newowner.agentid.cn");
    const newToken = (await f.request({ type: "menu.token.request" }, { from: "newowner.agentid.cn" })).data.menu_token;
    const next = await f.request(query(newToken), { from: "newowner.agentid.cn" });
    assert.equal(next.data.policy.allowAllContacts, false);
    assert.equal(next.data.policy.allowInternalContacts, false);
    assert.equal(next.data.policy.allowExternalContacts, false);
  } finally { await f.close(); }
});

test("AUN Menu：等待读名录期间收紧的策略立即生效", async () => {
  const f = await fixture();
  try {
    const token = await f.token(); let state = (await f.request(query(token))).data;
    state = (await f.request(update(token, state.accessRevision, "allowAllContacts", false))).data;
    const menu = (f.plugin as any).menu;
    const originalDirectory = menu.port.directory;
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    menu.port.directory = async (...args: any[]) => { entered(); await gate; return originalDirectory(...args); };
    const chat = f.chat("internal.agentid.cn"); await waiting;
    await f.request(update(token, state.accessRevision, "allowInternalContacts", false));
    release(); await chat;
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

for (const directoryFails of [false, true]) test(`AUN Menu：名录读取${directoryFails ? "失败" : "成功"}期间 Owner 变化不会沿用旧 Owner 准入`, async () => {
  const f = await fixture();
  try {
    const token = await f.token(), state = (await f.request(query(token))).data;
    await f.request(update(token, state.accessRevision, "allowAllContacts", false));
    const menu = (f.plugin as any).menu;
    const originalDirectory = menu.port.directory;
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    menu.port.directory = async (...args: any[]) => { entered(); await gate; return originalDirectory(...args); };
    f.setDirectoryAvailable(!directoryFails);
    const chat = f.chat(directoryFails ? owner : pa); await waiting;
    f.setOwner("newowner.agentid.cn"); release(); await chat;
    assert.equal(f.chats(), 0);
  } finally { await f.close(); }
});

test("AUN Menu：同会话排队期间被关闭的联系人不再进入 Agent", async () => {
  const f = await fixture();
  let release!: () => void;
  try {
    const token = await f.token(); let state = (await f.request(query(token))).data;
    state = (await f.request(update(token, state.accessRevision, "allowAllContacts", false))).data;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.setChatHandler(async () => { entered(); await gate; });
    const first = f.chat("internal.agentid.cn"); await waiting;
    const second = f.chat("internal.agentid.cn");
    // 等待在线排队事件；话题登记会在入队前原子持久化，不能假定一次微任务已完成。
    for (let i = 0; i < 100 && !f.notified.some(item => item.params.status === "queued"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.notified.some(item => item.method === "event/app.task.status" && item.params.status === "queued"));
    await f.request(update(token, state.accessRevision, "allowInternalContacts", false));
    release(); await Promise.all([first, second]);
    assert.equal(f.chats(), 1);
  } finally { release?.(); await f.close(); }
});
