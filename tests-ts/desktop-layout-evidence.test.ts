import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LayoutEvidenceLedger } from "../src-ts/desktop-layouts/evidence";
import { DesktopLayoutService } from "../src-ts/desktop-layouts/service";
import type { LayoutIdentity } from "../src-ts/desktop-layouts/profile";

const identity: LayoutIdentity = { pluginId: "qwenwork", desktopVersion: "2.1.0-26111801", platform: "win32", channel: "stable", language: "zh-CN" };
const root = process.env.TMPDIR!;
assert.ok(root);
test("验收账本缺少真实证据字段时拒绝加载", async () => {
  const dir = await mkdtemp(join(root, "layout-evidence-invalid-"));
  try {
    await mkdir(join(dir, "desktop-layouts"));
    await writeFile(join(dir, "desktop-layouts", "evidence.json"), JSON.stringify({ schema: 1, records: [{ candidateHash: "a".repeat(64) }] }));
    await assert.rejects(new LayoutEvidenceLedger(dir).list("a".repeat(64)), /无效|缺少/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("只有实际使用候选且执行和回传均成功才留下验收证据，失败和普通请求不能通过", async () => {
  const dir = await mkdtemp(join(root, "layout-evidence-"));
  try {
    const ledger = new LayoutEvidenceLedger(dir, () => 1000), hash = "a".repeat(64), commit = "b".repeat(40);
    ledger.applied(hash, identity, commit, "chat");
    assert.deepEqual(await ledger.list(hash), []);
    await assert.rejects(ledger.run({ pluginId: "qwenwork", peerAid: "peer.agentid.cn", peerRequestId: "req-failed" }, async () => {
      ledger.applied(hash, identity, commit, "chat"); throw new Error("回传失败");
    }));
    assert.deepEqual(await ledger.list(hash), []);
    await ledger.run({ pluginId: "qwenwork", peerAid: "peer.agentid.cn", peerRequestId: "req-ok" }, async () => { ledger.applied(hash, identity, commit, "chat"); });
    const [evidence] = await ledger.list(hash);
    assert.equal(await ledger.verify(evidence), true);
    assert.equal(await ledger.verify({ ...evidence, peerAid: "other.agentid.cn" }), false);
    assert.equal(await ledger.verify({ ...evidence, operations: ["attachment"] }), false);
    assert.equal(await new LayoutEvidenceLedger(dir).verify(evidence), true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("发布端候选只对指定 AUN Peer 生效，手填证据拒绝，真实宿主链路可登记", async () => {
  const dir = await mkdtemp(join(root, "layout-verification-"));
  const service = new DesktopLayoutService({ stateDir: dir, sourceCommit: "b".repeat(40), pluginVersion: () => "1.0.41",
    port: () => ({ readPublic: async () => { throw Object.assign(new Error("不存在"), { code: "NOT_FOUND" }); }, publish: async () => {}, notify: async () => ({ requestId: "none", status: "unknown" }), queryNotification: async requestId => ({ requestId, status: "unknown" }) }) });
  try {
    const binding = service.bind("qwenwork", dir, { operations: ["chat"], versions: async () => ({ running: identity, installed: identity }), inspect: async () => ({ state: "idle", identity, controls: { input: { attributes: { role: "textbox" } } } }), probe: async () => ({ ok: true, reason: "通过", controls: {} }) });
    await service.saveConfig({ publisherEnabled: true, layoutPublisherAid: "lihui7.agentid.cn" }, (await service.getConfigState()).revision);
    await service.tick();
    const [record] = await service.publisherState();
    await service.prepareVerification(record.id, "peer.agentid.cn");
    assert.ok((await binding.context.resolve(identity)).candidates.every(candidate => candidate.source === "builtin"));
    const message = { channel: "aun", peerId: "peer.agentid.cn", messageId: "req-1", text: "验收", agentPlugin: "qwenwork", reply: async () => {} };
    await service.runPeerExecution(message, async () => {
      const result = await binding.context.resolve(identity);
      assert.equal(result.candidates[0].sha256, record.candidate!.profileHash);
      await binding.context.applied!(identity, result.candidates[0].sha256, "chat");
    });
    const candidate = await service.candidateState(record.id) as any;
    const evidence = candidate.evidence[0];
    await assert.rejects(service.registerVerification(record.id, { ...evidence, peerRequestId: "invented" }), /缺少本地真实执行/);
    assert.ok(await service.registerVerification(record.id, evidence));
  } finally { service.close(); await rm(dir, { recursive: true, force: true }); }
});
