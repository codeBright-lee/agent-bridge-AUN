import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WorkbuddyCdpClient } from "../src-ts/plugins/workbuddy/cdp-client";

for (const task of ["第一行\n第二行", "第一行\n\n第二行"]) {
  test(`WorkBuddy 按 Slate 段落核验多行提交，保留 ${task.split("\n").length} 段正文`, async () => {
    const client = new WorkbuddyCdpClient() as any;
    const paragraphs = task.split("\n").map(text => ({ textContent: text || "\uFEFF", querySelector: () => null }));
    const userContent = {
      innerText: task.split("\n").join("\n\n"), textContent: task.replaceAll("\n", ""),
      querySelector: () => ({ children: paragraphs }),
    };
    const body = { innerText: "本轮结果", textContent: "本轮结果", querySelector: () => null, querySelectorAll: () => [] };
    const user = {
      getAttribute: (name: string) => name === "data-user-message-id" ? "user-current" : null,
      querySelector: (selector: string) => selector === ".cr-user-content" ? userContent : null,
      querySelectorAll: () => [],
    };
    const assistant = {
      getAttribute: (name: string) => name === "data-message-id" ? "reply-current" : name === "data-user-message-id" ? "user-current" : null,
      querySelector: (selector: string) => selector === "[data-assistant-content]" ? body : selector.includes("conversation-finished-footer") ? {} : null,
      querySelectorAll: () => [],
    };
    const editor = { cloneNode: () => ({ textContent: "", querySelectorAll: () => [] }) };
    client.evaluate = async (expression: string) => runInNewContext(expression, { document: {
      querySelector: (selector: string) => selector.includes("contenteditable") ? editor : null,
      querySelectorAll: (selector: string) => selector === "[data-conversation-id]"
        ? [{ className: "_selected_", getAttribute: () => "native-current" }]
        : selector.includes(".cr-agent") ? [user, assistant] : [],
    } });
    client.conversationState = async () => "match";
    client.readInteraction = async () => undefined;
    client.readArtifacts = async () => [];
    const response = await client.waitForReply(new Set(["reply-old"]), 2100, undefined, undefined, "logical", undefined, undefined, "native-current", undefined, false, task);
    assert.equal(response.text, "本轮结果");
  });
}
