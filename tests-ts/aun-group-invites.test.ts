import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { AunGroupInvites } from "../src-ts/plugins/aun/group-invites";

const aid = "self.agentid.cn", group = "room.agentid.cn";
const normalizeGroupAid = (value: unknown) => typeof value === "string" ? value : "";

test("群邀请分页读取并按受邀 AID、邀请 ID 去重，优先调用 SDK facade", async () => {
  const calls: Array<[string, any]> = [], accepted: any[] = [];
  const pages = [
    { data: { items: [
      { group_id: group, invitee_aid: aid, invite_ids: ["invite-1", "invite-1"] },
      { group_id: group, invitee_aid: "other.agentid.cn", invite_ids: ["other"] },
    ], next_cursor: "page-2" } },
    { invites: [
      { group_id: group, invitee_aid: aid, invite_ids: ["invite-2"] },
    ] },
  ];
  const client = {
    group: { async acceptInvite(params: any) { accepted.push(params); return { status: "accepted" }; } },
    async call(method: string, params: any) {
      calls.push([method, params]);
      assert.equal(method, "group.list_my_invites");
      return pages.shift();
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  await invites.refresh();
  invites.close();

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1][1], { cursor: "page-2", size: 200 });
  assert.deepEqual(accepted, [{ invite_id: "invite-1" }]);
});

test("并发 refresh 在首轮结束后补查，调用者等待补查完成", async () => {
  let finishFirst!: (value: unknown) => void, finishSecond!: (value: unknown) => void, calls = 0, accepted = 0;
  const client = {
    group: { async acceptInvite() { accepted++; return { status: "accepted" }; } },
    async call() {
      calls++;
      return new Promise(resolve => { if (calls === 1) finishFirst = resolve; else finishSecond = resolve; });
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  const first = invites.refresh(), second = invites.refresh();
  assert.equal(calls, 1);
  let secondFinished = false;
  void second.then(() => { secondFinished = true; });
  finishFirst({ items: [] });
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(secondFinished, false);
  finishSecond({ items: [{ group_id: group, invitee_aid: aid, invite_id: "arrived-during-refresh" }] });
  await Promise.all([first, second]);
  assert.equal(accepted, 1);
  invites.close();

  const failed = new AunGroupInvites({ aid, client: { async call() { throw new Error("列表离线"); } }, current: () => true, normalizeGroupAid, log() {} });
  await assert.rejects(failed.refresh(), /列表离线/);
  failed.close();
});

test("接受异常后先核对 group.list_my，已入群则不重试", async () => {
  const calls: string[] = [];
  const client = {
    group: { async acceptInvite() { calls.push("accept"); throw new Error("响应丢失"); } },
    async call(method: string) {
      calls.push(method);
      if (method === "group.list_my_invites") return { items: [{ group_id: group, invitee_aid: aid, invite_id: "invite-1" }] };
      if (method === "group.list_my") return { items: [{ group_id: group }] };
      throw new Error(`unexpected ${method}`);
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  await invites.refresh();
  invites.close();
  assert.deepEqual(calls, ["group.list_my_invites", "accept", "group.list_my"]);
});

test("关闭会取消接受重试并阻止后续 RPC", async () => {
  const calls: string[] = [];
  const client = {
    group: { async acceptInvite() { calls.push("accept"); throw new Error("临时失败"); } },
    async call(method: string) {
      calls.push(method);
      if (method === "group.list_my_invites") return { items: [{ group_id: group, invitee_aid: aid, invite_id: "invite-1" }] };
      if (method === "group.list_my") return { items: [] };
      throw new Error(`unexpected ${method}`);
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  const refresh = invites.refresh();
  for (let i = 0; i < 20 && calls.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 1));
  invites.close();
  await refresh;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, ["group.list_my_invites", "accept", "group.list_my"]);
});

test("重复分页游标及无效响应不会作为空列表，也不会提交部分邀请", async () => {
  for (const invalid of [null, { ok: false, message: "暂不可用" }, { items: [] , next_cursor: "again" }]) {
    let calls = 0, accepts = 0;
    const client = {
      group: { async acceptInvite() { accepts++; return { status: "accepted" }; } },
      async call() {
        calls++;
        if (invalid && "next_cursor" in invalid) return { items: [{ group_id: group, invitee_aid: aid, invite_id: "one" }], next_cursor: "again" };
        return invalid;
      },
    };
    const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
    await assert.rejects(invites.refresh(), /列表|游标/);
    assert.equal(accepts, 0);
    assert.ok(calls <= 2);
    invites.close();
  }
});

test("空结束游标终止分页，page/size/total 也能遍历全部邀请", async () => {
  let calls = 0;
  const accepted: string[] = [];
  const client = {
    group: { async acceptInvite({ invite_id }: any) { accepted.push(invite_id); return { status: "accepted" }; } },
    async call(_method: string, params?: Record<string, unknown>) {
      calls++;
      return params?.page === 1
        ? { items: [{ group_id: group, invitee_aid: aid, invite_id: "first" }], page: 1, size: 1, total: 2 }
        : { data: { items: [{ group_id: "second.agentid.cn", invitee_aid: aid, invite_id: "second" }] }, next_cursor: "" };
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  await invites.refresh();
  invites.close();
  assert.equal(calls, 2);
  assert.deepEqual(accepted, ["first", "second"]);
});

test("过期、已结束、目标不匹配及冲突群标识均不接受，已成功邀请不重复接受", async () => {
  const accepted: string[] = [];
  const items = [
    { group_id: group, invitee_aid: aid, invite_id: "expired", expires_at_ms: Date.now() - 1 },
    { group_id: group, invitee_aid: aid, invite_id: "revoked", status: "revoked" },
    { group_id: group, invitee_aid: aid, invite_id: "rejected", status: "rejected" },
    { group_id: group, invitee_aid: aid, invite_id: "accepted", status: "accepted" },
    { group_id: group, invitee_aid: "other.agentid.cn", invite_id: "wrong" },
    { group_id: group, group_aid: "other.agentid.cn", invitee_aid: aid, invite_id: "conflict" },
    { group_id: group, invitee_aid: aid, invite_ids: [0, "", "valid"], status: "pending", expires_at_ms: Date.now() + 60_000 },
  ];
  const client = { group: { async acceptInvite({ invite_id }: any) { accepted.push(invite_id); return { status: "accepted" }; } }, async call() { return items; } };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  await invites.refresh();
  await invites.refresh();
  invites.close();
  assert.deepEqual(accepted, ["valid"]);
});

for (const field of ["expires_at", "expires_at_ms"] as const) {
  for (const { label, expiresAt, shouldAccept } of [
    { label: "过去时间不接受", expiresAt: Date.now() - 60_000, shouldAccept: false },
    { label: "未来时间可接受", expiresAt: Date.now() + 60_000, shouldAccept: true },
    { label: "零表示永不过期", expiresAt: 0, shouldAccept: true },
    { label: "非法时间不接受", expiresAt: "无效时间", shouldAccept: false },
  ]) {
    test(`群邀请 ${field} ${label}`, async () => {
      const accepted: string[] = [];
      const client = {
        group: { async acceptInvite({ invite_id }: any) { accepted.push(invite_id); return { status: "accepted" }; } },
        async call() { return [{ group_id: group, invitee_aid: aid, invite_id: "one", [field]: expiresAt }]; },
      };
      const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
      try {
        await invites.refresh();
        assert.deepEqual(accepted, shouldAccept ? ["one"] : []);
      } finally { invites.close(); }
    });
  }
}

for (const { label, expiresAt, legacyExpiresAt } of [
  { label: "真实字段过期而旧字段未过期", expiresAt: Date.now() - 60_000, legacyExpiresAt: Date.now() + 60_000 },
  { label: "真实字段未过期而旧字段过期", expiresAt: Date.now() + 60_000, legacyExpiresAt: Date.now() - 60_000 },
  { label: "真实字段永不过期而旧字段过期", expiresAt: 0, legacyExpiresAt: Date.now() - 60_000 },
  { label: "真实字段非法而旧字段未过期", expiresAt: null, legacyExpiresAt: Date.now() + 60_000 },
]) {
  test(`群邀请 ${label} 时不接受`, async () => {
    let accepts = 0;
    const client = {
      group: { async acceptInvite() { accepts++; return { status: "accepted" }; } },
      async call() { return [{ group_id: group, invitee_aid: aid, invite_id: "one", expires_at: expiresAt, expires_at_ms: legacyExpiresAt }]; },
    };
    const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
    try {
      await invites.refresh();
      assert.equal(accepts, 0);
    } finally { invites.close(); }
  });
}

test("接受响应丢失时通过成员列表确认，不把未知响应当成功", async () => {
  const accepted: string[] = [], methods: string[] = [];
  const client = {
    group: { async acceptInvite({ invite_id }: any) { accepted.push(invite_id); } },
    async call(method: string) {
      methods.push(method);
      if (method === "group.list_my_invites") return { items: [{ group_id: group, invitee_aid: aid, invite_id: "one" }] };
      return { items: [{ group_id: group }] };
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  await invites.refresh();
  invites.close();
  assert.deepEqual(accepted, ["one"]);
  assert.deepEqual(methods, ["group.list_my_invites", "group.list_my"]);
});

test("接受临时失败时重新核对仍待处理的邀请后有限重试", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const methods: string[] = [];
  let attempts = 0;
  const client = {
    group: { async acceptInvite() { methods.push("accept"); attempts++; throw new Error("暂时离线"); } },
    async call(method: string) {
      methods.push(method);
      return method === "group.list_my_invites" ? { items: [{ group_id: group, invitee_aid: aid, invite_id: "one" }] } : { items: [] };
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  try {
    const refresh = invites.refresh();
    const rejected = assert.rejects(refresh, /暂时离线/);
    for (let i = 0; i < 4; i++) { await setImmediate(); t.mock.timers.tick(10_000); }
    await rejected;
    assert.equal(attempts, 3);
    assert.equal(methods.filter(method => method === "group.list_my_invites").length, 3);
    assert.equal(methods.filter(method => method === "group.list_my").length, 3);
  } finally { invites.close(); t.mock.timers.reset(); }
});

test("重试前邀请撤销后不重复提交，其他群仍继续处理", async () => {
  const accepted: string[] = [];
  let reads = 0;
  const client = {
    group: { async acceptInvite({ invite_id }: any) {
      accepted.push(invite_id);
      if (invite_id === "one") throw new Error("邀请已撤销");
      return { status: "accepted" };
    } },
    async call(method: string) {
      if (method === "group.list_my") return { items: [] };
      reads++;
      return { items: [
        ...(reads === 1 ? [{ group_id: group, invitee_aid: aid, invite_id: "one" }] : []),
        { group_id: "second.agentid.cn", invitee_aid: aid, invite_id: "two" },
      ] };
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  await assert.rejects(invites.refresh(), /邀请已撤销/);
  invites.close();
  assert.deepEqual(accepted, ["one", "two"]);
});

test("坏群邀请失败后继续接受其他群，并逐群记录不含错误原文的日志", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const accepted: string[] = [], logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const failure = new Error("邀请处理失败详情不应进入逐群日志");
  const client = {
    group: { async acceptInvite({ invite_id }: any) {
      accepted.push(invite_id);
      if (invite_id !== "two") throw failure;
      return { status: "accepted" };
    } },
    async call(method: string) {
      return { items: method === "group.list_my" ? [] : [
        { group_id: group, invitee_aid: aid, invite_id: "one" },
        { group_id: "second.agentid.cn", invitee_aid: aid, invite_id: "two" },
        { group_id: "third.agentid.cn", invitee_aid: aid, invite_id: "three" },
      ] };
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid,
    log(message, fields) { logs.push({ message, fields }); },
  });
  try {
    const rejected = assert.rejects(invites.refresh(), (error: unknown) => error instanceof AggregateError && error.errors.every(item => item === failure));
    for (let i = 0; i < 8; i++) { await setImmediate(); t.mock.timers.tick(10_000); }
    await rejected;
    assert.deepEqual(accepted, ["one", "one", "one", "two", "three", "three", "three"]);
    const failed = logs.filter(entry => entry.fields.stage === "接受群邀请");
    assert.deepEqual(failed, [
      { message: "AUN 群邀请自动接受失败", fields: { aid, groupAid: group, inviteId: "one", stage: "接受群邀请" } },
      { message: "AUN 群邀请自动接受失败", fields: { aid, groupAid: "third.agentid.cn", inviteId: "three", stage: "接受群邀请" } },
    ]);
    assert.ok(!JSON.stringify(logs).includes(failure.message));
  } finally { invites.close(); t.mock.timers.reset(); }
});

test("暂时无绑定的刷新无副作用，待列表返回失效或 close 后也不再提交", async () => {
  let current = false, calls = 0, accepts = 0, finish!: (value: unknown) => void;
  const client = {
    group: { async acceptInvite() { accepts++; return { status: "accepted" }; } },
    async call() { calls++; return new Promise(resolve => { finish = resolve; }); },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => current, normalizeGroupAid, log() {} });
  await invites.refresh();
  assert.equal(calls, 0);
  current = true;
  const refresh = invites.refresh();
  current = false;
  finish([{ group_id: group, invitee_aid: aid, invite_id: "one" }]);
  await refresh;
  assert.equal(accepts, 0);
  current = true;
  invites.close();
  await invites.refresh();
  assert.equal(calls, 1);
});

test("成员查询失败不能当作尚未入群，恢复前不得再次接受", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0, confirmations = 0;
  const client = {
    group: { async acceptInvite() { attempts++; throw new Error("响应丢失"); } },
    async call(method: string) {
      if (method === "group.list_my_invites") return [{ group_id: group, invitee_aid: aid, invite_id: "one" }];
      confirmations++;
      throw new Error("成员查询离线");
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  try {
    const rejected = assert.rejects(invites.refresh(), /成员查询离线/);
    for (let i = 0; i < 4; i++) { await setImmediate(); t.mock.timers.tick(10_000); }
    await rejected;
    assert.equal(attempts, 1);
    assert.equal(confirmations, 3);
  } finally { invites.close(); t.mock.timers.reset(); }
});

test("成员确认遍历分页，嵌套 items 保留外层游标", async () => {
  const membershipPages: unknown[] = [
    { data: { items: [{ group_id: "other.agentid.cn" }] }, next_cursor: "membership-2" },
    { items: [{ group_id: group }], next_cursor: "" },
  ];
  let confirmations = 0;
  const client = {
    group: { async acceptInvite() { throw new Error("响应丢失"); } },
    async call(method: string, params?: Record<string, unknown>) {
      if (method === "group.list_my_invites") return [{ group_id: group, invitee_aid: aid, invite_id: "one" }];
      confirmations++;
      if (confirmations === 2) assert.equal(params?.cursor, "membership-2");
      return membershipPages.shift();
    },
  };
  const invites = new AunGroupInvites({ aid, client, current: () => true, normalizeGroupAid, log() {} });
  await invites.refresh();
  invites.close();
  assert.equal(confirmations, 2);
});

test("关闭或绑定失效发生在接受请求中时，不继续确认或读取下一页", async () => {
  for (const close of [true, false]) {
    let current = true, calls = 0, rejectAccept!: (reason: Error) => void;
    const client = {
      group: { async acceptInvite() { return new Promise((_, reject) => { rejectAccept = reject; }); } },
      async call() { calls++; return [{ group_id: group, invitee_aid: aid, invite_id: "one" }]; },
    };
    const invites = new AunGroupInvites({ aid, client, current: () => current, normalizeGroupAid, log() {} });
    const refresh = invites.refresh();
    await setImmediate();
    if (close) invites.close(); else current = false;
    rejectAccept(new Error("结束后响应失败"));
    await refresh;
    assert.equal(calls, 1);
    invites.close();
  }
});

test("列表声明失败时即使带空数组也必须报错", async () => {
  const invites = new AunGroupInvites({ aid, client: { async call() { return { ok: false, items: [], error: "认证失败" }; } }, current: () => true, normalizeGroupAid, log() {} });
  await assert.rejects(invites.refresh(), /列表/);
  invites.close();
});
