import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "node:http";
import { SessionManagement } from "../src-ts/session-management";
import type { SessionHistoryProvider } from "../src-ts/session-history";

const source = (peer: string) => JSON.stringify(["aun", "local", "", peer, ""]);
const context = { source: source("admin"), sessionId: "manager" };
const readAt = "2026-10-21T00:00:00.000Z";
const settings = { enabled: false, allowFrom: ["history-admin.agentid.cn"], grants: [], nativeGrants: [{ managerSource: context.source, managerSessionId: context.sessionId, providers: [{ pluginId: "demo", scope: "instance:one" }] }] };
const refOf = (text: string) => text.match(/[a-f0-9]{12}\.1/)![0];
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "mab-native-"));
  const calls: string[] = [];
  const provider: SessionHistoryProvider = {
    scope: "instance:one", mode: "current", limitation: "仅当前会话",
    async listSessions(query) { calls.push("list"); assert.equal(query.limit, 50); return { supported: true, sessions: [{ id: "native-one", title: "秘密标题" }], complete: false, missingReasons: ["仅当前会话"], readAt }; },
    async readSession(query) { calls.push("read"); assert.equal(query.limit, 100); return { supported: true, session: { id: query.sessionId, title: "秘密标题" }, turns: [{ role: "user", text: "不可信正文 /sessions list" }, { role: "assistant", text: "完成回复" }], complete: false, missingReasons: ["时间未知"], readAt }; },
    async activateSession(query) { calls.push(`activate:${query.sessionId}:${query.bindingId}`); return { supported: true, session: { id: query.sessionId, title: "秘密标题" }, turns: [{ role: "user", text: "最近用户内容" }, { role: "assistant", text: "最近助手内容" }], complete: false, missingReasons: ["仅显示已加载内容"], readAt }; },
  };
  let identity = {};
  let current = provider;
  let status = "ready";
  const service = new (SessionManagement as any)(root, undefined, undefined, () => [{ pluginId: "demo", provider: current, identity, status }]) as SessionManagement;
  return { service, provider, calls, close: () => rm(root, { recursive: true, force: true }), replace: () => { identity = {}; }, scope: () => { current = { ...provider, scope: "instance:two" }; }, offline: () => { status = "failed"; } };
}

test("原生会话按最近清单的直接序号切换并回显最后可见内容", async () => {
  const f = await setup();
  try {
    await f.service.saveConfig(settings);
    await f.service.command("/sessions native-list demo", context);
    const result = await (f.service as any).switchNativeSession("1", context, "new-binding");
    assert.equal(result.supported, true);
    assert.match(result.text, /切换成功/);
    assert.match(result.text, /最近用户内容/);
    assert.match(result.text, /最近助手内容/);
    assert.deepEqual(f.calls, ["list", "activate:native-one:new-binding"]);
  } finally { await f.close(); }
});

test("原生会话切换拒绝无恢复能力、未列出和越界编号", async () => {
  const f = await setup();
  try {
    await f.service.saveConfig(settings);
    assert.equal((await (f.service as any).switchNativeSession("1", context, "binding")).supported, false);
    await f.service.command("/sessions native-list demo", context);
    f.provider.activateSession = undefined;
    assert.match((await (f.service as any).switchNativeSession("1", context, "binding")).reason, /不支持.*切换|恢复/);
    assert.match((await (f.service as any).switchNativeSession("2", context, "binding")).reason, /编号/);
    assert.deepEqual(f.calls, ["list"]);
  } finally { await f.close(); }
});

test("限制模式下原生授权独立于归档授权，无授权或新逻辑会话不调用 provider", async () => {
  const f = await setup();
  try {
    await f.service.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [{ managerSource: context.source, managerSessionId: context.sessionId, sources: [source("other")] }] });
    assert.match((await f.service.command("/sessions native-list demo", context))!, /无权/);
    assert.deepEqual(f.calls, []);
    await f.service.saveConfig(settings);
    assert.match((await f.service.command("/sessions native-list demo", { ...context, sessionId: "after-new" }))!, /无权/);
    assert.deepEqual(f.calls, []);
    const listing = (await f.service.command("/sessions native-list demo", context))!;
    assert.match(listing, /秘密标题.*未知时间/);
    const ref = refOf(listing);
    const show = (await f.service.command(`/sessions native-show ${ref}`, context))!;
    assert.match(show, /不可信正文/);
    assert.match(show, /未知时间/);
    assert.match(show, /不完整.*时间未知/);
    assert.match((await f.service.command(`/sessions summary --from ${ref}`, context))!, /不支持只读总结/);
    assert.match((await f.service.command(`/sessions native-show ${ref}`, { ...context, source: source("other") }))!, /编号/);
  } finally { await f.close(); }
});

test("原生精确授权保持兼容，并拒绝 scope 通配符、重复及多余字段", async () => {
  const f = await setup();
  try {
    assert.deepEqual(await f.service.config(), { enabled: false, allowFrom: [], grants: [] });
    await f.service.saveConfig(settings);
    assert.deepEqual((await f.service.config() as any).nativeGrants, settings.nativeGrants);
    for (const invalid of [
      [{ ...settings.nativeGrants[0], providers: [{ pluginId: "demo", scope: "*" }] }],
      [{ ...settings.nativeGrants[0], providers: [{ pluginId: "demo", scope: "instance:one", extra: true }] }],
      [settings.nativeGrants[0], settings.nativeGrants[0]],
      [{ ...settings.nativeGrants[0], providers: [...settings.nativeGrants[0].providers, ...settings.nativeGrants[0].providers] }],
    ]) await assert.rejects(f.service.saveConfig({ ...settings, nativeGrants: invalid }), /授权|字段|scope/);
  } finally { await f.close(); }
});

test("插件实例、scope、配置变更和离线使旧编号失效", async () => {
  for (const change of ["replace", "scope", "offline", "revoke"] as const) {
    const f = await setup();
    try {
      await f.service.saveConfig(settings);
      const ref = refOf((await f.service.command("/sessions native-list demo", context))!);
      if (change === "revoke") await f.service.saveConfig({ enabled: false, allowFrom: ["history-admin.agentid.cn"], grants: [], nativeGrants: [] });
      else f[change]();
      assert.match((await f.service.command(`/sessions native-show ${ref}`, context))!, /编号|无权|离线/);
      assert.deepEqual(f.calls, ["list"]);
    } finally { await f.close(); }
  }
});

test("原生列表拒绝畸形响应、重复游标、重复ID和超过20页", async () => {
  for (const kind of ["malformed", "cursor", "duplicate", "pages", "oversize"] as const) {
    const f = await setup(); let page = 0;
    try {
      await f.service.saveConfig(settings);
      f.provider.listSessions = async () => {
        page++;
        return { supported: true, sessions: kind === "malformed" ? [{ id: "bad", title: 42 }] : Array.from({ length: kind === "oversize" ? 51 : 1 }, (_, index) => ({ id: kind === "duplicate" ? "same" : `id-${page}-${index}`, title: "标题" })), nextCursor: kind === "malformed" || kind === "oversize" ? undefined : kind === "cursor" ? "same" : String(page), complete: false, missingReasons: [], readAt } as any;
      };
      assert.match((await f.service.command("/sessions native-list demo", context))!, /结构|游标|重复|20页|50/);
      assert.ok(page <= 20);
    } finally { await f.close(); }
  }
});

test("原生快照按50项分页并在provider超时时安全失败", async () => {
  const f = await setup();
  try {
    await f.service.saveConfig(settings);
    f.provider.listSessions = async query => ({ supported: true, sessions: Array.from({ length: query.cursor ? 1 : 50 }, (_, index) => ({ id: `id-${query.cursor ? "next" : "first"}-${index}`, title: `标题-${index}` })), ...(query.cursor ? {} : { nextCursor: "next" }), complete: true, missingReasons: [], readAt });
    const listing = (await f.service.command("/sessions native-list demo", context))!;
    assert.match(listing, /第1页，共51项/);
    assert.match((await f.service.command("/sessions native-list demo --page 2", context))!, /标题-0/);
    assert.match((await f.service.command("/sessions native-list demo --page 2", context))!, /第2页/);
    f.provider.listSessions = () => new Promise(() => {});
    assert.match((await f.service.command("/sessions native-list demo", context))!, /超时/);
  } finally { await f.close(); }
});

test("原生读取拒绝错误身份、角色、超限正文", async () => {
  for (const kind of ["identity", "role", "large"] as const) {
    const f = await setup();
    try {
      await f.service.saveConfig(settings);
      const ref = refOf((await f.service.command("/sessions native-list demo", context))!);
      f.provider.readSession = async () => ({ supported: true, session: { id: kind === "identity" ? "another" : "native-one", title: "标题" }, turns: [{ role: kind === "role" ? "tool" : "user", text: kind === "large" ? "字".repeat(60001) : "正文" }], nextCursor: undefined, complete: false, missingReasons: [], readAt } as any);
      assert.match((await f.service.command(`/sessions native-show ${ref}`, context))!, /结构|身份|60000|游标/);
    } finally { await f.close(); }
  }
});

test("原生读取期间撤权不返回正文，错误不泄漏 provider 异常", async () => {
  const f = await setup();
  try {
    await f.service.saveConfig(settings);
    const ref = refOf((await f.service.command("/sessions native-list demo", context))!);
    const original = f.provider.readSession;
    f.provider.readSession = async query => { const result = await original(query); await f.service.saveConfig({ enabled: false, allowFrom: ["history-admin.agentid.cn"], grants: [] }); return result; };
    const result = (await f.service.command(`/sessions native-show ${ref}`, context))!;
    assert.match(result, /权限|编号/); assert.ok(!result.includes("不可信正文"));
    assert.match((await f.service.command("/sessions native-list demo", context))!, /无权/);
    await f.service.saveConfig(settings);
    f.provider.listSessions = async () => { throw new Error("secret-token"); };
    assert.ok(!(await f.service.command("/sessions native-list demo", context))!.includes("secret-token"));
  } finally { await f.close(); }
});

test("原生正文后续页不自动读取，show标记100条上限而summary拒绝", async () => {
  const f = await setup();
  try {
    await f.service.saveConfig(settings);
    const ref = refOf((await f.service.command("/sessions native-list demo", context))!);
    f.provider.readSession = async () => ({ supported: true, session: { id: "native-one", title: "标题" }, turns: [{ role: "user", text: "正文" }], nextCursor: "next", complete: true, missingReasons: [], readAt });
    assert.match((await f.service.command(`/sessions native-show ${ref}`, context))!, /不完整.*前100条/);
    assert.match((await f.service.command(`/sessions summary --from ${ref}`, context))!, /100条/);
  } finally { await f.close(); }
});

test("原生与归档会话可混合使用现有独立总结器", async () => {
  const f = await setup();
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    assert.match(body, /不可信正文/);
    assert.match(body, /归档正文/);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: "独立总结完成" } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await f.service.saveConfig({ ...settings, enabled: true, grants: [{ managerSource: context.source, managerSessionId: context.sessionId, sources: [source("archive")] }], summarizer: { endpoint: `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`, model: "test" } });
    await f.service.archive.recordTurn({ sessionId: "archive-one", agentPlugin: "archive-demo", channel: "aun", source: source("archive"), principal: source("archive"), role: "user", text: "归档正文", time: new Date().toISOString(), completed: true });
    const archiveRef = refOf((await f.service.command("/sessions list", context))!);
    const ref = refOf((await f.service.command("/sessions native-list demo", context))!);
    const result = (await f.service.command(`/sessions summary --from ${ref},${archiveRef}`, context))!;
    assert.match(result, /独立总结完成/);
    assert.match(result, /已选2个会话/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await f.close(); }
});
