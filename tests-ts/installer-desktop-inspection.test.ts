import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Api, paths } from "../installer/node/common";
import { DesktopChat } from "../installer/node/desktop-chat";

const load = () => require("../installer/node/desktop-inspection") as any;
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);

class InspectionApi implements Api {
  online = true;
  bindings: Record<string, string> = { "bridge.agentid.cn": "manager", "doubao.agentid.cn": "doubao", "dsh.agentid.cn": "dsh" };
  sent: any[] = [];
  queries = 0;
  queriesByAid = new Map<string, number>();
  chunkIds = false;
  replies = new Map<string, "correct" | "wrong" | "unknown" | "pending" | "progress" | "stream" | "slow-stream" | "stream-hold">();
  threads = new Map<string, any>();
  records = new Map<string, any>();
  async request<T>(path: string): Promise<T> {
    if (!this.online) throw new Error("后台未运行");
    if (path === "/api/health") return { status: "ok" } as T;
    assert.equal(path, "/api/plugins/aun/identities");
    return { bindings: this.bindings } as T;
  }
  async command<T>(argv: string[]): Promise<T> {
    const option = (name: string) => argv[argv.indexOf("--" + name) + 1];
    assert.equal(option("self"), "bridge.agentid.cn");
    if (argv[0] === "thread") {
      if (argv[1] === "list") return { data: { threads: [], hasMore: false } } as T;
      if (argv[1] === "create") {
        const thread = { threadId: "thread-" + randomUUID(), peer: argv[2], name: option("name"), createdAt: Date.now() };
        this.threads.set(thread.threadId, thread); return { data: thread } as T;
      }
      const thread = this.threads.get(argv[2]); assert.ok(thread);
      return { data: { ...thread, messages: [{ msgId: "无凭证历史", from: thread.peer, to: "bridge.agentid.cn", timestamp: Date.now(), content: "不能采纳的话题历史" }] } } as T;
    }
    if (argv[1] === "send") {
      const record = { requestId: randomUUID(), selfAid: option("self"), peerAid: option("to"), status: "pending", createdAt: Date.now(), payload: { type: "text", text: option("text"), thread_id: option("thread") } };
      this.sent.push(record); this.records.set(record.requestId, record);
      assert.equal(option("wait"), "0");
      if (this.replies.get(record.peerAid) === "unknown") throw new Error("发送结果未知");
      return { data: { record } } as T;
    }
    this.queries++;
    assert.equal(argv[1], "query");
    const record = this.records.get(argv[2]); assert.ok(record);
    const queryNumber = (this.queriesByAid.get(record.peerAid) ?? 0) + 1; this.queriesByAid.set(record.peerAid, queryNumber);
    const expression = record.payload.text.match(/(\d+)\s*\+\s*(\d+)/), code = record.payload.text.match(/ACC-[A-Fa-f0-9]+/)?.[0];
    assert.ok(expression); assert.ok(code);
    const expected = `${code} ${Number(expression[1]) + Number(expression[2])}`;
    const mode = this.replies.get(record.peerAid) ?? "correct";
    if (["slow-stream", "stream-hold"].includes(mode)) await delay(12);
    const texts = mode === "slow-stream" ? Array.from({ length: Math.min(4, queryNumber) }, (_, index) => expected.slice(index === 0 ? 0 : 3 + (index - 1) * 4, index === 3 ? undefined : 3 + index * 4))
      : mode === "stream-hold" ? queryNumber < 5 ? [expected.slice(0, 3)] : [expected.slice(0, 3), expected.slice(3)]
      : mode === "stream" ? [expected.slice(0, 3), expected.slice(3)]
      : mode === "progress" ? queryNumber === 1 ? ["还在计算，请稍候。"] : ["还在计算，请稍候。", expected]
      : mode === "pending" ? [] : [mode === "wrong" ? "算错了：43\n原始错误答案" : expected];
    return { data: { record: { ...record, ...((mode === "stream" || mode === "slow-stream" && queryNumber >= 4 || mode === "stream-hold" && queryNumber >= 5) ? { status: "completed" } : {}), replies: mode === "pending" ? [] : [
      { payload: { type: "text", text: "其它话题", thread_id: "thread-" + randomUUID(), request_id: record.requestId }, receivedAt: Date.now() },
      ...texts.map((text, index) => ({ payload: { type: "text", text, thread_id: record.payload.thread_id, request_id: record.requestId,
        ...(this.chunkIds ? { chunk_id: record.requestId + "-reply-" + index } : {}),
        ...(["stream", "slow-stream"].includes(mode) ? { reply_state: index === texts.length - 1 && (mode === "stream" || queryNumber >= 4) ? "completed" : "streaming" }
          : mode === "stream-hold" ? { reply_state: index === texts.length - 1 && queryNumber >= 5 ? "completed" : "streaming" } : {}) }, receivedAt: Date.now() })),
    ] } } } as T;
  }
}

async function fixture(work: (service: any, api: InspectionApi, context: any, options: any, ids: string[], Type: any) => Promise<void>) {
  const { DesktopInspection } = load();
  const root = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "desktop-inspection-"));
  try {
    const context = paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root });
    const api = new InspectionApi(), ids: string[] = [];
    const options = { launch: async (id: string) => { ids.push(id); }, pollMs: 2, quietMs: 6, timeoutMs: 120, now: () => new Date(2026, 11, 11, 10, 1).getTime() };
    await work(new DesktopInspection(new DesktopChat(api, context), context, options), api, context, options, ids, DesktopInspection);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("每日巡检为两名 Agent 分别出题建话题，一对一错均保留原始结果", async () => fixture(async (service, api, _context, _options, ids) => {
  api.replies.set("dsh.agentid.cn", "wrong");
  const initial = await service.run("inspection-status", {});
  assert.equal(initial.enabled, false); assert.equal(initial.time, "10:00"); assert.equal(initial.running, false);
  const started = await service.run("inspection-run", {});
  assert.equal(started.running, true); assert.equal(ids.length, 1); assert.equal(started.report.runId, ids[0]);
  await assert.rejects(service.run("inspection-run", {}), /运行|批次/);
  await service.work(ids[0]);
  const result = await service.run("inspection-status", {}), report = result.report;
  assert.equal(result.running, false); assert.ok(report.finishedAt);
  assert.equal(report.agents.length, 2); assert.equal(api.sent.length, 2);
  assert.notEqual(report.agents[0].batchId, report.agents[1].batchId);
  assert.notEqual(report.agents[0].threadId, report.agents[1].threadId);
  assert.equal(report.agents[0].status, "passed"); assert.equal(report.agents[0].reply, report.agents[0].expected);
  assert.equal(report.agents[1].status, "wrong"); assert.equal(report.agents[1].reply, "算错了：43\n原始错误答案");
  for (const agent of report.agents) {
    const expression = agent.question.match(/(\d+)\s*\+\s*(\d+)/), code = agent.question.match(/ACC-[A-Fa-f0-9]+/)?.[0];
    assert.ok(expression); assert.ok(code);
    assert.equal(agent.expected, `${code} ${Number(expression[1]) + Number(expression[2])}`);
    assert.match(agent.question, /只回复|不要调用.*工具/);
    const saved = JSON.parse(await readFile(join(service.root, "runs", ids[0], digest(agent.aid), "result.json"), "utf8"));
    assert.equal(saved.status, agent.status); assert.equal(saved.reply, agent.reply);
  }
  assert.ok(api.queries >= 2);
}));

test("巡检只检测当前关联，旧安装记录及已发现但未关联客户端不发送", async () => fixture(async (service, api, context, _options, ids) => {
  delete api.bindings["dsh.agentid.cn"];
  await mkdir(context.state, { recursive: true });
  await writeFile(join(context.state, "installer-onboarding.json"), JSON.stringify({ schemaVersion: 1, bridgeAid: "bridge.agentid.cn", ownerAid: "bridge.agentid.cn", completed: true, agents: { dsh: { aid: "dsh.agentid.cn", status: "bound" }, workbuddy: { aid: "old.agentid.cn", status: "bound" } } }));
  await service.run("inspection-run", {}); await service.work(ids[0]);
  const report = (await service.run("inspection-status", {})).report;
  assert.deepEqual(report.agents.map((agent: any) => agent.aid), ["doubao.agentid.cn"]);
  assert.deepEqual(api.sent.map(record => record.peerAid), ["doubao.agentid.cn"]);
}));

test("巡检运行前已解除的关联不会收到消息", async () => fixture(async (service, api, _context, _options, ids) => {
  await service.run("inspection-run", {});
  api.bindings = { "bridge.agentid.cn": "manager" };
  await service.work(ids[0]);
  assert.equal(api.sent.length, 0);
  assert.deepEqual((await service.run("inspection-status", {})).report.agents, []);
}));

test("巡检收集同批次过程与最终回复，安静窗口后按最新内容判定", async () => fixture(async (_service, api, context, options, ids, Type) => {
  const service = new Type(new DesktopChat(api, context), context, { ...options, quietMs: 100, timeoutMs: 2000 });
  api.chunkIds = true;
  api.replies.set("doubao.agentid.cn", "progress");
  const started = await service.run("inspection-run", {}); await service.work(ids[0]);
  const agent = (await service.run("inspection-status", {})).report.agents[0];
  assert.equal(agent.status, "passed"); assert.equal(agent.reply, agent.expected);
  const original = JSON.parse(await readFile(join(service.root, "runs", ids[0], digest(agent.aid), "result.json"), "utf8"));
  assert.deepEqual(original.replies, ["还在计算，请稍候。", agent.expected]);
  assert.equal(started.running, true);
}));

test("巡检识别聊天读取器返回的 chunk_id 并判定已收到的正确回复", async () => fixture(async (service, api, _context, _options, ids) => {
  api.chunkIds = true;
  await service.run("inspection-run", {}); await service.work(ids[0]);
  const report = (await service.run("inspection-status", {})).report;
  assert.equal(report.agents[0].status, "passed", JSON.stringify(report.agents[0]));
  assert.equal(report.agents[0].reply, report.agents[0].expected, JSON.stringify(report.agents[0]));
}));

test("巡检将同一认证请求的流式分段拼接为完整答案再判定", async () => fixture(async (service, api, _context, _options, ids) => {
  api.chunkIds = true; api.replies.set("doubao.agentid.cn", "stream");
  await service.run("inspection-run", {}); await service.work(ids[0]);
  const agent = (await service.run("inspection-status", {})).report.agents[0];
  assert.equal(agent.status, "passed");
  assert.equal(agent.reply, agent.expected);
  const result = JSON.parse(await readFile(join(service.root, "runs", ids[0], digest(agent.aid), "result.json"), "utf8"));
  assert.equal(result.replies.length, 2);
  assert.equal(result.replies.join(""), agent.expected);
}));

test("巡检按每个 Agent 的新增流式回包独立续期", async () => fixture(async (_service, api, context, options, ids, Type) => {
  api.chunkIds = true; api.replies.set("doubao.agentid.cn", "slow-stream"); api.replies.set("dsh.agentid.cn", "pending");
  const service = new Type(new DesktopChat(api, context), context, { ...options, timeoutMs: 30 });
  await service.run("inspection-run", { aids: ["doubao.agentid.cn", "dsh.agentid.cn"] });
  const started = Date.now(); await service.work(ids[0]);
  const report = (await service.run("inspection-status", {})).report;
  assert.deepEqual(report.agents.map((agent: any) => agent.status), ["passed", "timeout"]);
  assert.equal(report.agents[0].reply, report.agents[0].expected);
  assert.ok(Date.now() - started > 30);
}));

test("巡检在流仍运行但暂时没有新片段时继续等到终态", async () => fixture(async (_service, api, context, options, ids, Type) => {
  api.chunkIds = true; api.replies.set("doubao.agentid.cn", "stream-hold");
  const service = new Type(new DesktopChat(api, context), context, { ...options, timeoutMs: 30 });
  await service.run("inspection-run", { aids: ["doubao.agentid.cn"] }); await service.work(ids[0]);
  const agent = (await service.run("inspection-status", {})).report.agents[0];
  assert.equal(api.queries, 5);
  assert.equal(agent.status, "passed");
  assert.equal(agent.reply, agent.expected);
}));

test("未知投递与确定等待超时分别记录，重新领取和当日 tick 均不重发", async () => fixture(async (service, api, _context, _options, ids) => {
  api.replies.set("doubao.agentid.cn", "unknown"); api.replies.set("dsh.agentid.cn", "pending");
  await service.run("inspection-configure", { enabled: true, time: "10:00" });
  await service.run("inspection-tick", {}); await service.work(ids[0]);
  const report = (await service.run("inspection-status", {})).report;
  assert.equal(report.agents[0].status, "unknown"); assert.equal(report.agents[1].status, "timeout", JSON.stringify(report.agents[1]));
  assert.equal(api.sent.length, 2);
  await assert.rejects(service.work(ids[0]), /状态|执行|领取/);
  await service.run("inspection-tick", {});
  assert.equal(ids.length, 1); assert.equal(api.sent.length, 2);
}));

test("同日并发 tick 跨实例只启动一次，后台未运行和未到时间不占当日名额", async () => fixture(async (service, api, context, options, ids, Type) => {
  await service.run("inspection-configure", { enabled: true, time: "11:00" });
  await service.run("inspection-tick", {}); assert.equal(ids.length, 0);
  await service.run("inspection-configure", { enabled: true, time: "10:00" });
  api.online = false;
  await service.run("inspection-tick", {}); assert.equal(ids.length, 0);
  api.online = true;
  await Promise.all(Array.from({ length: 6 }, (_, index) => new Type(index % 2 ? api : new DesktopChat(api, context), context, options).run("inspection-tick", {})));
  assert.equal(ids.length, 1);
  await service.work(ids[0]); await service.run("inspection-tick", {}); assert.equal(ids.length, 1);
}));

test("巡检输入及编号严格校验，安装目录切换保留配置和当日记录", async () => fixture(async (service, api, context, options, ids, Type) => {
  const { validateInspectionInput } = load();
  for (const [operation, input] of [["inspection-status", { root: "/tmp" }], ["inspection-configure", { enabled: "yes", time: "10:00" }], ["inspection-configure", { enabled: true, time: "24:00" }], ["inspection-run", { aid: "outside.agentid.cn" }], ["inspection-tick", []], ["other", {}]]) {
    assert.throws(() => validateInspectionInput(operation, input), /参数|时间|操作/);
  }
  await assert.rejects(service.work("../outside"), /编号/);
  await service.run("inspection-configure", { enabled: true, time: "09:30" });
  await service.run("inspection-tick", {}); await service.work(ids[0]);
  const nextContext = { ...context, install: join(context.install, "新版"), node: join(context.install, "新版/runtime/node.exe") };
  const next = new Type(new DesktopChat(api, nextContext), nextContext, options);
  const saved = await next.run("inspection-status", {});
  assert.equal(saved.root, service.root); assert.equal(saved.enabled, true); assert.equal(saved.time, "09:30"); assert.equal(saved.report.runId, ids[0]);
  await next.run("inspection-tick", {}); assert.equal(ids.length, 1);
  assert.ok((await readdir(join(saved.root, "runs"))).includes(ids[0]));
}));

test("巡检后台 worker 校验本机健康地址，状态显示限制输出且完整原文仍在磁盘", async () => fixture(async (service, _api, context, _options, ids) => {
  const { inspectionWorker } = load();
  await service.run("inspection-run", {});
  await assert.rejects(inspectionWorker(context, "../outside"), /编号/);
  await mkdir(context.state, { recursive: true });
  await writeFile(join(context.state, "daemon-address.json"), JSON.stringify({ host: "example.invalid", port: 1234 }));
  await assert.rejects(inspectionWorker(context, ids[0]), /本机/);
  await service.work(ids[0]);
  const reportFile = join(service.root, "runs", ids[0], "report.json"), report = JSON.parse(await readFile(reportFile, "utf8"));
  report.agents[0].reply = "很长的原始回复".repeat(100000);
  await writeFile(reportFile, JSON.stringify(report));
  const status = await service.run("inspection-status", {});
  assert.equal(status.report.truncated, true); assert.ok(Buffer.byteLength(JSON.stringify(status)) < 768 * 1024);
  const detail = await service.run("inspection-read", { runId: ids[0] });
  assert.equal(detail.report.truncated, true); assert.ok(Buffer.byteLength(JSON.stringify(detail)) < 768 * 1024);
  assert.equal(JSON.parse(await readFile(reportFile, "utf8")).agents[0].reply, report.agents[0].reply);
}));

test("巡检历史按批次分页并提供只读详情，配置损坏时仍可读取", async () => fixture(async (service, api, _context, _options, ids) => {
  const runs = join(service.root, "runs");
  const newest = randomUUID(), older = randomUUID(), damaged = randomUUID();
  await mkdir(join(runs, newest), { recursive: true });
  await mkdir(join(runs, older), { recursive: true });
  await mkdir(join(runs, damaged), { recursive: true });
  const report = (runId: string, startedAt: number, status: string) => ({ runId, startedAt, finishedAt: startedAt + 1000, error: status === "error" ? "批次失败" : undefined,
    agents: [{ aid: "doubao.agentid.cn", label: "豆包", batchId: randomUUID(), threadId: "thread-" + randomUUID(), question: "问题", expected: "预期", status, reply: "回复", error: status === "error" ? "目标失败" : undefined }] });
  await writeFile(join(runs, newest, "report.json"), JSON.stringify(report(newest, 3000, "passed")));
  await writeFile(join(runs, older, "report.json"), JSON.stringify(report(older, 1000, "error")));
  await writeFile(join(runs, damaged, "report.json"), "不是有效 JSON");
  await writeFile(join(service.root, "config.json"), JSON.stringify({ enabled: true, time: "10:00", aids: ["旧配置字段"] }));

  const page = await service.run("inspection-list", { page: 1 });
  assert.equal(page.page, 1); assert.equal(page.pageSize, 20); assert.equal(page.total, 3); assert.equal(page.hasNext, false);
  assert.deepEqual(page.runs.map((item: any) => item.runId), [newest, older, damaged]);
  assert.equal(page.runs[0].counts.passed, 1); assert.equal(page.runs[1].counts.error, 1);
  assert.match(page.runs[2].error, /JSON|巡检记录|无效/);

  const detail = await service.run("inspection-read", { runId: older });
  assert.equal(detail.report.runId, older); assert.equal(detail.report.agents[0].error, "目标失败");
  assert.match(detail.reportPath, /report\.json$/); assert.match(detail.workerLogPath, /worker-stderr\.log$/);
  await assert.rejects(service.run("inspection-read", { runId: "../outside" }), /编号/);
  assert.deepEqual(api.sent, []); assert.deepEqual(ids, []);
  for (let index = 0; index < 20; index++) {
    const id = randomUUID(); await mkdir(join(runs, id));
    await writeFile(join(runs, id, "report.json"), JSON.stringify(report(id, 4000 + index, "passed")));
  }
  const first = await service.run("inspection-list", {}), second = await service.run("inspection-list", { page: 2 });
  assert.equal(first.runs.length, 20); assert.equal(first.hasNext, true);
  assert.equal(second.runs.length, 3); assert.equal(second.total, 23); assert.equal(second.hasNext, false);
  assert.deepEqual(second.runs.map((item: any) => item.runId), [newest, older, damaged]);
  assert.deepEqual(await readFile(join(runs, damaged, "report.json"), "utf8"), "不是有效 JSON");
  for (const input of [{ page: 0 }, { page: 1.5 }, { page: "2" }, { page: 1, aids: [] }]) await assert.rejects(service.run("inspection-list", input), /页码|参数/);
  const missing = randomUUID(); await mkdir(join(runs, missing));
  assert.match((await service.run("inspection-list", { page: 2 })).runs.find((item: any) => item.runId === missing).error, /巡检记录读取失败/);
}));

test("桌面更新后的巡检启动当前模块并保留原安装目录", async () => fixture(async (_service, api, context, _options, _ids, Type) => {
  const processModule = require("../installer/node/desktop-process"), launch = processModule.launchDesktopProcess;
  let spec: any;
  processModule.launchDesktopProcess = async (_context: any, input: any) => { spec = input; };
  try {
    await new Type(new DesktopChat(api, context), context).run("inspection-run", {});
    assert.equal(spec.args[0], require.resolve("../installer/node/desktop-inspection"));
    assert.equal(spec.env.AGENT_BRIDGE_INSTALL_ROOT, context.install);
  } finally { processModule.launchDesktopProcess = launch; }
}));

test("默认巡检启动独立子进程，调用结束后仍完成健康检查、发送和收集", async () => fixture(async (_service, api, initialContext, _options, _ids, Type) => {
  const server = createServer(async (request, response) => {
    try {
      let result;
      if (request.url === "/api/plugins/aun/commands") {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        result = { ok: true, ...await api.command<any>(JSON.parse(Buffer.concat(chunks).toString()).argv) };
      } else result = await api.request(request.url!);
      response.setHeader("content-type", "application/json"); response.end(JSON.stringify(result));
    } catch (error) { response.statusCode = 500; response.end(JSON.stringify({ error: String(error) })); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const context = { ...initialContext, node: process.execPath };
    await mkdir(context.state, { recursive: true }); await mkdir(join(context.install, "node"), { recursive: true });
    await writeFile(join(context.state, "daemon-address.json"), JSON.stringify({ host: "127.0.0.1", port: address.port }));
    await writeFile(join(context.install, "node/desktop-inspection.js"), 'throw new Error("旧安装目录的巡检模块不应被加载");');
    const launched = await new Type(new DesktopChat(api, context), context).run("inspection-run", {});
    assert.equal(launched.running, true);
    const reader = new Type(new DesktopChat(api, context), context), deadline = Date.now() + 10_000;
    let status;
    do { await delay(20); status = await reader.run("inspection-status", {}); } while (status.running && Date.now() < deadline);
    assert.equal(status.running, false); assert.equal(api.sent.length, 2);
    assert.deepEqual(status.report.agents.map((agent: any) => agent.status), ["passed", "passed"]);
    const exit = join(reader.root, "runs", launched.report.runId, "desktop-process-" + launched.report.runId, "exit.json");
    let finished;
    do { try { finished = JSON.parse(await readFile(exit, "utf8")); } catch {} if (!finished) await delay(20); } while (!finished && Date.now() < deadline);
    assert.equal(finished?.code, 0, "任务完成后还需等待独立 runner 保存退出回执，才能清理目录");
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}));

test("巡检工作进程中途退出保留诊断和未知结果，当日不补发且旧结论不改写", async () => fixture(async (_service, api, initialContext, options, _ids, Type) => {
  const context = { ...initialContext, node: process.execPath }, service = new Type(api, context, { now: options.now });
  await mkdir(join(context.install, "node"), { recursive: true });
  const source = require.resolve("../installer/node/desktop-inspection");
  const worker = `const {DesktopInspection}=require(${JSON.stringify(source)});const crypto=require('node:crypto');
const chat={run:async(operation,input)=>{if(operation==='chat-list')return {agents:[{aid:'doubao.agentid.cn',label:'豆包'}]};if(operation==='chat-create')return {thread:{peerAid:input.peerAid,threadId:'thread-'+crypto.randomUUID()}};if(operation==='chat-send')return {results:input.targets.map(t=>({...t,status:'pending'}))};return new Promise(()=>{});}};
setTimeout(()=>{console.error('巡检工作进程明确故障');process.exit(23);},200);
new DesktopInspection(chat,${JSON.stringify(context)}).work(process.argv[3]).catch(error=>{console.error(error);process.exitCode=1;});`;
  await writeFile(join(context.install, "node/desktop-inspection.js"), worker);
  const processModule = require("../installer/node/desktop-process"), launch = processModule.launchDesktopProcess;
  processModule.launchDesktopProcess = (ctx: any, spec: any) => launch(ctx, { ...spec, args: [join(context.install, "node/desktop-inspection.js"), ...spec.args.slice(1)] });
  try {
    await service.run("inspection-configure", { enabled: true, time: "10:00" });
    const started = await service.run("inspection-run", {}), deadline = Date.now() + 5000;
    let status;
    do { await delay(30); status = await service.run("inspection-status", {}); } while (status.running && Date.now() < deadline);
    assert.equal(status.running, false); assert.equal(status.report.runId, started.report.runId);
    assert.equal(status.report.agents[0].status, "unknown"); assert.match(status.report.error, /23/);
    const directory = join(service.root, "runs", started.report.runId);
    assert.equal(JSON.parse(await readFile(join(directory, "desktop-process-" + started.report.runId, "exit.json"), "utf8")).code, 23);
    assert.match(await readFile(join(directory, "worker-stderr.log"), "utf8"), /明确故障/);
    const previous = JSON.stringify(status.report);
    assert.equal(JSON.stringify((await service.run("inspection-tick", {})).report), previous);
    assert.equal(api.sent.length, 0);
  } finally { processModule.launchDesktopProcess = launch; }
}));

test("启动器返回后的诊断存储故障不释放活跃批次锁或允许重复巡检", async () => fixture(async (_service, api, context, _options, _ids, Type) => {
  const common = require("../installer/node/common"), processModule = require("../installer/node/desktop-process");
  const saveJson = common.saveJson, launchProcess = processModule.launchDesktopProcess;
  const service = new Type(new DesktopChat(api, context), context, { pollMs: 2, quietMs: 6, timeoutMs: 1000 });
  let enteredHistory!: () => void, releaseHistory!: () => void;
  const historyEntered = new Promise<void>(resolve => { enteredHistory = resolve; });
  const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
  let sentTwice!: () => void;
  const bothSent = new Promise<void>(resolve => { sentTwice = resolve; });
  const originalCommand = api.command.bind(api), workers: Promise<unknown>[] = [];
  let launchCount = 0;
  api.replies.set("doubao.agentid.cn", "pending"); api.replies.set("dsh.agentid.cn", "pending");
  api.command = async <T>(argv: string[]): Promise<T> => {
    if (argv[0] === "thread" && argv[1] === "history") { enteredHistory(); await historyGate; }
    const result = await originalCommand<T>(argv);
    if (api.sent.length === 2) sentTwice();
    return result;
  };
  common.saveJson = async (file: string, value: unknown) => {
    if (file.endsWith("worker.json")) throw Object.assign(new Error("模拟诊断元数据写入失败"), { code: "EIO" });
    return saveJson(file, value);
  };
  processModule.launchDesktopProcess = async (_context: unknown, spec: any) => {
    launchCount++;
    const receiptPath = join(spec.directory, "desktop-process-" + spec.id, "started.json");
    await saveJson(receiptPath, { id: spec.id, pid: process.pid, startedAt: Date.now() });
    workers.push(service.work(spec.id).catch((error: unknown) => error));
    await Promise.all([historyEntered, bothSent]);
    return { pid: process.pid, logPath: spec.logPath, receiptPath, exitPath: join(spec.directory, "desktop-process-" + spec.id, "exit.json") };
  };
  try {
    const first = await service.run("inspection-run", {});
    await assert.rejects(service.run("inspection-run", {}), /运行|批次/);
    assert.equal(first.running, true);
    assert.equal(launchCount, 1); assert.equal(api.sent.length, 2);
    const receipt = join(service.root, "runs", first.report.runId, "desktop-process-" + first.report.runId, "started.json");
    assert.equal(JSON.parse(await readFile(receipt, "utf8")).pid, process.pid);
  } finally {
    api.replies.clear(); releaseHistory(); common.saveJson = saveJson; processModule.launchDesktopProcess = launchProcess;
    await Promise.all(workers);
  }
}));

test("巡检只发送给勾选的当前身份，立即选择独立于每日名单", async () => fixture(async (service, api, _context, _options, ids) => {
  api.bindings["pa.agentid.cn"] = "personal-assistant";
  await service.run("inspection-configure", { enabled: true, time: "10:00", aids: ["doubao.agentid.cn"] });
  await service.run("inspection-tick", {}); await service.work(ids[0]);
  await service.run("inspection-run", { aids: ["dsh.agentid.cn"] }); await service.work(ids[1]);
  assert.deepEqual(api.sent.map(r => r.peerAid), ["doubao.agentid.cn", "dsh.agentid.cn"]);
  assert.deepEqual((await service.run("inspection-status", {})).aids, ["doubao.agentid.cn"]);
  await assert.rejects(service.run("inspection-run", { aids: [] }), /选择/);
  await service.run("inspection-run", { aids: ["dsh.agentid.cn"] });
  delete api.bindings["dsh.agentid.cn"];
  await service.work(ids[2]);
  assert.equal(api.sent.length, 2);
}));
