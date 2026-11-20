import assert from "node:assert/strict";
import test from "node:test";
import { AunDesktopLayouts, DESKTOP_LAYOUT_INDEX_PATH } from "../src-ts/plugins/aun/desktop-layouts";
import { AunFsError } from "../src-ts/plugins/aun/fs";

test("AUN 布局端口只读取固定索引和布局路径，并保留调用方取消信号", async () => {
  const calls: unknown[][] = [];
  const port = new AunDesktopLayouts({ readPublic: async (...args) => { calls.push(args); return new Uint8Array([1, 2]); } });
  const signal = new AbortController().signal;
  assert.deepEqual([...await port.readPublic("lihui7.agentid.cn", DESKTOP_LAYOUT_INDEX_PATH, 128 * 1024, signal)], [1, 2]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][3], signal);
  await assert.rejects(port.readPublic("lihui7.agentid.cn", "/private.txt", 1024), (error: unknown) => error instanceof AunFsError && error.code === "INVALID_PATH");
  await assert.rejects(port.readPublic("lihui7.agentid.cn", DESKTOP_LAYOUT_INDEX_PATH, 256 * 1024), (error: unknown) => error instanceof AunFsError && error.code === "INVALID_REQUEST");
});

test("发布和任意通知在未绑定授权实现时明确拒绝", async () => {
  const port = new AunDesktopLayouts();
  await assert.rejects(port.publish("lihui7.agentid.cn", {} as never), (error: unknown) => error instanceof AunFsError && error.code === "UNSUPPORTED");
  await assert.rejects(port.notify({} as never), (error: unknown) => error instanceof AunFsError && error.code === "UNSUPPORTED");
  await assert.rejects(port.queryNotification("request-1"), (error: unknown) => error instanceof AunFsError && error.code === "UNSUPPORTED");
});
