import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AunMenu } from "../src-ts/plugins/aun/menu";

const self = "bridge.agentid.cn", owner = "owner.agentid.cn", peer = "steward.agentid.cn";
const other = "manual.agentid.cn", target = "manager:2026-11-16";

async function fixture(legacy = false) {
  const root = await mkdtemp(join(tmpdir(), "aun-bridge-menu-"));
  const path = join(root, "access-policy.json");
  const policy = { requestLimit: { maxTimes: 12, coolDown: 60 }, allowInternalContacts: false,
    allowExternalContacts: false, allowAllContacts: false, allowedAids: [other], deniedAids: ["denied.agentid.cn"] };
  if (!legacy) await writeFile(path, JSON.stringify({ schemaVersion: 1, records: {
    [self]: { ownerAid: owner, accessRevision: "initial", policy },
    "unrelated.agentid.cn": { ownerAid: owner, accessRevision: "unrelated", policy },
  }, requests: [] }));
  let currentOwner = owner, currentTarget = target, allowFrom = "", directoryAvailable = true;
  const directory: Record<string, any> = { blocked_aids: [], entries: [] };
  const port = { target: () => currentTarget, baseagent: () => "manager", owner: async () => currentOwner,
    directory: async () => { if (!directoryAvailable) throw new Error("名录不可读"); return directory; },
    allowFrom: () => allowFrom, send: async () => ({ status: "delivered" }), log() {} };
  const menu = new AunMenu(root, port);
  await menu.load();
  return { menu, root, path, port, directory, policy,
    setOwner(value: string) { currentOwner = value; }, setTarget(value: string) { currentTarget = value; },
    setAllowFrom(value: string) { allowFrom = value; }, setDirectoryAvailable(value: boolean) { directoryAvailable = value; },
    read: async () => JSON.parse(await readFile(path, "utf8")),
    close: () => rm(root, { recursive: true, force: true }) };
}

test("AUN 绑定联系人：旧开放身份保持无策略，查询和重复批准不落盘", async () => {
  const f = await fixture(true);
  try {
    assert.deepEqual(await f.menu.bindingAccess(self, peer), { ownerAid: owner, target, allowed: true, explicit: false, blocked: false });
    assert.deepEqual(await f.menu.grantBindingAccess(self, peer, owner, target), { added: false });
    await f.menu.removeBindingAccess(self, peer, owner, target);
    await assert.rejects(readFile(f.path), { code: "ENOENT" });
  } finally { await f.close(); }
});

test("AUN 绑定联系人：串行合并名单、重复批准不重复添加，撤销只删除指定 Peer", async () => {
  const f = await fixture();
  try {
    const original = await f.read();
    assert.deepEqual(await f.menu.bindingAccess(self, peer), { ownerAid: owner, target, allowed: false, explicit: false, blocked: false });
    assert.deepEqual(await f.read(), original);
    assert.deepEqual(await Promise.all([
      f.menu.grantBindingAccess(self, peer, owner, target),
      f.menu.grantBindingAccess(self, peer, owner, target),
    ]), [{ added: true }, { added: false }]);
    const granted = await f.read();
    assert.deepEqual(granted.records[self].policy, { ...f.policy, allowedAids: [other, peer] });
    assert.notEqual(granted.records[self].accessRevision, original.records[self].accessRevision);
    assert.deepEqual(granted.records["unrelated.agentid.cn"], original.records["unrelated.agentid.cn"]);
    await f.menu.load();
    assert.deepEqual(await f.menu.bindingAccess(self, peer), { ownerAid: owner, target, allowed: true, explicit: true, blocked: false });
    assert.deepEqual(await f.menu.grantBindingAccess(self, peer, owner, target), { added: false });
    assert.deepEqual(await f.read(), granted);
    await f.menu.removeBindingAccess(self, peer, owner, target);
    const removed = await f.read();
    assert.deepEqual(removed.records[self].policy, f.policy);
    assert.deepEqual(removed.records["unrelated.agentid.cn"], original.records["unrelated.agentid.cn"]);
    assert.deepEqual(removed.requests, original.requests);
    await f.menu.removeBindingAccess(self, peer, owner, target);
    assert.deepEqual(await f.read(), removed);
    assert.equal((await f.menu.bindingAccess(self, other)).explicit, true);
  } finally { await f.close(); }
});

test("AUN 绑定联系人：已有手工允许项不被重复批准改写", async () => {
  const f = await fixture();
  try {
    const original = await f.read();
    assert.deepEqual(await f.menu.grantBindingAccess(self, other, owner, target), { added: false });
    assert.deepEqual(await f.read(), original);
  } finally { await f.close(); }
});

for (const source of ["allow_from", "deniedAids", "directory"] as const) test(`AUN 绑定联系人：${source} 的明确禁止不能通过绑定解除`, async () => {
  const f = await fixture();
  try {
    const denied = source === "deniedAids" ? "denied.agentid.cn" : peer;
    if (source === "allow_from") f.setAllowFrom(owner);
    if (source === "directory") f.directory.blocked_aids.push({ target_type: "aid", target_id: denied });
    const original = await f.read();
    assert.deepEqual(await f.menu.bindingAccess(self, denied), { ownerAid: owner, target, allowed: false, explicit: false, blocked: true,
      blockSource: source === "allow_from" ? "channel_rule" : source === "deniedAids" ? "manual" : "owner_directory" });
    await assert.rejects(f.menu.grantBindingAccess(self, denied, owner, target), /禁止|屏蔽/);
    assert.deepEqual(await f.read(), original);
  } finally { await f.close(); }
});

test("AUN 绑定联系人：旧开放身份仍报告可读名录屏蔽", async () => {
  const f = await fixture(true);
  try {
    f.directory.blocked_aids.push({ target_type: "aid", target_id: peer });
    assert.equal((await f.menu.bindingAccess(self, peer)).blocked, true);
    assert.equal((await f.menu.bindingAccess(self, peer)).allowed, false);
    await assert.rejects(f.menu.grantBindingAccess(self, peer, owner, target), /禁止|屏蔽/);
    await assert.rejects(readFile(f.path), { code: "ENOENT" });
  } finally { await f.close(); }
});

test("AUN 绑定联系人：名录不可读时仍能合并显式允许项", async () => {
  const f = await fixture();
  try {
    f.setDirectoryAvailable(false);
    assert.deepEqual(await f.menu.grantBindingAccess(self, peer, owner, target), { added: true });
    assert.equal((await f.menu.bindingAccess(self, peer)).allowed, true);
  } finally { await f.close(); }
});

for (const changed of ["owner", "target"] as const) test(`AUN 绑定联系人：${changed} 与确认快照不符时增删均失败`, async () => {
  const f = await fixture();
  try {
    await f.menu.grantBindingAccess(self, peer, owner, target);
    const original = await f.read();
    if (changed === "owner") f.setOwner("newowner.agentid.cn");
    else f.setTarget("manager:changed");
    await assert.rejects(f.menu.grantBindingAccess(self, peer, owner, target), /Owner|关联/);
    await assert.rejects(f.menu.removeBindingAccess(self, peer, owner, target), /Owner|关联/);
    assert.deepEqual(await f.read(), original);
  } finally { await f.close(); }
});

for (const changed of ["owner", "target"] as const) test(`AUN 绑定联系人：读名录期间 ${changed} 变化不沿用旧快照`, async () => {
  const f = await fixture();
  try {
    const original = await f.read(), directory = f.port.directory;
    f.port.directory = async () => {
      if (changed === "owner") f.setOwner("newowner.agentid.cn");
      else f.setTarget("manager:changed");
      return directory();
    };
    await assert.rejects(f.menu.bindingAccess(self, peer), /Owner|关联/);
    await assert.rejects(f.menu.grantBindingAccess(self, peer, owner, target), /Owner|关联/);
    assert.deepEqual(await f.read(), original);
  } finally { await f.close(); }
});

for (const operation of ["grantBindingAccess", "removeBindingAccess"] as const) test(`AUN 绑定联系人：${operation} 最后核验时会话失效不改写磁盘`, async () => {
  const f = await fixture();
  try {
    if (operation === "removeBindingAccess") await f.menu.grantBindingAccess(self, peer, owner, target);
    const original = await readFile(f.path, "utf8"), current = f.port.owner;
    let valid = true, calls = 0;
    f.port.owner = async () => {
      if ((await readdir(f.root)).some(name => name.endsWith(".tmp"))) valid = false;
      return current();
    };
    await assert.rejects(f.menu[operation](self, peer, owner, target, async () => {
      calls++;
      await Promise.resolve();
      if (!valid) throw new Error("管理会话已失效");
    }), error => {
      assert.match((error as Error).message, /管理会话已失效/);
      if (operation === "grantBindingAccess") assert.equal((error as { bindingAccessAdded?: boolean }).bindingAccessAdded, false);
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(await readFile(f.path, "utf8"), original);
    assert.deepEqual(await readdir(f.root), ["access-policy.json"]);
    assert.equal((await f.menu.bindingAccess(self, peer)).explicit, operation === "removeBindingAccess");
  } finally { await f.close(); }
});

test("AUN 绑定联系人：写后回读失败仍记录联系人授权可能已保存", async () => {
  const f = await fixture();
  try {
    const directory = f.port.directory;
    let reads = 0;
    f.port.directory = async () => {
      if (++reads === 3) f.setOwner("newowner.agentid.cn");
      return directory();
    };
    await assert.rejects(f.menu.grantBindingAccess(self, peer, owner, target), error => {
      assert.match((error as Error).message, /Owner|关联/);
      assert.equal((error as { bindingAccessAdded?: boolean }).bindingAccessAdded, true);
      return true;
    });
    assert.deepEqual((await f.read()).records[self].policy.allowedAids, [other, peer]);
  } finally { await f.close(); }
});
