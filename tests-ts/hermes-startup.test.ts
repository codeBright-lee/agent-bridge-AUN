import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import childProcess = require("node:child_process");
import { HermesGatewayClient } from "../src-ts/plugins/hermes/client";

test("Hermes 冷启动健康连接允许官方 60 秒启动预算，连接超时不声称任务已提交", async t => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
  t.mock.method(childProcess, "spawn", () => child as any);
  let expire!: () => void;
  let budget = 0;
  t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms: number) => {
    expire = callback; budget = ms; return { unref() {} };
  }) as any);
  t.mock.method(globalThis, "clearTimeout", (() => {}) as any);
  const client = new HermesGatewayClient({ pythonPath: process.execPath });
  const connecting = client.connect();
  const rejected = assert.rejects(connecting, error => {
    assert.match(String(error), /连接或会话操作等待超时.*未提交任务/);
    assert.doesNotMatch(String(error), /桌面任务可能仍在运行/);
    return true;
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(budget >= 90_000, "连接预算必须覆盖官方冷启动、首次 RPC 和 Python 导入");
  expire();
  await rejected;
  assert.equal(client.connected(), false);
  client.close();
});

test("Hermes Gateway 会话操作允许冷连接预算", async t => {
  const timeouts: number[] = [];
  const nativeSetTimeout = globalThis.setTimeout;
  type FakeChild = EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): void };
  const children: FakeChild[] = [];
  function createChild(): FakeChild {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
    }) as FakeChild;
    let input = "";
    child.stdin.on("data", chunk => { input += String(chunk); });
    child.stdin.on("end", () => {
      const request = JSON.parse(input) as { op: string };
      const response = request.op === "create" ? { ok: true, sessionId: "新建会话" }
        : request.op === "recent" ? { ok: true, page: { sessions: [] } }
          : { ok: true };
      child.stdout.end(`${JSON.stringify(response)}\n`, () => child.emit("close", 0));
    });
    children.push(child);
    return child;
  }
  t.mock.method(childProcess, "spawn", () => createChild() as any);
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === "number") timeouts.push(ms);
    return nativeSetTimeout(callback, ms, ...args);
  }) as any);

  const client = new HermesGatewayClient({ hermesHome: process.cwd(), pythonPath: process.execPath });
  try {
    await client.connect();
    timeouts.length = 0;
    assert.equal(await client.createSession("冷启动任务"), "新建会话");
    await client.resumeSession("existing-session");
    await client.listSessions(1);
    assert.equal(children.length, 4);
    assert.ok(timeouts.filter(timeout => timeout >= 120_000).length >= 3);
  } finally {
    client.close();
    for (const child of children) { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); }
  }
});
