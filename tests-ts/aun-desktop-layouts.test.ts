import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { AunPlugin } from "../src-ts/plugins/aun";
import { LayoutEvidenceLedger } from "../src-ts/desktop-layouts/evidence";
import { AunDesktopLayouts, DESKTOP_LAYOUT_INDEX_PATH } from "../src-ts/plugins/aun/desktop-layouts";
import { AunFsError } from "../src-ts/plugins/aun/fs";
import { sha256, MAX_LAYOUT_INDEX_BYTES, MAX_LAYOUT_PROFILE_BYTES, type LayoutProfile, type LayoutRelease } from "../src-ts/desktop-layouts/profile";

function publishFixture() {
  const aid = "lihui7.agentid.cn";
  const profile: LayoutProfile = { schema: "agent-bridge.desktop-layout.v1", publisher_aid: aid,
    identity: { pluginId: "qwenwork", desktopVersion: "2.1.0-26111801", platform: "win32", channel: "stable", language: "zh-CN" },
    revision: 1, min_plugin_version: "1.0.0", controls: { input: { attributes: { role: "textbox" } } } };
  const bytes = Buffer.from(JSON.stringify(profile));
  const entry = { identity: profile.identity, path: "/qwenwork/2.1.0-26111801/r1/layout.json", revision: 1, sha256: sha256(bytes), size_bytes: bytes.length, min_plugin_version: "1.0.0", status: "published" as const, compatible_versions: [] };
  const release: LayoutRelease = { entry, profileBytes: bytes, expectedIndexRevision: 0, verificationRecordId: "verified-1", index: { schema: "agent-bridge.desktop-layout-index.v1", publisher_aid: aid, revision: 1, entries: [entry], policies: [] } };
  const files = new Map<string, { bytes: Uint8Array; version: number }>(), writes: Array<Record<string, unknown>> = [];
  let acl: unknown[] = [];
  const port = new AunDesktopLayouts({ readPublic: async (_aid, path) => {
    const file = files.get(path); if (!file) throw new AunFsError("NOT_FOUND", "未找到"); return file.bytes;
  }, authorizePublication: async () => ({ guard: async () => {}, call: async (method, params) => {
    if (method === "storage.get_limits") return { max_inline_bytes: 65536 };
    const path = typeof params.path === "string" ? params.path : "/" + params.object_key;
    if (method === "storage.list_acl") return { owner_aid: aid, bucket: "default", path, acls: acl };
    if (method === "storage.head_object") { const file = files.get(path); return file ? { version: file.version, sha256: sha256(file.bytes), size_bytes: file.bytes.length } : { exists: false }; }
    if (method === "storage.get_object") { const file = files.get(path)!; return { content: Buffer.from(file.bytes).toString("base64"), sha256: sha256(file.bytes) }; }
    if (method === "storage.put_object") {
      const old = files.get(path); assert.equal(params.expected_version, old?.version ?? 0);
      writes.push(params); files.set(path, { bytes: Buffer.from(String(params.content), "base64"), version: (old?.version ?? 0) + 1 }); return {};
    }
    throw new Error("未预期 RPC：" + method);
  } }) });
  return { aid, release, port, files, writes, setAcl: (value: unknown[]) => { acl = value; } };
}

for (const status of ["failed", undefined, "accepted", "sent", "delivered", "duplicate"]) test(`普通文本回传 ${status ?? "缺少状态"} 时布局证据与投递结果一致且不重发`, async () => {
  const dir = await mkdtemp(resolve(tmpdir(), "aun-layout-receipt-"));
  try {
    const ledger = new LayoutEvidenceLedger(dir), plugin = new AunPlugin(), f = publishFixture();
    let sends = 0;
    (plugin as any).callAunWithRecovery = async () => { sends++; return { status }; };
    const work = ledger.run({ pluginId: "qwenwork", peerAid: "peer.agentid.cn", peerRequestId: "receipt-test" }, async () => {
      ledger.applied(f.release.entry.sha256, f.release.entry.identity, "b".repeat(40), "chat");
      await (plugin as any).sendText(f.aid, "peer.agentid.cn", "布局验收回复");
    });
    if (status === "failed" || status === undefined) {
      await assert.rejects(work, /投递状态未确认/);
      assert.deepEqual(await ledger.list(f.release.entry.sha256), []);
    } else {
      await work;
      assert.equal((await ledger.list(f.release.entry.sha256)).length, 1);
    }
    assert.equal(sends, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("布局发布先写不可变文件并匿名回读，再以条件版本更新索引；重试不重复上传", async () => {
  const f = publishFixture(); await f.port.publish(f.aid, f.release);
  assert.equal(f.writes.length, 2);
  assert.equal(f.writes[0].overwrite, false);
  assert.equal(f.writes[0].is_private, false);
  assert.equal(f.writes[1].object_key, DESKTOP_LAYOUT_INDEX_PATH.slice(1));
  await f.port.publish(f.aid, f.release);
  assert.equal(f.writes.length, 2);
});

test("已有索引超过内联预算时能解码公开读取的 Uint8Array 并更新修订", async () => {
  const f = publishFixture();
  const previous = { ...f.release.index, entries: [] };
  const bytes = new TextEncoder().encode(JSON.stringify(previous) + " ".repeat(65536));
  f.files.set(DESKTOP_LAYOUT_INDEX_PATH, { bytes, version: 3 });
  f.release.expectedIndexRevision = 1;
  f.release.index.revision = 2;
  await f.port.publish(f.aid, f.release);
  assert.equal(f.writes.length, 2);
  assert.equal(f.writes[1].expected_version, 3);
  assert.equal(JSON.parse(new TextDecoder().decode(f.files.get(DESKTOP_LAYOUT_INDEX_PATH)!.bytes)).revision, 2);
});

test("公开目录有其他主体写权限时停止发布，保留全部已有文件", async () => {
  const f = publishFixture(); f.setAcl([{ grantee_aid: "reader.agentid.cn", perms: "rw" }]);
  await assert.rejects(f.port.publish(f.aid, f.release), (error: unknown) => error instanceof AunFsError && error.code === "ACCESS_DENIED");
  assert.equal(f.writes.length, 0);
});

test("已有不可变修订哈希不同时不能覆盖，也不能更新索引", async () => {
  const f = publishFixture(); f.files.set("/bridge/desktop-layouts/v1" + f.release.entry.path, { bytes: Buffer.from("other"), version: 1 });
  await assert.rejects(f.port.publish(f.aid, f.release), (error: unknown) => error instanceof AunFsError && error.code === "PUBLISH_REVISION_CONFLICT");
  assert.equal(f.writes.length, 0);
});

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
