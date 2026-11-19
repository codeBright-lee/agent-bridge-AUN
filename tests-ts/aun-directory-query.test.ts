import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  parseDirectoryCommand,
  queryOwnerDirectory,
  DirectoryQueryError,
  refreshDirectorySnapshot,
  readDirectoryLocalSnapshot,
  readDirectoryLocalState,
  writeDirectoryLocalState,
} from "../src-ts/plugins/aun/directory";
import { AunFsError } from "../src-ts/plugins/aun/fs";

const owner = "owner.agentid.cn";
const self = "bridge.agentid.cn";
const bridge = "bridge246.agentid.cn";
const other = "other.agentid.cn";

function directory() {
  const result = {
    schema_version: 2,
    scope: "contacts",
    owner: { aid: owner, name: "Owner" },
    personal_assistant: { aid: "assistant.agentid.cn", name: "个人助理" },
    entries: [
      { aid: bridge, name: "Ｂｒｉｄｇｅ\u200b ２４６", type: "agent", exttype: "desktop-bridge", description: "246 主机桌面桥", owner_aid: owner, ownership_status: "owned" },
      { aid: "workbuddy246.agentid.cn", name: "WorkBuddy 246", type: "agent", exttype: "desktop-agent", description: "桌面助手", owner_aid: owner, ownership_status: "owned" },
      { aid: other, name: "Bridge 247", type: "agent", exttype: "desktop-bridge", description: "另一台主机", owner_aid: "other-owner.agentid.cn", ownership_status: "owned" },
      { aid: "unbound.agentid.cn", name: "未归属", type: "agent" },
    ],
    total: 4,
    groups: [],
    group_total: 0,
    open_pa_context: [bridge],
    blocked_aids: [{ target_type: "aid", target_id: "blocked.agentid.cn" }],
  };
  const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}` : JSON.stringify(value);
  const { owner: ownerIdentity, personal_assistant, entries, groups, blocked_aids } = result;
  return { ...result, content_digest: createHash("sha256").update(canonical({ owner: ownerIdentity, personal_assistant, entries, groups, blocked_aids })).digest("hex") };
}

test("directory parser 支持别名、重复 filter、范围和过滤后分页", () => {
  const parsed = parseDirectoryCommand([
    "find", "Bridge", "246", "--filter", "desktop-bridge,desktop-agent", "--filter", "代码",
    "--type", "agent", "--scope", "internal", "--owner", owner, "--page", "2", "--limit", "10", "--self", self,
  ]);
  assert.equal(parsed.action, "list");
  assert.deepEqual(parsed.filters, [["desktop-bridge", "desktop-agent"], ["代码"], ["Bridge"], ["246"]]);
  assert.equal(parsed.scope, "internal");
  assert.equal(parsed.ownerAid, owner);
  assert.equal(parsed.page, 2);
  assert.throws(() => parseDirectoryCommand(["list", "--scope", "bad"]), { code: "INVALID_REQUEST" });
  assert.throws(() => parseDirectoryCommand(["info", "Bridge", "--page", "2"]), { code: "INVALID_REQUEST" });
  assert.equal(parseDirectoryCommand(["show", "bridge.agentid.cn"]).action, "info");
  assert.equal(parseDirectoryCommand(["blocked"]).action, "blocked");
  assert.equal(parseDirectoryCommand(["refresh", "--format", "json"]).formatJson, true);
});

test("directory query 使用同组 OR、组间 AND，并按归一后的用途字段筛选", () => {
  const local = { teamAids: [bridge], remarks: { [bridge]: { aliases: ["246 桥"], body: "只负责办公电脑" } } };
  const query = parseDirectoryCommand(["list", "--filter", "Ｄｅｓｋｔｏｐ-Ｂｒｉｄｇｅ,desktop-agent", "--filter", "２４６", "--limit", "10"]);
  const result = queryOwnerDirectory(directory(), query, self, owner, local);
  assert.equal(result.data.total, 2);
  assert.deepEqual((result.data.entries as Array<Record<string, unknown>>).map(entry => entry.aid), [bridge, "workbuddy246.agentid.cn"]);

  const pa = queryOwnerDirectory(directory(), parseDirectoryCommand(["list", "--scope", "pa-team"]), self, owner, local);
  assert.deepEqual((pa.data.entries as Array<Record<string, unknown>>).map(entry => entry.aid), [bridge]);
  const external = queryOwnerDirectory(directory(), parseDirectoryCommand(["list", "--scope", "external"]), self, owner, local);
  assert.deepEqual((external.data.entries as Array<Record<string, unknown>>).map(entry => entry.aid), [other, "unbound.agentid.cn"]);
});

test("directory info 优先 AID 和归一精确名称，模糊多结果保留 matchedBy/matchKind/truncated", () => {
  const local = { remarks: { [bridge]: { aliases: ["办公桥"] } } };
  const aid = queryOwnerDirectory(directory(), parseDirectoryCommand(["info", `@${bridge}`]), self, owner, local);
  assert.equal((aid.data.entry as Record<string, unknown>).aid, bridge);
  assert.equal(aid.data.matchedBy, "aid");
  assert.equal(aid.data.action, "info");
  assert.equal(aid.data.synced, false);
  assert.equal((aid.data.entry as Record<string, unknown>).contactable, true);

  const exact = queryOwnerDirectory(directory(), parseDirectoryCommand(["info", "bridge 246"]), self, owner, local);
  assert.equal(exact.data.matchedBy, "name");
  assert.equal(exact.data.matchKind, "exact");
  assert.equal((exact.data.entry as Record<string, unknown>).localRemark, null);

  const fuzzy = queryOwnerDirectory(directory(), parseDirectoryCommand(["info", "bridge", "--limit", "1"]), self, owner, local);
  assert.equal(fuzzy.data.matchKind, "fuzzy");
  assert.equal(fuzzy.data.truncated, 1);
  assert.throws(() => queryOwnerDirectory(directory(), parseDirectoryCommand(["info", "不存在"]), self, owner), (error: unknown) => error instanceof AunFsError && error.code === "NOT_FOUND");
  assert.throws(() => queryOwnerDirectory(directory(), parseDirectoryCommand(["show", "不存在"]), self, owner), (error: unknown) => error instanceof AunFsError && error.code === "DIRECTORY_NOT_FOUND");
});

test("info 支持本地备注名回退，并在错字时提供结构化相近候选", () => {
  const local = { remarks: { [bridge]: { remark: "办公桥", body: "查询正文不充当姓名" } } };
  const hit = queryOwnerDirectory(directory(), parseDirectoryCommand(["info", "办公桥"]), self, owner, local);
  assert.equal((hit.data.entry as Record<string, unknown>).aid, bridge);
  assert.equal(hit.data.matchKind, "exact");
  assert.throws(() => queryOwnerDirectory(directory(), parseDirectoryCommand(["info", "办公乔"]), self, owner, local), (error: unknown) => {
    assert.ok(error instanceof DirectoryQueryError);
    assert.equal(error.code, "NOT_FOUND");
    assert.deepEqual(error.details.suggestions, [{ aid: bridge, name: "办公桥" }]);
    return true;
  });
});

test("my-agent-team 排除固定身份与屏蔽项，保留顺序、残留成员和50人截断信息", () => {
  const residuals = Array.from({ length: 52 }, (_, index) => `team-${index}.agentid.cn`);
  const local = { teamAids: [owner, self, "assistant.agentid.cn", bridge, "blocked.agentid.cn", ...residuals], blockedAids: ["blocked.agentid.cn"] };
  const result = queryOwnerDirectory(directory(), parseDirectoryCommand(["list", "--scope", "my-agent-team", "--limit", "100"]), self, owner, local);
  assert.equal(result.data.action, "list");
  assert.equal(result.data.total, 50);
  assert.equal(result.data.myAgentTeamTotal, 53);
  assert.equal(result.data.myAgentTeamDropped, 3);
  const entries = result.data.entries as Array<Record<string, unknown>>;
  assert.equal(entries[0].aid, bridge);
  assert.equal(entries[1].aid, residuals[0]);
  assert.equal(entries[1].ownerAid, null);
  assert.equal(entries[49].aid, residuals[48]);
});

test("顶层身份块与联系人重复时不改变联系人顺序或补出 owned 归属", () => {
  const data = directory();
  data.personal_assistant = { aid: other, name: "顶层旧名称" };
  data.entries[0].name = "同名联系人";
  data.entries[2].name = "同名联系人";
  delete (data.entries[2] as Record<string, unknown>).ownership_status;
  const result = queryOwnerDirectory(data, parseDirectoryCommand(["info", "同名联系人"]), self, owner);
  const entries = result.data.entries as Array<Record<string, unknown>>;
  assert.deepEqual(entries.map(entry => entry.aid), [bridge, other]);
  assert.equal(entries[1].ownershipVerified, false);
  assert.equal(entries[1].ownerAid, "other-owner.agentid.cn");
});

test("blocked 合并 Owner 与本地屏蔽并标记来源，不把屏蔽对象混入 list", () => {
  const data = directory();
  data.blocked_aids.push({ target_type: "aid", target_id: bridge });
  const result = queryOwnerDirectory(data, parseDirectoryCommand(["blocked"]), self, owner, { blockedAids: ["blocked.agentid.cn", bridge] });
  assert.deepEqual(result.data.entries, [
    { aid: "blocked.agentid.cn", name: null, inDirectory: false, source: "local,owner", contactable: false },
    { aid: bridge, name: "Ｂｒｉｄｇｅ\u200b ２４６", type: "agent", inDirectory: true, source: "local,owner", contactable: false },
  ]);
  const list = queryOwnerDirectory(data, parseDirectoryCommand(["list"]), self, owner, { blockedAids: [bridge] });
  assert.ok(!(list.data.entries as Array<Record<string, unknown>>).some(entry => entry.aid === bridge));
});

test("refresh 只在真实 pull 成功后原子保存快照，保留本工程本地状态", async () => {
  assert.ok(process.env.TMPDIR, "专项测试需要当前会话 TMPDIR");
  const root = await mkdtemp(join(process.env.TMPDIR, "mab-directory-query-"));
  try {
    await writeDirectoryLocalState(root, self, { teamAids: [bridge], blockedAids: [other], remarks: { [bridge]: { body: "桌面桥" } } });
    let pulls = 0;
    const result = await refreshDirectorySnapshot(root, self, async () => { pulls++; return directory(); });
    assert.equal(pulls, 1);
    assert.equal(result.pulled, true);
    assert.equal(result.regenerated, true);
    assert.equal(result.synced, true);
    assert.equal(result.sha256, createHash("sha256").update(`${JSON.stringify(directory())}\n`).digest("hex"));
    const snapshot = await readDirectoryLocalSnapshot(root, self);
    assert.equal(snapshot?.owner.aid, owner);
    assert.deepEqual(await readDirectoryLocalState(root, self), { teamAids: [bridge], blockedAids: [other], remarks: { [bridge]: { body: "桌面桥" } } });
    const bytes = await readFile(join(root, "directory", encodeURIComponent(self), "contacts.json"));
    assert.equal(bytes.toString("utf8").endsWith("\n"), true);
    await assert.rejects(refreshDirectorySnapshot(root, self, async () => { throw new Error("远端不可用"); }), /远端不可用/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

