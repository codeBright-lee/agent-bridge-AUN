import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { executeMessageCommand, parseMessageCommand } from "../src-ts/plugins/aun/message-cli";
import { AunPeerMessagingStore, type AunPeerMessageRecord, type AunPeerMessageRequest, type AunPeerMessagingPort } from "../src-ts/plugins/aun/peer-messaging";

const selfAid = "self.agentid.cn", peerAid = "bridge246.agentid.cn", threadId = "thread-1795065289347-0038-559d";
const sendArgs = ["send", "--self", selfAid, "--to", peerAid, "--thread", threadId, "--text", "读取桌面状态"];
const queryArgs = ["query", "task-one", "--self", selfAid, "--to", peerAid];

test("普通消息显式携带发起 WorkBuddy 原生会话，来源不混入远端正文", async () => {
  const f = fixture();
  const command = parseMessageCommand([...sendArgs, "--origin-session", "native-original"]);
  assert.equal((command as any).originSessionId, "native-original");
  await executeMessageCommand(command, f.port);
  assert.equal((f.sends[0] as any).originSessionId, "native-original");
  assert.equal(f.sends[0].payload.originSessionId, undefined);
  assert.throws(() => parseMessageCommand([...sendArgs, "--origin-session", ""]));
});

test("AUN 请求与回包按请求 ID 记录各阶段，但不记录消息正文", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-message-stages-"));
  const stages: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
  try {
    const store = await AunPeerMessagingStore.open(join(root, "peer.json"), {
      onStage: (level, message, fields) => stages.push({ level, message, fields }),
    });
    const requestId = "trace-request-1";
    const record = await store.send({ selfAid, peerAid, requestId,
      payload: { type: "text", text: "不得进入日志的请求正文", request_id: requestId, thread_id: threadId }, waitMs: 1 },
    async () => ({ status: "accepted", message_id: "wire-request-1" }));
    assert.equal(record.status, "pending");
    assert.equal(await store.accept(selfAid, { encrypted: true, from: peerAid, to: selfAid, message_id: "wire-wrong-thread",
      payload: { type: "text", role: "reply", request_id: requestId, thread_id: "other-thread", reply_state: "completed", text: "不得进入日志的错误话题正文" } }), false);
    assert.equal(await store.accept(selfAid, { encrypted: true, from: peerAid, to: selfAid, message_id: "wire-reply-1",
      payload: { type: "text", role: "reply", request_id: requestId, thread_id: threadId, reply_state: "completed", text: "不得进入日志的回复正文" } }), true);
    assert.deepEqual(stages.map(event => event.fields.stage), [
      "请求已写入本机账本", "调用 AUN message.send", "AUN message.send 已返回", "等待对端回包开始", "等待对端回包超时", "回包未匹配本机请求", "认证回包已匹配",
    ]);
    assert.ok(stages.every(event => event.fields.requestId === requestId));
    assert.match(JSON.stringify(stages), /wire-request-1/);
    assert.match(JSON.stringify(stages), /wire-reply-1/);
    assert.match(JSON.stringify(stages), /话题或请求类型不匹配/);
    assert.doesNotMatch(JSON.stringify(stages), /不得进入日志的/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function fixture(status: AunPeerMessageRecord["status"] = "pending") {
  const sends: AunPeerMessageRequest[] = [];
  const queries: Array<{ selfAid: string; peerAid: string; requestId: string; attachmentOutput?: boolean }> = [];
  const record: AunPeerMessageRecord = { selfAid, peerAid, requestId: "task-one", payload: { type: "text", text: "读取桌面状态", thread_id: threadId }, status, createdAt: 1000, expiresAt: 6000 };
  const port: AunPeerMessagingPort = {
    async send(input) { sends.push(input); return structuredClone(record); },
    async query(input) { queries.push(input); return structuredClone(record); },
  };
  return { sends, queries, record, port };
}

test("消息 send 严格解析身份、话题、正文、加密和末尾 JSON 格式", () => {
  const base = { action: "send", selfAid, peerAid, threadId, text: "读取桌面状态", encrypt: "yes" };
  assert.deepEqual(parseMessageCommand(sendArgs), base);
  assert.deepEqual(parseMessageCommand(["message", ...sendArgs, "--encrypt", "auto", "--wait", "5s", "--ttl", "60", "--format", "json"]), { ...base, encrypt: "auto", waitMs: 5000, ttlSeconds: 60 });
  assert.deepEqual(parseMessageCommand([...sendArgs, "--wait-ms", "0", "--ttl-seconds", "1", "--json"]), { ...base, waitMs: 0, ttlSeconds: 1 });
  assert.deepEqual(parseMessageCommand([...sendArgs.slice(0, -1), "--format json 是正文"]), { ...base, text: "--format json 是正文" });
  for (const option of ["--self", "--to", "--thread", "--text"]) {
    const index = sendArgs.indexOf(option);
    assert.throws(() => parseMessageCommand(sendArgs.filter((_, position) => position !== index && position !== index + 1)), /需要/);
  }
  for (const suffix of [
    ["--self", selfAid], ["--unknown", "x"], ["--attachment-output"], ["--encrypt", "no"], ["--encrypt", "maybe"],
    ["--wait", "31s"], ["--wait", "-1"], ["--wait", "1.5s"], ["--wait", "1s", "--wait-ms", "1000"],
    ["--ttl", "0"], ["--ttl", "1ms"], ["--ttl", "86401"], ["--ttl", "1s", "--ttl-seconds", "1"],
    ["--format", "text"], ["--format", "json", "--format", "json"], ["--json", "--format", "json"],
  ]) assert.throws(() => parseMessageCommand([...sendArgs, ...suffix]));
  assert.throws(() => parseMessageCommand(["send", "--self", "invalid", "--to", peerAid, "--thread", threadId, "--text", "正文"]), /AID/);
  assert.throws(() => parseMessageCommand([...sendArgs.slice(0, -1), "  \n"]), /非空/);
  assert.throws(() => parseMessageCommand([...sendArgs, "多余参数"]), /位置参数/);
  assert.throws(() => parseMessageCommand(["send", "--format", "json", ...sendArgs.slice(1)]), /末尾/);
});

test("消息 query 必须指定原请求、本端和对端，附件选项不接受值", () => {
  const base = { action: "query", selfAid, peerAid, requestId: "task-one" };
  assert.deepEqual(parseMessageCommand(queryArgs), base);
  assert.deepEqual(parseMessageCommand([...queryArgs, "--attachment-output", "--format", "json"]), { ...base, attachmentOutput: true });
  for (const argv of [
    ["query", "--self", selfAid, "--to", peerAid],
    ["query", "task-one", "--self", selfAid],
    ["query", "task-one", "task-two", "--self", selfAid, "--to", peerAid],
    [...queryArgs, "--attachment-output", "true"], [...queryArgs, "--text", "正文"],
    [...queryArgs, "--attachment-output", "--attachment-output"],
  ]) assert.throws(() => parseMessageCommand(argv));
});

test("消息执行只调用既有端口一次，不把投递当完成，也不覆写原请求 ID", async () => {
  const f = fixture();
  const result = await executeMessageCommand(parseMessageCommand([...sendArgs, "--wait", "5s", "--ttl", "60"]), f.port);
  assert.deepEqual(f.sends, [{ selfAid, peerAid, payload: { type: "text", text: "读取桌面状态", thread_id: threadId }, waitMs: 5000, ttlSeconds: 60 }]);
  assert.equal(result.action, "send");
  assert.equal(result.record.requestId, "task-one");
  assert.equal(result.record.status, "pending");
  assert.equal(f.queries.length, 0);
});

test("消息 query 保留 unknown，并按原身份和对端查询，附件交由认证端口校验", async () => {
  const f = fixture("unknown");
  const result = await executeMessageCommand(parseMessageCommand([...queryArgs, "--attachment-output"]), f.port);
  assert.deepEqual(f.queries, [{ selfAid, peerAid, requestId: "task-one", attachmentOutput: true }]);
  assert.equal(result.action, "query");
  assert.equal(result.record.status, "unknown");
  assert.equal(f.sends.length, 0);
  const denied: AunPeerMessagingPort = { ...f.port, async query() { throw new Error("原 Ability 请求尚未成功完成，不能读取附件"); } };
  await assert.rejects(executeMessageCommand(parseMessageCommand([...queryArgs, "--attachment-output"]), denied), /不能读取附件/);
  assert.equal(f.sends.length, 0);
});

test("同话题重复发送生成独立请求，认证文本只精确关联原 request_id", async () => {
  assert.ok(process.env.TMPDIR, "专项测试须设置当前会话 TMPDIR");
  const directory = await mkdtemp(join(process.env.TMPDIR, "aun-message-cli-"));
  try {
    const store = await AunPeerMessagingStore.open(join(directory, "peer-requests.json"));
    const wire: Record<string, unknown>[] = [];
    const port: AunPeerMessagingPort = {
      send: input => store.send(input, async params => { wire.push(params); return { status: "sent" }; }),
      query: input => store.query(input),
    };
    const first = await executeMessageCommand(parseMessageCommand(sendArgs), port);
    const second = await executeMessageCommand(parseMessageCommand(sendArgs), port);
    assert.notEqual(first.record.requestId, second.record.requestId);
    assert.equal(wire.length, 2);
    assert.equal(first.record.payload.request_id, first.record.requestId);
    assert.equal(second.record.payload.request_id, second.record.requestId);
    assert.ok(wire.every(value => value.encrypt === true));
    const reply = { type: "text", text: "已完成读取", thread_id: threadId, request_id: first.record.requestId };
    assert.equal(await store.accept(selfAid, { from: peerAid, to: selfAid, encrypted: true, payload: reply }), true);
    assert.equal(await store.accept(selfAid, { from: peerAid, to: selfAid, encrypted: true, payload: { ...reply, request_id: undefined } }), false);
    assert.equal(await store.accept(selfAid, { from: peerAid, to: selfAid, encrypted: true, payload: { ...reply, thread_id: "thread-other" } }), false);
    assert.equal((await store.query({ selfAid, peerAid, requestId: first.record.requestId })).replies?.length, 1);
    assert.equal((await store.query({ selfAid, peerAid, requestId: second.record.requestId })).replies, undefined);
    assert.equal((await store.query({ selfAid, peerAid, requestId: first.record.requestId })).status, "pending");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("消息确认命令只发送显式结构化响应，不发送普通任务正文", async () => {
  const response = { requestId: "original-task", interactionId: "interaction-one", revision: "revision-one", sessionId: "native-one", optionId: "native-option", responseId: "response-one" };
  const f = fixture();
  await executeMessageCommand(parseMessageCommand(["interaction-respond", "--self", selfAid, "--to", peerAid, "--thread", threadId, "--response", JSON.stringify(response)]), f.port);
  assert.deepEqual(f.sends, [{ selfAid, peerAid, requestId: "response-one", payload: { type: "text", text: "", thread_id: threadId, request_id: "response-one", interaction_response: response }, ttlSeconds: 3600 }]);
  assert.throws(() => parseMessageCommand(["interaction-respond", "--self", selfAid, "--to", peerAid, "--thread", threadId, "--response", JSON.stringify({ ...response, text: "确认" })]), /无效/);
  assert.equal((parseMessageCommand([...sendArgs, "--interaction-mode", "task-bound"]) as any).interactionMode, "task-bound");
});


test("消息中断仅引用原请求，不能混入正文或修改目标", async () => {
  const f = fixture();
  const args = ["interrupt", "original-task", "--self", selfAid, "--to", peerAid, "--thread", threadId];
  await executeMessageCommand(parseMessageCommand(args), f.port);
  assert.deepEqual(f.sends, [{ selfAid, peerAid, payload: { type: "text", text: "", thread_id: threadId, task_interrupt: { requestId: "original-task" } }, waitMs: 15_000, ttlSeconds: 30 }]);
  for (const changed of [[...args, "--text", "补充"], [...args, "extra"], args.filter(value => value !== "original-task"), [...args, "--thread", "other"]]) assert.throws(() => parseMessageCommand(changed));
});
