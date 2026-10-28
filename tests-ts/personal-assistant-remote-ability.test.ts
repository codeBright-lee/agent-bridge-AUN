import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RemoteAbilityClient } from "../src-ts/plugins/personal-assistant/remote-ability";

async function fixture(responses: (args: string[]) => unknown, globals: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pa-remote-ability-"));
  const logPath = join(dir, "args.jsonl");
  const ecPath = join(dir, "ec");
  const defaultIndex = `const fs=require('node:fs');const logPath=${JSON.stringify(logPath)};const index=()=>({abilities:[{path:"status/read",definition_id:"status-v1",detail_ref:"ability/status.json",params_schema:{type:"object",additionalProperties:false,properties:{device:{type:"string"}},required:["device"]},result_schema:{type:"object"},effects:["read"],auth_required:false,require_confirm:false}]});const response=(overrides={})=>({type:"ability",role:"result",call_id:"call-fixed",operation_id:"op-fixed",ability_path:"status/read",definition_id:"status-v1",ok:true,execution_state:"completed",result:{online:true},...overrides});`;
  const declarations = Object.entries(globals).map(([key, value]) => `const ${key}=${JSON.stringify(value)};`).join("");
  const responder = `${defaultIndex}${declarations}globalThis.fs=fs;globalThis.logPath=logPath;const args=process.argv.slice(2);fs.appendFileSync(logPath,JSON.stringify(args)+'\\n');const value=(${responses.toString()})(args);process.stdout.write(JSON.stringify(value));`;
  await writeFile(ecPath, `#!/usr/bin/env node\n${responder}\n`);
  await chmod(ecPath, 0o755);
  return {
    client: new RemoteAbilityClient({ selfAid: "self.agentid.cn", ecPath }),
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

test("命令参数经 execFile 直传，远端 schema 和只读契约控制调用", async () => {
  const fixtureValue = await fixture((args) => {
    if (args[0] === "fs") return { command: "cat", binary: false, text: JSON.stringify(args[2].endsWith("index.json") ? index() : index().abilities[0]) };
    if (args[0] === "msg" && args[1] === "send") { const payload = JSON.parse(args[args.indexOf("--payload") + 1]); return { ok: true, request_state: "completed", request_id: payload.call_id, response: response({ call_id: payload.call_id, operation_id: payload.operation_id }) }; }
    throw new Error("unexpected command");
  });
  try {
    const providerAid = "provider.agentid.cn";
    await fixtureValue.client.discover(providerAid);
    const unsafeText = "x; touch /tmp/remote-ability-injected";
    const result = await fixtureValue.client.call(providerAid, "status/read", { device: unsafeText });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.result, { online: true });
    const args = await fixtureValue.args();
    assert.deepEqual(args[0], ["fs", "cat", `${providerAid}:/ability/index.json`, "--format", "json"]);
    assert.deepEqual(args[1], ["fs", "cat", `${providerAid}:/ability/status.json`, "--format", "json"]);
    assert.equal(args[2][0], "msg");
    assert.equal(args[2][1], "send");
    assert.ok(args[2].includes("--payload"));
    assert.ok(args[2].includes("--return"));
    assert.ok(args[2].includes("required"));
    assert.equal(args[2].includes("--shell"), false);
    const payload = JSON.parse(args[2][args[2].indexOf("--payload") + 1]);
    assert.equal(payload.params.device, unsafeText);
    assert.match(payload.call_id, /^c-/);
    assert.match(payload.operation_id, /^op-/);
  } finally { await fixtureValue.cleanup(); }
});

test("拒绝无效 AID、参数 schema 和非只读或需授权契约", async () => {
  const fixtureValue = await fixture((args) => ({ command: "cat", binary: false, text: JSON.stringify(args[2].endsWith("index.json") ? index() : index().abilities[0]) }));
  try {
    await assert.rejects(fixtureValue.client.discover("bad aid"), /AID/);
    await fixtureValue.client.discover("provider.agentid.cn");
    await assert.rejects(fixtureValue.client.call("provider.agentid.cn", "status/read", {}), /schema/);
    await assert.rejects(fixtureValue.client.call("provider.agentid.cn", "other", { device: "x" }), /能力/);
  } finally { await fixtureValue.cleanup(); }

  for (const denied of [{ effects: ["read", "write"] }, { auth_required: true }, { require_confirm: true }, { detail_ref: "../secret.json" }]) {
    const entry = index(denied).abilities[0];
    const fake = await fixture((args) => args[2].endsWith("index.json") ? { abilities: [entry] } : entry, { entry });
    try {
      await assert.rejects(fake.client.call("provider.agentid.cn", "status/read", { device: "x" }), /契约|引用|路径/);
      assert.equal((await fake.args()).filter((args) => args[0] === "msg").length, 0);
    } finally { await fake.cleanup(); }
  }
});

test("pending 不重发，request get 读取业务结果并校验关联字段", async () => {
  const fixtureValue = await fixture((args) => {
    if (args[0] === "fs") return { command: "cat", binary: false, text: JSON.stringify(args[2].endsWith("index.json") ? index() : index().abilities[0]) };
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
