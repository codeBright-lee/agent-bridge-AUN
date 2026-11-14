import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { mabDshQuestion } from "../src-ts/plugins/dsh/native-question";

function page(questions = [{ id: "color", question: "请选择颜色", options: [{ label: "红色" }, { label: "蓝色" }] }] as any[]) {
  const submitted: unknown[] = [];
  let held = 0;
  const pending = { key: "question-1", sessionId: "session-1", questions, review: undefined as unknown,
    snapshot: () => ({ closed: false, channel: "waterfall" }),
    takeTime: () => { held++; }, answer: async (value: unknown) => { submitted.push(value); } };
  const panel = { getClientRects: () => [1], getAttribute: () => pending.key,
    __reactFiber$test: { return: { memoizedProps: { pending } } } };
  const document = { querySelector: () => ({ getAttribute: () => "session-1" }), querySelectorAll: () => [panel] };
  const call = (answer?: string, key = pending.key, sessionId = "session-1") => runInNewContext(`(${mabDshQuestion.toString()})(${JSON.stringify(sessionId)}, ${JSON.stringify(answer) ?? "undefined"}, ${JSON.stringify(key)})`, { document });
  return { pending, document, panel, submitted, call, held: () => held };
}

test("DSH 原生题目回传所有选项并暂停用户倒计时，读取不提交答案", async () => {
  const p = page();
  assert.match((await p.call()).text, /请选择颜色[\s\S]*1\. 红色[\s\S]*2\. 蓝色/);
  assert.equal(p.held(), 1);
  assert.deepEqual(p.submitted, []);
  assert.equal((await p.call("2")).accepted, true);
  assert.equal(JSON.stringify(p.submitted), JSON.stringify([{ answers: [{ id: "color", selected: ["蓝色"] }] }]));
});

test("DSH 多题、多选和自定义答案只通过原生入口一次提交", async () => {
  const p = page([{ id: "many", question: "选择颜色", multiSelect: true, options: [{ label: "红" }, { label: "蓝" }] }, { id: "name", question: "命名" }]);
  await p.call("1: 1，2\n2: 我的文档");
  assert.equal(JSON.stringify(p.submitted), JSON.stringify([{ answers: [{ id: "many", selected: ["红", "蓝"] }, { id: "name", selected: [], custom: "我的文档" }] }]));
});

test("DSH 未答全、无效编号或单选传多项时保留问题，不部分提交", async () => {
  const p = page();
  for (const answer of ["", "3", "1,2"]) assert.match((await p.call(answer)).text, /尚未提交/);
  const many = page([{ id: "a", question: "第一题" }, { id: "b", question: "第二题" }]);
  assert.match((await many.call("1: 答案")).text, /尚未提交/);
  assert.deepEqual(p.submitted, []);
  assert.deepEqual(many.submitted, []);
});

test("DSH 会话或问题身份变化时拒绝旧答案", async () => {
  const p = page();
  await assert.rejects(p.call("1", "old-question"), /DSH_QUESTION_CHANGED/);
  await assert.rejects(p.call("1", "question-1", "another-session"), /DSH_QUESTION_SESSION_CHANGED/);
  p.pending.sessionId = "another-session";
  await assert.rejects(p.call("1"), /DSH_QUESTION_UNSUPPORTED/);
  assert.deepEqual(p.submitted, []);
});

test("DSH 没有原生答复通道时给出明确错误，不发送普通聊天", async () => {
  const p = page();
  p.pending.snapshot = () => ({ closed: false, channel: "none" });
  await assert.rejects(p.call("1"), /DSH_QUESTION_UNAVAILABLE/);
  p.document.querySelectorAll = () => [];
  await assert.rejects(p.call("1"), /DSH_QUESTION_EXPIRED/);
  assert.deepEqual(p.submitted, []);
});

test("DSH 已答历史面板不阻碍新问题回传", async () => {
  const p = page();
  const history = { ...p.panel, getAttribute: () => "history", __reactFiber$test: { return: { memoizedProps: { pending: { ...p.pending, key: "history", review: [] } } } } };
  p.document.querySelectorAll = () => [history, p.panel];
  assert.equal((await p.call()).key, "question-1");
  assert.deepEqual(p.submitted, []);
});
