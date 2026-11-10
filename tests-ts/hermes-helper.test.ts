import { HermesGatewayClient } from "../src-ts/plugins/hermes/client";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("Hermes Python 入口加载官方依赖并提取 receipt，异常不泄露凭据", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermes-helper-"));
  try {
    const source = join(root, "hermes-agent");
    await mkdir(source);
    await mkdir(join(source, "pm"));
    await mkdir(join(source, "hermes_cli"));
    await writeFile(join(source, "pm", "environments.py"), "def activate_dependencies(root):\n    pass\n");
    await writeFile(join(source, "hermes_cli", "gateway_client.py"), `
import asyncio, os, json, base64
from pathlib import Path
class Client:
    def __init__(self): self.events = asyncio.Queue()
    async def __aenter__(self): return self
    async def __aexit__(self, *args): pass
    async def rpc(self, method, **kw):
        with (Path(os.environ["HERMES_AGENT_SOURCE"]) / "calls.jsonl").open("a", encoding="utf8") as f: f.write(json.dumps({"method":method,"params":kw})+"\\n")
        if method == "file.attach":
            if kw["name"] == "failed.txt": raise RuntimeError("secret-key-must-not-leak")
            assert base64.b64decode(kw["data_url"].split(",",1)[1]) == b"HERMES_FILE_7913"
            return {"attached":True,"ref_text":"@file:C:/hermes/attachments/file.txt"}
        if method == "image.attach_bytes":
            assert base64.b64decode(kw["content_base64"]).startswith(bytes([137,80,78,71,13,10,26,10]))
            return {"attached":True,"path":"C:/hermes/cache/images/image.png","mime":"image/png"}
        if method == "session.resume" and kw["session_id"] == "fail": raise RuntimeError("secret-key-must-not-leak")
        if method == "prompt.submit": return {"admission_id": "a"}
        if method == "prompt.receipt": return {"status": "terminal", "outcome": "completed", "result": {"final_response": ("中文跨块📎回复" * 20000 if kw["session_id"] == "编码会话" else "中文回复")}}
        if method == "session.create": return {"session_id": "真实ID"}
        return {}
def connect_gateway():
    assert "HERMES_TUI_GATEWAY_URL" not in os.environ
    return Client()
`);
    const run = (request: object) => spawnSync("python3", [join(process.cwd(), "src-ts/plugins/hermes/gateway-client.py")], {
      input: JSON.stringify(request), encoding: "utf8", env: { ...process.env, HERMES_AGENT_SOURCE: source, HERMES_TUI_GATEWAY_URL: "wss://invalid.example" },
    });
    const complete = run({ op: "complete", sessionId: "session", task: "你好", timeoutMs: 1000 });
    assert.equal(complete.status, 0, complete.stderr);
    assert.deepEqual(JSON.parse(complete.stdout), { ok: true, sessionId: "session", text: "中文回复" });
    const create = run({ op: "create", title: "测试" });
    assert.equal(JSON.parse(create.stdout).sessionId, "真实ID");
    const failure = run({ op: "resume", sessionId: "fail" });
    assert.equal(failure.status, 1);
    assert.doesNotMatch(failure.stdout + failure.stderr, /secret-key-must-not-leak/);
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const attachments = [
      { kind: "file", filename: "报告.txt", contentType: "text/plain", data: Buffer.from("HERMES_FILE_7913").toString("base64") },
      { kind: "image", filename: "测试.png", contentType: "image/png", data: png.toString("base64") },
    ];
    await writeFile(join(source, "calls.jsonl"), "");
    const mixed = run({ op: "complete", sessionId: "session", task: "阅读附件", attachments });
    assert.equal(mixed.status, 0, mixed.stderr);
    const calls = (await readFile(join(source, "calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(x => x.method), ["session.resume", "file.attach", "image.attach_bytes", "prompt.submit", "prompt.receipt"]);
    const submit = calls.find(x => x.method === "prompt.submit").params;
    assert.ok(submit.text.includes("@file:C:/hermes/attachments/file.txt"));
    assert.ok(submit.text.includes("阅读附件"));
    assert.deepEqual(submit.attachments, [{ path: "C:/hermes/cache/images/image.png", mime: "image/png" }]);
    const client = new HermesGatewayClient({ hermesHome: root, pythonPath: "python3" });
    await client.connect();
    await client.createSession("中文标题📎");
    const unicode = await client.complete("请读取中文正文📎", "编码会话", 1000, undefined, [{ kind: "file", filename: "报告.txt", contentType: "text/plain", data: Buffer.from("HERMES_FILE_7913") }]);
    assert.equal(unicode.text, "中文跨块📎回复".repeat(20000));
    client.close();
    const protocol = (await readFile(join(source, "calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.ok(protocol.some(x => x.method === "session.create" && x.params.title === "中文标题📎"));
    assert.ok(protocol.some(x => x.method === "file.attach" && x.params.name === "报告.txt"));
    assert.ok(protocol.some(x => x.method === "prompt.submit" && x.params.text.includes("请读取中文正文📎")));
    await writeFile(join(source, "calls.jsonl"), "");
    const refused = run({ op: "complete", sessionId: "session", task: "读取失败的文件", attachments: [{ ...attachments[0], filename: "failed.txt" }] });
    assert.equal(refused.status, 1);
    const refusedCalls = await readFile(join(source, "calls.jsonl"), "utf8");
    assert.doesNotMatch(refusedCalls, /prompt.submit/);
    assert.doesNotMatch(refused.stdout + refused.stderr, /secret-key-must-not-leak/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
