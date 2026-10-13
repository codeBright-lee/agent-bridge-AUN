import assert from "node:assert/strict";
import test from "node:test";
import { DuplicateTracker, extractAunText, isAllowedSender, normalizeAunMessage } from "../src-ts/plugins/aun/messages";

test("extracts text payloads and rejects unsupported values", () => {
  assert.equal(extractAunText("hello"), "hello");
  assert.equal(extractAunText({ type: "text", text: "hello" }), "hello");
  assert.equal(extractAunText({ image: "data" }), "");
  assert.equal(extractAunText(null), "");
});

test("normalizes a permitted incoming AUN text message", () => {
  assert.deepEqual(normalizeAunMessage({
    from: "alice.agentid.pub",
    message_id: "m-1",
    payload: { type: "text", text: "hello", thread_id: "t-1" },
  }, "bridge.agentid.pub", "alice.agentid.pub"), {
    peerId: "alice.agentid.pub",
    messageId: "m-1",
    text: "hello",
    threadId: "t-1",
  });
  assert.equal(normalizeAunMessage({ from: "bridge.agentid.pub", payload: { text: "echo" } }, "bridge.agentid.pub"), undefined);
  assert.equal(normalizeAunMessage({ from: "bob.agentid.pub", payload: { text: "blocked" } }, "bridge.agentid.pub", "alice.agentid.pub"), undefined);
});

test("matches comma separated allow list", () => {
  assert.equal(isAllowedSender("alice.agentid.pub", "alice.agentid.pub,bob.agentid.pub"), true);
  assert.equal(isAllowedSender("bob.agentid.pub", "alice.agentid.pub"), false);
  assert.equal(isAllowedSender("bob.agentid.pub", ""), true);
});

test("tracks duplicate message ids with a bounded set", () => {
  const tracker = new DuplicateTracker(2);
  assert.equal(tracker.add("one"), true);
  assert.equal(tracker.add("one"), false);
  assert.equal(tracker.add("two"), true);
  assert.equal(tracker.add("three"), true);
  assert.equal(tracker.add("one"), true);
});

test("accepts a message id again after the deduplication TTL", () => {
  const tracker = new DuplicateTracker(10, 1000);
  assert.equal(tracker.add("one", 100), true);
  assert.equal(tracker.add("one", 1099), false);
  assert.equal(tracker.add("one", 1100), true);
});
