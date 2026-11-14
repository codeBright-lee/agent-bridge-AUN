import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as fs from "node:fs";
import { RemoteAbilityClient } from "../src-ts/plugins/personal-assistant/remote-ability";
import { publishAbilityCatalog } from "../src-ts/plugins/aun/ability-publication";
import { readinessDefinition } from "../src-ts/plugins/qwenwork/ability";
import type { AunPeerMessagingPort, AunPeerMessageRecord, AunPeerMessageRequest } from "../src-ts/plugins/aun/peer-messaging";

async function fixture(responses: (args: string[]) => unknown, globals: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pa-remote-ability-"));
  const logPath = join(dir, "args.jsonl");
  await writeFile(logPath, "");
  const ecPath = "/不存在/ec";
  let lastContract: Record<string, unknown> = {};
  const portRequests: AunPeerMessageRequest[] = [];
  const records = new Map<string, AunPeerMessageRecord>();
  const log = (args: string[]) => fs.appendFileSync(logPath, `${JSON.stringify(args)}\n`);
  const peerMessaging: AunPeerMessagingPort = {
    async send(input) {
      portRequests.push(input);
      const payload = input.payload;
      const record: AunPeerMessageRecord = { selfAid: input.selfAid, peerAid: input.peerAid, requestId: String(payload.call_id), payload, targetDeviceId: input.targetDeviceId, createdAt: Date.now(), expiresAt: Date.now() + 5000, status: "completed" };
      if (payload.ability_path === "protocol/discover") {
        record.replies = [{ senderDeviceId: "device-fixture", receivedAt: Date.now(), payload: { type: "ability", role: "result", call_id: payload.call_id, operation_id: payload.operation_id, ability_path: "protocol/discover", ok: true, execution_state: "completed", result: { spec_version: "aid-ability/2", capabilities: [lastContract] } } }];
      } else {
        const args = ["msg", "send", input.selfAid, input.peerAid, "--payload", JSON.stringify(payload)];
        log(args);
        const value = responses(args) as Record<string, any>;
        record.status = value.request_state ?? "pending";
        record.response = value.response;
      }
      records.set(record.requestId, record);
      return record;
    },
    async query(input) {
      const record = records.get(input.requestId);
      if (!record || record.peerAid !== input.peerAid) throw new Error("本地请求不存在或不属于该对端");
      if (record.payload.ability_path === "protocol/discover") return record;
      const args = ["msg", "request", "get", input.selfAid, input.requestId];
      log(args);
      const value = responses(args) as Record<string, any>;
      return { ...record, status: value.request?.state ?? record.status, response: value.request?.responsePayload ?? record.response };
    },
  };
  const readAunFile = async (providerAid: string, path: string) => {
    const args = ["fs", "cat", `${providerAid}:${path}`, "--format", "json"];
    fs.appendFileSync(logPath, `${JSON.stringify(args)}\n`);
    Object.assign(globalThis, { fs, logPath });
    const value = responses(args) as { ok?: boolean; code?: unknown; status?: unknown; error?: unknown; command?: string; binary?: boolean; text?: string };
    if (value?.ok === false) {
      const error = value.error && typeof value.error === "object" ? value.error as Record<string, unknown> : {};
      throw Object.assign(new Error(String(error.message ?? value.error ?? "读取失败")), { code: error.code ?? value.code, status: error.status ?? value.status });
    }
    const text = value?.command === "cat" ? value.text! : JSON.stringify(value);
    if (!path.endsWith("index.json")) lastContract = JSON.parse(text);
    return text;
  };
  return {
    client: new RemoteAbilityClient({ selfAid: "self.agentid.cn", ecPath, readAunFile, peerMessaging }),
    portRequests,
    args: async () => (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function index(overrides: Record<string, unknown> = {}) {
  return {
    abilities: [{ path: "status/read", definition_id: "status-v1", detail_ref: "ability/status.json", params_schema: { type: "object", additionalProperties: false, properties: { device: { type: "string" } }, required: ["device"] }, result_schema: { type: "object" }, effects: ["read"], auth_required: false, require_confirm: false, ...overrides }],
  };
}

function response(overrides: Record<string, unknown> = {}) {
  return { type: "ability", role: "result", call_id: "call-fixed", operation_id: "op-fixed", ability_path: "status/read", definition_id: "status-v1", ok: true, execution_state: "completed", result: { online: true }, ...overrides };
}

function protocolIndex(overrides: Record<string, unknown> = {}) {
  return {
    schema: "aun.ability.index.v1",
    publisher: "provider.agentid.cn",
    capabilities: [{
      path: "status/read", definition_id: "status-v1", detail_ref: "provider.agentid.cn:/ability/status.json",
      effects: ["read"], auth_required: false, require_confirm: false,
    }],
    ...overrides,
  };
}

function cat(text: unknown) { return { command: "cat", binary: false, text: JSON.stringify(text) }; }

test("聚合调用保留名称说明并拒绝过时 definition_id 和取消后的派发", async () => {
  const f = await fixture(args => args[0] === "fs" ? (args[2].endsWith("index.json") ? protocolIndex({ capabilities: [{ ...index().abilities[0], name: "文档操作", summary: "处理文档" }] }) : index().abilities[0]) : { request_state: "pending" });
  try {
    const found = await f.client.discover("provider.agentid.cn");
    assert.equal(found[0].name, "文档操作");
    assert.equal(found[0].summary, "处理文档");
    await assert.rejects(f.client.call("provider.agentid.cn", "status/read", { device: "desktop" }, "old-v0"), /definition_id|契约.*变更/);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(f.client.call("provider.agentid.cn", "status/read", { device: "desktop" }, "status-v1", controller.signal), /abort/i);
    assert.equal(f.portRequests.length, 0);
  } finally { await f.cleanup(); }
});

test("回退的 ability/index.json 同样识别规范索引并校验 publisher", async () => {
  const f = await fixture(args => args[2].includes(".well-known") ? { ok: false, code: "NOT_FOUND" } : args[2].endsWith("index.json") ? protocolIndex() : index().abilities[0]);
  try { assert.equal((await f.client.discover("provider.agentid.cn")).length, 1); } finally { await f.cleanup(); }
});

test("能力索引和 detail_ref 共用注入 reader，ec 不存在时仍可读取", async () => {
  const reads: unknown[] = [];
  const readAunFile = async (aid: string, path: string, options?: unknown) => {
    reads.push({ aid, path, options });
    return JSON.stringify(path.endsWith("index.json") ? protocolIndex() : index().abilities[0]);
  };
  const client = new RemoteAbilityClient({ selfAid: "self.agentid.cn", ecPath: "/不存在/ec", ...{ readAunFile } });
  assert.equal((await client.discover("provider.agentid.cn")).length, 1);
  assert.deepEqual(reads, ["/.well-known/ability/index.json", "/ability/status.json"].map(path => ({
    aid: "provider.agentid.cn", path, options: { maxBytes: 128 * 1024, timeoutMs: 30_000, sourceAid: "self.agentid.cn" },
  })));
});

test("规范 Ability 索引优先读取 capabilities/detail_ref，并校验 publisher 与 L3 契约", async () => {
  const fixtureValue = await fixture((args) => {
    if (args[0] !== "fs") throw new Error("unexpected command");
    if (args[2] === "provider.agentid.cn:/.well-known/ability/index.json") return { schema: "aun.ability.index.v1", publisher: "provider.agentid.cn", capabilities: [{ path: "status/read", definition_id: "status-v1", detail_ref: "provider.agentid.cn:/ability/status.json", effects: ["read"], auth_required: false, require_confirm: false }] };
    if (args[2] === "provider.agentid.cn:/ability/status.json") return { path: "status/read", definition_id: "status-v1", effects: ["read"], auth_required: false, require_confirm: false, params_schema: { type: "object", additionalProperties: false, properties: { device: { type: "string" } }, required: ["device"] }, result_schema: { type: "object" } };
    throw new Error(`unexpected path: ${args[2]}`);
  });
  try {
    const found = await fixtureValue.client.discover("provider.agentid.cn");
    assert.equal(found.length, 1);
    assert.deepEqual((await fixtureValue.args()).map((args) => args[2]), [
      "provider.agentid.cn:/.well-known/ability/index.json", "provider.agentid.cn:/ability/status.json",
    ]);
  } finally { await fixtureValue.cleanup(); }
});

test("轻量能力摘要只读取 L1，不下载未选 Provider 的 L3 契约", async () => {
  const paths: string[] = [];
  const client = new RemoteAbilityClient({
    selfAid: "self.agentid.cn",
    readAunFile: async (_aid, path) => {
      paths.push(path);
      return JSON.stringify({ schema: "aun.ability.index.v1", publisher: "provider.agentid.cn", capabilities: [{
        path: "image/generate", name: "生成图片", summary: "按文字描述生成图片。", definition_id: "image-v1",
        detail_ref: "provider.agentid.cn:/ability/image.json", effects: ["system.interact"], auth_required: true, require_confirm: true,
      }] });
    },
  });
  const summaries = await (client as any).summarize("provider.agentid.cn");
  assert.deepEqual(paths, ["/.well-known/ability/index.json"]);
  assert.equal(summaries[0].name, "生成图片");
  assert.equal(summaries[0].definition_id, "image-v1");
  assert.equal("params_schema" in summaries[0], false);
  assert.equal("result_schema" in summaries[0], false);
});

test("重复发现刷新 L1 索引，但复用未变化的不可变 L3 契约", async () => {
  const fixtureValue = await fixture((args) => {
    if (args[2] === "provider.agentid.cn:/.well-known/ability/index.json") return protocolIndex();
    if (args[2] === "provider.agentid.cn:/ability/status.json") return index().abilities[0];
    throw new Error(`unexpected path: ${args[2]}`);
  });
  try {
    assert.equal((await fixtureValue.client.discover("provider.agentid.cn")).length, 1);
    assert.equal((await fixtureValue.client.discover("provider.agentid.cn")).length, 1);
    const reads = (await fixtureValue.args()).map(args => args[2]);
    assert.equal(reads.filter(path => path === "provider.agentid.cn:/.well-known/ability/index.json").length, 2);
    assert.equal(reads.filter(path => path === "provider.agentid.cn:/ability/status.json").length, 1);
  } finally { await fixtureValue.cleanup(); }
});

test("契约引用变化和索引撤销后不复用旧 L3", async () => {
  let detailRef = "provider.agentid.cn:/ability/status-v1.json";
  let published = true;
  let detailReads = 0;
  const client = new RemoteAbilityClient({
    selfAid: "self.agentid.cn",
    readAunFile: async (_aid, path) => {
      if (path === "/.well-known/ability/index.json") return JSON.stringify({
        schema: "aun.ability.index.v1", publisher: "provider.agentid.cn",
        capabilities: published ? [{ path: "status/read", definition_id: "status-v1", detail_ref: detailRef, effects: ["read"], auth_required: false, require_confirm: false }] : [],
      });
      detailReads++;
      return JSON.stringify({ path: "status/read", definition_id: "status-v1", effects: ["read"], auth_required: false, require_confirm: false,
        params_schema: { type: "object", properties: { revision: { const: detailReads } }, required: ["revision"], additionalProperties: false },
        result_schema: { type: "object" },
      });
    },
  });
  assert.equal((await client.discover("provider.agentid.cn")).length, 1);
  detailRef = "provider.agentid.cn:/ability/status-v2.json";
  assert.equal((await client.discover("provider.agentid.cn")).length, 1);
  assert.equal(detailReads, 2);
  published = false;
  assert.deepEqual(await client.discover("provider.agentid.cn"), []);
});

test("并发读取 L3 契约最多同时处理四份", async () => {
  const capabilities = Array.from({ length: 8 }, (_, index) => ({
    path: `status/read-${index}`, definition_id: `status-v${index}`, detail_ref: `provider.agentid.cn:/ability/status-${index}.json`,
    effects: ["read"], auth_required: false, require_confirm: false,
  }));
  let activeReads = 0;
  let peakReads = 0;
  const client = new RemoteAbilityClient({
    selfAid: "self.agentid.cn",
    readAunFile: async (_aid, path) => {
      if (path === "/.well-known/ability/index.json") return JSON.stringify({ schema: "aun.ability.index.v1", publisher: "provider.agentid.cn", capabilities });
      const capability = capabilities.find(item => `/ability/status-${item.definition_id.slice(8)}.json` === path)!;
      activeReads++;
      peakReads = Math.max(peakReads, activeReads);
      await new Promise(resolve => setTimeout(resolve, 10));
      activeReads--;
      return JSON.stringify({ ...capability, params_schema: { type: "object", additionalProperties: false }, result_schema: { type: "object", additionalProperties: false } });
    },
  });
  const found = await client.discover("provider.agentid.cn");
  assert.equal(found.length, capabilities.length);
  assert.equal(peakReads, 4);
});

test("读取 AUN 发布器生成的 readiness L1/L3，提交真实确认申请", async (t) => {
  const stored = new Map<string, Uint8Array>();
  const aid = "provider.agentid.cn";
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async request => {
    const path = decodeURIComponent(new URL(String(request)).pathname);
    const bytes = stored.get(path);
    return bytes ? new Response(Buffer.from(bytes)) : new Response(null, { status: 404 });
  };
  const published = await publishAbilityCatalog({
    storage: {
      async readBytes(path) { const data = stored.get(path); if (!data) throw Object.assign(new Error("不存在"), { code: "ENOENT" }); return data; },
      async writeBytes(path, data) { stored.set(path, data); return {}; },
    },
    aid, pluginId: "qwenwork", pluginVersion: "1.0.0", definitions: [readinessDefinition as unknown as Record<string, unknown>], selectedPaths: ["agent/status/readiness"], ledger: {},
  });
  globalThis.fetch = originalFetch;
  const publishedFiles = Object.fromEntries([...stored].map(([path, bytes]) => [path, Buffer.from(bytes).toString("utf8")]));
  const fixtureValue = await fixture((args) => {
    if (args[0] === "msg") {
      const payload = JSON.parse(args[args.indexOf("--payload") + 1]);
      return { request_state: "pending", response: { ...payload, role: "result", ok: true, execution_state: "pending_confirmation" } };
    }
    const prefix = `${aid}:`;
    if (args[0] === "fs" && args[1] === "cat" && args[2].startsWith(prefix)) {
      const text = publishedFiles[args[2].slice(prefix.length)];
      if (text) return { command: "cat", binary: false, text };
    }
    throw new Error("unexpected command");
  }, { publishedFiles, aid });
  try {
    const found = await fixtureValue.client.discover(aid);
    const catalogEntry = published.index.capabilities[0];
    assert.equal(found.length, 1);
    assert.equal(found[0].path, "agent/status/readiness");
    assert.equal(found[0].definition_id, catalogEntry.definition_id);
    assert.deepEqual(found[0].params_schema, readinessDefinition.params_schema);
    assert.deepEqual(found[0].result_schema, readinessDefinition.result_schema);
    assert.deepEqual(found[0].effects, readinessDefinition.effects);
    const pending = await fixtureValue.client.call(aid, found[0].path, {});
    assert.equal(pending.status, "pending");
    assert.equal(pending.response?.execution_state, "pending_confirmation");
    assert.equal(pending.result, undefined);
    assert.equal((await fixtureValue.args()).filter((args) => args[0] === "msg").length, 1);
  } finally { await fixtureValue.cleanup(); }
});

test("规范索引仅在明确不存在时回退旧路径，网络错误不被回退掩盖", async () => {
  const missing = await fixture((args) => {
    if (args[2] === "provider.agentid.cn:/.well-known/ability/index.json") return { ok: false, code: "NOT_FOUND", error: "文件不存在" };
    if (args[2] === "provider.agentid.cn:/ability/index.json") return index();
    return index().abilities[0];
  });
  try {
    assert.equal((await missing.client.discover("provider.agentid.cn")).length, 1);
    assert.deepEqual((await missing.args()).slice(0, 2).map((args) => args[2]), [
      "provider.agentid.cn:/.well-known/ability/index.json", "provider.agentid.cn:/ability/index.json",
    ]);
  } finally { await missing.cleanup(); }

  const failed = await fixture((args) => {
    if (args[2] === "provider.agentid.cn:/.well-known/ability/index.json") return { ok: false, error: { code: "NETWORK_UNAVAILABLE" } };
    return index();
  });
  try {
    await assert.rejects(failed.client.discover("provider.agentid.cn"), /规范能力索引读取失败/);
    assert.equal((await failed.args()).length, 1);
  } finally { await failed.cleanup(); }
});

test("规范索引拒绝错误 publisher 和跨 Provider 的 detail_ref", async () => {
  for (const value of [
    protocolIndex({ publisher: "other.agentid.cn" }),
    protocolIndex({ capabilities: [{ ...protocolIndex().capabilities[0], detail_ref: "other.agentid.cn:/ability/status.json" }] }),
  ]) {
    const fixtureValue = await fixture((args) => args[2].endsWith(".well-known/ability/index.json") ? cat(value) : cat(index().abilities[0]), { value });
    try { await assert.rejects(fixtureValue.client.discover("provider.agentid.cn"), /publisher|detail_ref|引用|Provider/); }
    finally { await fixtureValue.cleanup(); }
  }
});

test("规范 L3 中要求认证或确认的能力交由 Provider 判断", async () => {
  for (const override of [{ auth_required: true }, { require_confirm: true }]) {
    const remoteAuth = override.auth_required === true;
    const remoteConfirm = override.require_confirm === true;
    const fixtureValue = await fixture((args) => {
      if (args[0] === "msg") {
        const payload = JSON.parse(args[args.indexOf("--payload") + 1]);
        return { request_state: "pending", response: response({ call_id: payload.call_id, operation_id: payload.operation_id, execution_state: "pending_confirmation" }) };
      }
      if (args[2].endsWith("/.well-known/ability/index.json")) return {
        schema: "aun.ability.index.v1", publisher: "provider.agentid.cn",
        capabilities: [{ path: "status/read", definition_id: "status-v1", detail_ref: "provider.agentid.cn:/ability/status.json", effects: ["read"], auth_required: remoteAuth, require_confirm: remoteConfirm }],
      };
      return { path: "status/read", definition_id: "status-v1", effects: ["read"], auth_required: remoteAuth, require_confirm: remoteConfirm, params_schema: { type: "object", properties: { device: { type: "string" } }, required: ["device"] }, result_schema: { type: "object" } };
    }, { remoteAuth, remoteConfirm });
    try {
      const pending = await fixtureValue.client.call("provider.agentid.cn", "status/read", { device: "phone" });
      assert.equal(pending.status, "pending");
      assert.equal(pending.result, undefined);
      assert.equal((await fixtureValue.args()).filter((args) => args[0] === "msg").length, 1);
      assert.equal(fixtureValue.portRequests.find(input => input.payload.ability_path === "status/read")?.payload.ttl, remoteConfirm ? 3600 : 30, "需要Owner审批的调用应保留1小时启动窗口");
    } finally { await fixtureValue.cleanup(); }
  }
});

test("重新发现按 Provider 替换缓存，撤销和读取失败不会继续调用旧契约", async () => {
  for (const mode of ["replace", "revoke", "fail"]) {
    const fixtureValue = await fixture((args) => {
      const calls = (globalThis as any).fs.readFileSync((globalThis as any).logPath, "utf8").trim().split(String.fromCharCode(10)).map((line: string) => JSON.parse(line));
      const revision = calls.filter((call: string[]) => call[2]?.endsWith("/.well-known/ability/index.json")).length;
      const entry = { ...index().abilities[0], definition_id: revision > 1 ? "status-v2" : "status-v1" };
      if (args[0] === "msg") return { request_state: "pending", request_id: "cached-call" };
      if (args[2].endsWith("/.well-known/ability/index.json")) {
        if (revision > 1 && mode === "fail") return { ok: false, code: "NETWORK_UNAVAILABLE", error: "网络不可用" };
        return protocolIndex({ capabilities: revision > 1 && mode === "revoke" ? [] : [entry] });
      }
      return entry;
    }, { mode });
    try {
      assert.equal((await fixtureValue.client.discover("provider.agentid.cn"))[0].definition_id, "status-v1");
      if (mode === "fail") {
        await assert.rejects(fixtureValue.client.discover("provider.agentid.cn"), /网络不可用/);
        await assert.rejects(fixtureValue.client.call("provider.agentid.cn", "status/read", { device: "phone" }), /网络不可用/);
      } else {
        const refreshed = await fixtureValue.client.discover("provider.agentid.cn");
        if (mode === "replace") {
          assert.equal(refreshed[0].definition_id, "status-v2");
          await fixtureValue.client.call("provider.agentid.cn", "status/read", { device: "phone" });
          const sent = (await fixtureValue.args()).find((args) => args[0] === "msg")!;
          assert.equal(JSON.parse(sent[sent.indexOf("--payload") + 1]).definition_id, "status-v2");
        } else {
          assert.deepEqual(refreshed, []);
          await assert.rejects(fixtureValue.client.call("provider.agentid.cn", "status/read", { device: "phone" }), /不存在/);
        }
      }
      assert.equal((await fixtureValue.args()).filter((args) => args[0] === "msg").length, mode === "replace" ? 1 : 0);
    } finally { await fixtureValue.cleanup(); }
  }
});

test("规范索引和 L3 单份读取超过 128 KiB 时明确失败且不回退", async () => {
  for (const oversized of ["index", "detail"]) {
    const fixtureValue = await fixture((args) => {
      if (args[2].endsWith("/.well-known/ability/index.json")) return oversized === "index" ? { ...protocolIndex(), padding: "文".repeat(50_000) } : protocolIndex();
      return { ...index().abilities[0], padding: "文".repeat(50_000) };
    }, { oversized });
    try {
      await assert.rejects(fixtureValue.client.discover("provider.agentid.cn"), /128 KiB/);
      assert.equal((await fixtureValue.args()).some((args) => args[2] === "provider.agentid.cn:/ability/index.json"), false);
    } finally { await fixtureValue.cleanup(); }
  }
});

test("调用前重新读取目录，拒绝已撤销能力与同目录中的多契约歧义", async () => {
  for (const mode of ["revoke", "ambiguous", "partial-failure"]) {
    const fixtureValue = await fixture((args) => {
      const calls = (globalThis as any).fs.readFileSync((globalThis as any).logPath, "utf8").trim().split(String.fromCharCode(10)).map((line: string) => JSON.parse(line));
      const revision = calls.filter((call: string[]) => call[2]?.endsWith("/.well-known/ability/index.json")).length;
      const first = index().abilities[0];
      const second = { ...first, definition_id: "status-v2", detail_ref: "ability/status-v2.json" };
      if (args[0] === "msg") return { request_state: "pending" };
      if (args[2].endsWith("/.well-known/ability/index.json")) return protocolIndex({ capabilities: revision === 1 ? [first] : mode === "revoke" ? [] : [first, second] });
      if (args[2].endsWith("status-v2.json")) return mode === "partial-failure" ? { ok: false, code: "NETWORK_UNAVAILABLE", error: "L3 网络不可用" } : second;
      return first;
    }, { mode });
    try {
      await fixtureValue.client.discover("provider.agentid.cn");
      await assert.rejects(fixtureValue.client.call("provider.agentid.cn", "status/read", { device: "phone" }), /不存在|多个 definition_id|L3 网络不可用/);
      if (mode === "partial-failure") await assert.rejects(fixtureValue.client.call("provider.agentid.cn", "status/read", { device: "phone" }), /L3 网络不可用/);
      assert.equal((await fixtureValue.args()).filter((args) => args[0] === "msg").length, 0);
    } finally { await fixtureValue.cleanup(); }
  }
});

test("参数通过原生 AUN 消息端口传递，远端 schema 和只读契约控制调用", async () => {
  const fixtureValue = await fixture((args) => {
    if (args[0] === "fs") {
      if (args[2].includes("/.well-known/")) return { ok: false, error: { code: "FS_NOT_FOUND" } };
      return { command: "cat", binary: false, text: JSON.stringify(args[2].endsWith("index.json") ? index() : index().abilities[0]) };
    }
    if (args[0] === "msg" && args[1] === "send") { const payload = JSON.parse(args[args.indexOf("--payload") + 1]); return { ok: true, request_state: "completed", request_id: payload.call_id, response: response({ call_id: payload.call_id, operation_id: payload.operation_id }) }; }
    throw new Error("unexpected command");
  });
  try {
    const providerAid = "provider.agentid.cn";
    await fixtureValue.client.discover(providerAid);
    const deviceName = "测试设备（含空格）";
    const result = await fixtureValue.client.call(providerAid, "status/read", { device: deviceName });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.result, { online: true });
    const args = await fixtureValue.args();
    assert.deepEqual(args[0], ["fs", "cat", `${providerAid}:/.well-known/ability/index.json`, "--format", "json"]);
    assert.deepEqual(args[1], ["fs", "cat", `${providerAid}:/ability/index.json`, "--format", "json"]);
    assert.deepEqual(args[2], ["fs", "cat", `${providerAid}:/ability/status.json`, "--format", "json"]);
    const sent = args.find((args) => args[0] === "msg")!;
    assert.equal(sent[1], "send");
    assert.ok(sent.includes("--payload"));
    assert.equal(fixtureValue.portRequests.length, 2);
    assert.equal(fixtureValue.portRequests[1].targetDeviceId, "device-fixture");
    const payload = JSON.parse(sent[sent.indexOf("--payload") + 1]);
    assert.equal(payload.params.device, deviceName);
    assert.match(payload.call_id, /^c-/);
    assert.match(payload.operation_id, /^op-/);
  } finally { await fixtureValue.cleanup(); }
});

test("拒绝无效 AID、参数 schema、非法引用和不允许显式调用的契约", async () => {
  const fixtureValue = await fixture((args) => args[2].includes("/.well-known/") ? { ok: false, error: { code: "FS_NOT_FOUND" } } : { command: "cat", binary: false, text: JSON.stringify(args[2].endsWith("index.json") ? index() : index().abilities[0]) });
  try {
    await assert.rejects(fixtureValue.client.discover("bad aid"), /AID/);
    await fixtureValue.client.discover("provider.agentid.cn");
    await assert.rejects(fixtureValue.client.call("provider.agentid.cn", "status/read", {}), /schema/);
    await assert.rejects(fixtureValue.client.call("provider.agentid.cn", "other", { device: "x" }), /能力/);
  } finally { await fixtureValue.cleanup(); }

  for (const denied of [{ allowed_modes: ["auto"] }, { detail_ref: "../secret.json" }]) {
    const entry = index(denied).abilities[0];
    const fake = await fixture((args) => args[2].includes("/.well-known/") ? { ok: false, error: { code: "FS_NOT_FOUND" } } : args[2].endsWith("index.json") ? { abilities: [entry] } : entry, { entry });
    try {
      await assert.rejects(fake.client.call("provider.agentid.cn", "status/read", { device: "x" }), /契约|引用|路径/);
      assert.equal((await fake.args()).filter((args) => args[0] === "msg").length, 0);
    } finally { await fake.cleanup(); }
  }
});

test("pending 不重发，request get 读取业务结果并校验关联字段", async () => {
  const fixtureValue = await fixture((args) => {
    if (args[0] === "fs") {
      if (args[2].includes("/.well-known/")) return { ok: false, error: { code: "FS_NOT_FOUND" } };
      return { command: "cat", binary: false, text: JSON.stringify(args[2].endsWith("index.json") ? index() : index().abilities[0]) };
    }
    if (args[1] === "send") { const payload = JSON.parse(args[args.indexOf("--payload") + 1]); return { ok: true, request_state: "pending", request_id: payload.call_id }; }
    if (args[1] === "request" && args[2] === "get") { const lines=(globalThis as any).fs.readFileSync((globalThis as any).logPath,"utf8").trim().split(String.fromCharCode(10)).filter(Boolean) as string[]; const sent=JSON.parse(lines.find((line) => JSON.parse(line)[1] === "send")!); const payload=JSON.parse(sent[sent.indexOf("--payload")+1]); return { ok: true, request: { state: "completed", responsePayload: response({ call_id: payload.call_id, operation_id: payload.operation_id }) } }; }
    throw new Error("unexpected command");
  });
  try {
    const providerAid = "provider.agentid.cn";
    const pending = await fixtureValue.client.call(providerAid, "status/read", { device: "phone" });
    assert.equal(pending.status, "pending");
    assert.equal((await fixtureValue.args()).filter((args) => args[1] === "send").length, 1);
    const completed = await fixtureValue.client.getRequest(providerAid, pending.requestId!);
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.result, { online: true });
    assert.equal((await fixtureValue.args()).filter((args) => args[1] === "send").length, 1);
    await assert.rejects(fixtureValue.client.getRequest(providerAid, "bad id"), /request_id/);
  } finally { await fixtureValue.cleanup(); }
});
