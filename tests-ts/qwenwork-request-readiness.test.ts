import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { QwenCdpClient } from "../src-ts/plugins/qwenwork/cdp-client";

test("千问冷启动收到任务后等待输入框挂载，再清理草稿和提交", async () => {
  const client = new QwenCdpClient({ timeoutMs: 1000 }) as any;
  let reads = 0;
  let cleaned = 0;
  let submitted = 0;
  const editor = { innerText: "", focus() {} };
  const document = {
    hidden: false,
    querySelector(selector: string) { return selector.includes("contenteditable") ? (++reads >= 3 ? editor : null) : null; },
    querySelectorAll() { return []; },
  };
  client.evaluate = (expression: string) => Promise.resolve(runInNewContext(expression, { document, window: {}, location: { href: "file:///index.html" } }));
  client.recoverDraft = async () => {
    cleaned++;
    assert.ok(reads >= 3, "输入框尚未挂载时不得开始清理或提交");
  };
  client.cdp = async () => { submitted++; throw new Error("已到达本次任务提交入口"); };
  await assert.rejects(client.complete("冷启动消息"), /已到达本次任务提交入口/);
  assert.equal(cleaned, 1);
  assert.equal(submitted, 1);
});

test("千问输入框一直未就绪时明确超时，不清理草稿或提交任务", async () => {
  const client = new QwenCdpClient({ timeoutMs: 10 }) as any;
  let edits = 0;
  client.evaluate = (expression: string) => Promise.resolve(runInNewContext(expression, { document: { hidden: false, querySelector: () => null }, window: {} }));
  client.recoverDraft = async () => { edits++; };
  client.cdp = async () => { edits++; };
  await assert.rejects(client.complete("冷启动消息"), /等待输入框就绪超时.*任务尚未提交/);
  assert.equal(edits, 0);
});
