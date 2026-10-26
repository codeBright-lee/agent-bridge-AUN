import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";
import { ChatgptCdpClient } from "../src-ts/plugins/chatgpt/cdp-client";
import { recoverCdpDraft } from "../src-ts/plugins/cdp-draft";

function desktop(text: string) {
  let active = false;
  let generating = false;
  let newChat = false;
  let sends = 0;
  const editor = { innerText: text, focus() { active = true; }, querySelectorAll: () => [send] };
  const send = { disabled: false, getAttribute: () => null, click() { sends++; editor.innerText = ""; } };
  const create = { disabled: false, textContent: "New chat", getAttribute: () => null, click() { newChat = true; } };
  const target = { getAttribute: (key: string) => key.endsWith("host-id") ? "h" : key.endsWith("thread-id") ? "target" : String(newChat), click() { newChat = true; } };
  const document = {
    get activeElement() { return active ? editor : null; },
    get URL() { return `file:///index.html?chat=${newChat ? "new" : "old"}`; },
    querySelector: (selector: string) => selector.includes("contenteditable") ? editor
      : selector.includes("Stop") || selector.includes("停止") ? (generating ? {} : null)
      : selector.includes('aria-label="发送消息"') ? send
      : selector.includes('aria-label="新任务"') ? create : null,
    querySelectorAll: (selector: string) => selector === 'button,[role="button"]' ? [create]
      : selector === "[data-app-action-sidebar-thread-id]" ? [target] : [],
    createRange: () => ({ selectNodeContents() {} }),
    execCommand(command: string) { assert.equal(command, "delete"); editor.innerText = ""; return true; },
  };
  const context = { document, location: { get href() { return document.URL; } }, window: { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) } };
  return { editor, document, get sends() { return sends; }, get newChat() { return newChat; }, set generating(value: boolean) { generating = value; }, evaluate: async (expression: string) => runInNewContext(expression, context) };
}

for (const kind of ["qwenwork", "chatgpt"] as const) {
  for (const operation of ["send", "new", ...(kind === "chatgpt" ? ["switch"] : [])]) {
    test(`${kind} ${operation} 先备份并清理残留，不再阻塞远程请求`, async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "mab-draft-"));
      const oldText = '旧请求残留："引号"\n第二行';
      const page = desktop(oldText);
      const client = kind === "qwenwork" ? new QwenCdpClient({ dataDir }) : new ChatgptCdpClient({ dataDir });
      (client as any).evaluate = page.evaluate;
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
    (client as any).evaluate = page.evaluate;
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
  (client as any).evaluate = page.evaluate;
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
  (client as any).evaluate = async (expression: string) => runInNewContext(expression, { document, window, location: { href: "file:///index.html" } });
  await client.createSession();
  assert.equal(restored, 1);
  hidden = true;
  generating = true;
  await assert.rejects(client.createSession(), /正在生成/);
  assert.equal(restored, 1);
});
