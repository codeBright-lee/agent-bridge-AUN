import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm, mkdir, truncate, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";
import { ZcodeCdpClient, zcodeSnapshotScript } from "../src-ts/plugins/zcode/cdp-client";
import { ZcodePlugin } from "../src-ts/plugins/zcode";
import type { AgentAttachment } from "../src-ts/agent";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES } from "../src-ts/attachments";

test("ZCode 从当前助手行读取完整 Markdown，保留代码块和表格且不读取其它行或工具内容", async () => {
  const markdown = "分析如下：\n\n```\nFILE_READ_完整校验串\n```\n\n| 项目 | 结果 |\n| --- | --- |\n| 正文 | 完整 |";
  for (const [rowId, kind, expected] of [[3, "assistantText", markdown], [2, "assistantText", "text"], [3, "tool", "text"]] as const) {
    const { page, internal } = fixture();
    page.rows = [{ id: "3", role: "assistant", text: "text" }];
    page.assistantSource = { rowId, kind, text: markdown };
    const snapshot = await internal.evaluate(zcodeSnapshotScript);
    assert.equal(snapshot.rows[0].text, expected);
  }
});

function fixture(timeoutMs = 50) {
  type Permission = { prompt: string; labels: string[]; disabled?: boolean };
  const assistant = { assistantSource: undefined as { rowId: number; kind: string; text: string } | undefined };
  let workspaceHidden = false;
  const page = { ...assistant, renderedUser: undefined as string | undefined, draft: "", editable: true, sessionId: "session_test", running: false, hostState: "false", completed: true, sent: 0, inserted: 0, errors: "", quotaError: "", chatError: "", rows: [{ id: "1", role: "assistant", text: "旧回复" }], reply: "本轮回复", images: {} as Record<string, Array<{ src: string; title?: string }>>, files: {} as Record<string, Array<{ path: string; remote?: string; plain?: boolean }>>, permission: undefined as Permission | undefined, clicked: [] as string[], nextPermission: undefined as Permission | undefined, taskPages: [["session_test"]], expanded: 0 };
  const lists = new WeakMap<Permission, any>();
  const uploads: Array<{ id: string; filename: string; status: string; kind?: "image" }> = [];
  const delivered: Array<{ path: string; data: Buffer }> = [];
  let fileInputAvailable = true;
  function permissionList(): any {
    if (!page.permission) return null;
    const permission = page.permission;
    if (lists.has(permission)) return lists.get(permission);
    let selected = 0;
    const nodes = permission.labels.map((label, index) => ({
      innerText: `${index + 1}. ${label}`,
      getAttribute: (name: string) => name === "aria-label" ? label : name === "aria-selected" ? String(index === selected) : name === "aria-disabled" ? String(!!permission.disabled) : name === "data-permission-option-kind" ? ["allowOnce", "allowAlways", "rejectOnce"][index] : null,
      get disabled() { return !!permission.disabled; },
      focus() { selected = index; },
      click() {
        assert.equal(selected, index, "必须先选中再确认权限");
        page.clicked.push(label); page.permission = page.nextPermission; page.nextPermission = undefined;
        page.running = !!page.permission;
      },
      closest: () => list,
    }));
    const list = { parentElement: { previousElementSibling: { innerText: permission.prompt } }, querySelectorAll: () => nodes };
    lists.set(permission, list);
    return list;
  }
  const content = (text: string, rowId?: string, user = false) => ({
    innerText: user && page.renderedUser !== undefined ? page.renderedUser : text,
    ...(user ? { __reactFiber_test: { memoizedProps: { rowId, contentText: text } } } : page.assistantSource ? { __reactFiber_test: { memoizedProps: { row: page.assistantSource, copyText: "其它行的回复内容" } } } : {}),
    querySelectorAll: (query: string) => query.includes("data-markdown-image") ? (page.images[rowId ?? ""] ?? []).map(image => ({
      getAttribute: (name: string) => name === "src" ? image.src : null,
      closest: () => ({ getAttribute: (name: string) => name === "title" ? image.title ?? null : null }),
    })) : query === "button[title]" ? (page.files[rowId ?? ""] ?? []).map(file => ({
      getAttribute: (name: string) => name === "title" ? file.path : null,
      __reactFiber_test: { memoizedProps: file.plain ? {} : { fileLink: { path: file.path, workspaceRemoteSessionId: file.remote } } },
    })) : [],
  });
  const editor = { get innerText() { return page.draft; }, focus() {}, getAttribute: () => String(page.editable) };
  const errorNodes = {
    errors: { get innerText() { return page.errors; } },
    quotaError: { get innerText() { return page.quotaError; } },
    chatError: { get innerText() { return page.chatError; } },
  };
  const send = { get disabled() { return !page.draft; }, getAttribute: () => null, click() {
    page.sent++;
    page.errors = page.quotaError = page.chatError = "";
    if (page.sessionId === "draft") page.sessionId = "session_test";
    page.rows.push({ id: "2", role: "user", text: page.draft }, { id: "3", role: "assistant", text: page.reply });
    page.draft = "";
    uploads.length = 0;
  } };
  const root = {
    closest: (selector: string) => selector.includes('[inert]') ? (workspaceHidden ? {} : null) : ({ getAttribute: () => page.running ? "true" : page.hostState }),
    querySelector(selector: string): any {
      if (selector.includes('[data-task-list-show-more="true"]')) return page.expanded + 1 < page.taskPages.length ? { getAttribute: () => null, click() { page.expanded++; } } : null;
      if (selector.startsWith('[data-testid="task-item-')) {
        const id = selector.slice('[data-testid="task-item-'.length, -2);
        return page.taskPages.slice(0, page.expanded + 1).flat().includes(id) ? { getAttribute: () => null, click() { page.sessionId = id; page.errors = page.quotaError = page.chatError = ""; } } : null;
      }
      if (selector.includes("data-permission-option-kind")) return permissionList()?.querySelectorAll()[0] ?? null;
      if (selector === '[data-testid="v4-composer-input"]') return editor;
      if (selector === '[data-testid="v4-session-pane-workspace-main"]') return { getAttribute: () => page.sessionId };
      if (selector === '[data-testid="v4-composer-send"]') return send;
      if (selector === '[data-testid="task-new-button"]') return { getAttribute: () => null, click() { page.draft = ""; page.sessionId = "draft"; page.rows = []; page.errors = page.quotaError = page.chatError = ""; } };
      if (selector.startsWith('[data-testid="v4-feedback-like-')) return page.completed ? {} : null;
      if (/停止|Stop|chat-loading/.test(selector)) return page.running ? {} : null;
      if (selector.includes('v4-session-quota-banner') && page.quotaError) return errorNodes.quotaError;
      if (selector.includes('chat-error-banner') && page.chatError) return errorNodes.chatError;
      if (/role="alert"|error/.test(selector)) return page.errors ? errorNodes.errors : null;
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector.includes('data-composer-attachment-kind')) return uploads.map(item => ({
        getAttribute: (name: string) => name === "data-testid" ? item.id : name === "data-upload-status" ? item.status : null,
        querySelector: (selector: string) => (item.kind === "image" ? selector === "img[alt]" : selector === "[title]") ? { getAttribute: () => item.filename } : null,
      }));
      if (selector.includes("data-permission-option-kind")) return permissionList()?.querySelectorAll() ?? [];
      if (selector !== '[data-row-id]') return [];
      return page.rows.map(row => ({
        getAttribute: (name: string) => name === "data-row-id" ? row.id : null,
        classList: { contains: (name: string) => name === "group/assistant-row" && row.role === "assistant" },
        querySelector: (query: string) => query.includes("data-v4-user-input") ? row.role === "user" ? content(row.text, row.id, true) : null : row.role === "assistant" ? content(row.text, row.id) : null,
      }));
    },
  };
  const document = { querySelector: (selector: string) => selector === '[data-testid="v4-pane-shell-workspace-main"]' ? root : root.querySelector(selector), querySelectorAll: (selector: string) => root.querySelectorAll(selector), addEventListener() {}, removeEventListener() {} };
  const client = new ZcodeCdpClient({ timeoutMs });
  const internal = client as any;
  internal.evaluate = async (expression: string) => {
    const value = await runInNewContext(expression, { document, window: { addEventListener() {}, removeEventListener() {} }, location: { href: "zcode://workspace" }, crypto: { randomUUID }, setInterval, clearInterval, setTimeout, clearTimeout, MutationObserver: class { observe() {} disconnect() {} } });
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  };
  internal.cdp = async (method: string, params: any) => {
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelector") { assert.match(params.selector, /v4-pane-shell-workspace-main.*v4-composer.*input/); return { nodeId: fileInputAvailable ? 2 : 0 }; }
    if (method === "DOM.setFileInputFiles") {
      assert.equal(params.nodeId, 2);
      for (const path of params.files) { delivered.push({ path, data: await readFile(path) }); uploads.push({ id: `v4-attachment-${uploads.length}`, filename: basename(path), status: "ready" }); }
      return {};
    }
    assert.equal(method, "Input.insertText"); page.inserted++; page.draft += params.text;
  };
  return { page, client, document, internal, errorNodes, uploads, delivered, hideWorkspace() { workspaceHidden = true; }, disableFileInput() { fileInputAvailable = false; } };
}

test("ZCode 设置页的隐藏工作区不暴露旧错误、草稿或回复，也不输入和提交", async () => {
  const { page, client, internal, hideWorkspace } = fixture();
  page.quotaError = "旧的模型不可用提示";
  page.draft = "原草稿";
  hideWorkspace();
  const snapshot = await internal.evaluate(zcodeSnapshotScript);
  assert.equal(snapshot.unavailable, true);
  assert.equal(snapshot.editor, false);
  assert.equal(snapshot.error, "");
  assert.equal(snapshot.draft, "");
  assert.deepEqual(snapshot.rows, []);
  await assert.rejects(() => client.direct("测试消息"), /返回工作区/);
  assert.equal(page.draft, "原草稿");
  assert.equal(page.inserted, 0);
  assert.equal(page.sent, 0);
});

test("ZCode 入站文件通过原生控件保留中文文件名、重复文件名及完整字节", async () => {
  const { page, client, delivered } = fixture();
  const attachments: AgentAttachment[] = [
    { kind: "file", filename: "输入 文件.txt", contentType: "text/plain", data: Buffer.from("完整内容\n".repeat(12000)) },
    { kind: "file", filename: "输入 文件.txt", contentType: "text/plain", data: Buffer.from("第二个同名文件") },
    { kind: "file", filename: "数据.bin", contentType: "application/octet-stream", data: Buffer.from([0, 1, 2, 255]) },
  ];
  try {
    const result = await client.complete({ task: "读取本条附件", attachments, timeoutMs: 2500 });
    assert.equal(result.text, "本轮回复"); assert.equal(page.sent, 1);
    assert.equal(delivered.length, attachments.length);
    for (const [index, file] of delivered.entries()) { assert.equal(basename(file.path), attachments[index].filename); assert.deepEqual(file.data, attachments[index].data); assert.deepEqual(await readFile(file.path), file.data); }
    assert.notEqual(delivered[0].path, delivered[1].path);
  } finally { if (delivered.length) await rm(dirname(dirname(delivered[0].path)), { recursive: true, force: true }); }
});

test("ZCode 图片缩略图仅以 alt 保存文件名时，校验就绪并保留图片字节", async () => {
  const { client, page, internal, delivered, uploads } = fixture(100);
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", "base64");
  const cdp = internal.cdp;
  internal.cdp = async (...args: any[]) => {
    const result = await cdp(...args);
    if (args[0] === "DOM.setFileInputFiles") uploads[0].kind = "image";
    return result;
  };
  try {
    const result = await client.complete({ task: "描述这张图片", attachments: [{ kind: "image", filename: "送友人.png", contentType: "image/png", data: image }], timeoutMs: 2500 });
    assert.equal(page.sent, 1); assert.equal(result.text, "本轮回复");
    assert.equal(basename(delivered[0].path), "送友人.png");
    assert.deepEqual(delivered[0].data, image);
  } finally { if (delivered.length) await rm(dirname(dirname(delivered[0].path)), { recursive: true, force: true }); }
});

test("ZCode 不向当前任务已有的待发附件追加输入或发送", async () => {
  const { client, page, uploads } = fixture(); uploads.push({ id: "v4-attachment-user", filename: "用户草稿.txt", status: "ready" });
  await assert.rejects(client.complete({ task: "读取附件" }), /草稿|附件/);
  assert.equal(page.sent, 0); assert.equal(page.inserted, 0); assert.equal(uploads[0].filename, "用户草稿.txt");
});

for (const operation of ["new", "restore"] as const) test(`ZCode ${operation === "new" ? "新建" : "恢复"}任务不受原任务文字和附件草稿阻止，不改写原内容`, async () => {
  const { client, page, uploads, document } = fixture();
  page.draft = "用户尚未发送的内容";
  uploads.push({ id: "v4-attachment-user", filename: "用户草稿.txt", status: "ready" });
  const query = document.querySelector;
  let clicks = 0;
  document.querySelector = (selector: string) => {
    if (selector === (operation === "new" ? '[data-testid="task-new-button"]' : '[data-testid="task-item-session_original"]')) {
      return { disabled: false, getAttribute: () => null, click() {
        clicks++;
        assert.equal(page.draft, "用户尚未发送的内容");
        assert.equal(uploads[0].filename, "用户草稿.txt");
        // 模拟原生页面切换，新页面不显示原任务的草稿；插件不能提前清理它们。
        page.sessionId = operation === "new" ? "draft" : "session_original";
        page.draft = ""; page.rows = []; uploads.length = 0;
      } } as any;
    }
    return query(selector);
  };
  if (operation === "new") await client.createTask();
  else await client.activateConversation("session_original");
  assert.equal(clicks, 1);
  assert.equal(page.inserted, 0);
  assert.equal(page.sent, 0);
  assert.equal(page.sessionId, operation === "new" ? "draft" : "session_original");
});

test("ZCode 原生附件入口缺失、上传失败或会话变化时不发送", async () => {
  for (const mode of ["missing", "failed", "session", "cancel"] as const) {
    const { client, page, internal, delivered, uploads, disableFileInput } = fixture(100);
    const controller = new AbortController(); const cdp = internal.cdp;
    if (mode === "missing") disableFileInput();
    internal.cdp = async (...args: any[]) => { const result = await cdp(...args); if (args[0] === "DOM.setFileInputFiles") { if (mode === "failed") uploads[0].status = "failed"; if (mode === "session") page.sessionId = "other"; if (mode === "cancel") controller.abort(new Error("已取消")); } return result; };
    try { await assert.rejects(client.complete({ task: "读取附件", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: Buffer.from("测试") }], signal: controller.signal }), /控件|上传|变化|取消/); assert.equal(page.sent, 0); }
    finally { if (delivered.length) await rm(dirname(dirname(delivered[0].path)), { recursive: true, force: true }); }
  }
});

test("ZCode 等待附件就绪，填写消息期间附件变化则不发送", async () => {
  for (const changed of [false, true]) {
    const { client, page, internal, delivered, uploads } = fixture(1500);
    const cdp = internal.cdp;
    let timer: ReturnType<typeof setTimeout> | undefined;
    internal.cdp = async (...args: any[]) => {
      const result = await cdp(...args);
      if (args[0] === "DOM.setFileInputFiles") {
        uploads[0].status = "uploading";
        timer = setTimeout(() => { uploads[0].status = "ready"; }, 30);
      }
      if (args[0] === "Input.insertText") { assert.equal(uploads[0].status, "ready"); if (changed) uploads[0].filename = "其他文件.txt"; }
      return result;
    };
    try {
      const result = client.complete({ task: "读取附件", attachments: [{ kind: "file", filename: "输入.txt", contentType: "text/plain", data: Buffer.from("测试") }] });
      if (changed) { await assert.rejects(result, /附件.*校验失败/); assert.equal(page.sent, 0); }
      else { assert.equal((await result).text, "本轮回复"); assert.equal(page.sent, 1); }
    } finally { clearTimeout(timer); if (delivered.length) await rm(dirname(dirname(delivered[0].path)), { recursive: true, force: true }); }
  }
});

test("ZCode 快照按真实 v4 DOM 区分用户、助手与工具行", () => {
  const { page, document } = fixture();
  page.rows.push({ id: "2", role: "user", text: "请回复" }, { id: "3", role: "tool", text: "思考与工具输出" });
  const state = runInNewContext(zcodeSnapshotScript, { document });
  assert.deepEqual(JSON.parse(JSON.stringify(state.rows)), [{ id: "1", role: "assistant", text: "旧回复", finished: true }, { id: "2", role: "user", text: "请回复" }]);
});

test("ZCode 本轮匹配使用 React 原始用户文本，不使用格式化后的渲染文字", async () => {
  const { page, client, document } = fixture();
  const task = "运行 $d 中的命令并回复本轮结果";
  page.renderedUser = "运行 D 中的命令并回复本轮结果";
  const result = await client.complete({ task, timeoutMs: 2000 });
  assert.equal(result.text, "本轮回复");
  assert.equal(page.sent, 1);
  const state = runInNewContext(zcodeSnapshotScript, { document });
  assert.equal(state.rows.find((row: { role: string; text: string }) => row.role === "user")?.text, task);
});

test("ZCode 重载任务的输入框只读时等待可编辑再输入，持续只读时不发送", async () => {
  for (const loads of [true, false]) {
    const { page, client, internal, document } = fixture(loads ? 1000 : 20);
    page.editable = false;
    assert.equal(runInNewContext(zcodeSnapshotScript, { document }).editor, false);
    const evaluate = internal.evaluate;
    let polls = 0;
    internal.evaluate = async (expression: string) => {
      if (expression === zcodeSnapshotScript && ++polls === 3 && loads) page.editable = true;
      return evaluate(expression);
    };
    const cdp = internal.cdp;
    internal.cdp = async (...args: unknown[]) => { assert.equal(page.editable, true); return cdp(...args); };
    if (loads) assert.equal((await client.complete({ task: "继续原任务" })).text, "本轮回复");
    else await assert.rejects(client.complete({ task: "继续原任务" }), /输入框未就绪/);
    assert.equal(page.sent, loads ? 1 : 0);
    assert.equal(page.inserted, loads ? 1 : 0);
  }
});

test("ZCode 冷启动后新建或恢复任务前等待编辑器解除只读", async () => {
  for (const operation of ["new", "restore"] as const) {
    const { page, client, internal } = fixture(1000);
    page.editable = false;
    page.taskPages.push(["session_original"]);
    const evaluate = internal.evaluate;
    let polls = 0;
    internal.evaluate = async (expression: string) => {
      if (++polls === 3) page.editable = true;
      return evaluate(expression);
    };
    if (operation === "new") await client.createTask();
    else await client.activateConversation("session_original");
    assert.equal(page.sessionId, operation === "new" ? "draft" : "session_original");
    assert.equal(page.inserted, 0);
    assert.equal(page.sent, 0);
  }
});

test("ZCode 恢复被显示更多折叠的原任务，不新建或发送消息", async () => {
  const { page, client } = fixture(1000);
  page.taskPages = [["session_test"], ["session_other"], ["session_original"]];
  await client.activateConversation("session_original");
  assert.equal(page.sessionId, "session_original");
  assert.equal(page.expanded, 2);
  assert.equal(page.sent, 0);
  assert.equal(page.inserted, 0);
});

test("ZCode 旧会话错误横幅不阻止新建或恢复其他任务", async () => {
  for (const operation of ["new", "restore"] as const) {
    const { page, client } = fixture(1000);
    page.chatError = "[1313][请求频率已受到限制。]";
    page.taskPages.push(["session_original"]);
    if (operation === "new") await client.createTask();
    else await client.activateConversation("session_original");
    assert.equal(page.sessionId, operation === "new" ? "draft" : "session_original");
    assert.equal(page.chatError, "");
    assert.equal(page.inserted, 0);
    assert.equal(page.sent, 0);
  }
});

test("ZCode 同一会话有旧错误横幅时仍可提交新请求", async () => {
  const { page, client } = fixture();
  page.chatError = "[1313][上一轮请求频率已受到限制。]";
  assert.equal((await client.complete({ task: "用户重新发起请求" }, undefined, false, "session_test")).text, "本轮回复");
  assert.equal(page.sessionId, "session_test");
  assert.equal(page.inserted, 1);
  assert.equal(page.sent, 1);
});

test("ZCode 提交后旧错误横幅延迟消失时继续等本轮回复", async () => {
  const { page, client, internal } = fixture();
  const previousError = "[1313][上一轮错误]";
  page.chatError = previousError;
  const evaluate = internal.evaluate;
  let polls = 0;
  internal.evaluate = async (expression: string) => {
    if (page.sent && expression === zcodeSnapshotScript) page.chatError = ++polls < 4 ? previousError : "";
    return evaluate(expression);
  };
  assert.equal((await client.complete({ task: "用户主动重试", timeoutMs: 3000 })).text, "本轮回复");
  assert.ok(polls >= 4);
  assert.equal(page.sent, 1);
});

test("ZCode 重试后文案相同的新错误和同一横幅的新文案都及时回传", async () => {
  for (const remount of [true, false]) {
    const { page, client, internal, errorNodes } = fixture();
    page.chatError = "[1313][请求频率限制]";
    const evaluate = internal.evaluate;
    internal.evaluate = async (expression: string) => {
      if (page.sent && expression === zcodeSnapshotScript) {
        page.chatError = remount ? "[1313][请求频率限制]" : "[1313][本轮请求频率限制]";
        if (remount) errorNodes.chatError = { get innerText() { return page.chatError; } };
      }
      return evaluate(expression);
    };
    await assert.rejects(client.complete({ task: "用户主动重试", timeoutMs: 1000 }), /1313/);
    assert.equal(page.sent, 1);
  }
});

test("ZCode 展开后仍无原任务时保留当前任务并报错", async () => {
  const { page, client } = fixture(1000);
  page.taskPages.push(["session_other"]);
  await assert.rejects(client.activateConversation("session_missing"), /未找到原任务/);
  assert.equal(page.expanded, 1);
  assert.equal(page.sessionId, "session_test");
  assert.equal(page.sent, 0);
});

test("ZCode 旧错误不影响生成和权限等待的任务切换保护", async () => {
  for (const operation of ["new", "restore"] as const) for (const kind of ["running", "permission"] as const) {
    const { page, client } = fixture();
    page.chatError = "[1313][上一轮请求频率已受到限制。]";
    page.taskPages.push(["session_original"]);
    if (kind === "running") page.running = true;
    if (kind === "permission") page.permission = { prompt: "确认权限", labels: ["允许", "拒绝"] };
    await assert.rejects(operation === "new" ? client.createTask() : client.activateConversation("session_original"), /生成|权限/);
    assert.equal(page.expanded, 0);
    assert.equal(page.sessionId, "session_test");
  }
});

test("ZCode 填写 Lexical 编辑器并只返回本轮助手文本", async () => {
  const { page, client } = fixture();
  assert.equal(await client.direct("请回复本轮文本", 2000), "本轮回复");
  assert.equal(page.inserted, 1);
  assert.equal(page.sent, 1);
});

test("ZCode 最终助手行中的 data URI 图片作为附件返回", async () => {
  const { page, client } = fixture();
  const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const image = { src: `data:image/png;base64,${data.toString("base64")}`, title: "C:/Users/M2LIH/.zcode/visualizations/sales-bar-chart.png" };
  page.images = { "1": [image], "2": [image], "3": [image], "tool": [image] };
  page.rows.push({ id: "tool", role: "tool", text: "工具预览" });
  const result = await client.complete({ task: "生成销售图表", timeoutMs: 2000 });
  assert.equal(result.attachments?.length, 1);
  assert.equal(result.attachments?.[0].filename, "sales-bar-chart.png");
  assert.equal(result.attachments?.[0].kind, "image");
  assert.equal(result.attachments?.[0].contentType, "image/png");
  assert.deepEqual(Buffer.from(result.attachments?.[0].data ?? []), data);
});

test("ZCode 支持仅含图片的回复、多张图片及无路径时的文件名", async () => {
  const { page, client } = fixture();
  page.reply = "";
  page.images["3"] = [
    { src: "data:image/jpeg;base64,/9j/AQ==", title: "C:\\临时目录\\图表.jpg" },
    { src: `data:image/webp;base64,${Buffer.from("RIFF0000WEBP").toString("base64")}` },
  ];
  const result = await client.complete({ task: "生成两张图", timeoutMs: 2000 });
  assert.equal(result.attachments?.length, 2);
  assert.equal(result.attachments?.[0].filename, "图表.jpg");
  assert.equal(result.attachments?.[1].contentType, "image/webp");
  assert.match(result.attachments?.[1].filename ?? "", /^zcode-.+\.webp$/);
  assert.ok(result.text);
});

test("ZCode 拒绝非图片来源、损坏编码、错误 MIME 和无效文件名", async () => {
  for (const image of [
    { src: "https://example.com/result.png" },
    { src: "data:text/plain;base64,SGVsbG8=" },
    { src: "data:image/png;base64,bm90LWltYWdl" },
    { src: "data:image/png;base64,/9j/AQ==" },
    { src: "data:image/jpeg;base64,/9j/AQ==!" },
    { src: "data:image/jpeg;base64,/9j/AQ" },
    { src: "data:image/jpeg;base64,/9j/AQ==", title: "坏\u0000图.jpg" },
  ]) {
    const { page, client } = fixture();
    page.images["3"] = [image];
    await assert.rejects(client.complete({ task: "返回图片", timeoutMs: 2000 }), /图片|编码|文件名/, JSON.stringify(image));
    assert.equal(page.sent, 1);
  }
});

test("ZCode 图片返回前限制附件数量、单项和总大小", async () => {
  for (const images of [
    Array(MAX_ATTACHMENTS + 1).fill({ src: "data:image/jpeg;base64,/9j/AQ==" }),
    [{ src: "data:image/png;base64," + "A".repeat(Math.ceil((MAX_ATTACHMENT_BYTES + 1) / 3) * 4) }],
    Array(3).fill({ src: "data:image/png;base64," + "A".repeat(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES / 3 / 3) * 4 + 4) }),
  ]) {
    const { page, client } = fixture();
    page.images["3"] = images;
    await assert.rejects(client.complete({ task: "返回超限图片", timeoutMs: 2000 }), /32|64|8/);
    assert.equal(page.sent, 1);
  }
});

test("ZCode 读取最终图片时再次核对任务和轮次", async () => {
  for (const change of ["session", "user"]) {
    const { page, client, internal } = fixture();
    page.images["3"] = [{ src: "data:image/jpeg;base64,/9j/AQ==" }];
    const evaluate = internal.evaluate;
    internal.evaluate = async (expression: string) => {
      if (expression.includes("data-markdown-image")) {
        if (change === "session") page.sessionId = "其他任务";
        else page.rows.push({ id: "4", role: "user", text: "人工追加" });
      }
      return evaluate(expression);
    };
    await assert.rejects(client.complete({ task: "私有图片", timeoutMs: 2000 }), /变化|切换|轮次/);
  }
});

test("ZCode 最终回复仍在更新时等待稳定附件而不误报换轮", async () => {
  const { page, client, internal } = fixture();
  const image = { src: "data:image/png;base64,iVBORw0KGgoBAgM=", title: "本轮图片.png" };
  page.images["3"] = [image];
  const evaluate = internal.evaluate;
  let changed = false;
  internal.evaluate = async (expression: string) => {
    const value = await evaluate(expression);
    if (!changed && expression.includes("data-markdown-image")) {
      changed = true;
      const reply = page.rows.at(-1)!;
      const text = reply.text;
      setTimeout(() => {
        reply.text = "正文挂载中";
        setTimeout(() => { reply.text = text; }, 500);
      }, 150);
    }
    return value;
  };
  const result = await client.complete({ task: "生成图片", timeoutMs: 3000 });
  assert.equal(result.text, "本轮回复");
  assert.equal(result.attachments?.[0].filename, "本轮图片.png");
  assert.equal(changed, true);
});

test("ZCode 完成回复没有正文和图片时不虚报附件已生成", async () => {
  const { page, client } = fixture();
  page.reply = "";
  await assert.rejects(client.complete({ task: "返回图片", timeoutMs: 600 }), /超时/);
});

test("ZCode 图片无替代文字时以正式文件链接的名称回传并去重", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-image-link-name-"));
  try {
    const path = join(dir, "正式图片.png"); const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]); await writeFile(path, data);
    const { page, client } = fixture(); page.images["3"] = [{ src: `data:image/png;base64,${data.toString("base64")}` }]; page.files["3"] = [{ path }];
    const result = await client.complete({ task: "生成图片", timeoutMs: 2000 });
    assert.equal(result.attachments?.length, 1); assert.equal(result.attachments?.[0].filename, "正式图片.png"); assert.deepEqual(Buffer.from(result.attachments![0].data), data);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ZCode 等待正文完成后异步挂载的图片", async () => {
  const { page, client, internal } = fixture();
  const image = { src: "data:image/png;base64,iVBORw0KGgoBAgM=", title: "延迟图.png" };
  let reads = 0;
  const evaluate = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (expression.includes("data-markdown-image") && ++reads === 1) setTimeout(() => { page.images["3"] = [image]; }, 500);
    return evaluate(expression);
  };
  const result = await client.complete({ task: "异步生成图片", timeoutMs: 3000 });
  assert.equal(result.attachments?.[0].filename, "延迟图.png");
});

test("ZCode 最终助手行的正式文件链接回传普通文件、视频，并与预览图片去重", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-files-"));
  try {
    const text = Buffer.from("本轮文件\n");
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const mp4 = Buffer.from("0000ftypisom0000");
    for (const [name, data] of [["结果.txt", text], ["图片.png", png], ["视频.mp4", mp4]] as const) await writeFile(join(dir, name), data);
    const { page, client } = fixture();
    const current = ["结果.txt", "图片.png", "视频.mp4"].map(name => ({ path: join(dir, name) }));
    page.files = { "1": [{ path: join(dir, "旧文件.txt") }], "2": current, "3": [...current, current[0], { path: join(dir, "任意提示.txt"), plain: true }], tool: current };
    page.images["3"] = [{ src: `data:image/png;base64,${png.toString("base64")}`, title: join(dir, "图片.png") }];
    const result = await client.complete({ task: "生成并交付三个文件", timeoutMs: 3000 });
    assert.equal(result.attachments?.length, 3);
    for (const [name, data, type, kind] of [["结果.txt", text, "text/plain", "file"], ["图片.png", png, "image/png", "image"], ["视频.mp4", mp4, "video/mp4", "file"]] as const) {
      const file: AgentAttachment | undefined = result.attachments!.find(item => item.filename === name);
      assert.ok(file, name); assert.equal(file.contentType, type); assert.equal(file.kind, kind); assert.deepEqual(Buffer.from(file.data), data);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ZCode 仅文件回复也回传，并保留未知格式的文件字节", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-file-only-"));
  try {
    const path = join(dir, "结果.bin"); const bytes = Buffer.from([0, 1, 2, 255]); await writeFile(path, bytes);
    const { page, client } = fixture(); page.reply = ""; page.files["3"] = [{ path }];
    const result = await client.complete({ task: "交付文件", timeoutMs: 2000 });
    assert.deepEqual(Buffer.from(result.attachments![0].data), bytes); assert.equal(result.attachments![0].contentType, "application/octet-stream"); assert.ok(result.text);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ZCode 文件链接拒绝相对路径、网络路径和远程工作区", async () => {
  for (const file of [{ path: "relative.txt" }, { path: "https://example.com/a.txt" }, { path: "\\\\server\\share\\a.txt" }, { path: "\\root-relative.txt" }, { path: "//server/share/a.txt" }, { path: join(tmpdir(), "a.txt"), remote: "ssh-private" }]) {
    const { page, client } = fixture(); page.files["3"] = [file];
    await assert.rejects(client.complete({ task: "交付文件", timeoutMs: 2500 }), /文件.*路径|远程工作区/);
  }
});

test("ZCode 文件读取明确报告缺失、目录、超限和伪装视频", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-file-errors-"));
  try {
    await mkdir(join(dir, "目录")); await writeFile(join(dir, "超限.bin"), "a"); await truncate(join(dir, "超限.bin"), MAX_ATTACHMENT_BYTES + 1); await writeFile(join(dir, "伪装.mp4"), "not a video");
    for (const [name, expected] of [["缺失.txt", /读取失败/], ["目录", /普通文件/], ["超限.bin", /32 MiB/], ["伪装.mp4", /视频.*类型/]] as const) {
      const { page, client } = fixture(); page.files["3"] = [{ path: join(dir, name) }];
      await assert.rejects(client.complete({ task: "交付文件", timeoutMs: 2500 }), expected);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ZCode 在文件路径被替换的读取窗口拒绝新文件", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-file-replaced-"));
  const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
  try {
    const path = join(dir, "原文件.txt"); await writeFile(path, "原始交付内容");
    const originalOpen = fsp.open;
    t.mock.method(fsp, "open", async (...args: Parameters<typeof fsp.open>) => {
      await fsp.rename(path, join(dir, "原文件备份.txt")); await writeFile(path, "替换后的内容");
      return originalOpen(...args);
    });
    await assert.rejects((fixture().internal).replyFileAttachments([path], []), /读取前已变化/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ZCode 文件附件超出数量时明确失败", async () => {
  const { page, client } = fixture(); page.files["3"] = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ({ path: join(tmpdir(), `${i}.txt`) }));
  await assert.rejects(client.complete({ task: "交付文件", timeoutMs: 2500 }), /8 个/);
});

test("ZCode 附件回传前复核会话、链接与取消状态", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-file-state-"));
  try {
    const path = join(dir, "结果.txt"); await writeFile(path, "测试");
    for (const change of ["session", "link", "cancel"] as const) {
      const { page, client, internal } = fixture(); page.files["3"] = [{ path }];
      const controller = new AbortController(); const read = internal.replyFileAttachments.bind(client);
      internal.replyFileAttachments = async (...args: unknown[]) => { const result = await read(...args); if (change === "session") page.sessionId = "另一个任务"; else if (change === "link") page.files["3"] = []; else controller.abort(new Error("已取消")); return result; };
      await assert.rejects(client.complete({ task: "交付文件", timeoutMs: 2000, signal: controller.signal }), /变化|取消/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ZCode 文件读取遵循普通文件检查及合并附件总量限制", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-file-limits-"));
  try {
    const target = join(dir, "源文件.txt"); await writeFile(target, "abc");
    if (process.platform !== "win32") {
      const link = join(dir, "链接.txt"); await symlink(target, link);
      await assert.rejects((fixture().internal).replyFileAttachments([link], []), /普通文件/);
    } else t.diagnostic("Windows 符号链接创建需要额外系统权限；普通文件和大小限制仍执行");
    const paths = [];
    for (let i = 0; i < 3; i++) { const path = join(dir, `${i}.bin`); await writeFile(path, "a"); await truncate(path, 22 * 1024 * 1024); paths.push(path); }
    await assert.rejects((fixture().internal).replyFileAttachments(paths, []), /64 MiB/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ZCode 有用户草稿或正在生成时不输入、不发送", async () => {
  for (const kind of ["draft", "running"] as const) {
    const { page, client } = fixture();
    if (kind === "draft") page.draft = "用户未发送的内容";
    else page.running = true;
    await assert.rejects(() => client.direct("新请求", 100), /草稿|生成/);
    assert.equal(page.inserted, 0);
    assert.equal(page.sent, 0);
    if (kind === "draft") assert.equal(page.draft, "用户未发送的内容");
  }
});

test("ZCode 发送端必须核对逻辑会话预期的原生任务", async () => {
  for (const expectedConversationId of ["session_original", null]) {
    const { page, client } = fixture();
    await assert.rejects(() => client.complete({ task: "peer 私有续聊" }, undefined, false, expectedConversationId), /任务.*切换|任务.*不符/);
    assert.equal(page.inserted, 0);
    assert.equal(page.sent, 0);
  }
});

test("ZCode 点击发送时复核所属任务未开始运行", async () => {
  const { page, client, internal } = fixture();
  const original = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (expression.includes('const existingIds = new Set')) page.hostState = "true";
    return original(expression);
  };
  await assert.rejects(() => client.direct("禁止并行发送", 50), /未发送消息/);
  assert.equal(page.sent, 0);
});

test("ZCode 本轮提交后的页面错误不能当成成功回复", async () => {
  const { page, client, internal } = fixture();
  const evaluate = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (page.sent) page.errors = "服务暂不可用";
    return evaluate(expression);
  };
  await assert.rejects(() => client.direct("测试", 100), /服务暂不可用/);
  assert.equal(page.sent, 1);
});

test("ZCode 本轮真实配额错误横幅及时回传且不重复发送", async () => {
  const { page, client, internal } = fixture();
  const evaluate = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (page.sent) page.quotaError = "当前系统繁忙，请切换模型、升级账户，或稍后再试。";
    return evaluate(expression);
  };
  await assert.rejects(() => client.direct("验收", 1000), /系统繁忙/);
  assert.equal(page.sent, 1);
});

test("ZCode v4 chat-error-banner 本轮配额错误及时回传且不等待超时", async () => {
  const { page, client, internal } = fixture();
  const evaluate = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (page.sent) page.chatError = "[1313][您的账户当前使用模式不符合公平使用策略，请求频率已受到限制。]";
    return evaluate(expression);
  };
  await assert.rejects(() => client.direct("验收", 1000), /1313|公平使用/);
  assert.equal(page.sent, 1);
});

test("ZCode 输入校验失败时不点击发送", async () => {
  const { page, client, internal } = fixture();
  internal.cdp = async () => { page.draft = "错误的输入"; };
  await assert.rejects(() => client.direct("正确的输入", 100), /校验/);
  assert.equal(page.sent, 0);
});

test("ZCode 等待新回复超时后不返回旧助手消息，也不重复提交", async () => {
  const { page, client, internal } = fixture();
  const original = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    const value = await original(expression);
    if (page.sent) page.rows = page.rows.filter(row => row.id !== "3");
    return value;
  };
  await assert.rejects(() => client.direct("测试超时", 30), /未确认.*完成|超时/);
  assert.equal(page.sent, 1);
});

test("ZCode 生成中的回复文本持续变化时重置无进展超时", async () => {
  const { page, client } = fixture(1200);
  page.completed = false;
  const originalReply = page.reply;
  page.reply = "正在生成";
  const internal = client as any;
  const originalEvaluate = internal.evaluate.bind(client);
  let sent = false;
  internal.evaluate = async (expression: string) => {
    const result = await originalEvaluate(expression);
    if (!sent && page.sent === 1) {
      sent = true;
      page.running = true;
      setTimeout(() => { page.rows.at(-1)!.text = "流式内容一"; }, 800);
      setTimeout(() => { page.rows.at(-1)!.text = "流式内容二"; }, 1600);
      setTimeout(() => { page.rows.at(-1)!.text = originalReply; page.completed = true; page.running = false; }, 2000);
    }
    return result;
  };
  assert.equal((await client.complete({ task: "读取流式回复", timeoutMs: 1200 })).text, originalReply);
});

test("ZCode 不在生成中的短暂停顿提前返回", async () => {
  const { page, client, internal } = fixture();
  const original = internal.evaluate;
  let polls = 0;
  internal.evaluate = async (expression: string) => {
    if (page.sent && expression === zcodeSnapshotScript) {
      polls++;
      page.running = polls < 4;
      if (polls === 4) page.rows.find(row => row.id === "3")!.text = "最终回复";
    }
    return original(expression);
  };
  assert.equal(await client.direct("测试长任务", 2500), "最终回复");
  assert.ok(polls >= 5);
});

test("ZCode 查询行完成后被移除，按所属任务状态确认结束", async () => {
  const { page, client, internal } = fixture();
  const original = internal.evaluate;
  let polls = 0;
  internal.evaluate = async (expression: string) => {
    if (page.sent && expression === zcodeSnapshotScript) {
      page.hostState = ++polls < 4 ? "true" : "false";
      if (polls === 4) page.rows.find(row => row.id === "3")!.text = "任务最终回复";
    }
    return original(expression);
  };
  assert.equal(await client.direct("等待所属任务完成", 2500), "任务最终回复");
  assert.ok(polls >= 5);
});

test("ZCode 等待期间桌面被切换时拒绝返回其他任务消息", async () => {
  const { page, client, internal } = fixture();
  const original = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (page.sent) page.sessionId = "session_other";
    return original(expression);
  };
  await assert.rejects(() => client.direct("测试", 2000), /切换/);
});

test("ZCode 不混入桌面人工追加的下一轮回复", async () => {
  const { page, client, internal } = fixture();
  const original = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (page.sent && page.rows.length === 3) page.rows.push({ id: "4", role: "user", text: "人工新问题" }, { id: "5", role: "assistant", text: "其他轮的回复" });
    return original(expression);
  };
  await assert.rejects(() => client.direct("插件的问题", 2000), /新增.*用户消息|追加/);
});

test("ZCode 在停止按钮短暂消失但没有完成标记时继续等待", async () => {
  const { page, client, internal } = fixture();
  const original = internal.evaluate;
  let polls = 0;
  (page as any).completed = false;
  internal.evaluate = async (expression: string) => {
    if (page.sent && expression === zcodeSnapshotScript && ++polls === 4) {
      (page as any).completed = true;
      page.rows.find(row => row.id === "3")!.text = "真正最终回复";
    }
    return original(expression);
  };
  assert.equal(await client.direct("等待最终结果", 2500), "真正最终回复");
});

test("ZCode 等待发送按钮时取消不能继续点击发送", async () => {
  const { page, client, internal } = fixture();
  const controller = new AbortController();
  const original = internal.evaluate;
  let checks = 0;
  internal.evaluate = async (expression: string) => {
    if (expression.includes("return button && !button.disabled;") && ++checks === 1) { controller.abort(new Error("请求已取消")); return false; }
    return original(expression);
  };
  await assert.rejects(() => client.complete({ task: "测试", timeoutMs: 1000, signal: controller.signal }), /取消/);
  assert.equal(page.sent, 0);
});

test("ZCode 提交后取消及时释放等待且不重复发送", async () => {
  const { page, client, internal } = fixture();
  const controller = new AbortController();
  const original = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (page.sent) { controller.abort(new Error("请求已取消")); page.running = true; }
    return original(expression);
  };
  const started = Date.now();
  await assert.rejects(() => client.complete({ task: "测试", timeoutMs: 1500, signal: controller.signal }), /取消/);
  assert.ok(Date.now() - started < 1000);
  assert.equal(page.sent, 1);
});

test("ZCode 新建任务点击前出现草稿时仍调用原生入口，不提前清空", async () => {
  const { page, client, internal, document } = fixture();
  const original = internal.evaluate;
  const query = document.querySelector;
  let draftAtClick: string | undefined;
  document.querySelector = (selector: string) => {
    const item = query(selector);
    if (selector !== '[data-testid="task-new-button"]') return item;
    return { disabled: false, getAttribute: () => null, click() { draftAtClick = page.draft; item.click(); } } as any;
  };
  internal.evaluate = async (expression: string) => {
    if (expression.includes("task-new-button")) page.draft = "用户刚输入的草稿";
    return original(expression);
  };
  await client.createTask();
  assert.equal(draftAtClick, "用户刚输入的草稿");
  assert.equal(page.sessionId, "draft");
});

function permissionFixture() {
  const value = fixture();
  const original = value.internal.evaluate;
  let shown = false;
  value.internal.evaluate = async (expression: string) => {
    if (value.page.sent && !shown) {
      shown = true;
      value.page.running = true;
      value.page.permission = { prompt: "需要权限\n运行命令：python 绘制图表.py", labels: ["允许", "始终允许此命令", "拒绝"] };
    }
    return original(expression);
  };
  return value;
}

test("ZCode 权限说明与编号选项先返回，不等待最终正文或自动批准", async () => {
  const { page, client } = permissionFixture();
  const result = await client.complete({ task: "生成测试图表", sessionId: "peer-A", timeoutMs: 1000 });
  assert.match(result.text, /运行命令：python 绘制图表.py/);
  assert.match(result.text, /1\. 允许\n2\. 始终允许此命令\n3\. 拒绝/);
  assert.equal(client.pendingInteractionSessionId?.(), "peer-A");
  assert.deepEqual(page.clicked, []);
});

test("ZCode peer 的编号或选项文字选择继续原轮次，不作为新聊天发送", async () => {
  for (const task of ["３", "拒绝"]) {
    const { page, client } = permissionFixture();
    await client.complete({ task: "生成测试图表", sessionId: "peer-A", timeoutMs: 1000 });
    assert.equal((await client.complete({ task, sessionId: "peer-A", timeoutMs: 1500 }, undefined, false, "session_test")).text, "本轮回复");
    assert.deepEqual(page.clicked, ["拒绝"]);
    assert.equal(page.sent, 1);
    assert.equal(page.inserted, 1);
    assert.equal(client.pendingInteractionSessionId?.(), undefined);
  }
});

test("ZCode 权限确认后将原轮生成图片交给插件返回", async () => {
  const { page, client } = permissionFixture();
  client.connected = () => true;
  const plugin = new ZcodePlugin({ client });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
  try {
    assert.match((await plugin.handle({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 })).text, /权限/);
    page.images["3"] = [{ src: "data:image/jpeg;base64,/9j/AQ==", title: "result.jpg" }];
    const result = await plugin.handle({ task: "允许", sessionId: "peer-A", timeoutMs: 2000 });
    assert.equal(result.attachments?.length, 1);
    assert.equal(result.attachments?.[0].filename, "result.jpg");
    assert.equal(page.sent, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("ZCode 无效选择再次返回选项，并保持等待", async () => {
  const { page, client } = permissionFixture();
  const first = await client.complete({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 });
  assert.deepEqual(await client.complete({ task: "随便", sessionId: "peer-A" }), first);
  assert.deepEqual(page.clicked, []);
  assert.equal(page.sent, 1);
});

test("ZCode 其他 peer 或话题不得确认当前权限", async () => {
  const { page, client } = permissionFixture();
  await client.complete({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 });
  for (const sessionId of ["peer-B", undefined]) await assert.rejects(() => client.complete({ task: "1", sessionId }), /另一个会话/);
  assert.deepEqual(page.clicked, []);
  assert.equal(page.sent, 1);
});

test("ZCode 选择前面板被同文案的新权限替换也拒绝确认", async () => {
  const { page, client } = permissionFixture();
  await client.complete({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 });
  page.permission = { ...page.permission!, labels: [...page.permission!.labels] };
  await assert.rejects(() => client.complete({ task: "1", sessionId: "peer-A" }), /权限.*变化|权限.*不符/);
  assert.deepEqual(page.clicked, []);
});

test("ZCode 点击权限时再次核对任务、面板与新增人工消息", async () => {
  for (const change of ["session", "permission", "user", "draft", "disabled"]) {
    const { page, client, internal } = permissionFixture();
    await client.complete({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 });
    const original = internal.evaluate;
    internal.evaluate = async (expression: string) => {
      if (expression.includes("option.click()")) {
        if (change === "session") page.sessionId = "another-task";
        if (change === "permission") page.permission = { prompt: "另一条命令", labels: ["允许", "拒绝"] };
        if (change === "user") page.rows.push({ id: "4", role: "user", text: "桌面人工追加" });
        if (change === "draft") page.draft = "人工草稿";
        if (change === "disabled") page.permission!.disabled = true;
      }
      return original(expression);
    };
    await assert.rejects(() => client.complete({ task: "1", sessionId: "peer-A" }), /变化|不可用|草稿|人工|切换/);
    assert.deepEqual(page.clicked, [], change);
  }
});

test("ZCode 权限等待时不切换任务，同一任务无需点击恢复", async () => {
  const { page, client } = permissionFixture();
  await client.complete({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 });
  await client.activateConversation("session_test");
  await assert.rejects(() => client.createTask(), /权限|确认|生成/);
  await assert.rejects(() => client.activateConversation("other-task"), /权限|确认|生成/);
  assert.equal(page.sessionId, "session_test");
});

test("ZCode 取消权限选择不能点击，之后仍可拒绝原权限", async () => {
  const { page, client, internal } = permissionFixture();
  await client.complete({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 });
  const controller = new AbortController();
  const original = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    const result = await original(expression);
    if (expression.includes("option.focus()")) controller.abort(new Error("选择已取消"));
    return result;
  };
  await assert.rejects(() => client.complete({ task: "1", sessionId: "peer-A", signal: controller.signal }), /取消/);
  assert.deepEqual(page.clicked, []);
  internal.evaluate = original;
  assert.equal((await client.complete({ task: "3", sessionId: "peer-A", timeoutMs: 1500 })).text, "本轮回复");
});

test("ZCode 连续权限分别回传，确认后等待最终回复", async () => {
  const { page, client } = permissionFixture();
  await client.complete({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 });
  page.nextPermission = { prompt: "需要权限\n写入测试图片", labels: ["允许", "拒绝"] };
  assert.match((await client.complete({ task: "3", sessionId: "peer-A", timeoutMs: 1000 })).text, /写入测试图片/);
  assert.equal((await client.complete({ task: "拒绝", sessionId: "peer-A", timeoutMs: 1500 })).text, "本轮回复");
  assert.deepEqual(page.clicked, ["拒绝", "拒绝"]);
  assert.equal(page.sent, 1);
});

test("ZCode 权限被桌面人工处理后，peer 可读取原轮最终回复", async () => {
  const { page, client } = permissionFixture();
  await client.complete({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 });
  page.permission = undefined;
  page.running = false;
  assert.equal((await client.complete({ task: "继续", sessionId: "peer-A", timeoutMs: 1500 })).text, "本轮回复");
  assert.equal(page.sent, 1);
});

test("ZCode 插件拒绝其他 peer 后，原 peer 仍能选择且保持原任务", async () => {
  const { page, client } = permissionFixture();
  client.connected = () => true;
  const plugin = new ZcodePlugin({ client });
  await plugin.activate({ config: {}, logger: { info() {}, warn() {}, error() {} } } as any);
  try {
    assert.match((await plugin.handle({ task: "生成图表", sessionId: "peer-A", timeoutMs: 1000 })).text, /需要权限/);
    await assert.rejects(() => plugin.handle({ task: "1", sessionId: "peer-B" }), /另一个会话/);
    assert.equal((await plugin.handle({ task: "3", sessionId: "peer-A", timeoutMs: 1500 })).text, "本轮回复");
    assert.deepEqual(page.clicked, ["拒绝"]);
    assert.equal(page.sent, 1);
  } finally { await plugin.deactivate("stop"); }
});
