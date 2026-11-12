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
