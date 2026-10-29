import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";
import { ZcodeCdpClient, zcodeSnapshotScript } from "../src-ts/plugins/zcode/cdp-client";
import { ZcodePlugin } from "../src-ts/plugins/zcode";

function fixture() {
  type Permission = { prompt: string; labels: string[]; disabled?: boolean };
  const page = { draft: "", sessionId: "session_test", running: false, hostState: "false", completed: true, sent: 0, inserted: 0, errors: "", quotaError: "", rows: [{ id: "1", role: "assistant", text: "旧回复" }], reply: "本轮回复", permission: undefined as Permission | undefined, clicked: [] as string[], nextPermission: undefined as Permission | undefined };
  const lists = new WeakMap<Permission, any>();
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
  const content = (text: string) => ({ innerText: text });
  const editor = { get innerText() { return page.draft; }, focus() {}, getAttribute: () => "true" };
  const send = { get disabled() { return !page.draft; }, getAttribute: () => null, click() {
    page.sent++;
    if (page.sessionId === "draft") page.sessionId = "session_test";
    page.rows.push({ id: "2", role: "user", text: page.draft }, { id: "3", role: "assistant", text: page.reply });
    page.draft = "";
  } };
  const root = {
    closest: () => ({ getAttribute: () => page.running ? "true" : page.hostState }),
    querySelector(selector: string): any {
      if (selector.includes("data-permission-option-kind")) return permissionList()?.querySelectorAll()[0] ?? null;
      if (selector === '[data-testid="v4-composer-input"]') return editor;
      if (selector === '[data-testid="v4-session-pane-workspace-main"]') return { getAttribute: () => page.sessionId };
      if (selector === '[data-testid="v4-composer-send"]') return send;
      if (selector === '[data-testid="task-new-button"]') return { getAttribute: () => null, click() { page.draft = ""; page.sessionId = "draft"; page.rows = []; } };
      if (selector.startsWith('[data-testid="v4-feedback-like-')) return page.completed ? {} : null;
      if (/停止|Stop|chat-loading/.test(selector)) return page.running ? {} : null;
      if (selector.includes('v4-session-quota-banner') && page.quotaError) return content(page.quotaError);
      if (/role="alert"|error/.test(selector)) return page.errors ? content(page.errors) : null;
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector.includes("data-permission-option-kind")) return permissionList()?.querySelectorAll() ?? [];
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
    const value = runInNewContext(expression, { document, crypto: { randomUUID } });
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
