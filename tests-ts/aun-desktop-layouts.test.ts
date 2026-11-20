import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { AunDesktopLayouts, DESKTOP_LAYOUT_INDEX_PATH } from "../src-ts/plugins/aun/desktop-layouts";
import { AunFsError } from "../src-ts/plugins/aun/fs";
import { MAX_LAYOUT_INDEX_BYTES, MAX_LAYOUT_PROFILE_BYTES } from "../src-ts/desktop-layouts/profile";

test("AUN 发布包独立加载布局端口并保持共享读取预算", async () => {
  const load = createRequire(__filename);
  for (const directory of ["packages/aun", "plugins/aun"]) {
    const { AunDesktopLayouts: PublishedPort } = load(resolve(directory, "dist/src-ts/plugins/aun/desktop-layouts.js")) as { AunDesktopLayouts: typeof AunDesktopLayouts };
    const port = new PublishedPort({ readPublic: async () => new Uint8Array([1]) });
    const profile = "/bridge/desktop-layouts/v1/qwenwork/2.1.0/r1/layout.json";
    for (const [path, budget] of [[DESKTOP_LAYOUT_INDEX_PATH, MAX_LAYOUT_INDEX_BYTES], [profile, MAX_LAYOUT_PROFILE_BYTES]] as const) {
      assert.deepEqual([...await port.readPublic("lihui7.agentid.cn", path, budget)], [1]);
      await assert.rejects(port.readPublic("lihui7.agentid.cn", path, budget + 1), (error: unknown) => (error as { code?: string }).code === "INVALID_REQUEST");
    }
  }
});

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
