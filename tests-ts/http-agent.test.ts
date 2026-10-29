import assert from "node:assert/strict";
import test from "node:test";
import { HttpAgent } from "../src-ts/http-agent";

test("HTTP 验收 Agent 解析 OpenAI 兼容响应", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "reply" } }] }), { status: 200 })) as typeof fetch;
  try { assert.deepEqual(await new HttpAgent("http://127.0.0.1:1").send({ task: "hi" }), { text: "reply" }); }
  finally { globalThis.fetch = original; }
});
