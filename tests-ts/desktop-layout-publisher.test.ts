import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DesktopLayoutPublisher, type LayoutPublisherAdapter } from "../src-ts/desktop-layouts/publisher";
import type { LayoutIdentity } from "../src-ts/desktop-layouts/profile";
import { sha256 } from "../src-ts/desktop-layouts/profile";

const rootBase = process.env.TMPDIR;
assert.ok(rootBase);
const aid = "lihui7.agentid.cn";
const identity: LayoutIdentity = { pluginId: "qwenwork", desktopVersion: "2.1.0-26111801", platform: "win32", channel: "stable", language: "zh-CN" };
const controls = { input: { attributes: { "data-testid": "editor" } }, send: { tag: "button", attributes: { "data-testid": "send" } } };
function adapter(state: "idle" | "busy" | "disconnected" = "idle"): LayoutPublisherAdapter {
  return { operations: ["chat"], versions: async () => ({ installed: identity, running: identity }), inspect: async () => ({ state, ...(state === "idle" ? { identity, controls } : {}) } as any), probe: async () => ({ ok: true, reason: "通过", controls: {} }) };
}
function port(index: Uint8Array | undefined, calls: unknown[] = []) {
  return { calls, readPublic: async () => { if (index) return index; throw Object.assign(new Error("未找到"), { code: "NOT_FOUND", httpStatus: 404 }); }, publish: async (_aid: string, release: unknown) => { calls.push(release); }, notify: async () => ({ requestId: "n", status: "unsupported" }), queryNotification: async (requestId: string) => ({ requestId, status: "unsupported" }) };
}

test("发布端忙时只记录等待，空闲采集生成待验收候选且相同哈希不重复", async () => {
  const root = await mkdtemp(join(rootBase!, "desktop-layout-publisher-"));
  try {
    const adapters = new Map([["qwenwork", adapter("busy")]]);
    const publisher = new DesktopLayoutPublisher({ stateDir: root, publisherAid: aid, enabled: true, adapters, port: () => port(undefined) });
    await publisher.scan();
    assert.equal((await publisher.state())[0].stage, "waiting-idle");
    adapters.set("qwenwork", adapter());
    await publisher.scan();
    const first = (await publisher.state())[0];
    assert.equal(first.stage, "awaiting-verification");
    await publisher.scan();
    assert.equal((await publisher.state())[0].candidate?.profileHash, first.candidate?.profileHash);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("发布必须有真实 Peer 验收且版本文件不可覆盖，上传临时失败保留一小时预算", async () => {
  const root = await mkdtemp(join(rootBase!, "desktop-layout-publisher-release-"));
  try {
    const calls: unknown[] = [], fake = port(undefined, calls);
    const publisher = new DesktopLayoutPublisher({ stateDir: root, publisherAid: aid, enabled: true, adapters: new Map([["qwenwork", adapter()]]), port: () => fake, verifyEvidence: async () => true, now: () => 1000, random: () => 0.5, sourceCommit: "a".repeat(40) });
    await publisher.scan();
    const record = (await publisher.state())[0], candidate = await publisher.candidate(record.candidate!.id);
    assert.ok(candidate);
    await assert.rejects(publisher.publish("qwenwork"), /尚未完成真实验收/);
    await publisher.registerVerification({ candidateHash: candidate!.profileHash, identity, operations: ["chat"], sourceCommit: "a".repeat(40), peerAid: "peer.agentid.cn", peerRequestId: "req-1", resultReceivedAt: 1000 });
    await publisher.publish("qwenwork");
    assert.equal((await publisher.state())[0].stage, "published");
    assert.equal(calls.length, 1);
    const release = calls[0] as { entry: { path: string }; profileBytes: Uint8Array };
    assert.equal(release.entry.path, `/qwenwork/${identity.desktopVersion}/r1/layout.json`);
    assert.equal(sha256(release.profileBytes), candidate!.profileHash);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("发布端从持久状态恢复，不会因重启重置失败截止时间", async () => {
  const root = await mkdtemp(join(rootBase!, "desktop-layout-publisher-retry-"));
  try {
    const fake = { ...port(undefined), publish: async () => { throw Object.assign(new Error("限流"), { code: "RATE_LIMITED", retryAfterMs: 2_000 }); } };
    const options = { stateDir: root, publisherAid: aid, enabled: true, adapters: new Map([["qwenwork", adapter()]]), port: () => fake, verifyEvidence: async () => true, now: () => 1000, random: () => 0.5, sourceCommit: "a".repeat(40) };
    const first = new DesktopLayoutPublisher(options); await first.scan(); const candidate = await first.candidate((await first.state())[0].candidate!.id);
    await first.registerVerification({ candidateHash: candidate!.profileHash, identity, operations: ["chat"], sourceCommit: "a".repeat(40), peerAid: "peer.agentid.cn", peerRequestId: "req-1", resultReceivedAt: 1000 });
    await assert.rejects(first.publish("qwenwork"));
    const failed = (await first.state())[0];
    const second = new DesktopLayoutPublisher(options);
    assert.equal((await second.state())[0].retry?.firstFailureAt, failed.retry?.firstFailureAt);
    assert.equal((await second.state())[0].retry?.deadlineAt, failed.retry?.deadlineAt);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("安装版本和运行版本不符时等待；同版本控件变化立即废弃旧验收", async () => {
  const root = await mkdtemp(join(rootBase!, "layout-candidate-change-"));
  try {
    const fake = adapter();
    let stale = true;
    fake.versions = async () => ({ installed: { ...identity, desktopVersion: "2.1.0-26111906" }, running: stale ? identity : { ...identity, desktopVersion: "2.1.0-26111906" } });
    let changed = false;
    fake.inspect = async () => ({ state: "idle", identity: { ...identity, desktopVersion: "2.1.0-26111906" }, controls: changed ? { ...controls, input: { attributes: { "data-testid": "editor-v2" } } } : controls });
    const publisher = new DesktopLayoutPublisher({ stateDir: root, publisherAid: aid, enabled: true, adapters: new Map([["qwenwork", fake]]), port: () => port(undefined) });
    await publisher.scan(); assert.equal((await publisher.state())[0].errorCode, "DESKTOP_PROCESS_VERSION_STALE");
    stale = false; await publisher.scan();
    const before = (await publisher.state()).find(item => item.candidate)!;
    changed = true; await publisher.scan();
    const after = (await publisher.state()).find(item => item.candidate)!;
    assert.notEqual(after.candidate!.profileHash, before.candidate!.profileHash);
    assert.equal(after.candidate!.revision, before.candidate!.revision + 1);
    assert.equal(after.stage, "awaiting-verification");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("验收后发布前重新核对运行版本及控件，发生变化时不上传", async () => {
  const root = await mkdtemp(join(rootBase!, "layout-verified-change-"));
  try {
    const fake = adapter(), calls: unknown[] = [];
    const publisher = new DesktopLayoutPublisher({ stateDir: root, publisherAid: aid, enabled: true, adapters: new Map([["qwenwork", fake]]), port: () => port(undefined, calls), verifyEvidence: async () => true, sourceCommit: "a".repeat(40), now: () => 1000 });
    await publisher.scan();
    const candidate = await publisher.candidate((await publisher.state())[0].id);
    await publisher.registerVerification({ candidateHash: candidate!.profileHash, identity, operations: ["chat"], sourceCommit: "a".repeat(40), peerAid: "peer.agentid.cn", peerRequestId: "req-1", resultReceivedAt: 1000 });
    fake.inspect = async () => ({ state: "idle", identity, controls: { ...controls, input: { attributes: { "data-testid": "changed-editor" } } } });
    await publisher.publish("qwenwork");
    assert.equal(calls.length, 0);
    assert.equal((await publisher.state())[0].stage, "awaiting-verification");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("采集索引限流持久退避，重启及重复扫描不重置一小时截止", async () => {
  const root = await mkdtemp(join(rootBase!, "layout-scan-retry-"));
  let now = 1000, reads = 0;
  const fake = { ...port(undefined), readPublic: async () => { reads++; throw Object.assign(new Error("限流"), { code: "RATE_LIMITED" }); } };
  const options = { stateDir: root, publisherAid: aid, enabled: true, adapters: new Map([["qwenwork", adapter()]]), port: () => fake, now: () => now, random: () => 0.5 };
  try {
    const publisher = new DesktopLayoutPublisher(options); await publisher.scan();
    const before = (await publisher.state())[0]; assert.equal(before.retry?.deadlineAt, 3_601_000);
    const restarted = new DesktopLayoutPublisher(options); await restarted.scan(); assert.equal(reads, 1);
    now = before.retry!.deadlineAt; await restarted.scan();
    assert.equal((await restarted.state())[0].stage, "failed"); assert.equal(reads, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
