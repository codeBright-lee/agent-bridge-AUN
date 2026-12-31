import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { AunPlugin } from "../src-ts/plugins/aun";

function fixture(guard = async () => {}, useWireMarkdown = false) {
  const plugin = new AunPlugin() as any;
  const controller = new AbortController();
  const sent: string[] = [];
  if (!useWireMarkdown) plugin.sendNativeThreadResult = async (_aid: string, _message: unknown, _topic: unknown, result: { text: string }) => { await guard(); sent.push(result.text); };
  plugin.sendText = async (_aid: string, _peer: string, text: string) => { await guard(); sent.push(text); };
  const threadId = "thread-12345678-1234-5678-9abc-1234567890ab";
  const output = plugin.nativeTaskOutput("self.agentid.cn", { peerId: "peer.agentid.cn", threadId },
    { threadId, nativeTask: { sessionId: "native-original" } }, controller.signal, guard);
  return { output, sent, controller };
}

test("AUN 共用输出层在任务尚未结束时交付增量，最终仅发送剩余正文", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  try {
    await f.output.onMessage("第一段", { delta: true });
    assert.deepEqual(f.sent, []);
    t.mock.timers.tick(100); await setImmediate();
    assert.deepEqual(f.sent, ["第一段"]);
    await f.output.onMessage("最终段", { delta: true });
    assert.deepEqual(await f.output.finish({ sessionId: "native-original", text: "第一段最终段" }), { sessionId: "native-original", text: "最终段" });
  } finally { await f.output.close?.(); }
});

test("AUN 已即时转发完整回复时最终结果去重", async () => {
  const f = fixture();
  try {
    await f.output.onMessage("最终回复");
    await f.output.onMessage("最终回复");
    assert.deepEqual(f.sent, ["最终回复"]);
    assert.equal((await f.output.finish({ sessionId: "native-original", text: "最终回复" })).text, "");
  } finally { await f.output.close?.(); }
});

test("AUN 原生增量跨定时批次及字节分片时整条网址只发一次", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(undefined, true);
  const url = "https://example.com/report?name=meeting&week=2";
  const linkLine = `${"字".repeat(2928)} ${url}。`;
  try {
    await f.output.onMessage(`进度已更新。\n${linkLine.slice(0, -13)}`, { delta: true });
    t.mock.timers.tick(100); await setImmediate();
    assert.deepEqual(f.sent, ["进度已更新。\n"]);
    await f.output.onMessage(linkLine.slice(-13), { delta: true });
    t.mock.timers.tick(100); await setImmediate();
    const final = await f.output.finish({ sessionId: "native-original", text: `进度已更新。\n${linkLine}` });
    assert.equal(final.text, "");
    assert.deepEqual(f.sent, ["进度已更新。\n", `${"字".repeat(2928)} `, `<${url}>。`]);
    assert.ok(f.sent.every(item => Buffer.byteLength(item) <= 8_800));
  } finally { await f.output.close(); }
});

test("AUN 任务结束或取消后不再由定时器投递旧增量", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  await f.output.onMessage("未投递旧正文", { delta: true });
  f.controller.abort(); await f.output.close?.();
  t.mock.timers.tick(100); await setImmediate();
  assert.deepEqual(f.sent, []);
});

test("AUN 增量投递失败后不重试，最终结果报告原投递错误", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const f = fixture(async () => { attempts++; throw new Error("原话题已退役"); });
  try {
    await f.output.onMessage("第一段", { delta: true });
    t.mock.timers.tick(100); await setImmediate();
    await assert.rejects(async () => f.output.finish({ sessionId: "native-original", text: "第一段" }), /原话题已退役/);
    assert.equal(attempts, 1);
  } finally { await f.output.close?.(); }
});

for (const flushed of [false, true]) test(`AUN WorkBuddy 待选择结果在${flushed ? "已交付" : "待交付"}增量后只返回剩余正文和选项`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  try {
    await f.output.onMessage("已准备素材\n\n视频", { delta: true });
    if (flushed) { t.mock.timers.tick(100); await setImmediate(); }
    await f.output.onMessage("已准备", { delta: true });
    const remaining = await f.output.finish({ sessionId: "native-original", text: "已准备素材\n\n视频已准备\n\n确认消费积分？\n1. 确认\n2. 拒绝" });
    assert.equal(f.sent.join("") + remaining.text, "已准备素材\n\n视频已准备\n\n确认消费积分？\n1. 确认\n2. 拒绝");
    assert.deepEqual(f.sent, flushed ? ["已准备素材\n\n视频"] : []);
    t.mock.timers.tick(100); await setImmediate();
    assert.deepEqual(f.sent, flushed ? ["已准备素材\n\n视频"] : []);
  } finally { await f.output.close?.(); }
});
