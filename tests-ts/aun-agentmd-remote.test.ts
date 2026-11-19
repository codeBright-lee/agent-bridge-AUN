import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { runPluginCommand } from "../src-ts/cli-commands";
import { AunPlugin } from "../src-ts/plugins/aun";
import { readRemoteAgentMd, RemoteAgentMdError } from "../src-ts/plugins/aun/agentmd-remote";

const aid = "remote-bridge.agentid.cn";
const content = `---\naid: ${aid}\nname: 远端桥接\ntype: agent\nexttype: desktop-bridge\ntags: [桌面]\n---\n# 桌面能力\n支持查询桌面状态。\n`;
const card = () => ({ aid, content, verification: { status: "verified", ownership_status: "not_applicable" }, etag: '"remote-v1"', last_modified: "2026-11-19T05:00:00Z", status: 200 });
const rejectsCode = (promise: Promise<unknown>, code: string) => assert.rejects(promise, error => error instanceof RemoteAgentMdError && error.code === code);

test("远端公开名片使用 SDK 下载验签，返回正文、身份字段和完整摘要", async () => {
  const calls: unknown[][] = [];
  const result = await readRemoteAgentMd({ downloadAgentMd: async (...args) => { calls.push(args); return { ok: true, data: card() }; } }, aid, { timeoutMs: 5000 });
  assert.deepEqual(calls, [[aid, 5000]]);
  assert.equal(result.aid, aid);
  assert.equal(result.content, content);
  assert.equal(result.source, "remote");
  assert.equal(result.frontmatter.exttype, "desktop-bridge");
  assert.deepEqual(result.frontmatter.tags, ["桌面"]);
  assert.deepEqual(result.verification, card().verification);
  assert.equal(result.sha256, createHash("sha256").update(content, "utf8").digest("hex"));
  assert.equal(result.etag, '"remote-v1"');
  assert.equal(result.lastModified, "2026-11-19T05:00:00Z");
  assert.equal(result.status, 200);
});

test("旧 SDK 通过强制远端 resolve 读取名片，兼容外层证书对象", async () => {
  const calls: unknown[][] = [];
  const result = await readRemoteAgentMd({ resolve: async (...args) => {
    calls.push(args);
    return { ok: true, data: { aid: { cert: "证书对象" }, agent_md: card(), source: { cert_from_cache: false, agent_md_fetched: true } } };
  } }, aid);
  assert.deepEqual(calls, [[aid, { forceRefresh: true, timeout: 30_000, skipAgentMd: false }]]);
  assert.equal(result.content, content);
  assert.equal(result.verification.status, "verified");
});

test("远端名片未验签或身份不一致时，不返回可用名片", async () => {
  const read = (value: unknown) => readRemoteAgentMd({ downloadAgentMd: async () => ({ ok: true, data: value }) }, aid);
  await rejectsCode(read({ ...card(), verification: { status: "unverified" } }), "AGENTMD_UNVERIFIED");
  await rejectsCode(read({ ...card(), verification: undefined }), "AGENTMD_UNVERIFIED");
  await rejectsCode(read({ ...card(), aid: "another.agentid.cn" }), "INVALID_RESPONSE");
  await rejectsCode(read({ ...card(), content: content.replace(aid, "another.agentid.cn") }), "AGENTMD_INVALID");
  await rejectsCode(read({ ...card(), content: "只有正文，没有身份声明。" }), "AGENTMD_INVALID");
  await rejectsCode(read({ ...card(), content: `---\naid: ${aid}\n---\n缺少类型。\n` }), "AGENTMD_INVALID");
});

test("远端名片拒绝超限或无效响应，保留 SDK 失败原因", async () => {
  await rejectsCode(readRemoteAgentMd({ downloadAgentMd: async () => ({ ok: true, data: { ...card(), content: content + "中".repeat(3000) } }) }, aid), "OUTPUT_LIMIT");
  await rejectsCode(readRemoteAgentMd({ downloadAgentMd: async () => undefined }, aid), "INVALID_RESPONSE");
  await rejectsCode(readRemoteAgentMd({ downloadAgentMd: async () => ({ ok: true, data: {} }) }, aid), "INVALID_RESPONSE");
  await rejectsCode(readRemoteAgentMd({ downloadAgentMd: async () => ({ ok: false, error: { code: "NOT_FOUND", message: "未找到远端名片" } }) }, aid), "NOT_FOUND");
  await rejectsCode(readRemoteAgentMd({}, aid), "NOT_SUPPORTED");
});

test("名片请求先校验 AID 和超时参数，不发出无效网络请求", async () => {
  let calls = 0;
  const store = { downloadAgentMd: async () => { calls++; return { ok: true, data: card() }; } };
  await rejectsCode(readRemoteAgentMd(store, "不是AID"), "INVALID_AID");
  for (const timeoutMs of [0, -1, 120_001, 1.5, Number.NaN]) await rejectsCode(readRemoteAgentMd(store, aid, { timeoutMs }), "INVALID_REQUEST");
  assert.equal(calls, 0);
});

async function withCli(plugin: AunPlugin, run: (port: number) => Promise<void>) {
  const internal = plugin as any;
  const server = createServer((request, response) => {
    if (request.url === "/api/plugins") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ plugins: [{ id: "aun", version: "1.0.0", displayName: "AUN 通道", status: "ready", capabilities: ["cli"] }] }));
    } else if (request.method === "GET") void internal.listCommands(request, response);
    else void internal.runCommand(request, response);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try { await run((server.address() as { port: number }).port); }
  finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

test("mab agentmd get 可读未连接远端 AID，不能借此导入身份或开放发布", async () => {
  const plugin = new AunPlugin() as any;
  const calls: string[] = [];
  plugin.context = { managementActor: () => "local" };
  plugin.store = {
    downloadAgentMd: async (target: string) => { calls.push(target); return { ok: true, data: card() }; },
    load: () => { assert.fail("公开读取不得加载目标本地身份"); },
    register: () => { assert.fail("公开读取不得创建目标本地身份"); },
    uploadAgentMd: () => { assert.fail("未连接目标不得发布名片"); },
  };
  await withCli(plugin, async port => {
    const read = await runPluginCommand("aun", ["agentmd", "get", aid, "--json"], port);
    assert.equal(read.exitCode, 0);
    const result = JSON.parse(read.stdout);
    assert.equal(result.ok, true);
    assert.equal(result.message, content);
    assert.equal(result.data.content, content);
    assert.equal(result.data.verification.status, "verified");
    assert.equal(plugin.clients.size, 0);
    assert.deepEqual(calls, [aid]);
    const write = await runPluginCommand("aun", ["agentmd", "set", aid, "description", "新描述", "--json"], port);
    assert.notEqual(write.exitCode, 0);
    assert.equal(JSON.parse(write.stdout).ok, false);
    assert.deepEqual(calls, [aid]);
  });
});

test("远端公开 get 保留管理身份校验，SDK 失败在 CLI 中返回结构化错误", async () => {
  const plugin = new AunPlugin() as any;
  let calls = 0;
  plugin.store = { downloadAgentMd: async () => { calls++; return { ok: false, error: { code: "NOT_FOUND", message: "未找到远端名片" } }; } };
  plugin.context = { managementActor: () => undefined };
  await withCli(plugin, async port => {
    const denied = await runPluginCommand("aun", ["agentmd", "get", aid, "--json"], port);
    assert.notEqual(denied.exitCode, 0);
    assert.equal(JSON.parse(denied.stdout).data.code, "MANAGEMENT_AUTH_REQUIRED");
    assert.equal(calls, 0);
    plugin.context = { managementActor: () => "local" };
    const failed = await runPluginCommand("aun", ["agentmd", "get", aid, "--json"], port);
    assert.notEqual(failed.exitCode, 0);
    assert.equal(JSON.parse(failed.stdout).data.code, "NOT_FOUND");
    assert.equal(calls, 1);
    const invalid = await runPluginCommand("aun", ["agentmd", "get", aid, "额外参数", "--json"], port);
    assert.notEqual(invalid.exitCode, 0);
    assert.equal(JSON.parse(invalid.stdout).data.code, "INVALID_ARGUMENT");
    assert.equal(calls, 1);
  });
});
