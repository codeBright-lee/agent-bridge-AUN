import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { receiveAunMessage } from "./aun-test-helpers";
import { parseAunFsCommand } from "../src-ts/plugins/aun/fs-commands";

const local = "local.agentid.cn";
const remote = "remote.agentid.cn";
const peer = "peer.agentid.cn";

async function fixture(run: (state: any) => Promise<void>, aids = [local], agent = "qwenwork") {
  const root = await mkdtemp(join(tmpdir(), "aun-message-fs-"));
  const routes = new Map<string, any>();
  const handlers = new Map<string, (value: unknown) => Promise<void>>();
  const state = { calls: [] as any[], resolutions: [] as any[], localDraft: false, sent: [] as any[], chats: [] as any[], publicText: "公开说明", privateRead: "本机私有说明", signed: true, type: "agent", nodeSize: Buffer.byteLength("本机私有说明"), readError: undefined as Error | undefined, readPending: false, actor: "local" as "local" | undefined };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(new URL(String(input)).hostname, remote);
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return new Response(state.publicText, { headers: { "content-type": "text/plain" } });
  }) as typeof fetch;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: aids.map(aid => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      async resolve(aid: string, options?: { forceRefresh?: boolean }) {
        state.resolutions.push({ aid, options });
        return { ok: true, data: { agent_md: { aid, content: `---\naid: ${aid}\ntype: ${state.type}\n---\n说明`, verification: { status: state.signed && (!state.localDraft || options?.forceRefresh) ? "verified" : "unverified" } } } };
      }
      async downloadAgentMd(aid: string) {
        state.resolutions.push({ aid, download: true });
        return { ok: true, data: { aid, content: `---\naid: ${aid}\ntype: ${state.type}\n---\n说明`, verification: { status: state.signed ? "verified" : "invalid" } } };
      }
      close() {}
    },
    AUNClient: class {
      constructor(private aid: string) {}
      storage = {
        async stat(path: string, options: unknown) { state.calls.push({ method: "stat", path, options }); return { type: "file", size: state.nodeSize, isPublic: true }; },
        async lstat(path: string, options: unknown) { state.calls.push({ method: "lstat", path, options }); return { type: "file", size: state.nodeSize, isPublic: true }; },
        async readBytes(path: string, options: unknown) {
          state.calls.push({ method: "readBytes", path, options });
          if (state.readError) throw state.readError;
          if (state.readPending) return new Promise<Uint8Array>(() => undefined);
          const bytes = Buffer.from(state.privateRead);
          const { offset = 0, limit = bytes.length } = options as { offset?: number; limit?: number };
          return bytes.subarray(offset, offset + limit);
        },
        async writeBytes(path: string, bytes: Uint8Array, options: unknown) { state.calls.push({ method: "writeBytes", path, bytes, options }); return {}; },
        async issueToken(path: string, options: unknown) { state.calls.push({ method: "issueToken", path, options }); return { token: "owner-only-token" }; },
        async remove(path: string, options: unknown) { state.calls.push({ method: "remove", path, options }); return {}; },
        lowlevel: {},
      };
      on(_event: string, handler: (value: unknown) => Promise<void>) { handlers.set(this.aid, payload => receiveAunMessage(plugin, handler, payload)); return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async call(method: string, params: unknown) { if (method === "message.send") state.sent.push(params); else state.calls.push({ method, params }); return { status: "delivered" }; }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async message => { state.chats.push(message.text); } } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: aids, allow_from: peer, bindings: Object.fromEntries(aids.map(aid => [aid, agent])) }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", managementActor: () => state.actor, http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
    const command = async (argv: string[]) => {
      const response = { statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } };
      await routes.get("POST /api/plugins/aun/commands")((async function* () { yield Buffer.from(JSON.stringify({ protocolVersion: 1, argv: ["fs", ...argv] })); })(), response);
      return response;
    };
    let serial = 0;
    const receive = async (text: string, extra: Record<string, unknown> = {}) => handlers.get(local)!({ from: peer, to: local, encrypted: true, message_id: `fs-${++serial}`, payload: { type: "text", text, thread_id: "原话题" }, ...extra });
    await run({ ...state, state, plugin, command, receive, routes, handlers });
  } finally { globalThis.fetch = originalFetch; await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
}

test("FS argv 使用结构化请求并拒绝未知参数", () => {
  assert.deepEqual(parseAunFsCommand(["stat", `${remote}:/readme.txt`, "--as", local, "-L"]), { request: { command: "stat", path: `${remote}:/readme.txt`, followSymlinks: true }, asAid: local });
  assert.deepEqual(parseAunFsCommand(["setfacl", `${local}:/docs`, "-m", `aid:${peer}:r`]).request, { command: "setfacl", path: `${local}:/docs`, action: "set", granteeAid: peer, perms: "r" });
  assert.throws(() => parseAunFsCommand(["cat", `${remote}:/readme.txt`, "--unknown"]), /不支持.*参数/);
});

test("FS argv 保留读取令牌、群角色 ACL 和两种挂载结构", () => {
  assert.deepEqual(parseAunFsCommand(["cat", `${remote}:/readme.txt`, "--token", "临时授权"]).request, { command: "cat", path: `${remote}:/readme.txt`, token: "临时授权", maxBytes: 128 * 1024 });
  assert.deepEqual(parseAunFsCommand(["setfacl", `${remote}:/docs`, "-m", "role:member:r"]).request, { command: "setfacl", path: `${remote}:/docs`, action: "set", granteeAid: "role:member", perms: "r" });
  assert.deepEqual(parseAunFsCommand(["setfacl", `${remote}:/docs`, "-x", "role:admin"]).request, { command: "setfacl", path: `${remote}:/docs`, action: "remove", granteeAid: "role:admin" });
  assert.deepEqual(parseAunFsCommand(["mount", `${local}:/mounts/docs`, "--volume", "vol-one", "--readonly"]).request, { command: "mount", path: `${local}:/mounts/docs`, volumeId: "vol-one", readonly: true });
  assert.deepEqual(parseAunFsCommand(["mount", `${local}:/mounts/docs`, "--source", `${remote}:/docs`]).request, { command: "mount", path: `${local}:/mounts/docs`, source: `${remote}:/docs` });
  assert.deepEqual(parseAunFsCommand(["df", `${local}:`]).request, { command: "df", path: `${local}:/` });
  assert.throws(() => parseAunFsCommand(["mount", `${local}:/mounts/docs`, "--source", `${remote}:/docs`, "--volume", "vol-one"]), /唯一/);
});

test("AUN FS 命令使用唯一现有连接并返回统一结果", async () => {
  await fixture(async ({ command, state }) => {
    const result = await command(["stat", `${remote}:/readme.txt`]);
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.data.command, "stat");
    assert.equal(result.body.data.backend, "personal");
    assert.deepEqual(state.calls, [{ method: "lstat", path: "/readme.txt", options: { owner: remote, bucket: "default" } }]);
  });
});

test("AUN FS 多连接要求 --as，且只能选择当前连接", async () => {
  await fixture(async ({ command, state }) => {
    assert.equal((await command(["stat", `${remote}:/readme.txt`])).statusCode, 400);
    assert.equal((await command(["stat", `${remote}:/readme.txt`, "--as", "missing.agentid.cn"])).statusCode, 400);
    assert.equal(state.calls.length, 0);
    assert.equal((await command(["stat", `${remote}:/readme.txt`, "--as", local])).statusCode, 200);
  }, [local, "second.agentid.cn"]);
});

test("AUN 私聊只将完整单行 aba fs 读取回原话题，不能借宿主读取私有正文", async () => {
  await fixture(async ({ receive, state }) => {
    await receive(`aba fs cat ${remote}:/readme.txt`);
    assert.equal(state.chats.length, 0);
    assert.equal(state.calls.filter((call: any) => call.method === "readBytes").length, 0);
    assert.deepEqual(state.sent[0], { to: peer, encrypt: true, payload: { type: "text", role: "reply", text: "公开说明", thread_id: "原话题" } });
  });
});

test("aba fs 支持 --format json 且拒绝其他或重复格式", async () => {
  await fixture(async ({ receive, state }) => {
    await receive(`aba fs cat ${remote}:/readme.txt --format json`);
    assert.match(state.sent[0].payload.text, /"command": "cat"/);
    await receive(`ec fs cat ${remote}:/readme.txt`);
    assert.equal(state.sent.length, 1);
    for (const format of ["--format text", "--format json --format json"]) await receive(`aba fs cat ${remote}:/readme.txt ${format}`);
    assert.equal(state.sent.length, 3);
    assert.ok(state.sent.slice(1).every((message: any) => message.payload.text.includes("仅支持唯一的 --format json")));
  });
});

test("普通聊天、引用和代码块不触发 FS 转换", async () => {
  await fixture(async ({ receive, state }) => {
  const texts = ["查看一下文件", `请运行 aba fs cat ${remote}:/readme.txt`, `> aba fs cat ${remote}:/readme.txt`, `\`\`\`\naba fs cat ${remote}:/readme.txt\n\`\`\``, `ec fs cat ${remote}:/readme.txt`];
    for (const text of texts) await receive(text);
    assert.deepEqual(state.chats, texts);
    assert.equal(state.calls.length, 0);
    assert.equal(state.sent.length, 0);
  });
});

test("FS 消息中的换行、未知参数和 --as 不执行且不进入 Agent", async () => {
  await fixture(async ({ receive, state }) => {
    for (const text of [`aba fs cat ${remote}:/readme.txt\naba fs stat ${remote}:/readme.txt`, `aba fs cat ${remote}:/readme.txt --unknown`, `aba fs cat ${remote}:/readme.txt --as ${local}`]) await receive(text);
    assert.equal(state.chats.length, 0);
    assert.equal(state.calls.length, 0);
    assert.equal(state.sent.length, 3);
    assert.ok(state.sent.every((message: any) => message.payload.text.includes("失败")));
  });
});

test("FS 写操作、ACL、令牌与挂载消息需要 Owner 明确确认", async () => {
  await fixture(async ({ receive, state }) => {
    for (const text of [`aba fs rm ${local}:/docs/readme.txt`, `aba fs chmod public ${local}:/docs`, `aba fs setfacl ${local}:/docs -m aid:${peer}:r`, `aba fs token ls ${local}:/docs`, `aba fs mount ${remote}:/docs ${local}:/mounts/docs`]) await receive(text);
    assert.equal(state.chats.length, 0);
    assert.equal(state.calls.length, 0);
    assert.equal(state.sent.length, 5);
    assert.ok(state.sent.every((message: any) => message.payload.text.includes("Owner 明确确认")));
  });
});

test("FS 消息必须经过白名单、加密私聊和一致的认证信封", async () => {
  await fixture(async ({ receive, state }) => {
    for (const extra of [{ encrypted: false }, { group_id: "工作群" }, { to: undefined }, { envelope: { from: "other.agentid.cn", to: local } }, { from: "other.agentid.cn" }]) await receive(`aba fs cat ${remote}:/readme.txt`, extra);
    assert.equal(state.calls.length, 0);
    assert.equal(state.chats.length, 0);
    assert.equal(state.sent.length, 0);
  });
});

test("FS 未验证的远端类型明确拒绝且不读取 SDK", async () => {
  await fixture(async ({ command, state }) => {
    state.signed = false;
    const result = await command(["stat", `${remote}:/readme.txt`]);
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.data.code, "UNKNOWN_BACKEND");
    assert.equal(state.calls.length, 0);
  });
});

test("宿主 AUN reader 遇到本地草稿时读取签名资料，避免能力发现退回广播等待", async () => {
  await fixture(async ({ plugin, state }) => {
    state.localDraft = true;
    assert.equal(await plugin.readAunFile(local, "/.well-known/ability/index.json", { sourceAid: local }), state.privateRead);
    assert.ok(state.resolutions.some((item: any) => item.aid === local && item.download === true));
    assert.ok(state.resolutions.every((item: any) => !item.options?.forceRefresh));
    assert.equal(state.calls.filter((call: any) => call.method === "readBytes").length, 1);
    state.signed = false;
    await assert.rejects(plugin.readAunFile(local, "/.well-known/ability/index.json", { sourceAid: local }), (error: any) => error.code === "UNKNOWN_BACKEND");
    assert.equal(state.calls.filter((call: any) => call.method === "readBytes").length, 1);
  });
});

test("宿主 AUN reader 使用当前身份的 SDK 授权读取 Owner 私有资料", async () => {
  await fixture(async ({ plugin, state }) => {
    assert.equal(await plugin.readAunFile(remote, "/private/context.md", { sourceAid: local }), state.privateRead);
    assert.equal(await plugin.readAunFile(local, "/private/context.md", { sourceAid: local }), state.privateRead);
    assert.equal(state.calls.filter((call: any) => call.method === "readBytes").length, 2);
  });
});

test("宿主 AUN reader 保留不存在语义并执行大小与超时上限", async () => {
  await fixture(async ({ plugin, state }) => {
    await assert.rejects(plugin.readAunFile(remote, "/private/context.md", { maxBytes: 1 }), (error: any) => error.code === "OUTPUT_LIMIT");
    state.readError = Object.assign(new Error("文件不存在"), { code: "NOT_FOUND" });
    await assert.rejects(plugin.readAunFile(remote, "/missing.md"), (error: any) => error.code === "NOT_FOUND");
    state.readError = undefined;
    state.readPending = true;
    await assert.rejects(plugin.readAunFile(remote, "/private/context.md", { timeoutMs: 5 }), (error: any) => error.code === "TIMEOUT");
  });
});

test("宿主 AUN reader 保留 256 KiB 文本接口，较小预算在读正文前生效", async () => {
  await fixture(async ({ plugin, state }) => {
    state.privateRead = "x".repeat(256 * 1024);
    state.nodeSize = Buffer.byteLength(state.privateRead);
    const result = await plugin.readAunFile(remote, "/ability/index.json");
    assert.equal(result.length, 256 * 1024);
    state.calls.length = 0;
    await assert.rejects(plugin.readAunFile(remote, "/ability/index.json", { maxBytes: 64 }), /预算|大小/);
    assert.equal(state.calls.some((call: { method: string }) => call.method === "readBytes"), false);
  });
});

test("AUN FS 管理命令拒绝缺少宿主管理身份的请求", async () => {
  await fixture(async ({ command, state }) => {
    state.actor = undefined;
    assert.equal((await command(["cat", `${remote}:/readme.txt`])).statusCode, 403);
    assert.equal(state.calls.length, 0);
  });
});

test("Owner CLI 可获取新签发的令牌且接口不重复序列化大正文", async () => {
  await fixture(async ({ command, state }) => {
    const issued = await command(["token", "issue", `${local}:/docs/readme.txt`]);
    assert.equal(issued.body.data.data.token, "owner-only-token");
    assert.deepEqual(state.calls[0], { method: "issueToken", path: "/docs/readme.txt", options: { owner: local, bucket: "default" } });
    state.privateRead = "x".repeat(100 * 1024);
    state.nodeSize = Buffer.byteLength(state.privateRead);
    const large = await command(["cat", `${remote}:/large.txt`]);
    assert.equal(large.statusCode, 200);
    assert.equal(large.body.data.text.length, 100 * 1024);
    assert.equal(large.body.message, "AUN FS 操作完成");
  });
});

test("AUN 对端消息仅由绑定个人助理的现有连接发送并关联认证回包", async () => {
  await fixture(async ({ plugin, handlers, state }) => {
    const payload = { type: "ability", role: "call", call_id: "call-one", operation_id: "op-one", ability_path: "status/read", definition_id: "status-v1", params: {}, ttl: 30, sent_at: Date.now() };
    const input = { selfAid: local, peerAid: peer, payload };
    const sent = await plugin.aunPeerMessaging.send(input);
    assert.equal(sent.status, "pending");
    assert.equal(state.sent.length, 1);
    assert.equal(state.sent[0].encrypt, true);
    await handlers.get(local)({ from: peer, to: local, encrypted: true, payload: { ...payload, role: "result", ok: true, execution_state: "completed", result: { online: true } } });
    const completed = await plugin.aunPeerMessaging.query({ ...input, requestId: sent.requestId });
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.response.result, { online: true });
    assert.equal(state.sent.length, 1);
    assert.equal(state.chats.length, 0);
    await assert.rejects(plugin.aunPeerMessaging.send({ ...input, selfAid: "other.agentid.cn" }), /当前|连接/);
  }, [local], "personal-assistant");
  await fixture(async ({ plugin, state }) => {
    await assert.rejects(plugin.aunPeerMessaging.send({ selfAid: local, peerAid: peer, payload: { type: "text", text: "状态检查" } }), /个人助理|personal-assistant/);
    assert.equal(state.sent.length, 0);
  });
});
