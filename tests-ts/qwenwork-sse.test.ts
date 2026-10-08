import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { OpenAIAdapter } from "../src-ts/plugins/qwenwork/openai-adapter";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

test("OpenAI adapter separates SSE events with real blank lines", async () => {
  const exchanges: string[] = [];
  const adapter = new OpenAIAdapter(async () => "hello from qwen", { onExchange: (direction, text) => exchanges.push(`${direction}:${text}`) });
  const server = createServer((req, res) => void adapter.handle(req, res));
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwenwork", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.match(text, /data: .*\n\ndata: .*\n\ndata: \[DONE\]\n\n$/);
    assert.ok(!text.includes("\\n\\n"), "SSE must contain actual newlines");
    assert.deepEqual(exchanges, ["request:hi", "reply:hello from qwen"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("OpenAI adapter exposes qwenwork model and validates user messages", async () => {
  const adapter = new OpenAIAdapter(async () => "unused");
  const server = createServer((req, res) => void adapter.handle(req, res));
  const port = await listen(server);
  try {
    const models = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.deepEqual((await models.json() as { data: Array<{ id: string }> }).data[0].id, "qwenwork");
    const invalid = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("OpenAI adapter supports a plugin-specific URL prefix", async () => {
  const adapter = new OpenAIAdapter(async () => "ok", { prefix: "/dsh/v1", model: "dsh" });
  const server = adapter.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/dsh/v1/models`);
    assert.equal((await response.json() as { data: Array<{ id: string }> }).data[0].id, "dsh");
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
