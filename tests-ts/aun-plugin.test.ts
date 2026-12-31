import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { access, mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { AunPlugin, type AunSdk } from "../src-ts/plugins/aun";
import { isStartupContactQuery, mockAunOwnership, receiveAunMessage } from "./aun-test-helpers";
import { addOwnerContact, OWNER_CONTACTS_PATH } from "../src-ts/plugins/aun/owner-directory";
import type { ChannelMessage } from "../src-ts/channel";
import { ControlServer } from "../src-ts/control-server";

import { ZcodePlugin } from "../src-ts/plugins/zcode";
import { managerHelp } from "../src-ts/plugins/manager/commands";

const commandPath = "/api/plugins/aun/commands";

test("AUN Bridge 默认帮助与错误使用短说明，完整 JSON 必须显式请求", async () => {
  const full = JSON.stringify({ ...managerHelp(), bridgeAid: "local.agentid.cn", agents: [{ id: "doubao", description: "桌面能力说明".repeat(2000) }] });
  const received: string[] = [];
  await withAunAttachmentPlugin(async (receive, sent) => {
    for (const [index, text] of ["C:/Program Files/Git/abhelp", "/abhelp", "/abhelp --json", "/ablist --json", "/abcall doubao 生成完整正文"].entries()) {
      await receive({ from: "peer.agentid.cn", to: "local.agentid.cn", encrypted: true, message_id: `short-help-${index}`, payload: { text, thread_id: "main-topic" } });
    }
    const replies = sent.filter(item => item.payload.text);
    assert.equal(replies.length, 5);
    for (const reply of replies.slice(0, 2)) {
      assert.ok(reply.payload.text.length <= 240, `默认帮助过长：${reply.payload.text.length}`);
      assert.match(reply.payload.text, /桌面桥接/);
      assert.match(reply.payload.text, /\/abhelp --json/);
      assert.match(reply.payload.text, /\/abcall/);
      assert.equal(reply.payload.thread_id, "main-topic");
    }
    assert.equal(received[2], "/abhelp", "完整帮助选项由 AUN 适配，不要求更新 manager 插件");
    const expanded = JSON.parse(replies[2].payload.text);
    assert.equal(expanded.aunFriends.discovery, "aba aun help friends");
    delete expanded.aunFriends; assert.deepEqual(expanded, JSON.parse(full));
    assert.equal(replies[3].payload.text, full, "显式目录查询保留完整结构");
    assert.equal(replies[4].payload.text, full, "桌面执行正文不得被缩写");
  }, async message => {
    received.push(message.text);
    await message.reply(message.text.includes("C:/") ? JSON.stringify({ ...JSON.parse(full), error: "不支持该命令或参数。" }) : full);
  }, { allow_from: "peer.agentid.cn", bindings: { "local.agentid.cn": "manager" } });
});

test("AUN 回传 Markdown 正文声明 markdown 格式", async () => {
  const table = "| 项目 | 说明 |\n| --- | --- |\n| 位置 | 左侧边栏 |";
  await withAunAttachmentPlugin(async (receive, sent) => {
    await receive({ from: "peer.agentid.cn", message_id: "markdown-1", payload: { text: "请整理成表格" } });
    assert.deepEqual(sent[0].payload, { type: "text", role: "reply", text: table, format: "markdown" });
  }, async message => { await message.reply!(table); });
});

test("AUN 目标端将入站、Agent 执行和 SDK 回包状态串在原请求 ID 下", async () => {
  const requestId = "trace-desktop-request", privateInput = "不应写入日志的请求正文", privateOutput = "不应写入日志的执行结果";
  await withAunAttachmentPlugin(async (receive, sent, storage, logs) => {
    storage.sendResult = { status: "accepted", message_id: "sdk-desktop-reply" };
    await receive({ from: "peer.agentid.cn", to: "local.agentid.cn", encrypted: true, message_id: "sdk-desktop-request",
      payload: { type: "text", request_id: requestId, text: privateInput } });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.request_id, requestId);
    const events = logs.map(line => JSON.parse(line)).filter(([, fields]) => fields?.requestId === requestId);
    const stages = events.map(([name]) => name);
    assert.ok(stages.indexOf("AUN 入站回调") >= 0 && stages.indexOf("AUN 入站回调") < stages.indexOf("AUN 开始调用 Agent"));
    assert.ok(stages.indexOf("AUN 目标 Agent 调用返回") > stages.indexOf("AUN 开始调用 Agent")
      && stages.indexOf("AUN 目标 Agent 调用返回") < stages.indexOf("AUN message.send 已返回 SDK 状态"));
    const receipt = events.find(([name]) => name === "AUN message.send 已返回 SDK 状态")?.[1];
    assert.equal(receipt?.sdkStatus, "accepted");
    assert.equal(receipt?.sdkMessageId, "sdk-desktop-reply");
    assert.ok(!logs.join("\n").includes(privateInput) && !logs.join("\n").includes(privateOutput));
  }, async message => { assert.equal(message.traceId, requestId); await message.reply(privateOutput); });
});

test("AUN 图片与说明分开发送，避免网页因普通正文隐藏图片卡片", async () => {
  const image = { kind: "image" as const, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "生成图.png", contentType: "image/png" };
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    storage.sendResult = { status: "delivered" };
    await receive({ from: "peer.agentid.cn", message_id: "pic-1", payload: { text: "画猫", thread_id: "topic-1" } });
    assert.equal(storage.writes.length, 1);
    assert.deepEqual(storage.writes[0].data, image.data);
    assert.equal(storage.writes[0].options.public, true);
    assert.equal(storage.writes[0].options.overwrite, true);
    assert.equal(storage.shares.length, 0);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].to, "peer.agentid.cn");
    assert.equal(sent[0].encrypt, true);
    assert.deepEqual(sent[0].payload, {
      type: "image", role: "reply", thread_id: "topic-1", ref_message_id: "pic-1",
      attachments: [{
        owner_aid: "local.agentid.cn", object_key: storage.writes[0].path.slice(1), filename: "生成图.png", content_type: "image/png",
        size_bytes: image.data.length, sha256: createHash("sha256").update(image.data).digest("hex"),
      }],
    });
    assert.deepEqual(sent[1], {
      to: "peer.agentid.cn", encrypt: true,
      payload: { type: "text", role: "reply", text: `生成完成\n附件下载链接：\n<https://local.agentid.cn/${storage.writes[0].path.slice(1)}>`, thread_id: "topic-1", ref_message_id: "pic-1", format: "markdown" },
    });
  }, async (message) => { await message.replyAttachments?.([image], "生成完成"); });
});

test("AUN 在桌面 Agent 执行期间通知运行状态并在完成后结束", async () => {
  await withAunAttachmentPlugin(async (receive, _sent, _storage, _logs, _plugin, notified) => {
    await receive({ from: "peer.agentid.cn", message_id: "task-status-1", payload: { text: "生成图片", thread_id: "topic-status" } });
    assert.deepEqual(notified.map(item => item.params.status), ["started", "completed"]);
    assert.deepEqual(notified[0], {
      method: "event/app.task.status",
      params: { type: "task.status", status: "started", task_id: "task-status-1", session_id: "task-status-1", severity: "info", thread_id: "topic-status", initiator: "peer.agentid.cn", ref_message_id: "task-status-1" },
      options: { to: "peer.agentid.cn", ttlMs: 60_000 },
    });
  }, async message => { await message.reply("图片生成中"); });
});

test("AUN Agent 执行失败时发送 error 状态，状态通知失败不影响错误回传", async () => {
  await withAunAttachmentPlugin(async (receive, sent, _storage, _logs, _plugin, notified) => {
    await receive({ from: "peer.agentid.cn", message_id: "task-status-error", payload: { text: "生成图片" } });
    assert.deepEqual(notified.map(item => item.params.status), ["started", "error"]);
    assert.match(sent.at(-1).payload.text, /桌面任务失败/);
    assert.equal(notified.at(-1).params.text, sent.at(-1).payload.text);
  }, async () => { throw new Error("桌面任务失败"); }, { allow_from: "peer.agentid.cn", bindings: { "local.agentid.cn": "qwenwork" }, notifyFailure: true } as any);
});

test("AUN 新建会话的错误状态携带具体原因及原话题", async () => {
  await withAunAttachmentPlugin(async (receive, sent, _storage, _logs, _plugin, notified) => {
    await receive({ from: "peer.agentid.cn", message_id: "new-status-error", payload: { text: "/new", thread_id: "new-topic" } });
    const failure = notified.at(-1).params;
    assert.equal(failure.status, "error");
    assert.equal(failure.text, "新建会话失败（阶段：执行 Agent 任务，错误码：AUN_TASK_FAILED）：DSH 正在生成回复，不能新建会话");
    assert.equal(failure.error_code, "AUN_TASK_FAILED");
    assert.equal(failure.text, sent.at(-1).payload.text);
    assert.equal(failure.thread_id, "new-topic");
    assert.equal(failure.ref_message_id, "new-status-error");
  }, async () => { throw new Error("DSH 正在生成回复，不能新建会话"); });
});

test("AUN 思考和图片回传期间持续通知进度，结束后清理定时器", async t => {
  await withAunAttachmentPlugin(async (receive, _sent, storage, _logs, _plugin, notified) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    await receive({ from: "peer.agentid.cn", message_id: "task-long", payload: { text: "思考后生成图片" } });
    assert.deepEqual(notified.map(item => item.params.status), ["started", "progress", "progress", "completed"]);
    t.mock.timers.tick(60_000);
    assert.equal(notified.length, 4);
  }, async _message => {
    t.mock.timers.tick(15_000);
    t.mock.timers.tick(15_000);
  });
});

for (const kind of ["image", "file", "video"] as const) test(`AUN ${kind}已送达但正文发送失败时明确阶段，不重发附件或降级明文`, async () => {
  const attachment = { kind: kind === "image" ? "image" as const : "file" as const, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "产物", contentType: kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "application/octet-stream" };
  await withAunAttachmentPlugin(async (receive, sent, storage, logs) => {
    storage.sendFailure = (params: any) => params.payload.type === "text" && !params.payload.text.startsWith("附件回传失败");
    await receive({ from: "peer.agentid.cn", message_id: "caption-1", payload: { text: "画图" } });
    assert.equal(sent.filter(item => item.payload.type === kind).length, 1);
    assert.equal(storage.writes.length, 1);
    assert.ok(sent.every(item => item.encrypt === true));
    const failure = sent.find(item => item.payload.text?.startsWith("附件回传失败"));
    assert.match(failure?.payload.text, /AUN_ATTACHMENT_CAPTION_SEND_FAILED.*附件已发送.*正文/);
    assert.match(failure?.payload.text, /https:\/\/local\.agentid\.cn\/shared\//);
    assert.doesNotMatch(JSON.stringify(logs), /private-token/);
  }, async message => { await message.replyAttachments!([attachment], "生成完成"); });
});

for (const contentType of ["text/html", "video/mp4"]) test(`AUN ${contentType}附件的完整分析正文单独回传，避免只显示文件卡片`, async () => {
  const analysis = "会议讨论了文档接入、模型选择与后续安排。\n".repeat(80) + "最终结论：继续验证。";
  const file = { kind: "file" as const, data: new Uint8Array([1, 2, 3]), filename: "原文档", contentType };
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    await receive({ from: "peer.agentid.cn", message_id: "analysis-1", payload: { text: "分析附件", thread_id: "analysis-topic" } });
    assert.deepEqual(sent.map(item => item.payload.type), [contentType.startsWith("video/") ? "video" : "file", "text"]);
    assert.equal(sent[0].payload.text, undefined);
    assert.equal(sent[0].payload.attachments[0].filename, file.filename);
    assert.ok(sent[1].payload.text.startsWith(analysis + "\n"));
    assert.match(sent[1].payload.text, /https:\/\/local\.agentid\.cn\/shared\//);
    assert.equal(sent[1].payload.attachments, undefined);
    assert.equal(sent[1].payload.format, "markdown");
    assert.ok(sent.every(item => item.encrypt === true && item.payload.thread_id === "analysis-topic" && item.payload.ref_message_id === "analysis-1"));
    assert.equal(storage.writes.length, 1);
  }, async message => { await message.replyAttachments!([file], analysis); });
});

test("AUN 图片发送失败时向原 Peer 回传可直接读取的下载链接", async () => {
  const image = { kind: "image" as const, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "生成图.png", contentType: "image/png" };
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    storage.sendResult = { status: "failed" };
    await receive({ from: "peer.agentid.cn", message_id: "pic-failed-1", payload: { text: "画猫", thread_id: "topic-1" } });
    const fallback = sent.find((item) => item.payload.type === "text");
    assert.ok(fallback);
    assert.match(fallback.payload.text, /附件下载链接/);
    assert.match(fallback.payload.text, /https:\/\/local\.agentid\.cn\/shared\//);
    assert.doesNotMatch(fallback.payload.text, /\?t=/);
    assert.equal(fallback.payload.thread_id, "topic-1");
    assert.match(fallback.payload.text, /failed/);
  }, async (message) => { await message.replyAttachments!([image]); });
});

test("AUN 未返回附件发送状态时报告未确认并附下载链接", async () => {
  const image = { kind: "image" as const, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "生成图.png", contentType: "image/png" };
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    storage.sendResult = undefined;
    await receive({ from: "peer.agentid.cn", message_id: "pic-unknown-1", payload: { text: "画猫" } });
    const fallback = sent.find((item) => item.payload.type === "text");
    assert.ok(fallback);
    assert.match(fallback.payload.text, /未返回状态/);
    assert.match(fallback.payload.text, /附件下载链接/);
    assert.doesNotMatch(fallback.payload.text, /\?t=/);
  }, async (message) => { await message.replyAttachments!([image]); });
});

test("AUN 含下载链接的失败回信加密失败时不降级明文", async () => {
  const image = { kind: "image" as const, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "生成图.png", contentType: "image/png" };
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    storage.sendFailure = () => true;
    await receive({ from: "peer.agentid.cn", message_id: "pic-e2ee-1", payload: { text: "画猫", thread_id: "topic-1" } });
    assert.equal(sent.length, 2);
    assert.ok(sent.every((item) => item.encrypt === true));
    assert.match(sent[1].payload.text, /附件下载链接/);
  }, async (message) => { await message.replyAttachments!([image]); });
});

test("AUN 普通文件发送失败时也提供原文件下载链接", async () => {
  const file = { kind: "file" as const, data: new Uint8Array([1, 2, 3]), filename: "结果.txt", contentType: "text/plain" };
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    storage.sendResult = { status: "failed" };
    await receive({ from: "peer.agentid.cn", message_id: "file-failed-1", payload: { text: "生成文件", thread_id: "topic-1" } });
    const fallback = sent.find((item) => item.payload.type === "text");
    assert.ok(fallback);
    assert.match(fallback.payload.text, /https:\/\/local\.agentid\.cn\/shared\//);
    assert.doesNotMatch(fallback.payload.text, /\?t=/);
    assert.equal(fallback.encrypt, true);
    assert.equal(fallback.payload.thread_id, "topic-1");
  }, async (message) => { await message.replyAttachments!([file]); });
});

test("AUN 普通文件成功回传时提供下载链接和标准文件附件", async () => {
  const file = { kind: "file" as const, data: new Uint8Array([1, 2, 3]), filename: "结果.txt", contentType: "text/plain" };
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    await receive({ from: "peer.agentid.cn", message_id: "file-link-1", payload: { text: "生成文件", thread_id: "topic-file" } });
    const url = `https://local.agentid.cn/${storage.writes[0].path.slice(1)}`;
    assert.equal(sent.length, 2);
    assert.equal(sent[0].payload.type, "file");
    assert.equal(sent[0].payload.text, undefined);
    assert.equal(sent[1].payload.type, "text");
    assert.equal(sent[1].payload.text, `文件已生成。\n文件下载链接：\n<${url}>`);
    assert.equal(sent[0].payload.thread_id, "topic-file");
    assert.equal(sent[0].payload.ref_message_id, "file-link-1");
    assert.equal(sent[0].payload.attachments[0].filename, file.filename);
    assert.equal(storage.writes[0].options.public, true);
    assert.equal(storage.shares.length, 0);
  }, async (message) => { await message.replyAttachments!([file]); });
});
const commandRequest = (body: unknown) => (async function* () { yield Buffer.from(JSON.stringify(body)); })();
const rawCommandRequest = (body: string) => (async function* () { yield Buffer.from(body); })();
const commandResponse = () => ({ statusCode: 0, body: undefined as any, setHeader() {}, end(body: string) { this.body = JSON.parse(body); } });
async function runAunCommand(routes: Map<string, any>, response: ReturnType<typeof commandResponse>, argv: string[]) {
  await routes.get(`POST ${commandPath}`)(commandRequest({ protocolVersion: 1, argv }), response);
  return response as ReturnType<typeof commandResponse> & { body: any };
}

test("AUN 新建会话失败向原对端和话题回信", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-session-error-"));
  let receive!: (payload: unknown) => void | Promise<void>;
  const sent: Array<Record<string, unknown>> = [];
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; }
      load(aid: string) { return aid === "owner.agentid.cn" ? { ok: false, error: { message: "本地身份不存在" } } : { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      on(_event: string, handler: typeof receive) { receive = payload => receiveAunMessage(plugin, handler, payload); return { unsubscribe() {} }; }
      async connect() {}
      async close() {}
      async call(_method: string, params: Record<string, unknown>) { sent.push(params); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => { throw new Error("桌面任务忙"); } } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["local.agentid.cn"], allow_from: "peer.agentid.cn", bindings: { "local.agentid.cn": "qwenwork" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    await receive({ from: "peer.agentid.cn", message_id: "new-1", payload: { text: "/new", thread_id: "topic-1" } });
    assert.deepEqual(sent, [{ to: "peer.agentid.cn", payload: { type: "text", role: "reply", text: "新建会话失败（阶段：执行 Agent 任务，错误码：AUN_TASK_FAILED）：桌面任务忙", thread_id: "topic-1", format: "markdown" }, encrypt: true }]);
    await receive({ from: "peer.agentid.cn", message_id: "new-3", payload: { text: "/new \n正文" } });
    assert.equal(sent.length, 2);
    assert.equal((sent[1].payload as any).text, "消息处理失败（阶段：执行 Agent 任务，错误码：AUN_TASK_FAILED）：桌面任务忙");
    await receive({ from: "other.agentid.cn", message_id: "new-2", payload: { text: "/new" } });
    assert.equal(sent.length, 2);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 回传遇到传输断开时重连并重试一次", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-reply-retry-"));
  let receive!: (payload: unknown) => void | Promise<void>;
  let connects = 0;
  let sends = 0;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      on(_event: string, handler: typeof receive) { receive = payload => receiveAunMessage(plugin, handler, payload); return { unsubscribe() {} }; }
      async connect() { connects++; }
      async close() {}
      async call(_method: string, _params: Record<string, unknown>) {
        sends++;
        if (sends === 1) throw Object.assign(new Error("client is not connected"), { name: "ConnectionError" });
        return { status: "sent" };
      }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async (message) => { await message.reply("恢复后的回复"); } } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["local.agentid.cn"], bindings: { "local.agentid.cn": "qwenwork" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    await receive({ from: "peer.agentid.cn", message_id: "retry-1", payload: { text: "请回复" } });
    assert.equal(connects, 2);
    assert.equal(sends, 2);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 平台错误不触发连接重试", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-no-retry-business-error-"));
  let connects = 0;
  let sends = 0;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      on() { return { unsubscribe() {} }; }
      async connect() { connects++; }
      async close() {}
      async call() { sends++; throw Object.assign(new Error("Gateway HTTP 404: not found"), { name: "NotFoundError" }); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["local.agentid.cn"], bindings: { "local.agentid.cn": "qwenwork" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    await assert.rejects((plugin as any).callAunWithRecovery("local.agentid.cn", { to: "peer.agentid.cn", payload: { type: "text", text: "回复" } }), /404/);
    assert.equal(connects, 1);
    assert.equal(sends, 1);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 绑定目标未就绪时不调用插件且不改动其它 AID", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-unready-binding-"));
  let receive!: (payload: unknown) => void | Promise<void>;
  const sent: Array<Record<string, unknown>> = [];
  let published = false;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: "selected.agentid.cn" }, { aid: "other.agentid.cn" }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      async connect() {}
      async close() {}
      constructor(private aid: string) {}
      on(_event: string, handler: typeof receive) { if (this.aid === "selected.agentid.cn") receive = payload => receiveAunMessage(plugin, handler, payload); return { unsubscribe() {} }; }
      async call(_method: string, params: Record<string, unknown>) { sent.push(params); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => { published = true; } } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["selected.agentid.cn", "other.agentid.cn"], bindings: { "selected.agentid.cn": "qwenwork", "other.agentid.cn": "workbuddy" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "discovered", http: { register() {}, unregister() {} } });
    await receive({ from: "peer.agentid.cn", message_id: "unready-1", payload: { text: "不要转发" } });
    assert.equal(published, false);
    assert.deepEqual(sent, [{ to: "peer.agentid.cn", payload: { type: "text", role: "reply", text: "绑定的 Agent 插件 qwenwork 尚未就绪，消息未转发；AID 关联保持不变。" }, encrypt: true }]);
    assert.deepEqual((await plugin.health()).details?.bindings, { "selected.agentid.cn": "qwenwork", "other.agentid.cn": "workbuddy" });
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

async function withAunAttachmentPlugin(run: (receive: (payload: unknown) => Promise<void>, sent: any[], storage: any, logs: string[], plugin: AunPlugin, notified: any[]) => Promise<void>, publish: (message: ChannelMessage) => Promise<void>, config: Record<string, unknown> = { allow_from: "peer.agentid.cn", bindings: { "local.agentid.cn": "qwenwork" } }) {
  const root = await mkdtemp(join(tmpdir(), "aun-attachments-plugin-"));
  let handler!: (payload: unknown) => void | Promise<void>;
  const sent: any[] = [];
  const notified: any[] = [];
  const logs: string[] = [];
  const storage = {
    writes: [] as any[], shares: [] as any[], sendResult: { status: "delivered" },
    async writeBytes(path: string, data: Uint8Array, options: Record<string, unknown>) { this.writes.push({ path, data, options }); return { size: data.byteLength, contentType: options.contentType, sha256: createHash("sha256").update(data).digest("hex") }; },
    async stat() { throw new Error("不应读取未配置的公开对象"); },
    async readBytes() { throw new Error("不应读取未配置的公开对象"); },
    lowlevel: {
      async createShareLink(options: Record<string, unknown>) { storage.shares.push(options); return { share_id: "Ab3xK9mZ2q", path_url: `https://local.agentid.cn/${options.objectKey}?t=Ab3xK9mZ2q`, allowed_aids: options.allowedAids }; },
      async getByShare(_options: { shareId: string }): Promise<Record<string, unknown>> { throw new Error("不应读取未配置的分享"); },
    },
  };
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } async resolve(aid: string) { return mockAunOwnership(aid); } close() {} },
    AUNClient: class {
      storage = storage;
      on(_event: string, receive: typeof handler) { handler = receive; return { unsubscribe() {} }; }
      async connect() {} async close() {}
      async checkOwnershipConsensus() { return { status: "consensus" }; }
      async notify(method: string, params: Record<string, unknown>, options: Record<string, unknown>) { notified.push({ method, params, options }); if ((config as any).notifyFailure) throw new Error("notify 失败"); }
      async call(_method: string, params: any) { if (isStartupContactQuery(params)) return { status: "delivered" }; sent.push(params); if ((storage as any).sendFailure?.(params)) { const error = new Error("不能发送 https://local.agentid.cn/a?t=private-token"); error.name = "E2EEError"; throw error; } return (storage as any).sendResult; }
    },
  } as unknown as AunSdk;
  const capture = (message: string, fields?: Record<string, unknown>) => { logs.push(JSON.stringify([message, fields])); };
  const logger = { info: capture, warn: capture, error: capture };
  const plugin = new AunPlugin({ sdk, ingress: { publish } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["local.agentid.cn"], ...config }, logger, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    if (!Object.keys(config.bindings ?? {}).length) assert.equal(handler, undefined);
    await run(async (payload) => { if (handler) await receiveAunMessage(plugin, handler, payload); }, sent, storage, logs, plugin, notified);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
}

test("AUN 附件上传期间确认解绑并重绑，不回传旧附件或失败下载链接", async () => {
  const item = { kind: "file" as const, data: new Uint8Array([42]), filename: "结果.txt", contentType: "text/plain" };
  await withAunAttachmentPlugin(async (receive, sent, storage, _logs, plugin, notified) => {
    const write = storage.writeBytes.bind(storage);
    storage.writeBytes = async (...args: unknown[]) => {
      const result = await write(...args);
      await (plugin as any).unbindIdentity("qwenwork", "local.agentid.cn", true);
      await plugin.identity.bind("qwenwork", "local.agentid.cn", 0);
      return result;
    };
    await receive({ from: "peer.agentid.cn", message_id: "unbind-file", payload: { text: "生成文件" } });
    assert.equal(storage.writes.length, 1);
    assert.deepEqual(sent, [], "解绑后附件、失败回执和下载链接都不得通过新连接发送");
    assert.deepEqual(notified.map(item => item.params.status), ["started"], "旧任务完成或失败状态不得通知新连接");
  }, async message => { await message.replyAttachments!([item], "迟到文件"); });
});

test("AUN 升级取消发生在 FS 上传结束时不再发送迟到附件或下载链接", async () => {
  const controller = new AbortController();
  const item = { kind: "file" as const, data: new Uint8Array([42]), filename: "结果.txt", contentType: "text/plain" };
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    const write = storage.writeBytes.bind(storage);
    storage.writeBytes = async (...args: unknown[]) => {
      const result = await write(...args);
      controller.abort(new Error("PLUGIN_UPGRADE_WAIT_TIMEOUT：升级等待两小时，桥接任务已取消"));
      return result;
    };
    await receive({ from: "peer.agentid.cn", message_id: "upgrade-cancel-file", payload: { text: "生成文件" } });
    assert.equal(storage.writes.length, 1);
    assert.equal(sent.filter(item => item.payload.type === "file").length, 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0].payload.text, /PLUGIN_UPGRADE_WAIT_TIMEOUT/);
    assert.doesNotMatch(sent[0].payload.text, /https:\/\/|附件下载链接/);
  }, async message => { await message.replyAttachments!([item], "迟到文件", controller.signal); });
});

test("AUN 未手动关联的 AID 忽略消息、附件和旧默认 Agent 配置", async () => {
  let published = false;
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    await receive({ from: "peer.agentid.cn", message_id: "unbound-1", payload: { text: "不要自动路由", attachments: [{ owner_aid: "peer.agentid.cn", object_key: "a.txt", url: "https://peer.agentid.cn/a.txt?t=Ab3xK9mZ2q", filename: "a.txt" }] } });
    assert.equal(published, false);
    assert.deepEqual(sent, []);
    assert.deepEqual(storage.writes, []);
    assert.equal(storage.shares.length, 0);
  }, async () => { published = true; }, { allow_from: "peer.agentid.cn", agent_plugin: "dsh" });
});

test("AUN 混合附件按标准格式发送图片和文件", async () => {
  const items = [
    { kind: "image" as const, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "图片.png", contentType: "image/png" },
    { kind: "file" as const, data: new Uint8Array([1, 2, 3]), filename: "报告.txt", contentType: "text/plain" },
  ];
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    await receive({ from: "peer.agentid.cn", message_id: "request-1", payload: { text: "生成产物", thread_id: "topic-1" } });
    assert.deepEqual(sent.map((item) => item.payload.type), ["image", "file", "text"]);
    assert.equal(sent.filter(item => item.payload.text?.startsWith("结果\n")).length, 1);
    assert.ok(sent[2].payload.text.includes(storage.writes[0].path.slice(1)) && sent[2].payload.text.includes(storage.writes[1].path.slice(1)));
    assert.ok(sent.every(item => item.to === "peer.agentid.cn" && item.encrypt === true && item.payload.thread_id === "topic-1" && item.payload.ref_message_id === "request-1"));
    assert.deepEqual(sent.filter(item => item.payload.attachments).map((item) => item.payload.attachments[0].filename), ["图片.png", "报告.txt"]);
    assert.ok(storage.writes.every((item: any) => /^[A-Za-z0-9._/-]+$/.test(item.path) && item.options.public === true && item.options.overwrite === true));
    assert.equal(storage.shares.length, 0);
  }, async (message) => { await message.replyAttachments!(items, "结果"); });
});

test("AUN 视频按可预览消息发送，与普通文件分组并保留原会话", async () => {
  const items = [
    { kind: "file" as const, data: new Uint8Array([1]), filename: "视频.mp4", contentType: "video/mp4" },
    { kind: "file" as const, data: new Uint8Array([2]), filename: "报告.txt", contentType: "text/plain" },
    { kind: "file" as const, data: new Uint8Array([3]), filename: "视频.webm", contentType: "VIDEO/WEBM" },
  ];
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    await receive({ from: "peer.agentid.cn", message_id: "video-1", payload: { text: "返回产物", thread_id: "topic-video" } });
    assert.deepEqual(sent.map((item) => item.payload.type), ["video", "file", "text"]);
    assert.equal(sent[0].payload.text, undefined);
    assert.equal(sent[1].payload.text, undefined);
    assert.equal(sent[2].payload.text, `附件已生成。\n附件下载链接：\n${storage.writes.map((item: any) => `<https://local.agentid.cn/${item.path.slice(1)}>`).join("\n")}`);
    assert.deepEqual(sent.filter(item => item.payload.attachments).map((item) => item.payload.attachments.map((ref: any) => ref.filename)), [["视频.mp4", "视频.webm"], ["报告.txt"]]);
    for (const item of sent) {
      assert.equal(item.to, "peer.agentid.cn");
      assert.equal(item.encrypt, true);
      assert.equal(item.payload.thread_id, "topic-video");
      assert.equal(item.payload.ref_message_id, "video-1");
    }
    assert.equal(storage.writes.length, 3);
    assert.deepEqual(storage.writes.map((item: any) => item.options.public), [true, true, true]);
    assert.equal(storage.shares.length, 0);
  }, async (message) => { await message.replyAttachments!(items); });
});

for (const size of [8, 2 * 1024 * 1024]) test(`AUN 入站图片 ${size} 字节一律落盘并只通过正文路径交给模型`, async () => {
  const image = new Uint8Array(size);
  image.set([137, 80, 78, 71, 13, 10, 26, 10]);
  let seen: ChannelMessage | undefined;
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    storage.stat = async () => ({ size, content_type: "image/png" });
    storage.readBytes = async () => image;
    await receive({ from: "peer.agentid.cn", message_id: `incoming-image-${size}`, payload: {
      type: "image", text: "请看原图", thread_id: "image-topic",
      attachments: [{ owner_aid: "peer.agentid.cn", object_key: "shared/original.png", filename: "原图.png", content_type: "image/png" }],
    } });
    assert.ok(seen);
    assert.equal(seen.attachments, undefined, "任何尺寸的图片都不能再次进入模型附件数组");
    assert.match(seen.text, /^请看原图/);
    const match = /图片 "原图.png"：(".*")/.exec(seen.text);
    assert.ok(match, "纯文本入口也必须带可读取的路径");
    const file = JSON.parse(match[1]) as string;
    assert.equal(isAbsolute(file), true);
    assert.deepEqual(await readFile(file), Buffer.from(image));
    assert.doesNotMatch(seen.text, /base64|data:image/);
    assert.equal(sent.length, 0);
  }, async message => { seen = message; });
});

test("AUN 纯分享附件下载后发布，白名单外消息不触碰附件", async () => {
  const seen: ChannelMessage[] = [];
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    let downloads = 0;
    storage.lowlevel.getByShare = async () => { downloads++; return { object_key: "shared/a.txt", size_bytes: 3, content_type: "text/plain", content: "AQID" }; };
    const payload = { message_id: "pure-1", payload: { type: "file", thread_id: "topic-1", attachments: [{ owner_aid: "peer.agentid.cn", object_key: "shared/a.txt", url: "https://peer.agentid.cn/shared/a.txt?t=Ab3xK9mZ2q", filename: "资料.txt" }] } };
    await receive({ ...payload, from: "other.agentid.cn" });
    assert.equal(downloads, 0);
    await receive({ ...payload, from: "peer.agentid.cn" });
    assert.equal(downloads, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].text, "");
    assert.equal(seen[0].threadId, "topic-1");
    assert.deepEqual(seen[0].attachments?.[0].data, new Uint8Array([1, 2, 3]));
    assert.equal(sent.length, 0);
  }, async (message) => { seen.push(message); });
});

test("AUN 错误附件不能丢弃后继续执行正文，错误回原话题", async () => {
  let published = false;
  await withAunAttachmentPlugin(async (receive, sent) => {
    await receive({ from: "peer.agentid.cn", message_id: "invalid-1", payload: { text: "不要丢附件执行正文", thread_id: "topic-2", attachments: [{ owner_aid: "peer.agentid.cn", object_key: "a.txt", url: "https://evil.example/a.txt?t=secret", filename: "a.txt" }] } });
    assert.equal(published, false);
    assert.equal(sent.length, 1);
    assert.match(sent[0].payload.text, /附件接收失败/);
    assert.equal(sent[0].payload.thread_id, "topic-2");
    assert.equal(sent[0].to, "peer.agentid.cn");
  }, async () => { published = true; });
});

test("AUN 普通文本任务读取产物失败回原话题，已发送进度仍反馈最终失败", async () => {
  await withAunAttachmentPlugin(async (receive, sent) => {
    await receive({ from: "peer.agentid.cn", message_id: "artifact-error", payload: { text: "生成文件", thread_id: "topic-artifact" } });
    assert.deepEqual(sent, [{ to: "peer.agentid.cn", payload: { type: "text", role: "reply", text: "消息处理失败（阶段：执行 Agent 任务，错误码：AUN_TASK_FAILED）：产物文件已消失", thread_id: "topic-artifact", format: "markdown" }, encrypt: true }]);
    await receive({ from: "peer.agentid.cn", message_id: "after-reply", payload: { text: "已回复", thread_id: "topic-artifact" } });
    assert.equal(sent.length, 3);
    assert.equal(sent[1].payload.text, "已反馈");
    assert.match(sent[2].payload.text, /产物文件已消失/);
  }, async (message) => {
    if (message.text === "已回复") await message.reply("已反馈");
    throw new Error("产物文件已消失");
  });
});

test("AUN 同话题下载和任务按到达顺序执行，其他话题可并行", async () => {
  const published: string[] = [];
  await withAunAttachmentPlugin(async (receive, sent, storage) => {
    let releaseDownload!: () => void;
    let startedDownload!: () => void;
    const started = new Promise<void>((resolve) => { startedDownload = resolve; });
    const blocked = new Promise<void>((resolve) => { releaseDownload = resolve; });
    storage.lowlevel.getByShare = async () => { startedDownload(); await blocked; return { object_key: "a.txt", size_bytes: 1, content_type: "text/plain", content: "AQ==" }; };
    const first = receive({ from: "peer.agentid.cn", message_id: "fifo-1", payload: { text: "先到附件", thread_id: "fifo", attachments: [{ owner_aid: "peer.agentid.cn", object_key: "a.txt", url: "https://peer.agentid.cn/a.txt?t=Ab3xK9mZ2q", filename: "a.txt" }] } });
    await started;
    const second = receive({ from: "peer.agentid.cn", message_id: "fifo-2", payload: { text: "后到正文", thread_id: "fifo" } });
    try {
      await receive({ from: "peer.agentid.cn", message_id: "fifo-other", payload: { text: "其他话题", thread_id: "other" } });
      assert.deepEqual(published, ["其他话题"]);
      await receive({ from: "peer.agentid.cn", message_id: "fifo-new", payload: { text: "/new", thread_id: "fifo" } });
      assert.match(sent.at(-1)?.payload.text, /新建会话失败.*正在执行/);
    } finally { releaseDownload(); await Promise.all([first, second]); }
    assert.deepEqual(published, ["其他话题", "先到附件", "后到正文"]);
  }, async (message) => { published.push(message.text); });
});

test("AUN 停用先取消订阅并等待已接收任务排空后关闭连接", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-stop-drain-"));
  const events: string[] = [];
  const notices: string[] = [];
  let receive!: (payload: unknown) => Promise<void>;
  let releaseFirst!: () => void;
  let startFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => { startFirst = resolve; });
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: "local.agentid.cn" }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() { events.push("关闭密钥库"); }
    },
    AUNClient: class {
      on(event: string, handler: typeof receive) { if (event === "message.received") receive = payload => receiveAunMessage(plugin, handler, payload); return { unsubscribe() { if (event === "message.received") events.push("取消订阅"); } }; }
      async connect() {}
      async close() { events.push("关闭客户端"); }
      async call(_method: string, params: any) {
        if (params.payload.type === "notice") notices.push(params.payload.text);
        else events.push(`回复${params.payload.text}`);
      }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async (message) => {
    events.push(`执行${message.text}`);
    if (message.text === "任务一") { startFirst(); await firstBlocked; }
    await message.reply(message.text);
  } } });
  let first: Promise<void> | undefined;
  let second: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["local.agentid.cn"], allow_from: "peer.agentid.cn", bindings: { "local.agentid.cn": "qwenwork" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() { events.push("注销路由"); } } });
    events.length = 0;
    first = receive({ from: "peer.agentid.cn", message_id: "drain-1", payload: { text: "任务一" } });
    await firstStarted;
    second = receive({ from: "peer.agentid.cn", message_id: "drain-2", payload: { text: "任务二" } });
    stopped = plugin.deactivate("stop");
    assert.deepEqual(events, ["执行任务一", "取消订阅"]);
    await receive({ from: "peer.agentid.cn", message_id: "drain-late", payload: { text: "停用后的任务", thread_id: "other" } });
    assert.deepEqual(events, ["执行任务一", "取消订阅"]);
    releaseFirst();
    await Promise.all([first, second, stopped]);
    assert.deepEqual(events, ["执行任务一", "取消订阅", "回复任务一", "执行任务二", "回复任务二", "关闭客户端", "关闭密钥库", "注销路由"]);
    assert.deepEqual(notices, [], "排队和出队不能再发送会话 notice");
  } finally {
    releaseFirst();
    await Promise.allSettled([first, second, stopped]);
    await plugin.deactivate("stop");
    await rm(root, { recursive: true, force: true });
  }
});

test("AUN 附件发送部分失败不降级明文，重入不重复上传且错误脱敏", async () => {
  const items = [
    { kind: "image" as const, data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), filename: "图.png", contentType: "image/png" },
    { kind: "file" as const, data: new Uint8Array([1]), filename: "资料.txt", contentType: "text/plain" },
  ];
  await withAunAttachmentPlugin(async (receive, sent, storage, logs) => {
    storage.sendFailure = (params: any) => params.payload.type === "file";
    await receive({ from: "peer.agentid.cn", message_id: "partial-1", payload: { text: "生成", thread_id: "topic-1" } });
    assert.equal(storage.writes.length, 2);
    assert.ok(sent.filter((item) => item.payload.type === "file").every((item) => item.encrypt === true));
    const errorReply = sent.find((item) => item.payload.text?.startsWith("附件回传失败"));
    assert.match(errorReply.payload.text, /1\/2.*未确认/);
    assert.doesNotMatch(JSON.stringify([sent.filter((item) => item.payload.type === "text"), logs]), /private-token/);
  }, async (message) => {
    await assert.rejects(() => message.replyAttachments!(items), /不能发送/);
    await assert.rejects(() => message.replyAttachments!(items), /不能发送/);
  });
});

test("AUN create 复用已存在的本地身份和连接，不重复注册", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-existing-"));
  const routes = new Map<string, any>();
  const aids = ["configured.agentid.cn", "keystore.agentid.cn"];
  const connects: string[] = [];
  let registrations = 0;
  const sdk = {
    AIDStore: class {
      async register() { registrations++; return { ok: true, data: {} }; }
      list() { return { ok: true, data: { identities: aids.map((aid) => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      constructor(private aid: string) {}
      on() { return { unsubscribe() {} }; }
      async connect() { connects.push(this.aid); }
      async close() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: aids, identities: [aids[0]] }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: {
      register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {},
    } });
    assert.deepEqual(connects, []);
    for (const aid of aids) {
      const result = await runAunCommand(routes, commandResponse(), ["create", aid, "--owner", "owner.agentid.cn"]);
      assert.equal(result.statusCode, 200);
      assert.equal(result.body.ok, true);
      assert.equal(result.body.data.aid, aid);
      assert.equal(result.body.data.connection, "ready");
    }
    assert.equal(registrations, 0);
    assert.deepEqual(connects, aids);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 管理接口列出安全绑定、使用默认 Owner 创建并要求显式允许替换", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-management-api-"));
  const registered: string[] = [];
  const sdk = {
    AIDStore: class {
      async register(aid: string) { registered.push(aid); return { ok: true, data: {} }; }
      list() { return { ok: true, data: { identities: ["assistant.agentid.cn", "old.agentid.cn", ...registered].map((aid) => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  const fetchCalls: Array<{ path: string; body: any }> = [];
  let failBinding = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({ path: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (failBinding) return Response.json({ error: "配置保存失败" }, { status: 400 });
    return Response.json({ ok: true });
  };
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["assistant.agentid.cn", "old.agentid.cn"], aid: "assistant.agentid.cn", owner_aid: "owner.agentid.cn", encryption_seed: "private-seed", bindings: { "assistant.agentid.cn": "personal-assistant", "old.agentid.cn": "qwenwork" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} }, runtime: { controlUrl: "http://127.0.0.1:3000" } } as any);
    assert.deepEqual(await plugin.aunManagement.list(), {
      aids: ["assistant.agentid.cn", "old.agentid.cn"],
      bindings: { "assistant.agentid.cn": "personal-assistant", "old.agentid.cn": "qwenwork" },
    });
    await assert.rejects(plugin.aunManagement.create({ aid: "invalid" }), /AID 格式无效/);
    await assert.rejects(plugin.aunManagement.bind({ aid: "new.agentid.cn", agentId: "qwenwork", replace: false }), /其他 AID 绑定.*replace/);
    await assert.rejects(plugin.aunManagement.bind({ aid: "old.agentid.cn", agentId: "personal-assistant", replace: true }), /已绑定到其他 Agent/);
    const created = await plugin.aunManagement.create({ aid: "new.agentid.cn" });
    assert.deepEqual(created, { aid: "new.agentid.cn", status: "已创建", connection: "ready", directorySync: { status: "not_synced", error: "当前 AUN SDK 不支持新协议归属核验，请升级 AUN 插件" } });
    assert.deepEqual(registered, ["new.agentid.cn"]);
    assert.doesNotMatch(JSON.stringify(created), /owner\.agentid\.cn|private-seed|token|path/i);
    failBinding = true;
    await assert.rejects(plugin.aunManagement.bind({ aid: "new.agentid.cn", agentId: "qwenwork", replace: true }), /身份关联失败/);
    assert.equal(fetchCalls.length, 1);
    failBinding = false;
    assert.deepEqual(await plugin.aunManagement.bind({ aid: "new.agentid.cn", agentId: "qwenwork", replace: true }), { aid: "new.agentid.cn", agent: "qwenwork", replacedAids: ["old.agentid.cn"] });
    assert.deepEqual(fetchCalls, [
      { path: "http://127.0.0.1:3000/api/plugins/qwenwork/aid", body: { aid: "new.agentid.cn" } },
      { path: "http://127.0.0.1:3000/api/plugins/qwenwork/aid", body: { aid: "new.agentid.cn" } },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    await plugin.deactivate("stop");
    await rm(root, { recursive: true, force: true });
  }
});

test("AUN 管理替换通过真实控制接口解除旧绑定，并明确报告未完成的解绑", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-management-replace-"));
  const aids = ["old.agentid.cn", "second.agentid.cn", "new.agentid.cn", "other.agentid.cn"];
  const closed: string[] = [];
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: aids.map(aid => ({ aid })) } }; }
      load(aid: string) { return aid === "missing.agentid.cn" ? { ok: false } : { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      constructor(private aid: string) {}
      on() { return { unsubscribe() {} }; }
      async connect() {}
      async close() { closed.push(this.aid); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  const manager = {
    get: (id: string) => ({ record: { status: "ready" }, instance: id === "aun" ? plugin : {} }),
    log() {},
  } as any;
  const server = new ControlServer({ manager, port: 0 });
  try {
    const address = await server.start();
    await plugin.activate({ dataDir: root, config: {
      created_aids: [...aids, "missing.agentid.cn"],
      bindings: { [aids[0]]: "doubao", [aids[1]]: "doubao", [aids[3]]: "workbuddy" },
      binding_times: { [aids[0]]: "old-1", [aids[1]]: "old-2", [aids[3]]: "other" },
    }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready",
    http: { register() {}, unregister() {} }, runtime: { controlUrl: `http://127.0.0.1:${address.port}` } } as any);
    const initial = (await plugin.aunManagement.list()).bindings;
    await assert.rejects(plugin.aunManagement.bind({ aid: "missing.agentid.cn", agentId: "doubao", replace: true }), /身份关联失败/);
    assert.deepEqual((await plugin.aunManagement.list()).bindings, initial);
    assert.deepEqual(await plugin.aunManagement.bind({ aid: aids[2], agentId: "doubao", replace: true }), {
      aid: aids[2], agent: "doubao", replacedAids: aids.slice(0, 2),
    });
    assert.deepEqual((await plugin.aunManagement.list()).bindings, { [aids[2]]: "doubao", [aids[3]]: "workbuddy" });
    assert.deepEqual(closed.sort(), aids.slice(0, 2));
    const saved = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
    assert.deepEqual(saved.bindings, { [aids[2]]: "doubao", [aids[3]]: "workbuddy" });
    assert.equal(saved.binding_times[aids[0]], undefined);
    assert.equal(saved.binding_times[aids[1]], undefined);
    assert.equal(saved.binding_times[aids[3]], "other");
    const unbind = plugin.identity.unbind;
    plugin.identity.unbind = async () => { throw new Error("该 AID 正在处理消息"); };
    await assert.rejects(plugin.aunManagement.bind({ aid: aids[0], agentId: "doubao", replace: true }), (error: any) => {
      assert.match(error.message, /替换尚未完成.*正在处理消息.*\/abaid list/);
      assert.deepEqual(error.data.bindings, { [aids[0]]: "doubao", [aids[2]]: "doubao", [aids[3]]: "workbuddy" });
      return true;
    });
    plugin.identity.unbind = unbind;
    assert.equal((await plugin.aunManagement.list()).bindings[aids[2]], "doubao");
  } finally { await server.stop(); await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 管理创建拒绝缺失 Owner，并在注册后连接失败时禁止盲目重试", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-management-create-partial-"));
  const registered: string[] = [];
  const sdk = {
    AIDStore: class {
      async register(aid: string) { registered.push(aid); return { ok: true, data: {} }; }
      list() { return { ok: true, data: { identities: registered.map((aid) => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() { throw new Error("连接失败"); } async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    await assert.rejects(plugin.aunManagement.create({ aid: "missing-owner.agentid.cn" }), /未提供 Owner AID/);
    assert.deepEqual(registered, []);
    await assert.rejects(plugin.aunManagement.create({ aid: "partial.agentid.cn", ownerAid: "owner.agentid.cn" }), /已创建但连接失败.*不要重试创建/);
    assert.deepEqual(registered, ["partial.agentid.cn"]);
    assert.deepEqual((await plugin.aunManagement.list()).aids, ["partial.agentid.cn"]);
  } finally {
    await plugin.deactivate("stop");
    await rm(root, { recursive: true, force: true });
  }
});

test("AUN 首次加载失败后仍列出已注册身份且重试不重复注册", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-load-retry-"));
  const routes = new Map<string, any>();
  const aid = "retry.agentid.cn";
  const aids: string[] = [];
  let registrations = 0;
  let loads = 0;
  const sdk = {
    AIDStore: class {
      async register(value: string) { registrations++; aids.push(value); return { ok: true, data: {} }; }
      list() { return { ok: true, data: { identities: aids.map((value) => ({ aid: value })) } }; }
      load(value: string) { return ++loads === 1 ? { ok: false, error: { message: "首次加载失败" } } : { ok: true, data: { aid: value } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} } });
    const empty = await runAunCommand(routes, commandResponse(), ["list"]);
    assert.deepEqual(empty.body.data.aids, []);
    assert.match(empty.body.message, /暂无.*AID/);
    const first = await runAunCommand(routes, commandResponse(), ["create", aid, "--owner", "owner.agentid.cn"]);
    assert.equal(first.statusCode, 502);
    assert.deepEqual(first.body.data, { created: true, aid });
    const listed = await runAunCommand(routes, commandResponse(), ["list"]);
    const retry = await runAunCommand(routes, commandResponse(), ["create", aid, "--owner", "owner.agentid.cn"]);
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.data.connection, "ready");
    assert.equal(registrations, 1);
    assert.deepEqual(listed.body.data.aids, [aid]);
    assert.deepEqual(JSON.parse(await readFile(join(root, "config.json"), "utf8")).identities, [aid]);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 重绑和解绑只修改指定 AID，同一 Agent 的其它 AID 保持不变", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-binding-isolation-"));
  const aids = ["first.agentid.cn", "second.agentid.cn"];
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: aids.map((aid) => ({ aid })) } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: aids, bindings: { [aids[0]]: "qwenwork", [aids[1]]: "qwenwork" }, binding_times: { [aids[0]]: "old-1", [aids[1]]: "old-2" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    await plugin.identity.bind("qwenwork", aids[0], 26107);
    assert.deepEqual((await plugin.health()).details?.bindings, { [aids[0]]: "qwenwork", [aids[1]]: "qwenwork" });
    await plugin.identity.bind("workbuddy", aids[0], 26107);
    assert.deepEqual((await plugin.health()).details?.bindings, { [aids[0]]: "workbuddy", [aids[1]]: "qwenwork" });
    await plugin.identity.unbind("workbuddy", aids[0], 26107);
    assert.deepEqual((await plugin.health()).details?.bindings, { [aids[1]]: "qwenwork" });
    const saved = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
    assert.deepEqual(saved.binding_times, { [aids[1]]: "old-2" });
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 关联保留 ControlServer 的业务错误并回读状态", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-business-error-"));
  const routes = new Map<string, any>();
  const sdk = {
    AIDStore: class {
      async register() { return { ok: true, data: {} }; }
      list() { return { ok: true, data: { identities: [] } }; }
      load(aid: string) { return aid === "missing.agentid.cn" ? { ok: false } : { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  const manager = {
    list: () => [{ id: "qwenwork", type: "agent", status: "ready" }],
    get: (id: string) => ({ record: { status: "ready" }, instance: id === "aun" ? plugin : {} }),
    config: async () => ({ aid: "old.agentid.cn" }),
    setAid: async () => { throw new Error("Agent 配置保存失败"); },
    log() {},
    dispatchHttp: async (request: any, response: any) => {
      const handler = routes.get(`${request.method} ${request.url}`);
      if (!handler) return false;
      await handler(request, response);
      return true;
    },
  } as any;
  const server = new ControlServer({ manager, port: 0 });
  try {
    const address = await server.start();
    const base = `http://127.0.0.1:${address.port}`;
    await plugin.activate({ dataDir: root, config: { created_aids: ["missing.agentid.cn"] }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); }, unregister() {} }, runtime: { controlUrl: base } } as any);
    const direct = await fetch(`${base}/api/plugins/qwenwork/aid`, { method: "PATCH", body: JSON.stringify({ aid: "missing.agentid.cn" }) });
    assert.equal(direct.status, 400);
    assert.deepEqual(await direct.json(), { error: "未由本工程创建的身份不能关联 Agent，请使用本工程创建的 AID" });
    const bound = await runAunCommand(routes, commandResponse(), ["bind", "missing.agentid.cn", "qwenwork"]);
    assert.equal(bound.statusCode, 400);
    assert.equal(bound.body.ok, false);
    assert.match(bound.body.message, /未由本工程创建的身份不能关联/);
    assert.deepEqual(bound.body.data, { aid: "missing.agentid.cn", agent: "qwenwork", bindingState: { aunAids: [], agentAid: "old.agentid.cn" } });
    const created = await runAunCommand(routes, commandResponse(), ["create", "new.agentid.cn", "--owner", "owner.agentid.cn", "--agent", "qwenwork"]);
    assert.equal(created.statusCode, 200);
    assert.equal(created.body.data.created, true);
    assert.equal(created.body.data.agent, "qwenwork");
    assert.equal(((await plugin.health()).details?.bindings as Record<string, string> | undefined)?.["new.agentid.cn"], "qwenwork");
    const unbound = await runAunCommand(routes, commandResponse(), ["unbind", "new.agentid.cn"]);
    assert.equal(unbound.statusCode, 200);
    assert.deepEqual((await plugin.health()).details?.bindings, {});
  } finally { await server.stop(); await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("禁用 AID 会解除关联并停止连接，但保留本地密钥", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-disable-"));
  const routes = new Map<string, any>();
  const closed: string[] = [];
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: active }] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      constructor(readonly aid: string) {}
      on() { return { unsubscribe() {} }; }
      async connect() {}
      async close() { closed.push(this.aid); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  const active = "active.agentid.cn";
  try {
    await plugin.activate({
      dataDir: root,
      config: { created_aids: [active], bindings: { [active]: "qwenwork" } },
      logger: { info() {}, warn() {}, error() {} },
      callPlugin: async () => ({ text: "" }),
      pluginStatus: () => "ready",
      http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} },
      runtime: { controlUrl: "http://127.0.0.1:1" },
    } as any);
    assert.deepEqual((await plugin.health()).details?.bindings, { [active]: "qwenwork" });

    const help = await runAunCommand(routes, commandResponse(), ["disable", "--help"]);
    assert.equal(help.statusCode, 200);
    assert.match(help.body.message, /aba aun disable <aid>/);
    assert.equal((await runAunCommand(routes, commandResponse(), ["disable", "--unknown"])).statusCode, 400);
    const disabled = await runAunCommand(routes, commandResponse(), ["disable", active]);
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.body.data.disabled, true);
    assert.deepEqual((await plugin.health()).details?.bindings, {});
    assert.ok(closed.includes(active), "禁用必须关闭该 AID 的连接");

    // 禁用名单落盘，绑定路径会拒绝被禁用的 AID。
    assert.deepEqual(JSON.parse(await readFile(join(root, "config.json"), "utf8")).disabled_aids, [active]);
    // 绑定守卫在触达控制 API 之前就拒绝被禁用的 AID。
    await assert.rejects(
      () => plugin.identity.bind("qwenwork", active, 0),
      /已被禁用/,
    );

    // enable 触及设备后可以恢复，重复 enable 明确报错。
    const enabled = await runAunCommand(routes, commandResponse(), ["enable", active]);
    assert.equal(enabled.statusCode, 200);
    assert.deepEqual(JSON.parse(await readFile(join(root, "config.json"), "utf8")).disabled_aids, []);
    const enableAgain = await runAunCommand(routes, commandResponse(), ["enable", active]);
    assert.equal(enableAgain.statusCode, 400);
    assert.match(enableAgain.body.message, /未被禁用/);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("收紧规则后，历史遗留的非法 AID 仍可通过 disable 清理", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-disable-legacy-"));
  const routes = new Map<string, any>();
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  const legacy = "legacy_bad.agentid.cn";
  try {
    // bindings 无条件加载，非法 AID 会残留在关联表里；常规 unbind 因格式校验无法处理。
    await plugin.activate({
      dataDir: root,
      config: { bindings: { [legacy]: "qwenwork" } },
      logger: { info() {}, warn() {}, error() {} },
      callPlugin: async () => ({ text: "" }),
      pluginStatus: () => "ready",
      http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {} },
    } as any);
    const unbound = await runAunCommand(routes, commandResponse(), ["unbind", legacy]);
    assert.equal(unbound.statusCode, 400, "非法 AID 走不通常规 unbind");

    const disabled = await runAunCommand(routes, commandResponse(), ["disable", legacy]);
    assert.equal(disabled.statusCode, 200);
    assert.deepEqual((await plugin.health()).details?.bindings, {});
    assert.deepEqual(JSON.parse(await readFile(join(root, "config.json"), "utf8")).disabled_aids, [legacy]);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 动态命令提供清单、脱敏状态与身份列表", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-read-"));
  const routes = new Map<string, any>();
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: "secret.agentid.cn" }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const logs: string[] = [];
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["secret.agentid.cn"], owner_aid: "owner.agentid.cn", encryption_seed: "private-seed", bindings: { "secret.agentid.cn": "qwenwork" } }, logger: { info(message, fields) { logs.push(JSON.stringify([message, fields])); }, warn(message, fields) { logs.push(JSON.stringify([message, fields])); }, error(message, fields) { logs.push(JSON.stringify([message, fields])); } }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: {
      register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {},
    } });
    assert.ok(routes.has(`GET ${commandPath}`));
    assert.ok(routes.has(`POST ${commandPath}`));
    const manifestResponse = commandResponse();
    await routes.get(`GET ${commandPath}`)({}, manifestResponse);
    assert.equal(manifestResponse.body.protocolVersion, 1);
    assert.equal(manifestResponse.body.plugin, "aun");
    assert.equal(manifestResponse.body.version, plugin.manifest.version);
    assert.deepEqual(manifestResponse.body.commands.map((command: any) => command.name), ["pair", "thread", "agentmd", "status", "ownership", "list", "agents", "default-owner", "create", "bind", "unbind", "disable", "enable", "directory", "bridge", "message", "ability", "repair-owner", "desktop-owner", "friends", "repair-old-aids", "fs"]);
    assert.ok(manifestResponse.body.commands.every((command: any) => command.summary && command.usage));
    const status = await runAunCommand(routes, commandResponse(), ["status"]);
    assert.equal(status.body.ok, true);
    assert.equal(status.body.data.status, "ready");
    assert.doesNotMatch(JSON.stringify(status.body), /private-seed|owner\.agentid\.cn/);
    const listed = await runAunCommand(routes, commandResponse(), ["list"]);
    assert.deepEqual(listed.body.data, { aids: ["secret.agentid.cn"], bindings: { "secret.agentid.cn": "qwenwork" }, bindingTimes: {} });
    assert.match(listed.body.message, /secret\.agentid\.cn/);
    assert.doesNotMatch(JSON.stringify(listed.body), /private-seed|owner\.agentid\.cn/);
    assert.doesNotMatch(logs.join("\n"), /owner\.agentid\.cn|private-seed|--owner/);
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 默认 Owner 可查询、设置并用于创建回退", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-default-owner-"));
  const routes = new Map<string, any>();
  const sdk = {
    AIDStore: class {
      async register() { return { ok: true, data: {} }; }
      list() { return { ok: true, data: { identities: [] } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { owner_aid: "old-owner.agentid.cn" }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: {
      register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {},
    } });
    const current = await runAunCommand(routes, commandResponse(), ["default-owner"]);
    assert.deepEqual(current.body.data, { owner_aid: "old-owner.agentid.cn" });
    assert.match(current.body.message, /old-owner\.agentid\.cn/);
    const invalid = await runAunCommand(routes, commandResponse(), ["default-owner", "set", "bad"]);
    assert.equal(invalid.statusCode, 400);
    assert.equal((await runAunCommand(routes, commandResponse(), ["default-owner"])).body.data.owner_aid, "old-owner.agentid.cn");
    const saved = await runAunCommand(routes, commandResponse(), ["default-owner", "set", "default-owner.agentid.cn"]);
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.body.data, { configured: true });
    assert.doesNotMatch(JSON.stringify(saved.body), /default-owner\.agentid\.cn/);
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).owner_aid, "default-owner.agentid.cn");
    const originalPersist = (plugin as any).persist;
    (plugin as any).persist = async () => { throw new Error("写入失败"); };
    const failedSave = await runAunCommand(routes, commandResponse(), ["default-owner", "set", "unsaved-owner.agentid.cn"]);
    (plugin as any).persist = originalPersist;
    assert.equal(failedSave.statusCode, 502);
    assert.equal((await runAunCommand(routes, commandResponse(), ["default-owner"])).body.data.owner_aid, "default-owner.agentid.cn");
    const fallback = await runAunCommand(routes, commandResponse(), ["create", "fallback.agentid.cn"]);
    assert.equal(fallback.statusCode, 200);
    assert.doesNotMatch(JSON.stringify(fallback.body), /default-owner\.agentid\.cn/);
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).owner_aid, "default-owner.agentid.cn");
    const explicit = await runAunCommand(routes, commandResponse(), ["create", "explicit.agentid.cn", "--owner", "explicit-owner.agentid.cn"]);
    assert.equal(explicit.statusCode, 200);
    assert.doesNotMatch(JSON.stringify(explicit.body), /explicit-owner\.agentid\.cn/);
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).owner_aid, "explicit-owner.agentid.cn");
    await plugin.deactivate("stop");
    await plugin.activate({ dataDir: root, config: JSON.parse(await readFile(join(root, "config.json"), "utf8")), logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: {
      register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {},
    } });
    const restored = await runAunCommand(routes, commandResponse(), ["default-owner"]);
    assert.equal(restored.body.data.owner_aid, "explicit-owner.agentid.cn");
    const webCreated = commandResponse();
    await routes.get("POST /api/plugins/aun/aid")(commandRequest({ aid: "web-default.agentid.cn", ownerAid: "" }), webCreated);
    assert.equal(webCreated.statusCode, 201);
    assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).owner_aid, "explicit-owner.agentid.cn");

    const missingRoot = await mkdtemp(join(tmpdir(), "aun-default-owner-missing-"));
    const missingRoutes = new Map<string, any>();
    const missing = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
    try {
      await missing.activate({ dataDir: missingRoot, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: {
        register(route: any) { missingRoutes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {},
      } });
      const result = await runAunCommand(missingRoutes, commandResponse(), ["create", "missing-owner.agentid.cn"]);
      assert.equal(result.statusCode, 400);
      assert.match(result.body.message, /默认 Owner/);
    } finally { await missing.deactivate("stop"); await rm(missingRoot, { recursive: true, force: true }); }
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 命令动态筛选 Agent 并复用 AID 接口完成创建、关联和解绑", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-control-"));
  const routes = new Map<string, any>();
  const requests: Array<{ url: string; method: string; body?: string; signal?: AbortSignal }> = [];
  const timeoutDurations: number[] = [];
  const logs: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalTimeout = AbortSignal.timeout;
  let currentAid = "old.agentid.cn";
  const sdk = {
    AIDStore: class {
      aids: string[] = [];
      async register(aid: string) { this.aids.push(aid); return { ok: true, data: {} }; }
      list() { return { ok: true, data: { identities: this.aids.map((aid) => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    AbortSignal.timeout = ((milliseconds: number) => { timeoutDurations.push(milliseconds); return originalTimeout(milliseconds); }) as typeof AbortSignal.timeout;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined, signal: init?.signal ?? undefined });
      if (url.endsWith("/api/plugins")) return new Response(JSON.stringify({ ok: true, plugins: [
        { id: "qwenwork", displayName: "千问", type: "agent", status: "ready", config: { aid: "leak.agentid.cn" } },
        { id: "stopped", type: "agent", status: "stopped" }, { id: "aun", type: "channel", status: "ready" },
      ] }), { status: 200 });
      if (url.endsWith("/identities")) return new Response(JSON.stringify({ ok: true, bindings: currentAid ? { [currentAid]: "qwenwork" } : {} }), { status: 200 });
      if (url.endsWith("/config")) return new Response(JSON.stringify({ aid: currentAid }), { status: 200 });
      if (init?.method === "PATCH") {
        currentAid = JSON.parse(String(init.body)).aid;
        if (currentAid) (plugin as any).bindings[currentAid] = "qwenwork";
      }
      if (init?.method === "POST" && url.endsWith("/api/plugins/aun/unbind")) delete (plugin as any).bindings[JSON.parse(String(init.body)).aid];
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    await plugin.activate({ dataDir: root, config: {}, logger: { info(message: string, fields?: Record<string, unknown>) { logs.push(JSON.stringify([message, fields])); }, warn(message: string, fields?: Record<string, unknown>) { logs.push(JSON.stringify([message, fields])); }, error(message: string, fields?: Record<string, unknown>) { logs.push(JSON.stringify([message, fields])); } }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: {
      register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {},
    }, runtime: { controlUrl: "http://127.0.0.1:3021" } } as any);
    const agents = await runAunCommand(routes, commandResponse(), ["agents"]);
    assert.deepEqual(agents.body.data, [{ id: "qwenwork", displayName: "千问" }]);
    assert.match(agents.body.message, /qwenwork.*千问/);
    assert.doesNotMatch(JSON.stringify(agents.body), /leak\.agentid\.cn|stopped/);
    const created = await runAunCommand(routes, commandResponse(), ["create", "new.agentid.cn", "--owner", "owner.agentid.cn", "--agent", "qwenwork"]);
    assert.equal(created.body.ok, true);
    assert.equal(created.body.data.created, true);
    assert.equal(created.body.data.agent, "qwenwork");
    assert.doesNotMatch(created.body.message, /old\.agentid\.cn/);
    const bound = await runAunCommand(routes, commandResponse(), ["bind", "new.agentid.cn", "qwenwork"]);
    assert.equal(bound.body.ok, true);
    assert.deepEqual(bound.body.data, { aid: "new.agentid.cn", agent: "qwenwork" });
    const unbound = await runAunCommand(routes, commandResponse(), ["unbind", "new.agentid.cn"]);
    assert.equal(unbound.body.ok, true);
    assert.deepEqual(unbound.body.data, { aid: "new.agentid.cn", agent: "qwenwork" });
    const patches = requests.filter((request) => request.method === "PATCH");
    assert.deepEqual(patches.map(({ url, body }) => [url, JSON.parse(body!) ]), [
      ["http://127.0.0.1:3021/api/plugins/qwenwork/aid", { aid: "new.agentid.cn" }],
      ["http://127.0.0.1:3021/api/plugins/qwenwork/aid", { aid: "new.agentid.cn" }],
    ]);
    assert.ok(requests.every(({ url }) => new URL(url).hostname === "127.0.0.1"));
    assert.ok(requests.every(({ signal }) => signal instanceof AbortSignal));
    assert.deepEqual([...new Set(timeoutDurations)], [5000, 120_000]);
    assert.ok(JSON.stringify(created.body).includes("new.agentid.cn"));
    assert.doesNotMatch(JSON.stringify(created.body), /owner\.agentid\.cn/);
    assert.match(logs.join("\n"), /owner\.agentid\.cn/);
    await plugin.deactivate("stop");
  } finally { globalThis.fetch = originalFetch; AbortSignal.timeout = originalTimeout; await rm(root, { recursive: true, force: true }); }
});

test("AUN 命令将创建后失败标记为部分完成并拒绝无效调用", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-errors-"));
  const routes = new Map<string, any>();
  let registrations = 0;
  let patchCalls = 0;
  let connectionError = "";
  const originalFetch = globalThis.fetch;
  const sdk = {
    AIDStore: class { async register() { registrations++; return { ok: true, data: {} }; } list() { return { ok: true, data: { identities: [] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() { if (connectionError) throw new Error(connectionError); } async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/api/plugins")) return new Response(JSON.stringify({ ok: true, plugins: [{ id: "qwenwork", type: "agent", status: "ready" }] }), { status: 200 });
      if (init?.method === "PATCH") { patchCalls++; return new Response(JSON.stringify({ error: "Agent 配置保存失败" }), { status: 500 }); }
      return new Response(JSON.stringify(String(input).endsWith("/identities") ? { bindings: { "new.agentid.cn": "qwenwork" } } : { aid: "old.agentid.cn" }), { status: 200 });
    }) as typeof fetch;
    await plugin.activate({ dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {} }, runtime: { controlUrl: "http://127.0.0.1:3021" } } as any);
    const invalidAgent = await runAunCommand(routes, commandResponse(), ["create", "new.agentid.cn", "--owner", "owner.agentid.cn", "--agent", "missing"]);
    assert.equal(invalidAgent.statusCode, 400);
    assert.equal(registrations, 0);
    connectionError = "connection failed";
    const disconnected = await runAunCommand(routes, commandResponse(), ["create", "unconnected.agentid.cn", "--owner", "owner.agentid.cn"]);
    assert.equal(disconnected.statusCode, 502);
    assert.equal(disconnected.body.data.created, true);
    assert.equal(disconnected.body.data.connection, "degraded");
    assert.doesNotMatch(JSON.stringify(disconnected.body), /owner\.agentid\.cn/);
    connectionError = "";
    const partial = await runAunCommand(routes, commandResponse(), ["create", "new.agentid.cn", "--owner", "owner.agentid.cn", "--agent", "qwenwork"]);
    assert.equal(partial.statusCode, 502);
    assert.equal(partial.body.ok, false);
    assert.equal(partial.body.data.created, true);
    assert.equal(patchCalls, 1);
    assert.deepEqual(partial.body.data.bindingState, { aunAids: ["new.agentid.cn"], agentAid: "old.agentid.cn" });
    const failedBind = await runAunCommand(routes, commandResponse(), ["bind", "existing.agentid.cn", "qwenwork"]);
    assert.equal(failedBind.statusCode, 502);
    assert.deepEqual(failedBind.body.data.bindingState, { aunAids: ["new.agentid.cn"], agentAid: "old.agentid.cn" });
    (plugin as any).bindings["new.agentid.cn"] = "qwenwork";
    const unbound = await runAunCommand(routes, commandResponse(), ["unbind", "new.agentid.cn"]);
    assert.equal(unbound.statusCode, 200);
    assert.deepEqual((await plugin.health()).details?.bindings, {});
    assert.equal(patchCalls, 2, "解绑 AUN 映射不得改写 Agent 全局配置");
    const malformed = await runAunCommand(routes, commandResponse(), ["unknown"]);
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.body.ok, false);
    const invalidJson = commandResponse();
    await routes.get(`POST ${commandPath}`)(rawCommandRequest("{"), invalidJson);
    assert.equal(invalidJson.statusCode, 400);
    assert.deepEqual(invalidJson.body, { ok: false, message: "命令请求 JSON 格式无效" });
    for (const body of [{ protocolVersion: 2, argv: ["status"] }, { protocolVersion: 1, argv: ["status", 42] }]) {
      const invalidRequest = commandResponse();
      await routes.get(`POST ${commandPath}`)(commandRequest(body), invalidRequest);
      assert.equal(invalidRequest.statusCode, 400);
      assert.deepEqual(invalidRequest.body, { ok: false, message: "命令请求格式无效" });
    }
    await plugin.deactivate("stop");
  } finally { globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }); }
});

test("AUN agents 与关联命令在缺少 controlUrl 时返回结构化错误", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-no-control-"));
  const routes = new Map<string, any>();
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: [] } }; } close() {} }, AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {} } });
    for (const argv of [["agents"], ["bind", "valid.agentid.cn", "qwenwork"]]) {
      const result = await runAunCommand(routes, commandResponse(), argv);
      assert.equal(result.statusCode, 502);
      assert.equal(result.body.ok, false);
      assert.match(result.body.message, /controlUrl/);
    }
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 拒绝非回环 controlUrl 且不发起网络请求", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-remote-control-"));
  const routes = new Map<string, any>();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: [] } }; } close() {} }, AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    globalThis.fetch = (async () => { fetchCalls++; throw new Error("非预期网络请求"); }) as typeof fetch;
    await plugin.activate({ dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {} }, runtime: { controlUrl: "http://example.com" } } as any);
    const result = await runAunCommand(routes, commandResponse(), ["agents"]);
    assert.equal(result.statusCode, 502);
    assert.equal(result.body.ok, false);
    assert.match(result.body.message, /回环地址/);
    assert.equal(fetchCalls, 0);
    await plugin.deactivate("stop");
  } finally { globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }); }
});

test("AUN agents 拒绝控制 API 的无效 JSON 响应", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-cli-bad-control-json-"));
  const routes = new Map<string, any>();
  const originalFetch = globalThis.fetch;
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: [] } }; } close() {} }, AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    globalThis.fetch = (async () => new Response("not json", { status: 200 })) as typeof fetch;
    await plugin.activate({ dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => undefined; }, unregister() {} }, runtime: { controlUrl: "http://127.0.0.1:3021" } } as any);
    const result = await runAunCommand(routes, commandResponse(), ["agents"]);
    assert.equal(result.statusCode, 502);
    assert.equal(result.body.ok, false);
    assert.match(result.body.message, /JSON 无效/);
    await plugin.deactivate("stop");
  } finally { globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }); }
});

test("AUN 插件直接从本地 keystore 连接 AID", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-local-connect-"));
  const dataDir = join(root, "state", "aun");
  const aunPath = join(root, "aun-home");
  const before = process.env.EVOLCORE_HOME;
  const connects: string[] = [];
  const subscriptions: string[] = [];
  const sdk = {
    AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: "existing.agentid.cn" }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class {
      constructor(private aid: string) {}
      on(event: string) { subscriptions.push(`${this.aid}:${event}`); return { unsubscribe() {} }; }
      async connect() { connects.push(this.aid); }
      async close() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    process.env.EVOLCORE_HOME = aunPath;
    await plugin.activate({ dataDir, config: { created_aids: ["existing.agentid.cn"], bindings: { "existing.agentid.cn": "workbuddy" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    assert.deepEqual(connects, ["existing.agentid.cn"]);
    assert.deepEqual(subscriptions, ["existing.agentid.cn:owned_agentmd.changed", "existing.agentid.cn:message.received"]);
    assert.deepEqual(await plugin.identity.list(), { evolcore: [], muAgentBridge: ["existing.agentid.cn"], localMuAgentBridge: [] });
    await plugin.deactivate("stop");
  } finally {
    if (before === undefined) delete process.env.EVOLCORE_HOME; else process.env.EVOLCORE_HOME = before;
    await rm(root, { recursive: true, force: true });
  }
});

test("未绑定的本地发送身份被动收取认证回包，但不路由普通聊天", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-unbound-reply-"));
  const aunPath = join(root, "aun-home");
  const aid = "unbound-sender.agentid.cn", peerAid = "remote.agentid.cn", requestId = "request-unbound-1";
  const before = process.env.EVOLCORE_HOME;
  let handler: ((payload: unknown) => void | Promise<void>) | undefined;
  let routed = 0;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid }] } }; }
      load(value: string) { return { ok: true, data: { aid: value } }; }
      close() {}
    },
    AUNClient: class {
      on(event: string, callback: (payload: unknown) => void | Promise<void>) {
        if (event === "message.received") handler = callback;
        return { unsubscribe() { if (event === "message.received") handler = undefined; } };
      }
      async connect() {}
      async close() {}
      async call() { assert.ok(handler, "发送前要订阅回包"); return { status: "accepted" }; }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => { routed++; } } });
  try {
    process.env.EVOLCORE_HOME = aunPath;
    await plugin.activate({ dataDir: root, config: { created_aids: [aid] }, logger: { info() {}, warn() {}, error() {} },
      callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } } as any);
    assert.equal(await (plugin as any).connectAid(aid), undefined);
    assert.equal(handler, undefined);
    const port = (plugin as any).cliPeerMessaging;
    await port.send({ selfAid: aid, peerAid, requestId,
      payload: { type: "text", text: "请求", request_id: requestId, thread_id: "thread-unbound" } });
    assert.ok(handler, "未绑定本地身份仍需订阅 AUN 回包");
    await receiveAunMessage(plugin, handler!, { encrypted: true, from: peerAid, to: aid, message_id: "ordinary-unbound-1",
      payload: { type: "text", request_id: requestId, thread_id: "thread-unbound", text: "不要把普通消息当回包" } });
    assert.equal((await port.query({ selfAid: aid, peerAid, requestId })).response, undefined);
    await receiveAunMessage(plugin, handler!, { encrypted: true, from: peerAid, to: aid, message_id: "reply-unbound-1",
      payload: { type: "text", role: "reply", request_id: requestId, thread_id: "thread-unbound", reply_state: "completed", text: "完成" } });
    assert.equal((await port.query({ selfAid: aid, peerAid, requestId })).status, "completed");
    assert.equal(routed, 0);
  } finally {
    await plugin.deactivate("stop");
    if (before === undefined) delete process.env.EVOLCORE_HOME; else process.env.EVOLCORE_HOME = before;
    await rm(root, { recursive: true, force: true });
  }
});

test("AUN 设置页及身份接口由插件注册并随停用注销", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-management-"));
  const routes = new Map<string, any>();
  const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: [{ aid: "external.agentid.cn" }] } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} }, AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { owner_aid: "owner.agentid.cn", bindings: { "external.agentid.cn": "qwenwork" } }, logger: { info(message, fields) { logs.push({ message, fields }); }, warn(message, fields) { logs.push({ message, fields }); }, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: {
      register(route: any) { routes.set(`${route.method} ${route.path}`, route.handler); return () => routes.delete(`${route.method} ${route.path}`); }, unregister() {},
    } });
    assert.ok(routes.has("GET /abweb/channels/aun"));
    assert.ok(routes.has("GET /api/plugins/aun/identities"));
    assert.ok(routes.has("POST /api/plugins/aun/bind"));
    assert.ok(routes.has("POST /api/plugins/aun/settings"));
    const response: any = { statusCode: 0, setHeader() {}, end(value: string) { this.body = value; } };
    await routes.get("GET /abweb/channels/aun")({ url: "/abweb/channels/aun" }, response);
    assert.equal(response.statusCode, 200);
    assert.match(String(response.body), /AUN 身份/);
    await routes.get("GET /api/plugins/aun/identities")({}, response);
    assert.ok(!Object.hasOwn(JSON.parse(response.body).groups, "evolcore"));
    assert.deepEqual(JSON.parse(response.body).bindingTimes, {});
    const identityLogs = logs.filter(({ message }) => message.startsWith("AUN 身份列表"));
    assert.deepEqual(identityLogs.map(({ message }) => message), ["AUN 身份列表请求开始", "AUN 身份列表阶段开始", "AUN 身份列表阶段完成", "AUN 身份列表请求完成"]);
    const requestId = identityLogs[0].fields?.requestId;
    assert.ok(typeof requestId === "string");
    assert.ok(identityLogs.every(({ fields }) => fields?.requestId === requestId));
    assert.equal(identityLogs[2].fields?.stage, "本地密钥库枚举");
    assert.equal(identityLogs[2].fields?.identityCount, 1);
    await routes.get("POST /api/plugins/aun/settings")((async function* () { yield Buffer.from(JSON.stringify({ allow_from: "peer.agentid.cn", aun_path: "" })); })(), response);
    const saved = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
    assert.equal(saved.owner_aid, "owner.agentid.cn");
    assert.deepEqual(saved.bindings, {});
    assert.equal(saved.agent_plugin, undefined);
    await plugin.deactivate("stop");
    assert.equal(routes.size, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 启动只连接显式绑定身份，旧 identities 不接管共享密钥库", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-explicit-only-"));
  const connected: string[] = [];
  const closed: string[] = [];
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: ["selected.agentid.cn", "external.agentid.cn"].map(aid => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class {
      constructor(private aid: string) {}
      on() { return { unsubscribe() {} }; }
      async connect() { connected.push(this.aid); }
      async close() { closed.push(this.aid); }
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["selected.agentid.cn"], aid: "external.agentid.cn", identities: ["external.agentid.cn"], bindings: { "selected.agentid.cn": "workbuddy" } }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    assert.deepEqual(connected, ["selected.agentid.cn"]);
    assert.ok((await plugin.identity.list()).localMuAgentBridge?.includes("external.agentid.cn"));
    await plugin.identity.unbind!("workbuddy", "selected.agentid.cn", 26107);
    assert.deepEqual(closed, ["selected.agentid.cn"]);
    assert.deepEqual((await plugin.health()).details?.bindings, {});
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("独立身份库内未由本工程创建的 AID 仅列为本地身份", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-origin-"));
  const dataDir = join(root, "aun"); await mkdir(dataDir);
  const storeIds = ["doubao-lih.agentid.cn", "dshlihui.agentid.cn", "external.agentid.cn"];
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: storeIds.map((aid) => ({ aid })) } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} async call() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    // 连接行为不改变创建来源。
    assert.deepEqual(await plugin.identity.list(), { evolcore: [], muAgentBridge: [], localMuAgentBridge: ["doubao-lih.agentid.cn", "dshlihui.agentid.cn", "external.agentid.cn"] });
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 独立身份库区分本工程创建和本地未关联身份", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-origin-groups-"));
  const dataDir = join(root, "aun"); await mkdir(dataDir);
  await writeFile(join(root, "created-aids.json"), JSON.stringify(["legacy.agentid.cn"]));
  const storeIds = ["created.agentid.cn", "legacy.agentid.cn", "shared.agentid.cn"];
  const subscriptions: string[] = [];
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: storeIds.map((aid) => ({ aid })) } }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      close() {}
    },
    AUNClient: class { constructor(private aid: string) {} on() { subscriptions.push(this.aid); return { unsubscribe() {} }; } async connect() {} async close() {} async call() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir, config: { created_aids: ["created.agentid.cn"] }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    assert.deepEqual(await plugin.identity.list(), { evolcore: [], muAgentBridge: ["created.agentid.cn", "legacy.agentid.cn"], localMuAgentBridge: ["shared.agentid.cn"] });
    assert.deepEqual(subscriptions, []);
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("显式 AUN_HOME 独立身份库可列出本地 AID 但不自动连接", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-keystore-"));
  const dataDir = join(root, "aun"); await mkdir(dataDir);
  const storeIds = ["devwin.agentid.cn", "qwenwork.agentid.cn"];
  const clients: unknown[] = [];
  const sdk = { AIDStore: class { list() { return { ok: true, data: { identities: storeIds.map((aid) => ({ aid })) } }; } load(aid: string) { return { ok: true, data: { aid } }; } close() {} },
    AUNClient: class { constructor() { clients.push(this); } on() { return { unsubscribe() {} }; } async connect() {} async close() {} async call() {} } } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    // 未配置 aun_path 时使用独立身份库（AUN_HOME）
    process.env.AUN_HOME = root;
    try {
      await plugin.activate({ dataDir, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
      assert.equal((plugin as any).path(), root);
      // 独立身份库中的身份可见，但未手动绑定时不建立连接。
      assert.deepEqual((await plugin.identity.list()).localMuAgentBridge, ["devwin.agentid.cn", "qwenwork.agentid.cn"]);
      assert.equal(clients.length, 0);
    } finally { delete process.env.AUN_HOME; }
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 插件注册 AID 并将加密回复发回来源 Peer", async () => {
  const calls: string[] = [];
  const registerInputs: unknown[] = [];
  let registration: { ok: boolean; data?: Record<string, unknown>; error?: { message: string } } = { ok: true, data: {} };
  let loadOk = true;
  let connectError = "";
  let loadFailAid = "";
  const clients: Array<{ handler?: (payload: unknown) => Promise<void>; emit(payload: unknown): Promise<void> | undefined }> = [];
  const registered: string[] = [];
  const sdk = {
    AIDStore: class {
      registered = registered;
      async register(input: string, options: unknown) { registerInputs.push({ aid: input, options }); calls.push(`register:${input}`); (this as any).registered.push(input); return registration; }
      load(aid: string) { return !loadOk || aid === loadFailAid || aid === "owner.agentid.pub" ? { ok: false, error: { message: "本地身份不存在" } } : { ok: true, data: { aid } }; }
      list() { return { ok: true, data: { identities: (this as any).registered.concat(loadOk ? ["offline-store.agentid.cn"] : []).map((aid: string) => ({ aid })) } }; }
      close() { calls.push("store.close"); }
    },
    AUNClient: class {
      constructor() { const current = this as unknown as (typeof clients)[number]; current.emit = async payload => { if (current.handler) await receiveAunMessage(plugin, current.handler, payload); }; clients.push(current); }
      on(_event: string, handler: (payload: unknown) => Promise<void>) { (this as any).handler = handler; return { unsubscribe() {} }; }
      async connect() { calls.push("client.connect"); if (connectError) throw new Error(connectError); }
      async close() { calls.push("client.close"); }
      async call(method: string, params: { to: string; encrypt: boolean }) { calls.push(`${method}:${params.to}:${params.encrypt}`); return { status: "delivered" }; }
    },
  } as unknown as AunSdk;
  const received: ChannelMessage[] = [];
  const root = await mkdtemp(join(tmpdir(), "aun-plugin-"));
  const routes: any[] = [];
  const plugin = new AunPlugin({ sdk, ingress: { publish: async (message) => { received.push(message); } } });
  try {
    await plugin.activate({
      dataDir: root, config: { created_aids: ["offline-store.agentid.cn", "not-in-store.agentid.cn"] }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready",
      http: { register(route: unknown) { routes.push(route); return () => undefined; }, unregister() {} },
    });
    const route = routes[0];
    const response: any = { end(value: string) { this.body = JSON.parse(value); }, setHeader() {}, statusCode: 0 };
    const request = (async function* () { yield Buffer.from('{"aid":"bridge.agentid.pub","owner_aid":"owner.agentid.pub"}'); })();
    await route.handler(request, response);
    assert.equal(response.statusCode, 201);
    assert.deepEqual(registerInputs[0], { aid: "bridge.agentid.pub", options: { type: "agent", owner: "owner.agentid.pub" } });
    const savedConfig = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
    assert.equal(savedConfig.aid, "bridge.agentid.pub");
    assert.equal(savedConfig.owner_aid, "owner.agentid.pub");
    const second = (async function* () { yield Buffer.from('{"aid":"second.agentid.pub","owner_aid":"owner.agentid.pub"}'); })();
    await route.handler(second, response);
    assert.equal(response.statusCode, 201);
    // 只有显式创建的 bridge、second 建立连接，尚未订阅消息。
    assert.equal(clients.length, 2);
    // 本工程创建记录中的 AID 可直接绑定，不调用 ec。
    await (plugin as any).identity.bind("dsh", "bridge.agentid.pub", 26107);
    const boundAt = JSON.parse(await readFile(join(root, "config.json"), "utf8")).binding_times["bridge.agentid.pub"];
    assert.ok(Number.isFinite(Date.parse(boundAt)));
    // 首次绑定本工程旧身份时才建立连接并订阅消息。
    await (plugin as any).identity.bind("doubao", "offline-store.agentid.cn", 26107);
    assert.ok(JSON.parse(await readFile(join(root, "config.json"), "utf8")).bindings["offline-store.agentid.cn"]);
    assert.equal(clients.length, 3);
    // bridge 是本次显式创建的第一个客户端。
    const bridgeClient = clients[0];
    await bridgeClient.emit({ from: "peer.agentid.pub", message_id: "m1", payload: { text: "你好" } });
    assert.equal(received[0].agentPlugin, "dsh");
    await received[0].reply("收到");
    assert.ok(calls.includes("message.send:peer.agentid.pub:true"));
    await bridgeClient.emit({ from: "peer.agentid.pub", payload: { text: "无 ID 消息一" } });
    await bridgeClient.emit({ from: "peer.agentid.pub", payload: { text: "无 ID 消息二" } });
    assert.equal(received.length, 3);
    await bridgeClient.emit({ from: "peer.agentid.pub", message_id: "m1", payload: { text: "重复消息" } });
    assert.equal(received.length, 3);
    await plugin.deactivate("stop");
    assert.equal(calls.filter((call) => call === "client.close").length, 3);
    assert.equal(calls.at(-1), "store.close");
    await plugin.activate({ dataDir: root, config: JSON.parse(await readFile(join(root, "config.json"), "utf8")), logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    // 重启后只恢复两个显式绑定的身份。
    assert.equal(clients.length, 5);
    const health = await plugin.health();
    // 未绑定的 second 不恢复连接。
    assert.deepEqual([...(health.details?.aids as string[])].sort(), ["bridge.agentid.pub", "offline-store.agentid.cn"]);
    assert.deepEqual(health.details?.bindings, { "bridge.agentid.pub": "dsh", "offline-store.agentid.cn": "doubao" });
    await routes.find((entry) => entry.path === "/api/plugins/aun/identities").handler({}, response);
    assert.equal(response.body.bindingTimes["bridge.agentid.pub"], boundAt);
    await assert.rejects(plugin.identity.bind("dsh", "bad", 26107), /AID 格式无效/);
    await routes.find((entry) => entry.path === "/api/plugins/aun/identities").handler({}, response);
    assert.equal(response.body.bindingTimes["bridge.agentid.pub"], boundAt);
    registration = { ok: true, data: {} };
    assert.deepEqual(await plugin.identity.create("pending.agentid.pub", "owner.agentid.pub"), { aid: "pending.agentid.pub", status: "已创建", connection: "ready", directorySync: { status: "not_synced", error: "当前 AUN SDK 不支持新协议归属核验，请升级 AUN 插件" } });
    assert.deepEqual(registerInputs.at(-1), { aid: "pending.agentid.pub", options: { type: "agent", owner: "owner.agentid.pub" } });
    assert.ok(calls.includes("register:pending.agentid.pub"));
    assert.equal((await plugin.health()).details?.aids instanceof Array, true);
    connectError = "no trusted roots available for auth certificate verification";
    assert.deepEqual(await plugin.identity.create("unconnected.agentid.pub", "owner.agentid.pub"), { aid: "unconnected.agentid.pub", status: "已创建", connection: "degraded", connectionError: connectError, directorySync: { status: "not_synced", error: "Owner AID 不在本地密钥库，AID 已创建但无法同步 Owner 名录" } });
    connectError = "";
    registration = { ok: false, error: { message: "注册失败" } };
    await assert.rejects(plugin.identity.create("failed.agentid.pub", "owner.agentid.pub"), /注册失败/);
    registration = { ok: true, data: {} }; loadOk = false;
    await assert.rejects(plugin.identity.create("missing.agentid.pub", "owner.agentid.pub"), /本地身份不存在/);
    // 断开的 AID 不能关联。
    loadFailAid = "not-in-store.agentid.cn";
    await assert.rejects(plugin.identity.bind("dsh", "not-in-store.agentid.cn", 26107), /不能关联/);
    loadFailAid = "";
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("AUN 创建 AID 后将其加入 Owner 名录并保留已有联系人", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-owner-directory-"));
  const ownerAid = "owner.agentid.cn";
  const path = "/data/directories/v2/contacts.json";
  const original: Record<string, any> = {
    schema_version: 2, scope: "contacts", source_revision: "old", source_observed_at_ms: 1, updated_at_ms: 1,
    owner: { aid: ownerAid, name: "Owner", agent_md_signed_at: null },
    entries: [{ aid: "existing.agentid.cn", name: "已有联系人", remark: "", agent_md_signed_at: null, owner_aid: ownerAid, type: "agent" }],
    total: 1, groups: [], group_total: 0, blocked_aids: [],
  };
  original.content_digest = directoryTestDigest(original);
  let document = Buffer.from(JSON.stringify(original));
  const writes: Array<{ path: string; text: string; options: Record<string, unknown> }> = [];
  const storage = {
    async stat(target: string, options: Record<string, unknown>) { assert.equal(target, path); assert.equal(options.owner, ownerAid); return { version: 7 }; },
    async readBytes() { return new Uint8Array(document); },
    async writeBytes(target: string, bytes: Uint8Array, options: Record<string, unknown>) {
      writes.push({ path: target, text: Buffer.from(bytes).toString("utf8"), options });
      document = Buffer.from(bytes);
      return { version: 8 };
    },
    lowlevel: { async createShareLink() { return {}; } },
  };
  const registered: string[] = [];
  const sdk = {
    AIDStore: class {
      async register(aid: string) { registered.push(aid); return { ok: true, data: {} }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      list() { return { ok: true, data: { identities: [ownerAid, ...registered].map(aid => ({ aid })) } }; }
      async resolve(aid: string) { return { ok: true, data: {
        agent_md: { aid, content: `---\naid: ${aid}\ntype: agent\nowner: ${ownerAid}\nownership:\n  statement:\n    owner_aid: ${ownerAid}\n    sub_aid: ${aid}\n---\n`, verification: { status: "verified" } },
        ownership: { status: "consensus", sub_aid: aid, owner_aid: ownerAid, cached: false },
      } }; }
      close() {}
    },
    AUNClient: class {
      storage = storage;
      on() { return { unsubscribe() {} }; }
      async connect() {}
      async checkOwnershipConsensus() { return { status: "consensus" }; }
      async close() {}
      async call() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    const result = await plugin.identity.create("new-agent.agentid.cn", ownerAid);
    assert.equal(result.directorySync?.status, "synced");
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].options, { owner: ownerAid, bucket: "default", contentType: "application/json", overwrite: true, expectedVersion: 7 });
    const saved = JSON.parse(writes[0].text);
    assert.deepEqual(saved.entries.map((entry: any) => entry.aid), ["existing.agentid.cn", "new-agent.agentid.cn"]);
    assert.deepEqual(saved.entries[1], { aid: "new-agent.agentid.cn", name: "new-agent.agentid.cn", remark: "", agent_md_signed_at: null, owner_aid: ownerAid, ownership_status: "owned", type: "agent", allow_pa_use: true });
    assert.equal(saved.total, 2);
    assert.equal(saved.content_digest, directoryTestDigest(saved));
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("SDK 缺少归属核验接口时保留已创建 AID 并报告实际原因", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-owner-directory-missing-owner-"));
  let registered = false;
  const sdk = {
    AIDStore: class {
      async register() { registered = true; return { ok: true, data: {} }; }
      load(aid: string) { return aid === "new-agent.agentid.cn" && registered ? { ok: true, data: { aid } } : { ok: false, error: { message: "本地身份不存在" } }; }
      list() { return { ok: true, data: { identities: registered ? [{ aid: "new-agent.agentid.cn" }] : [] } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: {}, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    const result = await plugin.identity.create("new-agent.agentid.cn", "owner.agentid.cn");
    assert.equal(result.connection, "ready");
    assert.equal(result.directorySync?.status, "not_synced");
    assert.match(result.directorySync?.error ?? "", /不支持新协议归属核验/);
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Owner 名录缺失时按 0 版本创建符合协议的 contacts.json", async () => {
  const ownerAid = "owner.agentid.cn";
  let saved: Record<string, any> | undefined;
  const writes: Array<Record<string, unknown>> = [];
  const storage = {
    async stat() { throw Object.assign(new Error("not found"), { code: "ENOENT" }); },
    async readBytes() { throw new Error("不应读取不存在的对象"); },
    async mkdir(path: string, options: Record<string, unknown>) { assert.equal(path, "/data/directories/v2"); assert.equal(options.parents, true); },
    async writeBytes(path: string, bytes: Uint8Array, options: Record<string, unknown>) {
      writes.push({ path, ...options });
      saved = JSON.parse(Buffer.from(bytes).toString("utf8"));
      return { version: 1 };
    },
  };
  assert.deepEqual(await addOwnerContact(storage as any, "new-agent.agentid.cn", ownerAid, 100), { status: "synced" });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { path: OWNER_CONTACTS_PATH, owner: ownerAid, bucket: "default", contentType: "application/json", overwrite: false, expectedVersion: 0 });
  assert.equal(saved?.schema_version, 2);
  assert.equal(saved?.scope, "contacts");
  assert.equal(saved?.owner.aid, ownerAid);
  assert.deepEqual(saved?.entries[0], { aid: "new-agent.agentid.cn", name: "new-agent.agentid.cn", remark: "", agent_md_signed_at: null, owner_aid: ownerAid, ownership_status: "owned", type: "agent", allow_pa_use: true });
  assert.equal(saved?.content_digest, directoryTestDigest(saved!));
});

test("重复加入 Owner 联系人时保留用户关闭的 PA 权限和备注", async () => {
  const ownerAid = "owner.agentid.cn";
  const directory: Record<string, any> = {
    schema_version: 3, scope: "contacts", source_revision: "existing", source_observed_at_ms: 1, updated_at_ms: 1,
    owner: { aid: ownerAid, name: "Owner" },
    entries: [{ aid: "existing.agentid.cn", name: "已有联系人", remark: "用户备注", agent_md_signed_at: null, owner_aid: ownerAid, type: "agent", allow_pa_use: false }],
    total: 1, groups: [], group_total: 0, blocked_aids: [],
  };
  directory.content_digest = directoryTestDigest(directory);
  let writes = 0;
  const storage = {
    async stat() { return { version: 2 }; },
    async readBytes() { return Buffer.from(JSON.stringify(directory)); },
    async writeBytes() { writes++; return { version: 3 }; },
  };
  assert.deepEqual(await addOwnerContact(storage as any, "existing.agentid.cn", ownerAid), { status: "synced" });
  assert.equal(writes, 0);
  assert.equal(directory.entries[0].allow_pa_use, false);
  assert.equal(directory.entries[0].remark, "用户备注");
});

test("Owner 名录读取失败时不降级为 0 版本覆盖", async () => {
  let writes = 0;
  const storage = {
    async stat() { return { version: 5 }; },
    async readBytes() { throw Object.assign(new Error("对象读取失败"), { code: "ENOENT" }); },
    async mkdir() { throw new Error("不应创建目录"); },
    async writeBytes() { writes++; return { version: 1 }; },
  };
  await assert.rejects(addOwnerContact(storage as any, "new-agent.agentid.cn", "owner.agentid.cn"), /对象读取失败/);
  assert.equal(writes, 0);
});

test("Owner 名录写入超时但回读确认联系人已存在时视为成功", async () => {
  const ownerAid = "owner.agentid.cn";
  let current: Record<string, any> = {
    schema_version: 2, scope: "contacts", source_revision: "old", source_observed_at_ms: 1, updated_at_ms: 1,
    owner: { aid: ownerAid, name: "Owner" }, entries: [], total: 0, groups: [], group_total: 0, blocked_aids: [],
  };
  current.content_digest = directoryTestDigest(current);
  const storage = {
    async stat() { return { version: 3 }; },
    async readBytes() { return Buffer.from(JSON.stringify(current)); },
    async writeBytes(_path: string, bytes: Uint8Array) {
      current = JSON.parse(Buffer.from(bytes).toString("utf8"));
      throw new Error("连接超时，写入结果未知");
    },
  };
  assert.deepEqual(await addOwnerContact(storage as any, "new-agent.agentid.cn", ownerAid), { status: "synced" });
  assert.equal(current.entries[0].aid, "new-agent.agentid.cn");
});

test("Owner 名录版本冲突后重读并保留并发新增的联系人", async () => {
  const ownerAid = "owner.agentid.cn";
  let current: Record<string, any> = {
    schema_version: 2, scope: "contacts", source_revision: "old", source_observed_at_ms: 1, updated_at_ms: 1,
    owner: { aid: ownerAid, name: "Owner", agent_md_signed_at: null },
    entries: [{ aid: "existing.agentid.cn", name: "已有联系人", remark: "", agent_md_signed_at: null, owner_aid: ownerAid, type: "agent" }],
    total: 1, groups: [], group_total: 0, blocked_aids: [],
  };
  current.content_digest = directoryTestDigest(current);
  let version = 4;
  let writes = 0;
  const storage = {
    async stat() { return { version }; },
    async readBytes() { return Buffer.from(JSON.stringify(current)); },
    async writeBytes(_path: string, bytes: Uint8Array, options: Record<string, unknown>) {
      writes++;
      assert.equal(options.expectedVersion, version);
      if (writes === 1) {
        current.entries.push({ aid: "concurrent.agentid.cn", name: "并发联系人", remark: "", agent_md_signed_at: null, owner_aid: ownerAid, type: "agent" });
        current.total = current.entries.length;
        current.content_digest = directoryTestDigest(current);
        version++;
        throw Object.assign(new Error("version conflict"), { code: "ECONFLICT" });
      }
      current = JSON.parse(Buffer.from(bytes).toString("utf8"));
      return { version: ++version };
    },
  };
  assert.deepEqual(await addOwnerContact(storage as any, "new-agent.agentid.cn", ownerAid, 200), { status: "synced" });
  assert.equal(writes, 2);
  assert.deepEqual(current.entries.map((entry: Record<string, any>) => entry.aid), ["existing.agentid.cn", "concurrent.agentid.cn", "new-agent.agentid.cn"]);
  assert.equal(current.content_digest, directoryTestDigest(current));
});

function directoryTestDigest(value: Record<string, any>): string {
  const canonical = (input: unknown): string => {
    if (input === null || typeof input !== "object") return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map(canonical).join(",")}]`;
    const record = input as Record<string, unknown>;
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  };
  const payload: Record<string, unknown> = { entries: value.entries, groups: value.groups, blocked_aids: value.blocked_aids };
  if (value.owner !== undefined) payload.owner = value.owner;
  if (value.personal_assistant !== undefined) payload.personal_assistant = value.personal_assistant;
  return createHash("sha256").update(canonical(payload)).digest("hex");
}

test("AUN 创建前使用固定信任根，不信任 Gateway 返回的 CA 链", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-root-ca-"));
  const aunPath = join(root, "aun-home");
  const dataDir = join(root, "state", "aun");
  await mkdir(dataDir, { recursive: true });
  const events: string[] = [];
  const storeOptions: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  const sdk = {
    GatewayDiscovery: class {
      async discover(url: string) { events.push(`discover:${url}`); return "wss://gateway.example/aun"; }
    },
    AIDStore: class {
      constructor(options: Record<string, unknown>) { storeOptions.push(options); events.push("store.new"); }
      async register() {
        events.push("register");
        return storeOptions.at(-1)?.rootCaPath ? { ok: true, data: {} } : { ok: false, error: { message: "no trusted roots available for auth certificate verification" } };
      }
      load(aid: string) { events.push(`load:${String(storeOptions.at(-1)?.rootCaPath ?? "")}`); return { ok: true, data: { aid } }; }
      list() { return { ok: true, data: { identities: [] } }; }
      close() { events.push("store.close"); }
    },
    AUNClient: class {
      on() { return { unsubscribe() {} }; }
      async connect() { events.push("client.connect"); }
      async close() {}
      async call() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    globalThis.fetch = (async (input: unknown, options?: RequestInit) => {
      fetchCalls++;
      assert.ok(options?.signal instanceof AbortSignal);
      events.push(`fetch:${String(input)}`);
      return { ok: true, text: async () => "-----BEGIN CERTIFICATE-----\nFAKE-CA\n-----END CERTIFICATE-----\n" } as Response;
    }) as typeof fetch;
    await plugin.activate({ dataDir, config: { aun_path: aunPath }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    const result = await plugin.identity.create("new.agentid.cn", "lihui7.agentid.cn");
    assert.equal(result.connection, "ready");
    assert.equal(fetchCalls, 0);
    assert.equal(storeOptions.length, 2);
    assert.equal(storeOptions[1].rootCaPath, join(dataDir, "CA", "root", "root.crt"));
    assert.ok(events.indexOf("register") > events.indexOf("store.close"));
    assert.ok(events.indexOf("store.new", 1) < events.indexOf("client.connect"));
    const rootCert = new X509Certificate(await readFile(join(dataDir, "CA", "root", "root.crt"), "utf8"));
    assert.equal(rootCert.subject, "CN=AUN Root CA\nO=AgentUnion");
    assert.equal(rootCert.fingerprint256, "DD:09:E9:FD:31:6C:42:DC:7D:F3:5C:98:9C:2C:76:3A:A1:88:D8:4C:9C:C9:FC:D4:2E:A3:10:A2:62:1E:C5:45");
    await plugin.deactivate("stop");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test("显式配置的信任根不存在时拒绝创建", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-root-ca-timeout-"));
  const dataDir = join(root, "state", "aun");
  await mkdir(dataDir, { recursive: true });
  let registrations = 0;
  const sdk = {
    AIDStore: class {
      async register() { registrations++; return { ok: true, data: {} }; }
      load(aid: string) { return { ok: true, data: { aid } }; }
      list() { return { ok: true, data: { identities: [] } }; }
      close() {}
    },
    AUNClient: class { on() { return { unsubscribe() {} }; } async connect() {} async close() {} },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir, config: { aun_path: join(root, "aun-home"), root_ca_path: join(root, "custom-root.crt") }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    await assert.rejects(plugin.identity.create("missing-root.agentid.cn", "lihui7.agentid.cn"), /配置的 AUN 根证书文件不存在/);
    assert.equal(registrations, 0);
    await plugin.deactivate("stop");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("启动时为已创建 AID 安装固定信任根后连接", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-existing-root-ca-"));
  const dataDir = join(root, "state", "aun");
  const aunPath = join(root, "aun-home");
  await mkdir(dataDir, { recursive: true });
  const storeOptions: Array<Record<string, unknown>> = [];
  const events: string[] = [];
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  const sdk = {
    AIDStore: class {
      constructor(options: Record<string, unknown>) { storeOptions.push(options); }
      load(aid: string) { return { ok: true, data: { aid } }; }
      list() { return { ok: true, data: { identities: [{ aid: "previous.agentid.cn" }] } }; }
      close() { events.push("store.close"); }
    },
    AUNClient: class {
      on() { return { unsubscribe() {} }; }
      async connect() { events.push("client.connect"); }
      async close() {}
    },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    globalThis.fetch = (async () => { fetchCalls++; throw new Error("不应从 Gateway 下载信任根"); }) as typeof fetch;
    await plugin.activate({ dataDir, config: { created_aids: ["previous.agentid.cn"], aid: "previous.agentid.cn", identities: ["previous.agentid.cn"], bindings: { "previous.agentid.cn": "workbuddy" }, aun_path: aunPath }, logger: { info() {}, warn() {}, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
    assert.equal(storeOptions.length, 2);
    assert.equal(storeOptions[1].rootCaPath, join(dataDir, "CA", "root", "root.crt"));
    assert.deepEqual(events, ["store.close", "client.connect"]);
    assert.equal(fetchCalls, 0);
    const rootCert = new X509Certificate(await readFile(join(dataDir, "CA", "root", "root.crt"), "utf8"));
    assert.equal(rootCert.fingerprint256, "DD:09:E9:FD:31:6C:42:DC:7D:F3:5C:98:9C:2C:76:3A:A1:88:D8:4C:9C:C9:FC:D4:2E:A3:10:A2:62:1E:C5:45");
    assert.deepEqual((await plugin.health()).details?.aids, ["previous.agentid.cn"]);
    await plugin.deactivate("stop");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test("AUN 已发送进度后 Agent 失败仍向原 peer 返回最终具体错误并记录关联字段", async () => {
  await withAunAttachmentPlugin(async (receive, sent, _storage, logs) => {
    await receive({ from: "peer.agentid.cn", message_id: "progress-failed", payload: { text: "制作 PDF", thread_id: "topic-errors" } });
    assert.equal(sent.length, 2);
    assert.match(sent[1].payload.text, /WORKBUDDY_ARTIFACT_READ_FAILED.*ENOENT/);
    const details = logs.join("\n");
    for (const value of ["local.agentid.cn", "peer.agentid.cn", "progress-failed", "topic-errors", "qwenwork"]) assert.ok(details.includes(value), value);
  }, async message => {
    await message.reply("PDF 正在生成");
    throw new Error("WORKBUDDY_ARTIFACT_READ_FAILED：读取最终产物失败：ENOENT");
  });
});

test("AUN 文件上传失败明确标出 FS 阶段和系统错误码", async () => {
  await withAunAttachmentPlugin(async (receive, sent, storage, logs) => {
    storage.writeBytes = async () => { throw Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }) }); };
    await receive({ from: "peer.agentid.cn", message_id: "fs-failed", payload: { text: "制作 PDF" } });
    assert.match(sent[0].payload.text, /AUN_FS_UPLOAD_FAILED.*报告.pdf.*ECONNREFUSED/);
    assert.match(logs.join("\n"), /fs-failed.*AUN_FS_UPLOAD_FAILED|AUN_FS_UPLOAD_FAILED.*fs-failed/);
  }, async message => { await message.replyAttachments!([{ kind: "file", filename: "报告.pdf", contentType: "application/pdf", data: new Uint8Array([1]) }]); });
});

test("AUN 长路径错误保留末尾的根因和错误码并继续脱敏", async () => {
  await withAunAttachmentPlugin(async (receive, sent, _storage, logs) => {
    await receive({ from: "peer.agentid.cn", message_id: "long-error", payload: { text: "读取文件" } });
    for (const output of [sent[0].payload.text, logs.join("\n")]) {
      assert.match(output, /ENOENT.*产物文件已经删除/);
      assert.doesNotMatch(output, /private-token/);
    }
  }, async () => { throw new Error(`WORKBUDDY_ARTIFACT_READ_FAILED：读取文件 ${"目录/".repeat(120)}；原因：ENOENT：产物文件已经删除；token=private-token`); });
});

test("AUN 绑定写盘失败清理新连接，解绑关闭失败仍删除连接并更新健康状态", async () => {
  for (const existingConnection of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "aun-binding-cleanup-"));
    const aid = "cleanup.agentid.cn";
    let closed = 0;
    let subscriptions = 0;
    let closeFails = false;
    const warnings: string[] = [];
    const sdk = {
      AIDStore: class {
        list() { return { ok: true, data: { identities: [{ aid }] } }; }
        load() { return { ok: true, data: { aid } }; }
        close() {}
      },
      AUNClient: class {
        on(event: string) { if (event === "message.received") subscriptions++; return { unsubscribe() { if (event === "message.received") subscriptions--; } }; }
        async connect() {}
        async close() { closed++; if (closeFails) throw new Error("关闭失败"); }
      },
    } as unknown as AunSdk;
    const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
    try {
      await plugin.activate({ dataDir: root, config: { created_aids: [aid] }, logger: { info() {}, warn(message, fields) { warnings.push(JSON.stringify([message, fields])); }, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => "ready", http: { register() {}, unregister() {} } });
      if (existingConnection) await plugin.identity.create(aid, "owner.agentid.cn");
      await rm(join(root, "config.json"), { force: true });
      await mkdir(join(root, "config.json"));
      await assert.rejects(plugin.identity.bind("workbuddy", aid, 26107));
      assert.deepEqual((await plugin.health()).details?.bindings, {});
      assert.deepEqual((await plugin.health()).details?.aids, existingConnection ? [aid] : []);
      assert.equal(subscriptions, 0);
      assert.equal(closed, existingConnection ? 0 : 1);
      await rm(join(root, "config.json"), { recursive: true });
      await plugin.identity.bind("workbuddy", aid, 26107);
      assert.equal(subscriptions, 1);
      closeFails = true;
      await plugin.identity.unbind("workbuddy", aid, 26107);
      assert.match(warnings.join("\n"), /AUN.*关闭.*cleanup.agentid.cn.*关闭失败/);
      const health = await plugin.health();
      assert.deepEqual(health.details?.aids, []);
      assert.deepEqual(health.details?.bindings, {});
      assert.equal(health.details?.connected, false);
      assert.equal(health.message, "暂无已连接 AID");
      assert.equal(subscriptions, 0);
    } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
  }
});

test("AUN 本工程旧绑定目标不存在时保留配置并跳过连接，记录具体身份", async () => {
  const root = await mkdtemp(join(tmpdir(), "aun-missing-target-"));
  const logs: string[] = [];
  let connects = 0;
  const sdk = {
    AIDStore: class {
      list() { return { ok: true, data: { identities: [{ aid: "external.agentid.cn" }] } }; }
      close() {}
    },
    AUNClient: class { async connect() { connects++; } },
  } as unknown as AunSdk;
  const plugin = new AunPlugin({ sdk, ingress: { publish: async () => undefined } });
  try {
    await plugin.activate({ dataDir: root, config: { created_aids: ["external.agentid.cn"], bindings: { "external.agentid.cn": "qwenwork" } }, logger: { info() {}, warn(message, fields) { logs.push(JSON.stringify([message, fields])); }, error() {} }, callPlugin: async () => ({ text: "" }), pluginStatus: () => undefined, http: { register() {}, unregister() {} } });
    assert.equal(connects, 0);
    assert.deepEqual((await plugin.health()).details?.bindings, { "external.agentid.cn": "qwenwork" });
    assert.match(logs.join("\n"), /external.agentid.cn.*qwenwork/);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("AUN 有在途消息时拒绝解绑，最终回复完成后才能解除关联", async () => {
  let started!: () => void;
  let release!: () => void;
  const taskStarted = new Promise<void>(resolve => { started = resolve; });
  const taskGate = new Promise<void>(resolve => { release = resolve; });
  await withAunAttachmentPlugin(async (receive, sent, _storage, _logs, plugin) => {
    const task = receive({ from: "peer.agentid.cn", message_id: "unbind-busy", payload: { text: "执行任务" } });
    try {
      await taskStarted;
      await assert.rejects(plugin.identity.unbind("qwenwork", "local.agentid.cn", 26107), /正在处理消息.*完成后.*解绑/);
      assert.deepEqual((await plugin.health()).details?.bindings, { "local.agentid.cn": "qwenwork" });
      assert.equal((await plugin.health()).details?.connected, true);
    } finally { release(); await task; }
    assert.equal(sent.at(-1).payload.text, "任务最终回复");
    await plugin.identity.unbind("qwenwork", "local.agentid.cn", 26107);
    assert.deepEqual((await plugin.health()).details?.bindings, {});
    assert.equal((await plugin.health()).details?.connected, false);
  }, async message => {
    started();
    await taskGate;
    await message.reply("任务最终回复");
  });
});



test("ZCode 关联 AID 后接收 Peer 消息并把回复送回原话题", async () => {
  const zcode = new ZcodePlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async text => `ZCode 回复：${text}`,
  } });
  await zcode.activate({ config: { aid: "local.agentid.cn" }, logger: { info() {}, warn() {}, error() {} } } as any);
  try {
    await withAunAttachmentPlugin(async (receive, sent, _storage, _logs, aun) => {
      assert.equal((await aun.health()).details?.bindings && ((await aun.health()).details!.bindings as Record<string, string>)["local.agentid.cn"], "zcode");
      await receive({ from: "peer.agentid.cn", message_id: "zcode-aun-1", payload: { text: "验证 ZCode", thread_id: "zcode-topic" } });
      assert.deepEqual(sent, [{ to: "peer.agentid.cn", payload: { type: "text", role: "reply", text: "ZCode 回复：验证 ZCode", thread_id: "zcode-topic", format: "markdown" }, encrypt: true }]);
    }, async message => {
      assert.equal(message.agentPlugin, "zcode");
      const response = await zcode.handle({ task: message.text, sessionId: "zcode-peer" });
      await message.reply(response.text);
    }, { allow_from: "peer.agentid.cn", bindings: { "local.agentid.cn": "zcode" } });
  } finally { await zcode.deactivate("stop"); }
});

for (const pluginId of ["manager", "codex-tunnel"]) test(`AUN ${pluginId} 普通入口保留图片附件及原文，不转换为模型路径`, async () => {
  const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const messages: ChannelMessage[] = [];
  await withAunAttachmentPlugin(async (receive, _sent, storage) => {
    storage.stat = async () => ({ size: image.length, content_type: "image/png" });
    storage.readBytes = async () => image;
    for (const [index, text] of (pluginId === "manager" ? ["/abcall workbuddy 请看图片\n原文  ", "/ablist"] : ["请看图片\n原文  "]).entries()) {
      await receive({ from: "peer.agentid.cn", message_id: `manager-picture-${index}`, payload: { type: "image", text, attachments: [{ owner_aid: "peer.agentid.cn", object_key: "shared/original.png", filename: "原图.png", content_type: "image/png" }] } });
      assert.equal(messages[index]?.text, text);
      assert.deepEqual(messages[index]?.attachments, [{ kind: "image", filename: "原图.png", contentType: "image/png", data: image }]);
    }
  }, async message => { messages.push(message); }, { allow_from: "peer.agentid.cn", bindings: { "local.agentid.cn": pluginId } });
});
