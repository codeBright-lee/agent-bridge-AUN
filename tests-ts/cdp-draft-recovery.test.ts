import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";
import { ChatgptCdpClient } from "../src-ts/plugins/chatgpt/cdp-client";
import { recoverCdpDraft } from "../src-ts/plugins/cdp-draft";
import { qwenTestPage } from "./qwenwork-test-page";

function desktop(text: string) {
  let active = false;
  let generating = false;
  let newChat = false;
  let sends = 0;
  let hidden = false;
  let restored = 0;
  let send: { disabled: boolean; getAttribute: () => null; click(): void };
  const composer = { querySelector: (selector: string) => selector.includes('aria-label="发送消息"') ? send : null };
  const editor = { innerText: text, focus() { active = true; }, closest: (selector: string) => selector.split(",").includes('[data-slot="composer"]') || selector === '[data-slot="composer"][data-appearance="hero"]' ? composer : null, querySelectorAll: () => [send] };
  send = { disabled: false, getAttribute: () => null, click() { if (hidden) return; sends++; editor.innerText = ""; } };
  const create = { disabled: false, textContent: "New chat", getAttribute: () => null, click() { newChat = true; } };
  const target = { getAttribute: (key: string) => key.endsWith("host-id") ? "h" : key.endsWith("thread-id") ? "target" : String(newChat), click() { newChat = true; } };
  const document = {
    get hidden() { return hidden; },
    get activeElement() { return active ? editor : null; },
    get URL() { return `file:///index.html?chat=${newChat ? "new" : "old"}`; },
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor
      : selector === ".new-task-model-selector" ? (newChat ? {} : null)
      : selector.includes("Stop") || selector.includes("停止") ? (generating ? {} : null)
      : selector.includes('aria-label="发送消息"') ? send
      : selector.includes('aria-label="新任务"') ? create : null,
    querySelectorAll: (selector: string) => selector === 'button,[role="button"]' ? [create]
      : selector === "[data-app-action-sidebar-thread-id]" ? [target] : [],
    createRange: () => ({ selectNodeContents() {} }),
    execCommand(command: string) { assert.equal(command, "delete"); editor.innerText = ""; return true; },
  };
  const window = { getSelection: () => ({ removeAllRanges() {}, addRange() {} }), desktopApi: { async focusMainWindow() { restored++; hidden = false; } } };
  const context = { document, location: { get href() { return document.URL; } }, window };
  return { editor, document, window, send, context, get sends() { return sends; }, get restored() { return restored; }, get hidden() { return hidden; }, set hidden(value: boolean) { hidden = value; }, get newChat() { return newChat; }, set generating(value: boolean) { generating = value; }, evaluate: async (expression: string) => runInNewContext(expression, context) };
}

for (const moment of ["插入后", "点击前复查"] as const) {
  test(`千问${moment}最小化后恢复窗口，文字只插入一次、任务只发送一次`, async () => {
    const page = desktop("");
    const client = new QwenCdpClient({ timeoutMs: 10 });
    let inserts = 0;
    let minimized = false;
    const evaluate = qwenTestPage(client, page.context);
    (client as any).evaluate = async (expression: string) => {
      if (moment === "点击前复查" && !minimized && expression.includes('.click()')) {
        minimized = true;
        page.hidden = true;
      }
      return evaluate(expression);
    };
    (client as any).cdp = async (_method: string, params: { text: string }) => {
      inserts++;
      page.editor.innerText += params.text;
      if (moment === "插入后") page.hidden = true;
    };
    await assert.rejects(client.complete("自动任务", 0), /QWEN_REPLY_TIMEOUT/);
    assert.equal(inserts, 1);
    assert.equal(page.sends, 1);
    assert.equal(page.restored, 1);
    assert.equal(page.editor.innerText, "");
  });
}

test("千问确认首次点击尚未发生时只再次检查提交，不重复插入文字", async () => {
  const page = desktop("");
  const client = new QwenCdpClient({ timeoutMs: 100 });
  let inserts = 0;
  let clickChecks = 0;
  const evaluate = qwenTestPage(client, page.context);
  (client as any).evaluate = async (expression: string) => {
    if (expression.includes(".click()") && ++clickChecks === 1) page.hidden = true;
    return evaluate(expression);
  };
  (client as any).cdp = async (_method: string, params: { text: string }) => { inserts++; page.editor.innerText += params.text; };
  await assert.rejects(client.complete("自动任务", 0), /QWEN_REPLY_TIMEOUT/);
  assert.equal(inserts, 1);
  assert.equal(clickChecks, 2);
  assert.equal(page.sends, 1);
  assert.equal(page.restored, 1);
});

test("千问点击后最小化且正在生成时恢复确认，不再次点击", async () => {
  const page = desktop("");
  const client = new QwenCdpClient({ timeoutMs: 10 });
  let clicks = 0;
  page.send.click = () => { clicks++; page.hidden = true; page.generating = true; };
  const restore = page.window.desktopApi.focusMainWindow;
  page.window.desktopApi.focusMainWindow = async () => { await restore(); page.editor.innerText = ""; page.generating = false; };
  (client as any).evaluate = qwenTestPage(client, page.context);
  (client as any).cdp = async (_method: string, params: { text: string }) => { page.editor.innerText += params.text; };
  await assert.rejects(client.complete("自动任务", 0), /QWEN_REPLY_TIMEOUT/);
  assert.equal(clicks, 1);
  assert.equal(page.restored, 1);
  assert.equal(page.editor.innerText, "");
});

test("千问等待回复期间最小化，恢复渲染后取得本轮回复且不重发", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = desktop("");
  const client = new QwenCdpClient({ timeoutMs: 1000 });
  let minimized = false;
  const reply = { innerText: "本轮回复", getAttribute: () => "new-reply" };
  page.document.querySelectorAll = (() => page.sends && !page.hidden ? [reply] : []) as unknown as typeof page.document.querySelectorAll;
  const restore = page.window.desktopApi.focusMainWindow;
  page.window.desktopApi.focusMainWindow = async () => { await restore(); page.generating = false; };
  const evaluate = qwenTestPage(client, page.context);
  (client as any).evaluate = async (expression: string) => {
    const result = await evaluate(expression);
    if (!minimized && page.sends && expression.includes('return Boolean(input && !input.innerText.trim())')) {
      minimized = true;
      page.hidden = true;
      page.generating = true;
    }
    return result;
  };
  (client as any).cdp = async (_method: string, params: { text: string }) => { page.editor.innerText += params.text; };
  let settled = false;
  const running = client.complete("自动任务", 20_000, undefined, "本轮回复").finally(() => { settled = true; });
  for (let index = 0; index < 4 && !settled; index++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(2000);
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  if (!settled) {
    t.mock.timers.reset();
    assert.fail("窗口未恢复，未取得本轮回复");
  }
  assert.equal((await running).text, "本轮回复");
  assert.equal(page.sends, 1);
  assert.equal(page.restored, 1);
});

for (const mode of ["按钮未就绪", "点击前按钮失效", "用户修改文字", "用户切换会话", "开始生成", "点击结果未知", "未确认提交", "插入响应断线"] as const) {
  test(`千问提交失败：${mode}时只清理可确认属于本次请求的输入`, async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "mab-submit-"));
    const prompt = "自动任务\n[[NOOP]]";
    const page = desktop("");
    const client = new QwenCdpClient({ dataDir, timeoutMs: 10 });
    const canClear = mode === "按钮未就绪" || mode === "点击前按钮失效";
    let clicks = 0;
    page.send.disabled = mode !== "点击前按钮失效" && mode !== "点击结果未知" && mode !== "未确认提交";
    page.send.click = () => {
      clicks++;
      if (mode === "点击结果未知") throw new Error("点击响应断线");
    };
    const evaluate = qwenTestPage(client, page.context);
    (client as any).evaluate = async (expression: string) => {
      if (mode === "点击前按钮失效" && expression.includes('.click()')) page.send.disabled = true;
      return evaluate(expression);
    };
    (client as any).cdp = async (method: string, params: { text: string }) => {
      assert.equal(method, "Input.insertText");
      page.editor.innerText += params.text;
      if (mode === "用户修改文字") page.editor.innerText += "用户补充";
      if (mode === "用户切换会话") Object.defineProperty(page.document, "URL", { value: "file:///index.html?chat=other" });
      if (mode === "开始生成") page.generating = true;
      if (mode === "插入响应断线") throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    };
    try {
      const expectedError = mode === "插入响应断线" ? /QWEN_SUBMIT_FAILED.*ECONNRESET/
        : mode === "未确认提交" ? /QWEN_SESSION_BIND_FAILED.*已点击发送/ : /QWEN_SUBMIT_FAILED/;
      await assert.rejects(client.complete(prompt, 0), expectedError);
      assert.equal(page.editor.innerText, canClear ? "" : prompt + (mode === "用户修改文字" ? "用户补充" : ""));
      assert.equal(clicks, mode === "点击结果未知" || mode === "未确认提交" ? 1 : 0);
      const files = await readdir(dataDir);
      assert.deepEqual(files, canClear ? ["draft-recovery.jsonl"] : []);
      if (canClear) {
        const backup = JSON.parse(await readFile(join(dataDir, "draft-recovery.jsonl"), "utf8"));
        assert.equal(backup.text, prompt);
        assert.equal(backup.url, "file:///index.html?chat=old");
      }
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  });
}

test("千问等待发送按钮延迟就绪后只提交一次", async () => {
  const page = desktop("");
  const client = new QwenCdpClient({ timeoutMs: 1000 });
  page.send.disabled = true;
  (client as any).evaluate = qwenTestPage(client, page.context);
  let timer: ReturnType<typeof setTimeout> | undefined;
  (client as any).cdp = async (_method: string, params: { text: string }) => {
    page.editor.innerText += params.text;
    timer = setTimeout(() => { page.send.disabled = false; }, 50);
  };
  try {
    await assert.rejects(client.complete("自动任务", 0), /QWEN_REPLY_TIMEOUT/);
    assert.equal(page.sends, 1);
    assert.equal(page.editor.innerText, "");
  } finally { clearTimeout(timer); }
});

for (const kind of ["qwenwork", "chatgpt"] as const) {
  for (const operation of ["send", "new", ...(kind === "chatgpt" ? ["switch"] : [])]) {
    test(`${kind} ${operation} 先备份并清理残留，不再阻塞远程请求`, async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "mab-draft-"));
      const oldText = '旧请求残留："引号"\n第二行';
      const page = desktop(oldText);
      const client = kind === "qwenwork" ? new QwenCdpClient({ dataDir }) : new ChatgptCdpClient({ dataDir });
      (client as any).evaluate = kind === "qwenwork" ? qwenTestPage(client, page.context) : page.evaluate;
      (client as any).cdp = async (method: string, params: { text?: string }) => {
        assert.equal(method, "Input.insertText");
        page.editor.innerText += params.text;
      };
      try {
        if (operation === "send") await assert.rejects(client.direct("新的请求", 0), /UI.*超时/);
        else if (operation === "new") await client.createSession();
        else await (client as ChatgptCdpClient).switchSession({ id: "target", host: "h", title: "目标" });
        assert.equal(page.sends, operation === "send" ? 1 : 0);
        assert.equal(page.newChat, operation !== "send");
        assert.equal(page.editor.innerText, "");
        const backups = (await readFile(join(dataDir, "draft-recovery.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
        assert.deepEqual(backups.map(item => item.text), [oldText]);
      } finally { await rm(dataDir, { recursive: true, force: true }); }
    });
  }

  test(`${kind} 正在生成时发送和新建都不清理、不切换`, async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "mab-draft-"));
    const page = desktop("任务期间的输入");
    page.generating = true;
    const client = kind === "qwenwork" ? new QwenCdpClient({ dataDir }) : new ChatgptCdpClient({ dataDir, timeoutMs: 50 });
    (client as any).evaluate = kind === "qwenwork" ? qwenTestPage(client, page.context) : page.evaluate;
    try {
      await assert.rejects(client.direct("新请求", 0), /正在生成|等待超时/);
      await assert.rejects(client.createSession(), /正在生成|等待超时/);
      if (kind === "chatgpt") await assert.rejects((client as ChatgptCdpClient).switchSession({ id: "target", host: "h", title: "目标" }), /正在生成|等待超时/);
      assert.equal(page.editor.innerText, "任务期间的输入");
      assert.equal(page.newChat, false);
      assert.equal(page.sends, 0);
      assert.deepEqual(await readdir(dataDir), []);
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  });
}

test("备份失败、备份期间内容变化时不能清理草稿", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mab-draft-"));
  const page = desktop("原草稿");
  try {
    const invalidDir = join(dataDir, "文件");
    await writeFile(invalidDir, "占位");
    await assert.rejects(recoverCdpDraft(page.evaluate, "[contenteditable]", "[stop]", invalidDir));
    assert.equal(page.editor.innerText, "原草稿");
    let calls = 0;
    await assert.rejects(recoverCdpDraft(async expression => {
      if (++calls === 2) page.editor.innerText = "用户刚输入的新内容";
      return page.evaluate(expression);
    }, "[contenteditable]", "[stop]", dataDir), /内容发生变化/);
    assert.equal(page.editor.innerText, "用户刚输入的新内容");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("备份期间切换到相同草稿的另一会话时不能清理", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "mab-draft-"));
  const page = desktop("相同的草稿");
  let calls = 0;
  try {
    await assert.rejects(recoverCdpDraft(async expression => {
      if (++calls === 2) Object.defineProperty(page.document, "URL", { value: "file:///index.html?chat=other" });
      return page.evaluate(expression);
    }, "[contenteditable]", "[stop]", dataDir), /内容发生变化/);
    assert.equal(page.editor.innerText, "相同的草稿");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test("优先调用 React 编辑器控制器清理内部草稿状态", async () => {
  const page = desktop("React 内部残留");
  let cleared = 0;
  (page.editor as any).__reactFiber_test = {
    memoizedProps: { ref: { current: { clear() { cleared++; page.editor.innerText = ""; } } } },
    return: null,
  };
  await recoverCdpDraft(page.evaluate, "[contenteditable]", "[stop]");
  assert.equal(cleared, 1);
  assert.equal(page.editor.innerText, "");
});


test("千问后台心跳跳过普通草稿，不消耗对话也不清理", async () => {
  const page = desktop("用户尚未发送的内容");
  const client = new QwenCdpClient();
  (client as any).evaluate = qwenTestPage(client, page.context);
  await assert.rejects(client.direct("这是心跳", 0, undefined, "MAB_QWEN_ABC"), /跳过后台健康检测/);
  assert.equal(page.editor.innerText, "用户尚未发送的内容");
  assert.equal(page.sends, 0);
});

test("千问隐藏窗口发送和新建前恢复渲染，已有任务时不恢复窗口", async () => {
  const client = new QwenCdpClient();
  let restored = 0;
  let hidden = true;
  let generating = false;
  const editor = { innerText: "" };
  const document = {
    get hidden() { return hidden; },
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor
      : selector.includes("停止生成") && generating ? {} : selector === ".new-task-model-selector" ? {} : null,
    querySelectorAll: () => [],
  };
  const window = { desktopApi: { async focusMainWindow() { restored++; hidden = false; } } };
  (client as any).evaluate = qwenTestPage(client, { document, window, location: { href: "file:///index.html" } });
  await client.createSession();
  assert.equal(restored, 1);
  hidden = true;
  generating = true;
  await assert.rejects(client.createSession(), /正在生成/);
  assert.equal(restored, 1);
});
