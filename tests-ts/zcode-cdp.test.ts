import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { ZcodeCdpClient, zcodeSnapshotScript } from "../src-ts/plugins/zcode/cdp-client";

function fixture() {
  const page = { draft: "", sessionId: "session_test", running: false, hostState: "false", completed: true, sent: 0, inserted: 0, errors: "", quotaError: "", rows: [{ id: "1", role: "assistant", text: "旧回复" }], reply: "本轮回复" };
  const content = (text: string) => ({ innerText: text });
  const editor = { get innerText() { return page.draft; }, focus() {}, getAttribute: () => "true" };
  const send = { get disabled() { return !page.draft; }, getAttribute: () => null, click() {
    page.sent++;
    page.rows.push({ id: "2", role: "user", text: page.draft }, { id: "3", role: "assistant", text: page.reply });
    page.draft = "";
  } };
  const root = {
    closest: () => ({ getAttribute: () => page.running ? "true" : page.hostState }),
    querySelector(selector: string): any {
      if (selector === '[data-testid="v4-composer-input"]') return editor;
      if (selector === '[data-testid="v4-session-pane-workspace-main"]') return { getAttribute: () => page.sessionId };
      if (selector === '[data-testid="v4-composer-send"]') return send;
      if (selector === '[data-testid="task-new-button"]') return { click() { page.draft = ""; page.sessionId = "draft"; page.rows = []; } };
      if (selector.startsWith('[data-testid="v4-feedback-like-')) return page.completed ? {} : null;
      if (/停止|Stop|chat-loading/.test(selector)) return page.running ? {} : null;
      if (selector.includes('v4-session-quota-banner') && page.quotaError) return content(page.quotaError);
      if (/role="alert"|error/.test(selector)) return page.errors ? content(page.errors) : null;
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector !== '[data-row-id]') return [];
      return page.rows.map(row => ({
        getAttribute: (name: string) => name === "data-row-id" ? row.id : null,
        classList: { contains: (name: string) => name === "group/assistant-row" && row.role === "assistant" },
        querySelector: (query: string) => query.includes("data-v4-user-input") ? row.role === "user" ? content(row.text) : null : row.role === "assistant" ? content(row.text) : null,
      }));
    },
  };
  const document = { querySelector: (selector: string) => selector === '[data-testid="v4-pane-shell-workspace-main"]' ? root : root.querySelector(selector) };
  const client = new ZcodeCdpClient({ timeoutMs: 50 });
  const internal = client as any;
  internal.evaluate = async (expression: string) => {
    const value = runInNewContext(expression, { document });
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  };
  internal.cdp = async (method: string, params: { text: string }) => {
    assert.equal(method, "Input.insertText"); page.inserted++; page.draft += params.text;
  };
  return { page, client, document, internal };
}

test("ZCode 快照按真实 v4 DOM 区分用户、助手与工具行", () => {
  const { page, document } = fixture();
  page.rows.push({ id: "2", role: "user", text: "请回复" }, { id: "3", role: "tool", text: "思考与工具输出" });
  const state = runInNewContext(zcodeSnapshotScript, { document });
  assert.deepEqual(JSON.parse(JSON.stringify(state.rows)), [{ id: "1", role: "assistant", text: "旧回复", finished: true }, { id: "2", role: "user", text: "请回复" }]);
});

test("ZCode 填写 Lexical 编辑器并只返回本轮助手文本", async () => {
  const { page, client } = fixture();
  assert.equal(await client.direct("请回复本轮文本", 2000), "本轮回复");
  assert.equal(page.inserted, 1);
  assert.equal(page.sent, 1);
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
    if (expression.includes('button.click(); return true;')) page.hostState = "true";
    return original(expression);
  };
  await assert.rejects(() => client.direct("禁止并行发送", 50), /未发送消息/);
  assert.equal(page.sent, 0);
});

test("ZCode 页面错误不能当成成功回复", async () => {
  const { page, client } = fixture();
  page.errors = "服务暂不可用";
  await assert.rejects(() => client.direct("测试", 100), /服务暂不可用/);
  assert.equal(page.sent, 0);
});

test("ZCode 真实配额错误横幅及时报错且不发送任务", async () => {
  const { page, client } = fixture();
  page.quotaError = "当前系统繁忙，请切换模型、升级账户，或稍后再试。";
  await assert.rejects(() => client.direct("验收", 1000), /系统繁忙/);
  assert.equal(page.sent, 0);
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

test("ZCode 新建任务点击前再次检查新出现的草稿", async () => {
  const { page, client, internal } = fixture();
  const original = internal.evaluate;
  internal.evaluate = async (expression: string) => {
    if (expression.includes("task-new-button")) page.draft = "用户刚输入的草稿";
    return original(expression);
  };
  await assert.rejects(() => client.createTask(), /草稿/);
  assert.equal(page.draft, "用户刚输入的草稿");
});
