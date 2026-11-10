import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("Hermes Python 入口加载官方依赖并提取 receipt，异常不泄露凭据", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermes-helper-"));
  try {
    await mkdir(join(root, "pm"));
    await mkdir(join(root, "hermes_cli"));
    await writeFile(join(root, "pm", "environments.py"), "def activate_dependencies(root):\n    pass\n");
    await writeFile(join(root, "hermes_cli", "gateway_client.py"), `
import asyncio, os
class Client:
    def __init__(self): self.events = asyncio.Queue()
    async def __aenter__(self): return self
    async def __aexit__(self, *args): pass
    async def rpc(self, method, **kw):
        if method == "session.resume" and kw["session_id"] == "fail": raise RuntimeError("secret-key-must-not-leak")
        if method == "prompt.submit": return {"admission_id": "a"}
        if method == "prompt.receipt": return {"status": "terminal", "outcome": "completed", "result": {"final_response": "中文回复"}}
        if method == "session.create": return {"session_id": "真实ID"}
        return {}
def connect_gateway():
    assert "HERMES_TUI_GATEWAY_URL" not in os.environ
    return Client()
`);
    const run = (request: object) => spawnSync("python3", [join(process.cwd(), "src-ts/plugins/hermes/gateway-client.py")], {
      input: JSON.stringify(request), encoding: "utf8", env: { ...process.env, HERMES_AGENT_SOURCE: root, HERMES_TUI_GATEWAY_URL: "wss://invalid.example" },
    });
    const complete = run({ op: "complete", sessionId: "session", task: "你好", timeoutMs: 1000 });
    assert.equal(complete.status, 0, complete.stderr);
    assert.deepEqual(JSON.parse(complete.stdout), { ok: true, sessionId: "session", text: "中文回复" });
    const create = run({ op: "create", title: "测试" });
    assert.equal(JSON.parse(create.stdout).sessionId, "真实ID");
    const failure = run({ op: "resume", sessionId: "fail" });
    assert.equal(failure.status, 1);
    assert.doesNotMatch(failure.stdout + failure.stderr, /secret-key-must-not-leak/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
