import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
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
    const first = new LayoutNotifications(options); await first.report(diagnostic); await first.tick();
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

test("通知投递挂起不阻塞诊断返回，Owner 改变取消旧等待且忽略迟到结果", async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR!, "layout-notification-async-"));
  let owner = "lihui7.agentid.cn", started!: () => void, finish!: (value: { requestId: string; status: string }) => void;
  let observedSignal: AbortSignal | undefined;
  const began = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<{ requestId: string; status: string }>(resolve => { finish = resolve; });
  const notifications = new LayoutNotifications({ stateDir: dir, owner: async () => owner, port: () => ({
    readPublic: async () => new Uint8Array(), publish: async () => {},
    notify: async (_request, signal) => { observedSignal = signal; started(); return pending; },
    queryNotification: async requestId => ({ requestId, status: "unknown" }),
  }) });
  try {
    await notifications.report(diagnostic);
    await began;
    assert.equal((await notifications.state())[0].status, "unknown");
    owner = "newowner.agentid.cn";
    notifications.invalidate();
    await notifications.tick();
    assert.equal(observedSignal?.aborted, true);
    finish({ requestId: "late", status: "delivered" });
    assert.equal((await notifications.state())[0].status, "cancelled");
  } finally { notifications.close(); finish?.({ requestId: "late", status: "delivered" }); await rm(dir, { recursive: true, force: true }); }
});

test("通知账本拒绝无效记录而不尝试投递", async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR!, "layout-notification-invalid-"));
  try {
    await mkdir(join(dir, "desktop-layouts"));
    await writeFile(join(dir, "desktop-layouts", "notifications.json"), JSON.stringify({ schema: 1, records: [{ status: "pending" }] }));
    const notifications = new LayoutNotifications({ stateDir: dir, owner: async () => "lihui7.agentid.cn", port: () => { throw new Error("不应投递"); } });
    await assert.rejects(notifications.state(), /布局通知记录无效/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("关联解除后立即取消原通知，迟到成功回执不能将其改为已送达", async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR!, "layout-notification-unbind-"));
  let started!: () => void, finish!: (value: { requestId: string; status: string }) => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<{ requestId: string; status: string }>(resolve => { finish = resolve; });
  const notifications = new LayoutNotifications({ stateDir: dir, owner: async () => "lihui7.agentid.cn", port: () => ({ readPublic: async () => new Uint8Array(), publish: async () => {}, notify: async () => { started(); return pending; }, queryNotification: async requestId => ({ requestId, status: "unknown" }) }) });
  try {
    await notifications.report(diagnostic); await began;
    await notifications.cancel("qwenwork");
    await notifications.tick();
    finish({ requestId: "late", status: "delivered" });
    assert.equal((await notifications.state())[0].status, "cancelled");
  } finally { notifications.close(); await rm(dir, { recursive: true, force: true }); }
});

test("网络未知版本不通知；Owner 变化取消旧通知；accepted 不冒充送达", async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR!, "layout-notification-owner-"));
  let owner = "lihui7.agentid.cn", sends = 0;
  const port = { readPublic: async () => new Uint8Array(), publish: async () => {}, notify: async (request: any) => { sends++; return { requestId: request.requestId, status: "accepted" }; }, queryNotification: async (requestId: string) => ({ requestId, status: "unknown" }) };
  try {
    const notifications = new LayoutNotifications({ stateDir: dir, owner: async () => owner, port: () => port });
    await notifications.report({ ...diagnostic, kind: "version-unknown", errorCode: "RATE_LIMITED" });
    assert.equal(sends, 0);
    await notifications.report(diagnostic); await notifications.tick(); assert.equal((await notifications.state())[0].status, "accepted");
    owner = "newowner.agentid.cn"; await notifications.tick();
    assert.equal((await notifications.state())[0].status, "cancelled");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
