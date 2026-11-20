import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { LayoutNotifications } from "../src-ts/desktop-layouts/notifications";
import type { LayoutDiagnostic } from "../src-ts/desktop-layouts/profile";

const diagnostic: LayoutDiagnostic = { identity: { pluginId: "qwenwork", desktopVersion: "2.1.0-26111906", platform: "win32", channel: "stable", language: "zh-CN" }, kind: "compatible-new-version", profileHashes: [], missingControls: [], errorCode: "LAYOUT_COMPATIBLE_NEW_VERSION" };
test("新版兼容通知重启后仍去重，未知投递只查询并在固定一小时后停止", async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR!, "layout-notification-"));
  let now = 1000, sends = 0, queries = 0;
  const port = { readPublic: async () => new Uint8Array(), publish: async () => {}, notify: async (request: any) => { sends++; return { requestId: request.requestId, status: "unknown" }; }, queryNotification: async (requestId: string) => { queries++; return { requestId, status: "unknown" }; } };
  const options = { stateDir: dir, owner: async () => "lihui7.agentid.cn", port: () => port, now: () => now };
  try {
    const first = new LayoutNotifications(options); await first.report(diagnostic);
    const [record] = await first.state();
    const restarted = new LayoutNotifications(options); await restarted.report(diagnostic);
    assert.equal(sends, 1);
    now = record.retry!.nextAttemptAt; await restarted.tick();
    assert.equal(sends, 1); assert.equal(queries, 1);
    now = record.retry!.deadlineAt; await restarted.tick();
    assert.equal((await restarted.state())[0].status, "failed");
    await restarted.report(diagnostic); assert.equal(sends, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("网络未知版本不通知；Owner 变化取消旧通知；accepted 不冒充送达", async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR!, "layout-notification-owner-"));
  let owner = "lihui7.agentid.cn", sends = 0;
  const port = { readPublic: async () => new Uint8Array(), publish: async () => {}, notify: async (request: any) => { sends++; return { requestId: request.requestId, status: "accepted" }; }, queryNotification: async (requestId: string) => ({ requestId, status: "unknown" }) };
  try {
    const notifications = new LayoutNotifications({ stateDir: dir, owner: async () => owner, port: () => port });
    await notifications.report({ ...diagnostic, kind: "version-unknown", errorCode: "RATE_LIMITED" });
    assert.equal(sends, 0);
    await notifications.report(diagnostic); assert.equal((await notifications.state())[0].status, "accepted");
    owner = "newowner.agentid.cn"; await notifications.tick();
    assert.equal((await notifications.state())[0].status, "cancelled");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
