import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { builtinLayoutCandidates } from "../src-ts/desktop-layouts/builtin";
import { DesktopLayoutService } from "../src-ts/desktop-layouts/service";
import { LAYOUT_PLUGIN_IDS } from "../src-ts/desktop-layouts/profile";

test("桌面插件内置候选通过相同 schema 校验，来源独立且总数受限", () => {
  for (const pluginId of LAYOUT_PLUGIN_IDS) {
    const candidates = builtinLayoutCandidates({ pluginId, desktopVersion: "1.2.3", platform: "win32", channel: "stable", language: "zh-CN" });
    assert.ok(candidates.length > 0 && candidates.length <= 2);
    for (const candidate of candidates) {
      assert.equal(candidate.source, "builtin");
      assert.equal(candidate.profile.publisher_aid, "builtin.agentid.cn");
      assert.equal(candidate.profile.identity.pluginId, pluginId);
      assert.match(candidate.sha256, /^[a-f0-9]{64}$/);
    }
  }
});

test("远端暂不可读时仍提供内置只读候选，保留同步错误且不写远端索引", async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, "layout-builtin-"));
  const service = new DesktopLayoutService({ stateDir: root, port: () => ({
    readPublic: async () => { throw Object.assign(new Error("限流"), { code: "RATE_LIMITED" }); },
    publish: async () => { throw new Error("不应上传"); }, notify: async request => ({ requestId: request.requestId, status: "unknown" }), queryNotification: async requestId => ({ requestId, status: "unknown" }),
  }) });
  try {
    const identity = { pluginId: "qwenwork", desktopVersion: "2.1.0-26111801", platform: "win32" as const, channel: "stable", language: "zh-CN" };
    await service.saveConfig({ layoutPublisherAid: "lihui7.agentid.cn" }, (await service.getConfigState()).revision);
    const binding = service.bind("qwenwork", root), result = await binding.context.resolve(identity);
    assert.equal(result.status, "sync-pending");
    assert.equal(result.errorCode, "RATE_LIMITED");
    assert.ok(result.candidates.every(candidate => candidate.source === "builtin"));
    assert.equal(result.guidance, "sync-pending");
    await binding.context.applied!(identity, result.candidates[0].sha256, "chat");
    assert.equal((await service.stateSnapshot()).statuses[0].diagnostic.errorCode, "LAYOUT_BUILTIN_COMPATIBLE");
    await binding.context.report({ identity, kind: "compatible-new-version", profileHashes: [result.candidates[0].sha256], missingControls: [], errorCode: "LAYOUT_COMPATIBLE_NEW_VERSION" });
    await binding.context.applied!(identity, result.candidates[0].sha256, "chat");
    assert.equal((await service.stateSnapshot()).statuses[0].diagnostic.kind, "compatible-new-version", "内置候选应用不能覆盖已确认的新版兼容诊断");
    assert.deepEqual(await service.publisherState(), []);
    const restarted = new DesktopLayoutService({ stateDir: root });
    try { assert.equal((await restarted.stateSnapshot()).resolutions[0].retry?.deadlineAt, result.retry?.deadlineAt); }
    finally { restarted.close(); }
  } finally { service.close(); await rm(root, { recursive: true, force: true }); }
});
