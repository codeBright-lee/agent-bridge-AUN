import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import test from "node:test";
import { decodeDshZstdFrames, DshSessionHistoryProvider } from "../src-ts/plugins/dsh/session-history";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "dsh-history-"));
  const provider = new DshSessionHistoryProvider({ sessionsRoot: join(root, "sessions") });
  async function session(id: string, events: unknown[], options: { generation?: string; compressed?: boolean } = {}) {
    const directory = join(root, "sessions", "--project--", `session-${id}`);
    await mkdir(directory, { recursive: true });
    const header = { type: "session", version: 4, id: `session-${id}`, createdAt: 1792512000000, cwd: "C:\\project", isSeeded: false, delegationDepth: 0 };
    const content = [header, ...events].map(value => JSON.stringify(value)).join("\n") + "\n";
    // DSH 的持久化器把头部和每次追加事件分别压成独立帧，不能只解首帧。
    const bytes = options.compressed === false ? Buffer.from(content) : Buffer.concat(content.trimEnd().split("\n").map(line => zstdCompressSync(Buffer.from(`${line}\n`))));
    await writeFile(join(directory, `session.v${options.generation ?? "4"}.jsonl${options.compressed === false ? "" : ".zstd"}`), bytes);
  }
  return { root, provider, session, close: () => rm(root, { recursive: true, force: true }) };
}

const event = (seq: number, type: string, data: unknown, time = "2026-10-21T02:00:00.000Z") => ({ seq, type, time: Date.parse(time), data });

test("DSH 失败诊断保留模型、错误码和上游请求编号，排除正文及凭据", async () => {
  const f = await fixture();
  try {
    await f.session("failure-diagnostics", [
      event(0, "request/header", { header: { config: { provider: "deepseek-account", model: "deepseek-flash", apiKey: "不应输出的凭据" } } }),
      event(1, "turn/start", { turn: 7 }),
      event(2, "user/message", { content: [{ type: "text", text: "不应输出的用户正文" }] }),
      event(3, "assistant/attempt", { turn: 7, step: 5, stream: [{ type: "chunk", chunk: { type: "finish", reason: { kind: "error", failure: { code: "STREAM_CLOSED", message: "DeepSeek Messages stream ended before message_stop" } } } }] }),
      event(4, "assistant/attempt", { turn: 7, step: 6, stream: [{ type: "chunk", chunk: { type: "finish", reason: { kind: "error", failure: { code: "SERVER", status: 503, message: "Service is too busy. (request_id: 58c98d13-3c1e-405b-85b4-111ef6e66af4)" } } } }] }),
      event(5, "turn/end", { turn: 7, reason: { kind: "error" } }),
    ]);
    const diagnostics = await f.provider.readFailureDiagnostics("session-failure-diagnostics");
    assert.deepEqual(diagnostics.map(item => [item.turn, item.step, item.code, item.httpStatus, item.provider, item.model, item.streamEvents]), [
      [7, 5, "STREAM_CLOSED", undefined, "deepseek-account", "deepseek-flash", 1],
      [7, 6, "SERVER", 503, "deepseek-account", "deepseek-flash", 1],
    ]);
    assert.equal(diagnostics[1].upstreamRequestId, "58c98d13-3c1e-405b-85b4-111ef6e66af4");
    assert.ok(!JSON.stringify(diagnostics).includes("不应输出"));
    const state = await f.provider.readTaskState("session-failure-diagnostics", -1, "不应输出的用户正文");
    assert.equal(state.task?.failure?.code, "SERVER");
  } finally { await f.close(); }
});

test("DSH 只以本轮实际上传的文件引用匹配后台任务，兼容空格和相对路径", async () => {
  const f = await fixture();
  try {
    await f.session("file-reference", [
      event(0, "turn/start", { turn: 1 }),
      event(1, "user/message", { source: "user", content: [{ type: "text", text: '读取附件 @"C:\\Temp\\目录 一\\说明.txt" @图片说明.txt' }] }),
      event(2, "assistant/message", { message: { content: [{ type: "text", text: "已读取" }] } }),
      event(3, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ]);
    const state = await f.provider.readTaskState("session-file-reference", -1, "读取附件", ["C:\\Temp\\目录 一\\说明.txt", "C:\\project\\图片说明.txt"]);
    assert.equal(state.task?.text, "已读取");
    assert.equal((await f.provider.readTaskState("session-file-reference", -1, "读取附件")).task, undefined);
    assert.equal((await f.provider.readTaskState("session-file-reference", -1, "读取附件", ["不同.txt"])).task, undefined);
  } finally { await f.close(); }
});

test("DSH 后台结果只匹配提交后的原始用户消息，并等待对应轮次结束", async () => {
  const f = await fixture();
  try {
    const events = [
      event(0, "turn/start", { turn: 1 }),
      event(1, "user/message", { source: "user", content: [{ type: "text", text: "相同请求" }] }),
      event(2, "assistant/message", { turn: 1, message: { content: [{ type: "text", text: "旧回复" }] } }),
      event(3, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      event(4, "turn/start", { turn: 2 }),
      event(5, "user/message", { source: "runtime-context", content: [{ type: "text", text: "相同请求" }] }),
    ];
    const read = () => (f.provider as any).readTaskState("session-detached", 3, "相同请求");
    await f.session("detached", events);
    assert.equal((await read()).task, undefined);
    events.push(event(6, "user/message", { source: "user", content: [{ type: "text", text: "相同请求" }] }));
    events.push(event(7, "assistant/message", { turn: 2, message: { content: [{ type: "reasoning", text: "不回传" }, { type: "text", text: "本轮回复" }] } }));
    await f.session("detached", events);
    assert.deepEqual((await read()).task, { turn: 2, sequence: 6, text: "本轮回复" });
    events.push(event(8, "turn/end", { turn: 2, reason: { kind: "completed" } }));
    events.push(event(9, "turn/start", { turn: 3 }));
    events.push(event(10, "user/message", { source: "user", content: [{ type: "text", text: "另一条请求" }] }));
    events.push(event(11, "assistant/message", { turn: 3, message: { content: [{ type: "text", text: "不能混入" }] } }));
    await f.session("detached", events);
    assert.deepEqual((await read()).task, { turn: 2, sequence: 6, text: "本轮回复", end: "completed", endSequence: 8 });
    await f.session("detached", [...events, event(12, "future/event", {})]);
    await assert.rejects(read(), /未知且不可安全忽略/);
  } finally { await f.close(); }
});

test("DSH 后台轮次保留失败状态和真实附件消息的文本身份", async () => {
  const f = await fixture();
  try {
    await f.session("failed-turn", [
      event(0, "turn/start", { turn: 1 }),
      event(1, "user/message", { source: "user", content: [{ type: "text", text: "分析图片" }, { type: "image", attachment: {} }] }),
      event(2, "turn/end", { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } }),
    ]);
    const state = await (f.provider as any).readTaskState("session-failed-turn", -1, "分析图片");
    assert.deepEqual(state.task, { turn: 1, sequence: 1, text: "", end: "aborted", endSequence: 2 });
  } finally { await f.close(); }
});

test("DSH 真机对象来源只匹配用户请求，不把运行上下文当作任务", async () => {
  const f = await fixture();
  try {
    await f.session("object-source", [
      event(0, "turn/start", { turn: 1 }),
      event(1, "user/message", { source: { kind: "user", rpcId: "request-one", clientTimeZone: "Asia/Shanghai" }, content: [{ type: "text", text: "原任务" }] }),
      event(2, "user/message", { source: { kind: "runtime-context", form: "snapshot" }, content: [{ type: "text", text: "原任务" }] }),
      event(3, "assistant/message", { turn: 1, message: { content: [{ type: "text", text: "原结果" }] } }),
      event(4, "turn/end", { turn: 1, reason: { kind: "completed" } }),
    ]);
    assert.deepEqual((await f.provider.readTaskState("session-object-source", -1, "原任务")).task, {
      turn: 1, sequence: 1, text: "原结果", end: "completed", endSequence: 4,
    });
  } finally { await f.close(); }
});

test("DSH 原生日志枚举全部持久会话并读取用户/助手正文与事件时间", async () => {
  const f = await fixture();
  try {
    await f.session("one", [
      event(0, "user/message", { content: [{ type: "text", text: "今天的问题" }] }),
      event(1, "assistant/message", { message: { content: [{ type: "reasoning", text: "思考不回传" }, { type: "text", text: "已经解决" }] } }, "2026-10-21T02:01:00.000Z"),
    ]);
    await f.session("two", [event(0, "user/message", { content: [{ type: "text", text: "另一会话" }] })], { compressed: false });
    const list = await f.provider.listSessions({ limit: 1 });
    assert.equal(list.supported, true);
    if (!list.supported) return;
    assert.equal(f.provider.mode, "all");
    assert.equal(list.complete, true);
    assert.ok(list.nextCursor);
    const page = await f.provider.listSessions({ limit: 10, cursor: list.nextCursor });
    assert.equal(page.supported && page.sessions.length, 1);
    const body = await f.provider.readSession({ sessionId: "session-one", limit: 10 });
    assert.equal(body.supported, true);
    if (!body.supported) return;
    assert.deepEqual(body.turns.map(turn => [turn.role, turn.text, turn.time]), [
      ["user", "今天的问题", "2026-10-21T02:00:00.000Z"],
      ["assistant", "已经解决", "2026-10-21T02:01:00.000Z"],
    ]);
    assert.equal(body.complete, true);
  } finally { await f.close(); }
});

test("DSH 日志返回工作目录、事件序号和本轮 present 文件", async () => {
  const f = await fixture();
  try {
    await f.session("delivery", [
      event(0, "user/message", { content: [{ type: "text", text: "旧请求" }] }),
      event(1, "deliverables/presented", { turn: 1, callId: "present-1", files: [{ path: "report.txt" }] }),
    ]);
    const state = await (f.provider as any).readDeliveryState("session-delivery");
    assert.deepEqual(state, { cwd: "C:\\project", sequence: 1, presented: [{ sequence: 1, cwd: "C:\\project", paths: ["report.txt"] }] });
  } finally { await f.close(); }
});

test("DSH 切换工作目录后保持同一会话，并按最后一次切换读取附件交付目录", async () => {
  const f = await fixture();
  try {
    const cwd = join(f.root, "新工作区");
    await f.session("workspace", [
      event(0, "user/message", { content: [{ type: "text", text: "切换工作区" }] }),
      event(1, "working-directory/change", { cwd: "C:\\DSH\\中间工作区" }),
      event(2, "working-directory/change", { cwd }),
      event(3, "assistant/message", { message: { content: [{ type: "text", text: "已切换" }] } }),
      event(4, "deliverables/presented", { files: [{ path: "新目录文件.txt" }] }),
    ]);
    assert.deepEqual(await f.provider.readDeliveryState("session-workspace"), {
      cwd, sequence: 4, presented: [{ sequence: 4, cwd, paths: ["新目录文件.txt"] }],
    });
    const body = await f.provider.readSession({ sessionId: "session-workspace", limit: 10 });
    assert.equal(body.supported && body.complete, true);
    assert.equal(body.supported && body.session.id, "session-workspace");
    assert.deepEqual(body.supported && body.turns.map(turn => turn.text), ["切换工作区", "已切换"]);
  } finally { await f.close(); }
});

test("DSH 工作目录切换记录无效时拒绝沿用旧目录交付文件", async () => {
  const f = await fixture();
  try {
    for (const cwd of [undefined, "", "relative/workspace"]) {
      await f.session("invalid-workspace", [event(0, "working-directory/change", { cwd })]);
      await assert.rejects(f.provider.readDeliveryState("session-invalid-workspace"), /工作目录切换记录无效/);
    }
  } finally { await f.close(); }
});

test("DSH 文件任务的作业生命周期事件不阻断附件与正文读取，未知事件仍拒绝交付", async () => {
  const f = await fixture();
  try {
    const job = { jobId: "pwsh-test", owner: "session-jobs", kind: "pwsh", label: "不应回传的命令", startedAt: 1792512000000 };
    const events = [
      event(0, "user/message", { content: [{ type: "text", text: "生成文件" }] }),
      event(1, "job/registered", job),
      event(2, "job/settled", { ...job, finishedAt: 1792512001000, status: "completed", cause: "producer", producerReported: true, detail: "exit code: 0" }),
      event(3, "deliverables/presented", { turn: 1, callId: "present-test", files: [{ path: "report.txt" }] }),
      event(4, "assistant/message", { message: { content: [{ type: "text", text: "文件已生成" }] } }),
    ];
    await f.session("jobs", events);
    assert.deepEqual(await f.provider.readDeliveryState("session-jobs"), { cwd: "C:\\project", sequence: 4, presented: [{ sequence: 3, cwd: "C:\\project", paths: ["report.txt"] }] });
    const body = await f.provider.readSession({ sessionId: "session-jobs", limit: 10 });
    assert.equal(body.supported && body.complete, true);
    assert.deepEqual(body.supported && body.turns.map(turn => turn.text), ["生成文件", "文件已生成"]);
    await f.session("jobs", [...events, event(5, "job/future-event", {})]);
    await assert.rejects(f.provider.readDeliveryState("session-jobs"), /未知且不可安全忽略.*job\/future-event/);
  } finally { await f.close(); }
});

test("DSH 遇到未知事件、未知代际或越界游标时显式报告不完整/拒绝", async () => {
  const f = await fixture();
  try {
    await f.session("known", [event(0, "user/message", { content: [{ type: "text", text: "保留正文" }] })]);
    await f.session("future", [event(0, "user/message", { content: [{ type: "text", text: "不读取" }] })], { generation: "5" });
    const list = await f.provider.listSessions({ limit: 10 });
    assert.equal(list.supported && list.complete, false);
    assert.equal(list.supported && list.missingReasons.some(reason => /代际/.test(reason)), true);
    const body = await f.provider.readSession({ sessionId: "session-known", limit: 10 });
    assert.equal(body.supported && body.complete, true);
    await assert.rejects(f.provider.listSessions({ limit: 1, cursor: "fake" }), /游标/);
  } finally { await f.close(); }
});

test("DSH 拒绝损坏/超大/角色不明的日志，不静默声称完整", async () => {
  const f = await fixture();
  try {
    await f.session("bad", [event(1, "user/message", { content: [{ type: "text", text: "错序" }] })]);
    const list = await f.provider.listSessions({ limit: 10 });
    assert.equal(list.supported && list.complete, true);
    const body = await f.provider.readSession({ sessionId: "session-bad", limit: 10 });
    assert.equal(body.supported, true);
    if (body.supported) { assert.equal(body.complete, false); assert.equal(body.turns.length, 0); }
  } finally { await f.close(); }
});

test("DSH 分页游标绑定日志快照，目录中的符号链接不会被读取", async () => {
  const f = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "dsh-history-outside-"));
  try {
    await f.session("one", [event(0, "user/message", { content: [{ type: "text", text: "第一条" }] }), event(1, "assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "第二条" }] } })]);
    const first = await f.provider.readSession({ sessionId: "session-one", limit: 1 });
    assert.ok(first.supported && first.nextCursor);
    if (!first.supported) return;
    await f.session("one", [event(0, "user/message", { content: [{ type: "text", text: "内容变化" }] })]);
    await assert.rejects(f.provider.readSession({ sessionId: "session-one", limit: 1, cursor: first.nextCursor }), /游标/);
    await symlink(outside, join(f.root, "sessions", "外部目录"), process.platform === "win32" ? "junction" : "dir");
    const listed = await f.provider.listSessions({ limit: 100 });
    assert.equal(listed.supported && listed.complete, false);
    assert.ok(listed.supported && listed.missingReasons.some(reason => /符号链接/.test(reason)));
    assert.equal((await f.provider.readSession({ sessionId: "../../外部目录", limit: 10 })).supported, false);
  } finally { await f.close(); await rm(outside, { recursive: true, force: true }); }
});

test("DSH 多帧解压拒绝截断帧和非 zstd 尾部，避免只读首帧后声称完整", () => {
  const first = zstdCompressSync(Buffer.from("第一帧\n")), second = zstdCompressSync(Buffer.from("第二帧\n"));
  assert.equal(decodeDshZstdFrames(Buffer.concat([first, second])).toString(), "第一帧\n第二帧\n");
  assert.throws(() => decodeDshZstdFrames(Buffer.concat([first, second.subarray(0, -1)])), /截断/);
  assert.throws(() => decodeDshZstdFrames(Buffer.concat([first, Buffer.from("invalid")])), /魔数/);
});

test("DSH since 在完整解析后筛选正文，且游标绑定时间范围和读取类型", async () => {
  const f = await fixture();
  try {
    await f.session("since", [
      event(0, "user/message", { content: [{ type: "text", text: "较早消息" }] }, "2026-10-20T23:59:59.000Z"),
      event(1, "assistant/message", { message: { content: [{ type: "text", text: "今天回复" }] } }, "2026-10-21T00:00:00.000Z"),
      event(2, "user/message", { content: [{ type: "text", text: "今天问题" }] }, "2026-10-21T01:00:00.000Z"),
    ]);
    const page = await f.provider.readSession({ sessionId: "session-since", limit: 1, since: "2026-10-21T00:00:00+00:00" } as never);
    assert.equal(page.supported, true);
    if (!page.supported) return;
    assert.deepEqual(page.turns.map(turn => turn.text), ["今天回复"]);
    assert.ok(page.nextCursor);
    await assert.rejects(f.provider.readSession({ sessionId: "session-since", limit: 1, since: "2026-10-21T00:00:01Z", cursor: page.nextCursor } as never), /游标/);
    await assert.rejects(f.provider.listSessions({ limit: 1, cursor: page.nextCursor }), /游标/);
    const all = await f.provider.readSession({ sessionId: "session-since", limit: 10 } as never);
    assert.equal(all.supported && all.turns.length, 3);
    const invalid = await f.provider.readSession({ sessionId: "session-since", limit: 10, since: "今天" } as never);
    assert.equal(invalid.supported, false);
    if (!invalid.supported) assert.match(invalid.reason, /ISO/);
  } finally { await f.close(); }
});

test("DSH since 过滤旧消息后不足一页的末页不生成尾游标", async () => {
  const f = await fixture();
  try {
    await f.session("since-last", [
      event(0, "user/message", { content: [{ type: "text", text: "昨天的问题" }] }, "2026-10-20T23:59:59.000Z"),
      event(1, "user/message", { content: [{ type: "text", text: "今天的问题" }] }, "2026-10-21T00:00:00.000Z"),
    ]);
    const page = await f.provider.readSession({ sessionId: "session-since-last", limit: 10, since: "2026-10-21T00:00:00Z" });
    assert.equal(page.supported, true);
    if (!page.supported) return;
    assert.deepEqual(page.turns.map(turn => turn.text), ["今天的问题"]);
    assert.equal(page.nextCursor, undefined);
    assert.equal(page.complete, true);
  } finally { await f.close(); }
});
