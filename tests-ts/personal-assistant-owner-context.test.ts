import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOwnerContextStore } from "../src-ts/plugins/personal-assistant/owner-context";

async function fixture(responses: (args: string[], calls: number) => unknown) {
  const dir = await mkdtemp(join(tmpdir(), "pa-owner-context-"));
  const logPath = join(dir, "args.jsonl");
  const ecPath = join(dir, "ec");
  const responder = `const fs=require('node:fs');const args=process.argv.slice(2);const log=${JSON.stringify(logPath)};const calls=fs.existsSync(log)?fs.readFileSync(log,'utf8').split('\\n').filter(Boolean).length:0;fs.appendFileSync(log,JSON.stringify(args)+'\\n');const value=(${responses.toString()})(args,calls);process.stdout.write(JSON.stringify(value));`;
  await writeFile(ecPath, `#!/usr/bin/env node\n${responder}\n`);
  await chmod(ecPath, 0o755);
  return {
    ecPath,
    args: async () => (await readFile(logPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test("只用固定 Owner AID 和规范路径经 execFile 读取，内容标记为参考资料", async () => {
  const fake = await fixture(() => ({ command: "cat", binary: false, text: "仅供参考" }));
  try {
    const store = createOwnerContextStore({ ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 1000, ecPath: fake.ecPath });
    const result = await store.get();
    assert.equal(result.content, "仅供参考");
    assert.equal(result.status, "fresh");
    assert.equal(result.trust, "reference_only");
    assert.deepEqual(await fake.args(), [["fs", "cat", "owner.agentid.cn:/profile/context.md", "--format", "json"]]);
  } finally { await fake.cleanup(); }
});

test("TTL 内复用缓存，refresh 强制读取新值", async () => {
  let now = 10_000;
  const fake = await fixture((_args, calls) => ({ command: "cat", binary: false, text: `版本${calls + 1}` }));
  try {
    const store = createOwnerContextStore({ ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 1000, ecPath: fake.ecPath, now: () => now });
    assert.equal((await store.get()).content, "版本1");
    now += 500;
    const cached = await store.get();
    assert.equal(cached.content, "版本1");
    assert.equal(cached.status, "cached");
    assert.equal(cached.ageMs, 500);
    assert.equal((await store.refresh()).content, "版本2");
    assert.equal((await fake.args()).length, 2);
  } finally { await fake.cleanup(); }
});

test("刷新失败保留上次成功值并标记 stale", async () => {
  let now = 10_000;
  const fake = await fixture((_args, calls) => {
    if (calls === 0) return { command: "cat", binary: false, text: "最后一次有效资料" };
    throw new Error("读取失败");
  });
  try {
    const store = createOwnerContextStore({ ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 1000, ecPath: fake.ecPath, now: () => now });
    const first = await store.get();
    now += 1500;
    const stale = await store.get();
    assert.equal(first.content, stale.content);
    assert.equal(stale.status, "stale");
    assert.equal(stale.ageMs, 1500);
    assert.equal((await fake.args()).length, 2);
  } finally { await fake.cleanup(); }
});

test("拒绝无效 AID、非绝对或非规范路径及无效 TTL", async () => {
  const fake = await fixture(() => ({ command: "cat", binary: false, text: "unused" }));
  try {
    for (const options of [
      { ownerAid: "owner; touch /tmp/injected", path: "/profile/context.md", ttlMs: 1000 },
      { ownerAid: "owner.agentid.cn", path: "profile/context.md", ttlMs: 1000 },
      { ownerAid: "owner.agentid.cn", path: "/profile/../secret.md", ttlMs: 1000 },
      { ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 0 },
    ]) {
      assert.throws(() => createOwnerContextStore({ ...options, ecPath: fake.ecPath } as never));
    }
  } finally { await fake.cleanup(); }
});

test("拒绝超限文本，且不缓存无效读取", async () => {
  let now = 10_000;
  const fake = await fixture((_args, calls) => ({ command: "cat", binary: false, text: calls === 0 ? "ok" : "过长" }));
  try {
    const store = createOwnerContextStore({ ownerAid: "owner.agentid.cn", path: "/profile/context.md", ttlMs: 1000, maxBytes: 3, ecPath: fake.ecPath, now: () => now });
    assert.equal((await store.get()).content, "ok");
    now += 2000;
    assert.equal((await store.get()).content, "ok");
    assert.equal((await fake.args()).length, 2);
  } finally { await fake.cleanup(); }
});
