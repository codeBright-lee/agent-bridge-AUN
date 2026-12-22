import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

test("WorkBuddy 后台页面计时器挂起时仍确认已提交的新任务并读取用户选择", async () => {
  const client = new WorkbuddyCdpClient({ timeoutMs: 500 }) as any;
  let selected: string | null = null;
  let clicks = 0;
  const listeners = new Map<string, () => void>();
  const editor = { innerText: "", focus() {}, __reactFiberTest: { memoizedProps: { get viewConversationId() { return selected; } } } };
  const button = { disabled: false, click() { clicks++; queueMicrotask(() => { selected = "created"; }); } };
  const context = {
    window: { getSelection() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    document: {
      querySelectorAll: (selector: string) => selector === "[data-conversation-id]" ? (selected ? [{ className: "_selected_", getAttribute: () => selected }] : []) : [],
      querySelector: (selector: string) => selector.includes("contenteditable") ? editor : selector.includes('button[aria-label="发送"]') ? button : null,
      createRange: () => ({ selectNodeContents() {} }),
      addEventListener: (name: string, callback: () => void) => { listeners.set(name, callback); },
      removeEventListener: (name: string) => { listeners.delete(name); },
    },
  };
  client.evaluate = async (expression: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([runInNewContext(expression, context), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("页面计时器挂起，未进入原任务选择读取")), 800); })]); }
    finally { clearTimeout(timer); }
  };
  client.cdp = async (method: string, params: { text: string }) => { if (method === "Input.insertText") editor.innerText = params.text; };
  client.waitForReply = async (...args: unknown[]) => { assert.equal(args[7], "created"); return { text: "等待用户选择" }; };
  assert.deepEqual(await client.complete({ task: "访问本地服务", sessionId: "logical", timeoutMs: 500 }, undefined, false, null), { text: "等待用户选择" });
  assert.equal(clicks, 1);
  assert.equal(listeners.size, 0);
});
