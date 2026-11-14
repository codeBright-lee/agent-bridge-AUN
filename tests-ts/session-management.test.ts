import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import { SessionManagement } from "../src-ts/session-management";

const source = (peer: string) => JSON.stringify(["aun", "local", "", peer, ""]);

test("按来源删除旧会话不会使其他来源在途成功轮次丢失归档", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-delete-isolation-"));
  try {
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, allowFrom: [], grants: [] });
    const first = service.archiveWriteToken(source("first"));
    const other = service.archiveWriteToken(source("other"));
    await (service.deleteSession as any)("old-first", source("first"), source("first"));
    assert.equal(await service.recordIngressTurns(source("first"), first, []), false);
    const turn = { sessionId: "other-running", agentPlugin: "personal-assistant", channel: "aun", source: source("other"), principal: source("other"), role: "user" as const, text: "其他来源成功轮次", time: new Date().toISOString(), completed: true };
    assert.equal(await service.recordIngressTurns(source("other"), other, [turn]), true);
    assert.equal((await service.archive.readSession("other-running")).turns[0].text, turn.text);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function localDate(year: number, month: number, day: number, hour = 12): Date {
  return new Date(year, month - 1, day, hour, 0, 0, 0);
}

test("归档默认关闭，配置私有持久化且密钥读取脱敏", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-"));
  try {
    const service = new SessionManagement(root);
    assert.deepEqual(await service.config(), { enabled: false, allowFrom: [], grants: [] });
    await service.saveConfig({ enabled: true, grants: [], summarizer: { endpoint: "https://example.test/v1", model: "summary", apiKey: "secret" } });
    const config = await new SessionManagement(root).config();
    assert.equal(config.enabled, true);
    assert.deepEqual(config.summarizer, { endpoint: "https://example.test/v1", model: "summary", hasApiKey: true });
    assert.equal((await stat(join(root, "session-management.json"))).mode & 0o777, 0o600);
    await service.saveConfig({ enabled: true, grants: [], summarizer: { endpoint: "https://example.test/v1", model: "summary" } });
    assert.equal(JSON.parse(await readFile(join(root, "session-management.json"), "utf8")).summarizer.apiKey, "secret");
    await assert.rejects(service.saveConfig({ enabled: true, grants: [{ managerSource: source("admin"), managerSessionId: "session", sources: ["*"] }] }), /来源/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("命令精确拦截，限制模式下跨来源授权绑定当前逻辑会话且快照不会串用", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-auth-"));
  try {
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [] });
    for (const peer of ["admin", "other"]) await service.archive.recordTurn({ sessionId: `old-${peer}`, agentPlugin: "demo", channel: "aun", source: source(peer), principal: source(peer), role: "user", text: `秘密-${peer}`, time: new Date().toISOString(), completed: true });
    const context = { source: source("admin"), sessionId: "current" };
    assert.equal(await service.command("引用 /sessions list", context), undefined);
    assert.match((await service.command("/sessions invalid", context))!, /用法/);
    let listing = (await service.command("/sessions list", context))!;
    assert.ok(!listing.includes("old-other"));
    await service.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [{ managerSource: source("admin"), managerSessionId: "current", sources: [source("other")] }] });
    listing = (await service.command("/sessions list", context))!;
    assert.match(listing, /old-other/);
    const ref = listing.split("\n").find(line => line.includes("old-other"))!.split(" ")[0];
    assert.match((await service.command(`/sessions show ${ref}`, context))!, /秘密-other/);
    assert.match((await service.command(`/sessions show ${ref}`, { ...context, sessionId: "after-new" }))!, /编号|重新/);
    assert.ok(!(await service.command("/sessions list", { ...context, sessionId: "after-new" }))!.includes("old-other"));
    assert.match((await service.command(`/sessions summary --from ${ref}`, context))!, /不支持只读总结/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("修改总结地址不会继承旧密钥，授权字段严格校验", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-config-"));
  try {
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, grants: [], summarizer: { endpoint: "https://old.example/v1", model: "m", apiKey: "old-secret" } });
    await service.saveConfig({ enabled: true, grants: [], summarizer: { endpoint: "https://new.example/v1", model: "m" } });
    assert.equal((await service.config()).summarizer?.hasApiKey, false);
    await assert.rejects(service.saveConfig({ enabled: true, grants: [], unexpected: true }), /字段/);
    await assert.rejects(service.saveConfig({ enabled: true, grants: [{ managerSource: source("a"), managerSessionId: "id", sources: [source("b")], wildcard: true }] }), /字段/);
    await assert.rejects(service.saveConfig({ enabled: true, grants: [{ managerSource: '["aun", "", "", "a", ""]', managerSessionId: "id", sources: [] }] }), /来源/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("目录每页50项使用固定快照，读取100条与总结10项均有限额", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-limit-"));
  try {
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, grants: [] });
    const identity = { source: source("peer"), principal: source("peer"), agentPlugin: "demo", channel: "aun", completed: true, role: "user" as const, time: new Date().toISOString() };
    for (let index = 0; index < 51; index++) await service.archive.recordTurn({ ...identity, sessionId: `history-${index}`, text: `内容-${index}`, time: new Date(Date.now() - index * 1000).toISOString() });
    const context = { source: source("peer"), sessionId: "manager" };
    const page1 = (await service.command("/sessions list", context))!;
    const refs = page1.split("\n").filter(line => /^[a-f0-9]{12}\./.test(line)).map(line => line.split(" ")[0]);
    assert.equal(refs.length, 50);
    await service.archive.recordTurn({ ...identity, sessionId: "later-added", text: "后加入的记录" });
    const token = page1.match(/下一页：\/sessions list --page 2 --snapshot ([a-f0-9]{12})/)![1];
    const page2 = (await service.command(`/sessions list --page 2 --snapshot ${token}`, context))!;
    assert.ok(!page2.includes("later-added"));
    assert.equal(page2.split("\n").filter(line => /^[a-f0-9]{12}\./.test(line)).length, 1);
    assert.match((await service.command(`/sessions summary --from ${refs.slice(0, 11).join(",")}`, context))!, /10/);
    const selectedId = page1.split("\n")[0].split(" ")[1];
    for (let index = 0; index < 101; index++) await service.archive.recordTurn({ ...identity, sessionId: selectedId, text: `追加-${index}` });
    const shown = (await service.command(`/sessions show ${refs[0]}`, context))!;
    assert.match(shown, /不完整.*100/);
    assert.equal(shown.split("\n").length, 101);
    assert.match((await service.command(`/sessions summary --from ${refs[0]}`, context))!, /超过100条/);
    assert.match((await service.command(`/sessions show ${refs[0]}`, { ...context, source: source("other") }))!, /编号/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("归档列表续页绑定显式快照及插件过滤条件", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-pages-"));
  try {
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, grants: [] });
    for (let index = 0; index < 51; index++) await service.archive.recordTurn({ sessionId: `demo-${index}`, agentPlugin: "demo", channel: "aun", source: source("peer"), principal: source("peer"), role: "user", text: "demo", time: new Date().toISOString(), completed: true });
    await service.archive.recordTurn({ sessionId: "other", agentPlugin: "other", channel: "aun", source: source("peer"), principal: source("peer"), role: "user", text: "other", time: new Date().toISOString(), completed: true });
    const context = { source: source("peer"), sessionId: "manager" };
    const demo = (await service.command("/sessions list demo", context))!;
    const other = (await service.command("/sessions list other", context))!;
    assert.match((await service.command("/sessions list other --page 2", context))!, /快照/);
    assert.match((await service.command("/sessions list demo --page 2 --snapshot 000000000000", context))!, /快照/);
    const demoToken = demo.match(/下一页：\/sessions list demo --page 2 --snapshot ([a-f0-9]{12})/)![1];
    const otherToken = other.match(/快照: ([a-f0-9]{12})/)?.[1];
    assert.ok(!otherToken || otherToken !== demoToken);
    assert.match((await service.command(`/sessions list other --page 2 --snapshot ${demoToken}`, context))!, /过滤条件/);
    const first = (await service.command("/sessions list", context))!;
    const second = (await service.command("/sessions list demo", context))!;
    const firstToken = first.match(/快照: ([a-f0-9]{12})/)?.[1];
    assert.ok(firstToken);
    assert.match((await service.command(`/sessions list --page 2 --snapshot ${firstToken}`, context))!, /编号5分钟/);
    assert.match(second, /demo/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("今日小结跨插件读取全部会话，仅纳入上海时区今天的消息", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-today-summary-"));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const start = Date.parse(`${today}T00:00:00+08:00`);
  const recent = new Date(Math.max(start, Date.now() - 1_000)).toISOString();
  const plugins = ["qwenwork", "doubao", "dsh", "workbuddy", "chatgpt"];
  const providers = plugins.map(pluginId => ({
    pluginId, status: "ready", identity: {},
    provider: {
      scope: `${pluginId}:scope`, mode: pluginId === "workbuddy" || pluginId === "chatgpt" ? "current" : "all", limitation: pluginId === "workbuddy" ? "无法证明完整历史" : pluginId === "chatgpt" ? "页面虚拟化影响" : "全量只读",
      async listSessions() { return { supported: true, sessions: [{ id: `${pluginId}-session`, title: pluginId, updatedAt: new Date(start - 1).toISOString() }], complete: true, missingReasons: [], readAt: new Date().toISOString() }; },
      async readSession(query: { sessionId: string }) { return { supported: true, session: { id: query.sessionId, title: pluginId }, turns: [
        { role: "user", text: `${pluginId} 今天用户问题`, time: recent },
        { role: "assistant", text: `${pluginId} 今天已解决`, time: recent },
        { role: "assistant", text: "昨天旧内容", time: new Date(start - 1).toISOString() },
      ], complete: true, missingReasons: [], readAt: new Date().toISOString() }; },
    },
  }));
  const service = new (SessionManagement as any)(root, undefined, undefined, () => providers) as SessionManagement;
  let received = "";
  const server = createServer(async (request, response) => {
    for await (const chunk of request) received += chunk;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: "今日三个插件的问题均已解决" } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await service.saveConfig({ enabled: false, grants: [], nativeGrants: [{ managerSource: source("admin"), managerSessionId: "manager", providers: providers.map(item => ({ pluginId: item.pluginId, scope: item.provider.scope })) }], summarizer: { endpoint: `http://127.0.0.1:${(server.address() as any).port}/v1/chat/completions`, model: "test" } });
    const result = await service.command("今天有哪些话题聊了，给个小结", { source: source("admin"), sessionId: "manager" });
    assert.ok(result!.includes(today));
    assert.match(result!, /今日三个插件的问题均已解决/);
    assert.match(result!, /workbuddy：.*无法证明完整历史/);
    assert.match(result!, /chatgpt：.*虚拟化影响/);
    for (const plugin of ["qwenwork", "doubao", "dsh"]) assert.match(received, new RegExp(`${plugin} 今天已解决`));
    assert.ok(!received.includes("昨天旧内容"));
    const raw = await service.command("/sessions today", { source: source("admin"), sessionId: "manager" });
    assert.match(raw!, /今日对话材料/);
    assert.match(raw!, /qwenwork 今天用户问题/);
    assert.ok(!raw!.includes("昨天旧内容"));
    const unavailable = providers[1].provider.listSessions;
    providers[1].provider.listSessions = async () => ({ supported: false, reason: "豆包接口暂不可读" } as any);
    const partial = await service.command("/sessions today", { source: source("admin"), sessionId: "manager" });
    assert.match(partial!, /读取不完整.*豆包接口暂不可读/);
    assert.match(partial!, /qwenwork 今天用户问题/);
    assert.match(partial!, /dsh 今天已解决/);
    providers[1].provider.listSessions = unavailable;
    const original = providers[0].provider.listSessions;
    providers[0].provider.listSessions = async () => {
      const page = await original();
      await service.saveConfig({ enabled: false, grants: [] });
      return page;
    };
    const revoked = await service.command("/sessions today", { source: source("admin"), sessionId: "manager" });
    assert.match(revoked!, /权限|无权/);
    assert.ok(!revoked!.includes("今天用户问题"));
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
});

test("今日读取传递日期下限且保留早期正文分页的不完整状态", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-today-page-"));
  const now = new Date().toISOString();
  const queries: Array<{ cursor?: string; since?: string }> = [];
  const provider = {
    scope: "qwen:scope", mode: "all" as const, limitation: "只读",
    async listSessions() { return { supported: true as const, sessions: [{ id: "old", title: "旧会话" }], complete: true, missingReasons: [], readAt: now }; },
    async readSession(query: { cursor?: string; since?: string }) {
      queries.push(query);
      return { supported: true as const, session: { id: "old", title: "旧会话" }, turns: [{ id: query.cursor ? "two" : "one", role: "user" as const, text: "今日问题", time: now }], ...(!query.cursor ? { nextCursor: "next" } : {}), complete: Boolean(query.cursor), missingReasons: [], readAt: now };
    },
  };
  const service = new SessionManagement(root, undefined, undefined, () => [{ pluginId: "qwenwork", provider, identity: provider, status: "ready" }]);
  try {
    await service.saveConfig({ enabled: false, grants: [], nativeGrants: [{ managerSource: source("admin"), managerSessionId: "manager", providers: [{ pluginId: "qwenwork", scope: provider.scope }] }] });
    const result = await service.command("/sessions today qwenwork", { source: source("admin"), sessionId: "manager" });
    assert.match(result!, /读取不完整.*正文读取不完整/);
    assert.equal(queries.length, 2);
    for (const query of queries) {
      assert.equal(typeof query.since, "string");
      assert.equal(new Date(query.since!).toLocaleTimeString("en-GB", { timeZone: "Asia/Shanghai", hour12: false }), "00:00:00");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("按最近整小时与自然语言筛选消息时间", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-recent-history-"));
  const providers = ["qwenwork", "workbuddy", "doubao", "chatgpt", "dsh"].map(pluginId => {
    const provider = {
      scope: `${pluginId}:scope`, mode: pluginId === "workbuddy" || pluginId === "chatgpt" ? "current" as const : "all" as const, limitation: "只读",
      async listSessions() { return { supported: true as const, sessions: [{ id: "recent", title: "最近会话" }], complete: true, missingReasons: [], readAt: new Date().toISOString() }; },
      async readSession(query: { since?: string }) {
        const start = Date.parse(query.since!);
        return { supported: true as const, session: { id: "recent", title: "最近会话" }, turns: [
          { role: "user" as const, text: "窗口内消息", time: new Date(start + 60_000).toISOString() },
          { role: "assistant" as const, text: "窗口外消息", time: new Date(start - 60_000).toISOString() },
        ], complete: true, missingReasons: [], readAt: new Date().toISOString() };
      },
    };
    return { pluginId, provider, identity: provider, status: "ready" };
  });
  const service = new SessionManagement(root, undefined, undefined, () => providers);
  try {
    await service.saveConfig({ enabled: false, grants: [], nativeGrants: [{ managerSource: source("admin"), managerSessionId: "manager", providers: providers.map(item => ({ pluginId: item.pluginId, scope: item.provider.scope })) }] });
    const context = { source: source("admin"), sessionId: "manager" };
    const fourHours = await service.command("/sessions last 4h qwenwork", context);
    assert.match(fourHours!, /窗口内消息/);
    assert.ok(!fourHours!.includes("窗口外消息"));
    const oneHour = await service.command("最近 1 小时有哪些话题", context);
    assert.match(oneHour!, /窗口内消息/);
    assert.ok(!oneHour!.includes("窗口外消息"));
    assert.match(await service.command("/sessions last 25h", context) ?? "", /1至24小时/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("读取期间撤销授权会阻止旧快照发往总结端点", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-revoke-"));
  try {
    const service = new SessionManagement(root);
    const config = { enabled: true, grants: [{ managerSource: source("admin"), managerSessionId: "manager", sources: [source("other")] }], summarizer: { endpoint: "http://127.0.0.1:9/v1/chat/completions", model: "m" } };
    await service.saveConfig(config);
    await service.archive.recordTurn({ sessionId: "history", source: source("other"), principal: source("other"), agentPlugin: "demo", channel: "aun", completed: true, role: "user", time: new Date().toISOString(), text: "撤销后不能发送" });
    const context = { source: source("admin"), sessionId: "manager" };
    const ref = (await service.command("/sessions list", context))!.split(" ")[0];
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const read = service.archive.readSession.bind(service.archive);
    service.archive.readSession = async (...args) => { entered(); await gate; return read(...args); };
    const summary = service.command(`/sessions summary --from ${ref}`, context);
    await reading;
    await service.saveConfig({ ...config, grants: [] });
    release();
    assert.match((await summary)!, /权限或归档设置已变更/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("读取正文与总结均拒绝超过60000字符且不静默截断", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-text-limit-"));
  try {
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, grants: [] });
    await service.archive.recordTurn({ sessionId: "large", source: source("peer"), principal: source("peer"), agentPlugin: "demo", channel: "aun", completed: true, role: "user", time: new Date().toISOString(), text: "x".repeat(60_001) });
    const context = { source: source("peer"), sessionId: "manager" };
    const ref = (await service.command("/sessions list", context))!.split(" ")[0];
    assert.match((await service.command(`/sessions show ${ref}`, context))!, /超过60000字符/);
    assert.match((await service.command(`/sessions summary --from ${ref}`, context))!, /超过60000字符/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("未启用归档时仍列绑定元数据，当前管理会话排除且显示忙状态", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-binding-"));
  try {
    const binding = { source: source("peer"), agentPlugin: "demo", updatedAt: new Date().toISOString() };
    const service = new SessionManagement(root, undefined, { list: async () => [{ ...binding, logicalSessionId: "current" }, { ...binding, logicalSessionId: "previous" }], isBusy: () => true });
    const context = { source: source("peer"), sessionId: "current" };
    const listing = (await service.command("/sessions list", context))!;
    assert.match(listing, /previous/);
    assert.ok(!listing.includes("current"));
    assert.match(listing, /正在运行/);
    const ref = listing.split(" ")[0];
    assert.match((await service.command(`/sessions show ${ref}`, context))!, /仅有绑定元数据/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("总结限额提示不会被模型故障掩盖，审计仅记录稳定引用与模型标识", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-audit-"));
  const audits: Array<{ operation: string; fields: Record<string, unknown> }> = [];
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    if (requests > 1) response.statusCode = 500;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: "已总结" }, finish_reason: "stop" }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const service = new SessionManagement(root, (operation, fields) => { audits.push({ operation, fields }); });
    const endpoint = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1/chat/completions`;
    await service.saveConfig({ enabled: true, grants: [], summarizer: { endpoint, model: "audit-model", apiKey: "audit-secret" } });
    const identity = { source: source("peer"), principal: source("peer"), agentPlugin: "demo", channel: "aun", completed: true, role: "user" as const, time: new Date().toISOString() };
    await service.archive.recordTurn({ ...identity, sessionId: "large", text: "x".repeat(59_999) });
    await service.archive.recordTurn({ ...identity, sessionId: "small", text: "不应写入审计的正文" });
    const context = { source: source("peer"), sessionId: "manager" };
    const listing = (await service.command("/sessions list", context))!;
    const ref = (id: string) => listing.split("\n").find(line => line.includes(` ${id} `))!.split(" ")[0];
    assert.match((await service.command(`/sessions summary --from ${ref("large")}`, context))!, /60,000.*缩小范围/);
    assert.match((await service.command(`/sessions summary --from ${ref("small")} ${"主".repeat(2001)}`, context))!, /主题.*上限/);
    assert.equal(requests, 0);
    await service.command(`/sessions show ${ref("small")}`, context);
    assert.match((await service.command(`/sessions summary --from ${ref("small")}`, context))!, /已总结/);
    assert.equal(requests, 1);
    const read = audits.find(item => item.operation === "会话读取")!;
    const summary = audits.find(item => item.operation === "会话总结")!;
    assert.deepEqual(read.fields.refs, ["small"]);
    assert.deepEqual(summary.fields.refs, ["small"]);
    assert.equal(summary.fields.summarizer, "audit-model");
    assert.match((await service.command(`/sessions summary --from ${ref("small")}`, context))!, /只读总结失败/);
    const failure = audits.at(-1)!;
    assert.equal(failure.fields.status, "failed");
    assert.deepEqual(failure.fields.refs, ["small"]);
    assert.equal(failure.fields.summarizer, "audit-model");
    assert.ok(!JSON.stringify(audits).includes("不应写入审计的正文"));
    assert.ok(!JSON.stringify(audits).includes("audit-secret"));
    assert.ok(!JSON.stringify(audits).includes(endpoint));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("限制模式下今日总结按本地日历和正文时间筛选，跨页读取且不纳入未来或其他来源", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-today-"));
  let requests = 0;
  let prompt = "";
  const server = createServer((request, response) => {
    requests++;
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      prompt = Buffer.concat(chunks).toString("utf8");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: "今日完成" }, finish_reason: "stop" }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1/chat/completions`;
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [], summarizer: { endpoint, model: "today" } });
    const context = { source: source("peer"), sessionId: "manager" };
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const identity = { source: context.source, principal: context.source, agentPlugin: "demo", channel: "aun", role: "user" as const, completed: true };
    for (let index = 0; index < 101; index++) await service.archive.recordTurn({ ...identity, sessionId: "跨日会话", messageId: `today-${index}`, time: today.toISOString(), text: `今天-${index}` });
    await service.archive.recordTurn({ ...identity, sessionId: "跨日会话", messageId: "yesterday", time: new Date(today.getTime() - 60_000).toISOString(), text: "昨天正文" });
    await service.archive.recordTurn({ ...identity, sessionId: "跨日会话", messageId: "tomorrow", time: new Date(now.getTime() + 60_000).toISOString(), text: "未来正文" });
    await service.archive.recordTurn({ ...identity, source: source("other"), principal: source("other"), sessionId: "未授权", messageId: "other", time: today.toISOString(), text: "其他来源" });
    await service.archive.recordTurn({ ...identity, sessionId: "跨日会话", messageId: "unfinished", time: today.toISOString(), text: "未完成正文", completed: false });
    const result = await service.summarizeToday(context, now);
    assert.equal(result.supported, true);
    assert.match(result.text, /今日完成/);
    assert.ok(result.text.includes(String(now.getFullYear())));
    assert.ok(prompt.includes("今天-100"), "应读取第二页正文");
    assert.ok(!prompt.includes("昨天正文"));
    assert.ok(!prompt.includes("未来正文"));
    assert.ok(!prompt.includes("其他来源"));
    assert.ok(!prompt.includes("未完成正文"));
    assert.equal(result.complete, false);
    assert.match(result.sources[0].incompleteReasons.join("、"), /原生插件历史未纳入/);
    assert.equal(requests, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("今日总结遵守10会话与60000字符限制", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-today-limits-"));
  try {
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, grants: [] });
    const context = { source: source("peer"), sessionId: "manager" };
    const identity = { source: context.source, principal: context.source, agentPlugin: "demo", channel: "aun", role: "user" as const, completed: true, time: new Date().toISOString() };
    for (let index = 0; index < 11; index++) await service.archive.recordTurn({ ...identity, sessionId: `today-${index}`, text: "今日内容" });
    await assert.rejects(service.summarizeToday(context), /10/);
    await service.clear();
    await service.archive.recordTurn({ ...identity, sessionId: "large", text: "x".repeat(60_001) });
    await assert.rejects(service.summarizeToday(context), /60000/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("今日总结读取期间撤销授权会阻止旧材料发往总结器", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-today-revoke-"));
  try {
    const service = new SessionManagement(root);
    const context = { source: source("admin"), sessionId: "manager" };
    await service.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [{ managerSource: context.source, managerSessionId: context.sessionId, sources: [source("other")] }] });
    await service.archive.recordTurn({ sessionId: "today", source: source("other"), principal: source("other"), agentPlugin: "demo", channel: "aun", role: "user", completed: true, time: new Date().toISOString(), text: "撤销后不能发送" });
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const read = service.archive.readSession.bind(service.archive);
    service.archive.readSession = async (...args) => { entered(); await gate; return read(...args); };
    const result = service.summarizeToday(context);
    await reading;
    await service.saveConfig({ enabled: true, allowFrom: ["history-admin.agentid.cn"], grants: [] });
    release();
    await assert.rejects(result, /权限或归档设置已变更/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("今日无可用归档时返回说明且不调用总结服务", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-management-today-empty-"));
  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end(JSON.stringify({ choices: [{ message: { content: "不应调用" } }] })); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1/chat/completions`;
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, grants: [], summarizer: { endpoint, model: "today" } });
    const result = await service.summarizeToday({ source: source("peer"), sessionId: "manager" }, localDate(2026, 10, 26));
    assert.equal(result.supported, false);
    assert.match(result.text, /没有可总结/);
    assert.equal(requests, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("今日范围使用本地午夜并跨越夏令时回拨", async () => {
  const previousZone = process.env.TZ;
  process.env.TZ = "America/New_York";
  const root = await mkdtemp(join(tmpdir(), "mab-management-today-dst-"));
  let prompt = "";
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      prompt = Buffer.concat(chunks).toString("utf8");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: "回拨日总结" }, finish_reason: "stop" }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1/chat/completions`;
    const realNow = Date.now;
    const frozenNow = new Date(2026, 10, 1, 12).getTime();
    Date.now = () => frozenNow;
    const service = new SessionManagement(root);
    Date.now = realNow;
    await service.saveConfig({ enabled: true, grants: [], summarizer: { endpoint, model: "today" } });
    const context = { source: source("peer"), sessionId: "manager" };
    const now = localDate(2026, 11, 1, 12);
    const identity = { source: context.source, principal: context.source, agentPlugin: "demo", channel: "aun", sessionId: "dst", role: "user" as const, completed: true };
    await service.archive.recordTurn({ ...identity, messageId: "yesterday", time: new Date(2026, 9, 31, 23, 59).toISOString(), text: "回拨前一天" });
    await service.archive.recordTurn({ ...identity, messageId: "start", time: new Date(2026, 10, 1, 0, 0).toISOString(), text: "回拨日开始" });
    await service.archive.recordTurn({ ...identity, messageId: "repeat-hour", time: new Date("2026-11-01T06:30:00.000Z").toISOString(), text: "回拨后重复小时" });
    const result = await service.summarizeToday(context, now);
    assert.equal(result.supported, true);
    assert.match(result.text, /-04:00.*-05:00.*America\/New_York/);
    assert.ok(prompt.includes("回拨日开始"));
    assert.ok(prompt.includes("回拨后重复小时"));
    assert.ok(!prompt.includes("回拨前一天"));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test("受限桌面查询过滤归档及旧快照，不能触发总结", async () => {
  const root = await mkdtemp(join(tmpdir(), "manager-history-scope-"));
  try {
    const service = new SessionManagement(root);
    await service.saveConfig({ enabled: true, allowFrom: [], grants: [] });
    for (const id of ["hermes", "personal-assistant", "codex-cli"]) await service.archive.recordTurn({ sessionId: `history-${id}`, agentPlugin: id, channel: "aun", source: source("admin"), principal: source("admin"), role: "user", text: `正文-${id}`, time: new Date().toISOString(), completed: true });
    const base = { source: source("admin"), sessionId: "manager-session" };
    const context = { ...base, allowedPlugins: ["hermes"] };
    const oldList = (await service.command("/sessions list codex-cli", base))!;
    const oldRef = oldList.match(/[a-f0-9]{12}\.1/)![0];
    const list = (await service.command("/sessions list", context))!;
    assert.match(list, /history-hermes/);
    assert.doesNotMatch(list, /history-personal-assistant|history-codex-cli/);
    assert.match((await service.command(`/sessions show ${oldRef}`, context))!, /无权|不支持/);
    assert.match((await service.command("/sessions today --summary", context))!, /不支持|无模型/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
