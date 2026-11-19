import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { CcTunnelMirrorStore, ccMirrorKey } from "../src-ts/plugins/aun/cc-tunnel-mirror";

test("Claude 镜像账本原子保存、校验源消息键并保留未知状态", async () => {
  const root = await mkdtemp(join(tmpdir(), "cc-mirror-store-"));
  const path = join(root, "mirror.json");
  const key = ccMirrorKey("self.agentid.cn", "owner.agentid.cn", "thread-1-1234-abcd");
  try {
    const store = await CcTunnelMirrorStore.open(path);
    await store.put({ key, aid: "self.agentid.cn", peer: "owner.agentid.cn", threadId: "thread-1-1234-abcd", sessionId: "11111111-1111-4111-8111-111111111111", association: "binding-1", enabled: true, seen: ["m1"], inFlightSourceId: "m2:0:0", updatedAt: Date.now() });
    assert.equal(store.get(key)?.inFlightSourceId, "m2:0:0");
    await store.put({ ...store.get(key)!, enabled: false, unknownSourceId: "m2:0:0", inFlightSourceId: undefined, pauseReason: "delivery_unknown" });
    assert.equal(store.get(key)?.unknownSourceId, "m2:0:0");
    const reopened = await CcTunnelMirrorStore.open(path);
    assert.deepEqual(reopened.list().map(item => item.seen), [["m1"]]);
    assert.equal(reopened.get(key)?.pauseReason, "delivery_unknown");
    await assert.rejects(reopened.put({ key, aid: "self.agentid.cn", peer: "owner.agentid.cn", threadId: "thread-1-1234-abcd", sessionId: "bad", association: "binding-1", enabled: true, seen: ["m1", "m1"], updatedAt: Date.now() }), /结构/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
