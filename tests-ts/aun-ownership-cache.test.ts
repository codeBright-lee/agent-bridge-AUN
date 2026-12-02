import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readAunOwnership, type AunOwnershipSnapshot } from "../src-ts/plugins/aun/ownership";

const aid = "cached.agentid.cn", owner = "owner.agentid.cn";

function fixture() {
  let content = `---\naid: ${aid}\ntype: agent\nowner: ${owner}\nownership:\n  statement:\n    sub_aid: ${aid}\n    owner_aid: ${owner}\n---\n`;
  let downloads = 0, reads = 0, certificates = 0, validCert = true, verified = true;
  let status = "consensus", afterDownload: (() => void) | undefined;
  const client = { async checkOwnershipConsensus(): Promise<AunOwnershipSnapshot & { agent_md_sha256: string }> {
    reads++;
    return { status, sub_aid: aid, owner_aid: owner, cached: false,
      agent_md_etag: `"${hash()}"`, agent_md_sha256: hash() };
  } };
  const hash = () => createHash("sha256").update(content).digest("hex");
  const store = {
    async resolve(target: string, options: any) {
      assert.equal(target, aid);
      if (options.forceRefresh || !validCert) { certificates++; validCert = true; }
      const ownership = await options.ownership.checkOwnershipConsensus(target);
      return { ok: true, data: { ownership } };
    },
    async downloadAgentMd() {
      downloads++;
      const card = { aid, content, etag: `"${hash()}"`, verification: { status: verified ? "verified" : "invalid" } };
      afterDownload?.();
      return { ok: true, data: card };
    },
  };
  return { store, client, counts: () => ({ downloads, reads, certificates }),
    change() { content += "资料变化\n"; }, expire() { validCert = false; },
    invalidate() { verified = false; content += "无效签名\n"; },
    unavailable() { status = "unavailable"; },
    race() { afterDownload = () => { content += "并发变化\n"; }; },
  };
}

test("归属核验复用有效证书和签名名片，每轮仍查询当前 Owner", async () => {
  const f = fixture();
  assert.equal((await readAunOwnership(f.store, f.client, aid)).declaredOwner, owner);
  const first = f.counts();
  await readAunOwnership(f.store, f.client, aid);
  assert.deepEqual(f.counts(), { downloads: 1, reads: first.reads + 1, certificates: 0 });
  f.expire();
  await readAunOwnership(f.store, f.client, aid);
  assert.equal(f.counts().certificates, 1, "仅失效证书才重新获取");
  f.change();
  await readAunOwnership(f.store, f.client, aid);
  assert.equal(f.counts().downloads, 2, "名片 ETag/hash 变化必须重新验签");
});

test("归属不可用及签名无效不得沿用已缓存 Owner", async () => {
  const f = fixture();
  await readAunOwnership(f.store, f.client, aid);
  f.invalidate();
  await assert.rejects(readAunOwnership(f.store, f.client, aid), { code: "OWNERSHIP_UNVERIFIED" });
  f.unavailable();
  await assert.rejects(readAunOwnership(f.store, f.client, aid));
});

test("下载名片期间 Owner 原件再次变化时拒绝旧内容", async () => {
  const f = fixture();
  f.race();
  await assert.rejects(readAunOwnership(f.store, f.client, aid), { code: "OWNERSHIP_UNAVAILABLE" });
});

test("human Owner 无子身份归属快照时仍要求签名名片，且不缓存授权", async () => {
  let downloads = 0;
  const store = {
    async resolve() { return { ok: true, data: { ownership: { status: "not_applicable", sub_aid: owner, owner_aid: null, cached: false } } }; },
    async downloadAgentMd() { downloads++; return { ok: true, data: { aid: owner, content: `---\naid: ${owner}\ntype: human\n---\n`, verification: { status: "verified" } } }; },
  };
  const client = { async checkOwnershipConsensus() { throw new Error("由 SDK resolve 完成核验"); } };
  assert.equal((await readAunOwnership(store, client, owner)).type, "human");
  await readAunOwnership(store, client, owner);
  assert.equal(downloads, 2, "没有内容快照时不能复用缓存名片");
});
