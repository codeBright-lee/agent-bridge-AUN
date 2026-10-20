import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyPlugin, workbuddyManifest, extractExpertQuery } from "../src-ts/plugins/workbuddy";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

test("workbuddy CDP 拒绝连接其他应用的调试页面", async () => {
  const client = new WorkbuddyCdpClient({ fetchImpl: async () => new Response(JSON.stringify([{ type: "page", title: "Other App", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/1" }])) });
  await assert.rejects(() => client.connect(), /未找到 WorkBuddy 页面 target/);
});

test("workbuddy 插件通过已连接 CDP 返回桌面端回复", async () => {
  const calls: string[] = [];
  const plugin = new WorkbuddyPlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, createTask: async () => undefined, direct: async (text) => { calls.push(text); return "WB_DESKTOP_REPLY"; } } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(await plugin.handle({ task: "请回复固定文本", sessionId: "aun:peer.agentid.cn" }), { text: "WB_DESKTOP_REPLY", sessionId: "aun:peer.agentid.cn" });
  assert.deepEqual(calls, ["请回复固定文本"]);
  assert.equal((await plugin.health()).status, "ready");
  await plugin.deactivate("stop");
});

test("workbuddy 结构化客户端接收附件并保留附件响应和逻辑会话", async () => {
  const attachment = { kind: "file" as const, data: new Uint8Array([1, 2]), filename: "输入.txt", contentType: "text/plain" };
  const output = { kind: "file" as const, data: new Uint8Array([3]), filename: "输出.txt", contentType: "text/plain" };
  const calls: unknown[] = [];
  const client = {
    connect: async () => undefined, close() {}, connected: () => true, createTask: async () => undefined,
    attachmentInput: true,
    direct: async () => { throw new Error("不应退回纯文本接口"); },
    complete: async (request: unknown, expert?: string, newTask?: boolean) => { calls.push({ request, expert, newTask }); return { text: "已生成", attachments: [output], sessionId: "desktop-session" }; },
  };
  const plugin = new WorkbuddyPlugin({ client });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const request = { task: "读取附件", attachments: [attachment], sessionId: "logical-session", timeoutMs: 1234 };
  assert.deepEqual(await plugin.handle(request), { text: "已生成", attachments: [output], sessionId: "logical-session" });
  assert.deepEqual(calls, [{ request, expert: undefined, newTask: false }]);
  await plugin.deactivate("stop");
});

test("workbuddy 结构化输出接口不会隐式声明支持附件输入", async () => {
  let calls = 0;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { calls++; }, direct: async () => "文本",
    complete: async () => { calls++; return { text: "文本" }; },
  };
  const plugin = new WorkbuddyPlugin({ client });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const request = { task: "读取附件", sessionId: "session-a", attachments: [{ kind: "file" as const, data: new Uint8Array([1]), filename: "输入.txt", contentType: "text/plain" }] };
  await assert.rejects(() => plugin.handle(request), /不支持附件输入/);
  assert.equal(calls, 0);
  await plugin.deactivate("stop");
});

test("workbuddy 纯文本客户端在新建任务前拒绝附件", async () => {
  let calls = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { calls++; }, direct: async () => { calls++; return "不应发送"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const request = { task: "读取附件", sessionId: "session-a", attachments: [{ kind: "file" as const, data: new Uint8Array([1]), filename: "输入.txt", contentType: "text/plain" }] };
  await assert.rejects(() => plugin.handle(request), /不支持附件输入/);
  assert.equal(calls, 0);
  await plugin.deactivate("stop");
});

test("workbuddy CLI 拒绝附件且不会把请求当纯文本发送", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-attachment-"));
  const cliPath = join(root, "codebuddy.cjs");
  const plugin = new WorkbuddyPlugin();
  try {
    await writeFile(cliPath, "console.log('不应发送')");
    await plugin.activate({ config: { transport: "cli", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    const request = { task: "读取附件", attachments: [{ kind: "file" as const, data: new Uint8Array([1]), filename: "输入.txt", contentType: "text/plain" }] };
    await assert.rejects(() => plugin.handle(request), /不支持附件输入/);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("workbuddy CDP 仅读取本轮完成消息的本地 artifact 卡片并按字节识别图片", async () => {
  const client = new WorkbuddyCdpClient();
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const fetched: string[] = [];
  const cards = [
    { id: "old", url: "file:///C:/old.txt" },
    { id: "new", url: "file:///C:/output.bin" },
    { id: "new", url: "file:///C:/output.bin" },
    { id: "new", url: "https://example.com/private.txt" },
    { id: "other", url: "file:///C:/other.txt" },
  ].map(({ id, url }) => ({ getAttribute: (name: string) => name === "data-share" ? url : url.replace("file:///", ""), closest: () => ({ getAttribute: () => id }) }));
  const messages = ["old", "new", "other"].map((id) => ({ getAttribute: () => id, querySelector: () => null, querySelectorAll: () => cards.filter((card) => card.closest().getAttribute() === id) }));
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, {
    document: { querySelectorAll: () => messages }, URL, Uint8Array, btoa,
    fetch: async (url: string) => { fetched.push(url); return new Response(png, { headers: { "content-type": "application/octet-stream" } }); },
  });
  assert.deepEqual(await internal.readArtifacts(new Set(["new"])), [{ kind: "image", filename: "output.bin", contentType: "image/png", data: png }]);
  assert.deepEqual(fetched, ["file:///C:/output.bin"]);
});

test("workbuddy CDP 产物下载失败不能伪装为纯文本成功", async () => {
  const client = new WorkbuddyCdpClient();
  const card = { getAttribute: (name: string) => name === "data-share" ? "file:///C:/missing.txt" : "C:/missing.txt", closest: () => ({ getAttribute: () => "new" }) };
  const message = { getAttribute: () => "new", querySelector: () => null, querySelectorAll: () => [card] };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document: { querySelectorAll: () => [message] }, URL, Uint8Array, btoa, fetch: async () => new Response(null, { status: 404 }) });
  await assert.rejects(() => internal.readArtifacts(new Set(["new"])), /产物读取失败/);
});

test("workbuddy CDP 读取当前产物面板隐藏文件时排除旧轮次与其他任务", async () => {
  const client = new WorkbuddyCdpClient();
  const fetched: string[] = [];
  const artifacts = [
    { uri: "file:///C:/image.png", conversationId: "task-a", requestId: "request-new" },
    { uri: "file:///C:/old.txt", conversationId: "task-a", requestId: "request-old" },
    { uri: "file:///C:/other.txt", conversationId: "task-b", requestId: "request-new" },
  ];
  const panel = { __reactFiberTest: { memoizedProps: { allArtifacts: artifacts, taskId: "task-a", artifactRequestId: "request-new" } } };
  const message = { getAttribute: () => "new", querySelectorAll: () => [], querySelector: () => panel };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, {
    document: { querySelectorAll: (selector: string) => selector === ".cr-agent[data-message-id]" ? [message] : [] }, URL, Uint8Array, btoa,
    fetch: async (url: string) => { fetched.push(url); return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1])); },
  });
  const output = await internal.readArtifacts(new Set(["new"])) as Array<{ filename: string; kind: string }>;
  assert.equal(output.length, 1);
  assert.equal(output[0].filename, "image.png");
  assert.equal(output[0].kind, "image");
  assert.deepEqual(fetched, ["file:///C:/image.png"]);
});

test("workbuddy CDP 在读取产物正文前拒绝超大文件", async () => {
  const client = new WorkbuddyCdpClient();
  let read = false;
  let cancelled = false;
  const card = { getAttribute: () => "file:///C:/large.bin" };
  const message = { getAttribute: () => "new", querySelector: () => null, querySelectorAll: () => [card] };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, {
    document: { querySelectorAll: () => [message] }, URL, Uint8Array, btoa,
    fetch: async () => ({ ok: true, headers: { get: () => String(32 * 1024 * 1024 + 1) }, body: { cancel: async () => { cancelled = true; }, getReader: () => { read = true; throw new Error("不应读取正文"); } } }),
  });
  await assert.rejects(() => internal.readArtifacts(new Set(["new"])), /32 MiB/);
  assert.equal(read, false);
  assert.equal(cancelled, true);
});

test("workbuddy CDP 在 drop 前记录文件标签，上传未确认时不发送", async () => {
  for (const createsChip of [true, false]) {
    const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
    const chips: Array<{ textContent: string }> = [];
    let drops = 0;
    class Transfer { items = { add() {} }; }
    const editor = { querySelectorAll: () => chips, dispatchEvent() { drops++; if (createsChip) chips.push({ textContent: "输入.txt" }); } };
    const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; injectAttachments(items: unknown[]): Promise<void> };
    internal.evaluate = async (expression) => runInNewContext(expression, {
      document: { querySelector: () => editor, querySelectorAll: () => [{ textContent: "历史附件.txt" }] },
      DataTransfer: Transfer, File, DragEvent: class {}, atob, Uint8Array,
    });
    const upload = () => internal.injectAttachments([{ kind: "image", filename: "输入.txt", contentType: "image/png", data: new Uint8Array([1]) }]);
    if (createsChip) await upload();
    else await assert.rejects(upload, /附件上传未确认/);
    assert.equal(drops, 1);
  }
});

test("workbuddy CDP 等待附件处理完成才点击发送", async () => {
  const client = new WorkbuddyCdpClient();
  let readinessChecks = 0;
  let clicks = 0;
  const button = { get disabled() { return ++readinessChecks < 3; }, click() { clicks++; } };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; injectAttachments(): Promise<void>; readArtifacts(): Promise<unknown> };
  internal.cdp = async () => undefined;
  internal.injectAttachments = async () => undefined;
  internal.readArtifacts = async () => [];
  internal.evaluate = async (expression) => {
    if (expression.includes('button[aria-label="发送"]')) return runInNewContext(expression, { document: { querySelector: () => button } });
    if (expression.includes("JSON.stringify")) return expression.includes("finished:") ? JSON.stringify([{ id: "new", text: "已读取", finished: true }]) : "[]";
    return true;
  };
  assert.deepEqual(await client.complete({ task: "读取附件", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }] }), { text: "已读取" });
  assert.equal(clicks, 1);
  assert.ok(readinessChecks >= 3);
});

test("workbuddy CDP 附件改变正文时拒绝发送", async () => {
  const client = new WorkbuddyCdpClient();
  let sent = false;
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(method: string): Promise<unknown>; injectAttachments(items: unknown[]): Promise<void> };
  internal.cdp = async () => undefined;
  internal.injectAttachments = async () => undefined;
  internal.evaluate = async (expression) => {
    if (expression.includes("cloneNode")) return false;
    if (expression.includes('button[aria-label="发送"]')) { sent = true; return true; }
    if (expression.includes("JSON.stringify")) return expression.includes("finished:") ? JSON.stringify([{ id: "new", text: "不应发送", finished: true }]) : "[]";
    return true;
  };
  await assert.rejects(() => client.complete({ task: "当前正文", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }] }), /正文.*校验失败/);
  assert.equal(sent, false);
});

test("workbuddy CDP 允许只包含产物的完成回复", async () => {
  const client = new WorkbuddyCdpClient();
  const output = { kind: "file" as const, filename: "输出.txt", contentType: "text/plain", data: new Uint8Array([1]) };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; readArtifacts(ids: Set<string>): Promise<unknown> };
  internal.cdp = async () => undefined;
  internal.readArtifacts = async (ids) => { assert.deepEqual([...ids], ["new"]); return [output]; };
  internal.evaluate = async (expression) => expression.includes("JSON.stringify") ? expression.includes("finished:") ? JSON.stringify([{ id: "new", finished: true }]) : "[]" : true;
  assert.deepEqual(await client.complete({ task: "生成附件", timeoutMs: 2 }), { text: "", attachments: [output] });
});

test("workbuddy CDP 通用文件物化失败时不投递附件", async () => {
  const client = new WorkbuddyCdpClient();
  let dropped = false;
  const adapter = { downloadFileToLocal: async () => ({ success: false }), cleanupDownloadedTemporaryFile: async () => ({ success: true }) };
  let fiber: any = { memoizedProps: { value: { adapter } } };
  for (let depth = 0; depth < 140; depth++) fiber = { return: fiber };
  const editor = { __reactFiberTest: fiber, querySelectorAll: () => [], dispatchEvent: () => { dropped = true; } };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document: { querySelector: () => editor }, DataTransfer: class { items = { add() {} }; }, File, DragEvent: class {}, atob, Uint8Array });
  await assert.rejects(() => internal.injectAttachments([{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }], []), /附件.*物化失败/);
  assert.equal(dropped, false);
});

test("workbuddy CDP 成功和发送失败均清理本次临时文件", async () => {
  for (const fail of [false, true]) {
    const client = new WorkbuddyCdpClient();
    const cleaned: string[][] = [];
    const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void>; cleanupTemporaryFiles(paths: string[]): Promise<void>; readArtifacts(): Promise<unknown> };
    internal.cdp = async () => undefined;
    internal.injectAttachments = async (_items, paths) => { paths.push("C:\\Temp\\workbuddy-artifacts\\unique\\输入.txt"); if (fail) throw new Error("附件投递失败"); };
    internal.cleanupTemporaryFiles = async (paths) => { cleaned.push([...paths]); };
    internal.readArtifacts = async () => [];
    internal.evaluate = async (expression) => expression.includes("JSON.stringify") ? expression.includes("finished:") ? JSON.stringify([{ id: "new", text: "完成", finished: true }]) : "[]" : true;
    const run = () => client.complete({ task: "读取附件", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }] });
    if (fail) await assert.rejects(run, /附件投递失败/);
    else assert.equal((await run()).text, "完成");
    assert.deepEqual(cleaned, [["C:\\Temp\\workbuddy-artifacts\\unique\\输入.txt"]]);
  }
});

test("workbuddy CDP 为普通文件设置真实路径并只清理本次物化路径", async () => {
  const client = new WorkbuddyCdpClient();
  const filename = "输入.txt";
  const path = "C:\\Temp\\workbuddy-artifacts\\unique\\输入.txt";
  const chips: Array<{ textContent: string }> = [];
  const dropped: File[] = [];
  const cleaned: string[] = [];
  const adapter = {
    downloadFileToLocal: async (input: unknown) => { assert.deepEqual(JSON.parse(JSON.stringify(input)), { url: "", fileName: filename, contentBase64: "AQ==" }); return { success: true, filePath: path }; },
    cleanupDownloadedTemporaryFile: async (value: string) => { cleaned.push(value); return { success: true }; },
  };
  const editor = { __reactFiberTest: { memoizedProps: { value: { adapter } } }, querySelectorAll: () => chips, dispatchEvent() { chips.push({ textContent: filename }); } };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void>; cleanupTemporaryFiles(paths: string[]): Promise<void> };
  const sandbox = { document: { querySelector: () => editor }, DataTransfer: class { items = { add: (file: File) => dropped.push(file) }; }, File, DragEvent: class {}, atob, Uint8Array };
  internal.evaluate = async (expression) => runInNewContext(expression, sandbox);
  const paths: string[] = [];
  await internal.injectAttachments([{ kind: "file", filename, contentType: "text/plain", data: new Uint8Array([1]) }], paths);
  assert.deepEqual(paths, [path]);
  assert.equal((dropped[0] as File & { path: string }).path, path);
  await internal.cleanupTemporaryFiles(paths);
  assert.deepEqual(cleaned, [path]);
});

test("workbuddy CDP 单个临时附件清理失败后仍清理其余附件", async () => {
  const client = new WorkbuddyCdpClient();
  const cleaned: string[] = [];
  const adapter = { cleanupDownloadedTemporaryFile: async (path: string) => { cleaned.push(path); if (path === "first") throw new Error("清理失败"); return { success: true }; } };
  const editor = { __reactFiberTest: { memoizedProps: { value: { adapter } } } };
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cleanupTemporaryFiles(paths: string[]): Promise<void> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document: { querySelector: () => editor } });
  await assert.rejects(() => internal.cleanupTemporaryFiles(["first", "second"]), /临时附件清理失败/);
  assert.deepEqual(cleaned, ["first", "second"]);
});

test("workbuddy CDP 清理失败时保留原始请求错误", async () => {
  const client = new WorkbuddyCdpClient();
  const original = new Error("附件投递失败");
  const cleanup = new Error("临时附件清理失败");
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; cdp(): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void>; cleanupTemporaryFiles(paths: string[]): Promise<void> };
  internal.cdp = async () => undefined;
  internal.evaluate = async (expression) => expression.includes("JSON.stringify") ? "[]" : true;
  internal.injectAttachments = async (_items, paths) => { paths.push("own-path"); throw original; };
  internal.cleanupTemporaryFiles = async () => { throw cleanup; };
  await assert.rejects(() => client.complete({ task: "读取附件", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }] }), (error: unknown) => error instanceof AggregateError && error.errors[0] === original && error.errors[1] === cleanup && error.cause === original);
});

test("workbuddy CDP 等待页面 Promise 时保持全局引用并在返回后释放", async () => {
  const client = new WorkbuddyCdpClient();
  const sandbox = { calls: 0 };
  const internal = client as unknown as { cdp(method: string, params: { expression: string }): Promise<unknown>; evaluate(expression: string): Promise<unknown> };
  internal.cdp = async (_method, params) => {
    const value = runInNewContext(params.expression, sandbox);
    if (value && typeof value.then === "function") assert.ok(Object.values(sandbox).some((state: any) => state?.promise === value), "等待中的 Promise 必须保留强引用");
    return { result: { result: { value: await value } } };
  };
  assert.equal(await internal.evaluate("(async () => { calls++; return '完成'; })()"), "完成");
  assert.deepEqual(Object.keys(sandbox), ["calls"]);
  assert.equal(sandbox.calls, 1);
});

test("workbuddy CDP 顶层协议错误不能作为 undefined 成功结果", async () => {
  const client = new WorkbuddyCdpClient();
  const internal = client as unknown as { cdp(): Promise<unknown>; evaluate(expression: string): Promise<unknown> };
  internal.cdp = async () => ({ error: { code: -32000, message: "Promise was collected" } });
  await assert.rejects(() => internal.evaluate("Promise.resolve(true)"), /CDP.*Promise was collected/);
});

test("workbuddy CDP 投递结果丢失时恢复物化路径且不重复 drop", async () => {
  const client = new WorkbuddyCdpClient();
  const sandbox: Record<string, unknown> = {};
  let drops = 0;
  const path = "C:\\Temp\\workbuddy-artifacts\\one\\输入.txt";
  const adapter = { downloadFileToLocal: async () => ({ success: true, filePath: path }), cleanupDownloadedTemporaryFile: async () => ({ success: true }) };
  const editor = { __reactFiberTest: { memoizedProps: { value: { adapter } } }, querySelectorAll: () => [], dispatchEvent() { drops++; } };
  Object.assign(sandbox, { document: { querySelector: () => editor }, DataTransfer: class { items = { add() {} }; }, File, DragEvent: class {}, atob, Uint8Array });
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown>; injectAttachments(items: unknown[], paths: string[]): Promise<void> };
  internal.evaluate = async (expression) => {
    const value = await runInNewContext(expression, sandbox);
    if (expression.includes("dispatchEvent(new DragEvent")) throw new Error("CDP Runtime.evaluate：Promise was collected");
    return value;
  };
  const paths: string[] = [];
  await assert.rejects(() => internal.injectAttachments([{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: new Uint8Array([1]) }], paths), /Promise was collected/);
  assert.deepEqual(paths, [path]);
  assert.equal(drops, 1);
  assert.ok(!Object.keys(sandbox).some((key) => key.startsWith("__agentBridgeUpload")));
});

test("workbuddy 清单使用 CDP 插件能力", () => {
  assert.equal(workbuddyManifest.id, "workbuddy");
  assert.deepEqual(workbuddyManifest.capabilities, ["chat", "health"]);
});

test("workbuddy CLI 保留普通调用但拒绝未经核验的会话隔离", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-"));
  const cliPath = join(root, "codebuddy.cjs");
  const plugin = new WorkbuddyPlugin();
  try {
    await writeFile(cliPath, "const a=process.argv;console.log(a[a.indexOf('--session-id')+1])");
    await plugin.activate({ config: { transport: "cli", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    assert.equal((await plugin.handle({ task: "你好" })).text, "local-test");
    assert.deepEqual(plugin.sessionOperations, []);
    await assert.rejects(() => plugin.handle({ task: "你好", sessionId: "aun:peer.agentid.cn" }), /会话隔离未验证/);
    await assert.rejects(() => plugin.controlSession({ operation: "new", sessionId: "new-session" }), /不支持新建会话/);
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy auto 不会在 CLI 未登录时切换到 CDP", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-auth-"));
  const cliPath = join(root, "codebuddy.cjs");
  let cdpCalls = 0;
  const plugin = new WorkbuddyPlugin({ client: { connect: async () => undefined, close() {}, connected: () => true, direct: async () => { cdpCalls++; return "桌面端回复"; } } });
  try {
    await writeFile(cliPath, "console.error('Authentication required. Please use /login command to sign in to your account')");
    await plugin.activate({ config: { transport: "auto", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    await assert.rejects(() => plugin.handle({ task: "你好" }), /CodeBuddy CLI 尚未登录/);
    assert.equal(cdpCalls, 0);
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy 从用户提示识别专家名称", () => {
  assert.equal(extractExpertQuery("只要ＡＩ短剧剧本专家，帮我写开场"), "AI短剧剧本专家");
  assert.equal(extractExpertQuery("请调用视频生成专家制作分镜"), "视频生成专家");
  assert.equal(extractExpertQuery("请解释什么是专家技能"), undefined);
});

test("workbuddy 专家请求使用 CDP，普通请求保留 CLI", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-expert-"));
  const cliPath = join(root, "codebuddy.cjs");
  const calls: Array<{ task: string; expert?: string }> = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    direct: async (task: string, _timeout?: number, expert?: string) => { calls.push({ task, expert }); return "专家回复"; },
  } });
  try {
    await writeFile(cliPath, "console.log('CLI_REPLY')");
    await plugin.activate({ config: { transport: "auto", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    const task = "只要AI短剧剧本专家，帮我写开场";
    assert.equal((await plugin.handle({ task })).text, "专家回复");
    assert.deepEqual(calls, [{ task, expert: "AI短剧剧本专家" }]);
    assert.equal((await plugin.handle({ task: "你好" })).text, "CLI_REPLY");
    await plugin.deactivate("stop");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workbuddy CDP 为新会话创建任务并复用同会话", async () => {
  const created: string[] = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async (name?: string) => { created.push(name ?? ""); },
    direct: async (task: string) => `回复:${task}`,
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(plugin.sessionOperations, ["new"]);
  await plugin.handle({ task: "第一轮", sessionId: "session-a" });
  await plugin.handle({ task: "第二轮", sessionId: "session-a" });
  await plugin.handle({ task: "新会话", sessionId: "session-b" });
  assert.deepEqual(created, ["", ""]);
});

test("workbuddy 新建失败后拒绝在未知桌面状态续聊，旧会话不支持恢复", async () => {
  let shouldFail = false;
  let creates = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; if (shouldFail) throw new Error("创建失败"); },
    direct: async (task: string) => task,
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "a", sessionId: "session-a" });
  shouldFail = true;
  await assert.rejects(() => plugin.handle({ task: "b", sessionId: "session-b" }), /创建失败/);
  await assert.rejects(() => plugin.handle({ task: "继续", sessionId: "session-a" }), /不支持恢复旧 WorkBuddy 会话/);
  shouldFail = false;
  await assert.rejects(() => plugin.handle({ task: "重试", sessionId: "session-b" }), /不支持恢复旧 WorkBuddy 会话/);
  await plugin.handle({ task: "切换", sessionId: "session-c" });
  assert.equal(creates, 3);
  await assert.rejects(() => plugin.handle({ task: "旧会话", sessionId: "session-a" }), /不支持恢复旧 WorkBuddy 会话/);
});

test("workbuddy 执行中拒绝会话控制", async () => {
  let release!: () => void;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async () => new Promise<string>((resolve) => { release = () => resolve("完成"); }),
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  const running = plugin.handle({ task: "执行", sessionId: "session-a" });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(() => plugin.controlSession({ operation: "new", sessionId: "session-b" }), /忙/);
  release();
  await running;
});

test("workbuddy 控制成功后首轮直接续用，控制失败保留绑定", async () => {
  let creates = 0;
  let fail = false;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; if (fail) throw new Error("校验失败"); },
    direct: async (text) => text,
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  assert.equal((await plugin.controlSession({ operation: "new", sessionId: "new-session", name: "新名称" })).sessionId, "new-session");
  await plugin.handle({ task: "首轮", sessionId: "new-session" });
  assert.equal(creates, 1);
  fail = true;
  await assert.rejects(() => plugin.controlSession({ operation: "new", sessionId: "failed-session" }), /校验失败/);
  await assert.rejects(() => plugin.handle({ task: "续聊", sessionId: "new-session" }), /不支持恢复旧 WorkBuddy 会话/);
  assert.equal(creates, 2);
});

test("workbuddy auto 选择 CLI 时不会创建无关桌面任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "wb-cli-session-"));
  const cliPath = join(root, "codebuddy.cjs");
  let creates = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; }, direct: async () => "桌面回复",
  } });
  try {
    await writeFile(cliPath, "console.log('CLI_REPLY')");
    await plugin.activate({ config: { transport: "auto", cliPath }, logger: { info() {}, warn() {}, error() {} } });
    assert.deepEqual(plugin.sessionOperations, []);
    await assert.rejects(() => plugin.controlSession({ operation: "new", sessionId: "new-session" }), /不支持新建会话/);
    await assert.rejects(() => plugin.handle({ task: "你好", sessionId: "new-session" }), /会话隔离未验证/);
    assert.equal(creates, 0);
  } finally { await plugin.deactivate("stop"); await rm(root, { recursive: true, force: true }); }
});

test("workbuddy CDP 新建必须同时核验新任务身份和空白界面", async () => {
  for (const [clearsMessages, changesIdentity] of [[true, true], [false, true], [true, false]]) {
    let messages = 1;
    let conversationId = "old-conversation";
    const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { if (clearsMessages) messages = 0; if (changesIdentity) conversationId = "new-conversation"; } };
    const document = {
      querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? [{ className: "_selected_old", getAttribute: () => conversationId }] : [button],
      querySelector: () => ({ innerText: "", cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) }),
    };
    const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
    const evaluator = client as unknown as { evaluate(expression: string): Promise<unknown> };
    evaluator.evaluate = async (expression) => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/old" } });
    if (clearsMessages && changesIdentity) await client.createTask();
    else await assert.rejects(() => client.createTask(), /新任务状态校验失败/);
  }
});

test("workbuddy CDP 新建接受旧任务退回无 ID 落地页及已在落地页的启动", async () => {
  for (const initialId of ["old-conversation", null]) {
    let conversationId: string | null = initialId;
    let messages = initialId ? 1 : 0;
    let placeholderRemoved = false;
    const clone = { get textContent() { return placeholderRemoved ? "\uFEFF\u200B\n" : "\uFEFF\u200B\n今天帮你做些什么？"; }, querySelectorAll: () => [{ remove: () => { placeholderRemoved = true; } }] };
    const editor = { innerText: "\uFEFF\u200B\n今天帮你做些什么？", cloneNode: () => { placeholderRemoved = false; return clone; } };
    const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { conversationId = null; messages = 0; } };
    const document = {
      querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? conversationId ? [{ className: "_selected_old", getAttribute: () => conversationId }] : [] : [button],
      querySelector: () => editor,
    };
    const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
    const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
    internal.evaluate = async (expression) => runInNewContext(expression, { document, location: { href: "file:///D:/WorkBuddy/index.html?login=private#state" } });
    await client.createTask();
  }
});

test("workbuddy CDP 新建不接受缺少任务身份的旧消息界面直接清空", async () => {
  let messages = 1;
  const button = { textContent: "新建任务", disabled: false, getAttribute: () => null, click: () => { messages = 0; } };
  const document = {
    querySelectorAll: (selector: string) => selector === '.cr-agent[data-message-id]' ? Array(messages).fill({}) : selector === '[data-conversation-id]' ? [] : [button],
    querySelector: () => ({ innerText: "", cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) }),
  };
  const client = new WorkbuddyCdpClient({ timeoutMs: 1 });
  const internal = client as unknown as { evaluate(expression: string): Promise<unknown> };
  internal.evaluate = async (expression) => runInNewContext(expression, { document, location: { href: "app://workbuddy/task/unknown" } });
  await assert.rejects(() => client.createTask(), /新任务状态校验失败/);
});

test("workbuddy 专家切换后的新逻辑会话不重复创建任务", async () => {
  let creates = 0;
  const calls: Array<{ expert?: string; reset?: boolean }> = [];
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; },
    direct: async (_task, _timeout, expert, reset) => { calls.push({ expert, reset }); return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "调用视频生成专家制作分镜", sessionId: "expert-session" });
  await plugin.handle({ task: "普通任务", sessionId: "new-session" });
  assert.equal(creates, 2);
  assert.deepEqual(calls, [{ expert: "视频生成专家", reset: undefined }, { expert: undefined, reset: false }]);
});

test("workbuddy 无会话身份时保留专家回普通任务且失败后阻止误发", async () => {
  let calls = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async (_task, _timeout, _expert, reset) => { calls++; if (reset) throw new Error("新任务校验失败"); return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "调用视频生成专家制作分镜" });
  await assert.rejects(() => plugin.handle({ task: "普通任务" }), /新任务校验失败/);
  await assert.rejects(() => plugin.handle({ task: "继续" }), /桌面任务状态未知/);
  assert.equal(calls, 2);
});

test("workbuddy 同一会话专家续聊不重选专家或新建任务", async () => {
  let creates = 0;
  let selections = 0;
  let resets = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; },
    direct: async (_task, _timeout, expert, reset) => { if (expert) selections++; if (reset) resets++; return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "调用视频生成专家制作分镜", sessionId: "session-a" });
  await plugin.handle({ task: "继续分镜", sessionId: "session-a" });
  await plugin.handle({ task: "调用视频生成专家继续分镜", sessionId: "session-a" });
  assert.equal(creates, 1);
  assert.equal(selections, 1);
  assert.equal(resets, 0);
  await assert.rejects(() => plugin.handle({ task: "调用文案写作专家改写", sessionId: "session-a" }), /先.*\/new/);
  assert.equal(selections, 1);
});

test("workbuddy 已开始普通聊天的会话切换专家要求先新建", async () => {
  let selections = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async (_task, _timeout, expert) => { if (expert) selections++; return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "你好", sessionId: "session-a" });
  await assert.rejects(() => plugin.handle({ task: "调用视频生成专家制作分镜", sessionId: "session-a" }), /先.*\/new/);
  assert.equal(selections, 0);
});

test("workbuddy 绑定带 ID 会话后拒绝无 ID 普通请求和专家请求", async () => {
  let calls = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => undefined,
    direct: async () => { calls++; return "回复"; },
  } });
  await plugin.activate({ config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
  await plugin.handle({ task: "调用视频生成专家制作分镜", sessionId: "session-a" });
  await assert.rejects(() => plugin.handle({ task: "普通任务" }), /sessionId|会话/);
  await assert.rejects(() => plugin.handle({ task: "调用文案写作专家改写" }), /sessionId|会话/);
  assert.equal(calls, 1);
});

test("workbuddy 跨插件重启持久化已使用的会话 ID", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-sessions-"));
  let creates = 0;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; }, direct: async (task: string) => task,
  };
  const context = { dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } };
  const first = new WorkbuddyPlugin({ client });
  try {
    await first.activate(context);
    await first.handle({ task: "首次", sessionId: "session-a" });
    await first.deactivate("reload");
    const second = new WorkbuddyPlugin({ client });
    await second.activate(context);
    await assert.rejects(() => second.handle({ task: "恢复旧会话", sessionId: "session-a" }), /不支持恢复旧 WorkBuddy 会话/);
    assert.equal(creates, 1);
    await second.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 新建失败的会话 ID 重启后仍禁止重试", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-failed-session-"));
  let creates = 0;
  let fail = true;
  const client = {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => {
      const stored = JSON.parse(await readFile(join(dataDir, "known-sessions.json"), "utf8"));
      assert.deepEqual(stored.sessionIds, ["failed-session"]);
      creates++;
      if (fail) throw new Error("创建失败");
    },
    direct: async (task: string) => task,
  };
  const context = { dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } };
  try {
    const first = new WorkbuddyPlugin({ client });
    await first.activate(context);
    await assert.rejects(() => first.handle({ task: "尝试", sessionId: "failed-session" }), /创建失败/);
    await first.deactivate("reload");
    fail = false;
    const second = new WorkbuddyPlugin({ client });
    await second.activate(context);
    await assert.rejects(() => second.handle({ task: "重试", sessionId: "failed-session" }), /不支持恢复旧 WorkBuddy 会话/);
    assert.equal(creates, 1);
    await second.deactivate("stop");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 会话记录损坏时激活失败且不触碰桌面", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-invalid-sessions-"));
  let connects = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => { connects++; }, close() {}, connected: () => true, direct: async () => "回复",
  } });
  try {
    await writeFile(join(dataDir, "known-sessions.json"), '{"sessionIds":[42]}');
    await assert.rejects(() => plugin.activate({ dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } }), /已知会话记录无效/);
    assert.equal(connects, 0);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("workbuddy 无法保存会话记录时不点击新建任务", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "wb-unwritable-sessions-"));
  let creates = 0;
  const plugin = new WorkbuddyPlugin({ client: {
    connect: async () => undefined, close() {}, connected: () => true,
    createTask: async () => { creates++; }, direct: async () => "回复",
  } });
  try {
    await plugin.activate({ dataDir, config: { transport: "cdp" }, logger: { info() {}, warn() {}, error() {} } });
    await mkdir(join(dataDir, "known-sessions.json.tmp"));
    await assert.rejects(() => plugin.handle({ task: "新建", sessionId: "session-a" }), /EISDIR/);
    assert.equal(creates, 0);
    await assert.rejects(() => plugin.handle({ task: "无身份续聊" }), /桌面任务状态未知/);
  } finally { await plugin.deactivate("stop"); await rm(dataDir, { recursive: true, force: true }); }
});
