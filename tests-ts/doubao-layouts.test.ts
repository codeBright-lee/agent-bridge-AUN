import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { DoubaoCdpClient } from "../src-ts/plugins/doubao/cdp-client";
import type { LayoutProfile } from "../src-ts/desktop-layouts/profile";
import { builtinLayoutCandidates } from "../src-ts/desktop-layouts/builtin";

const profile: LayoutProfile = {
  schema: "agent-bridge.desktop-layout.v1", publisher_aid: "lihui7.agentid.cn", revision: 1, min_plugin_version: "1.0.0",
  identity: { pluginId: "doubao", desktopVersion: "2.35.8", platform: "win32", channel: "stable", language: "zh-CN" },
  controls: { input: { attributes: { "data-testid": "current-editor" } }, "new-session": { attributes: { role: "button" }, ancestor: { attributes: { "data-testid": "current-new" } } } },
};

test("豆包内置候选优先匹配新版工作入口，旧对话按钮结构变化仍可用", async () => {
  const client = new DoubaoCdpClient() as any;
  client.connected = () => true;
  const editor = { innerText: "", getClientRects: () => [1], closest: () => null };
  const button = { getClientRects: () => [1], closest: () => null };
  client.evaluate = async (expression: string) => runInNewContext(expression, {
    location: { pathname: "/chat/123" }, window: { "chunk_@flow-web/desktop": [] },
    getComputedStyle: () => ({ visibility: "visible" }),
    document: { querySelectorAll: (selector: string) => selector.includes("chat_input_input") ? [editor] : selector.includes("create_office_task_button") ? [button] : [] },
  });
  const candidates = builtinLayoutCandidates({ ...profile.identity, desktopVersion: "2.40.20" });
  assert.equal((await client.probeLayout(candidates[0].profile, "new-session")).ok, true);
});

test("豆包布局只读检查保留页面、草稿、运行任务及原生模块边界", async () => {
  for (const issue of ["ok", "draft", "ambiguous", "generating", "page", "native"] as const) {
    const client = new DoubaoCdpClient() as any;
    client.connected = () => true;
    const expressions: string[] = [];
    const editor = { innerText: issue === "draft" ? "用户草稿" : "", getClientRects: () => [1], closest: () => null };
    const context = {
      window: { "@flow-web/desktop:stable": issue === "native" ? undefined : [], __mab_doubao_request_id: issue === "generating" ? "request-1" : undefined, __mab_doubao_result: null },
      location: { pathname: issue === "page" ? "/settings" : "/chat/123" }, getComputedStyle: () => ({ visibility: "visible" }),
      document: { querySelectorAll: (selector: string) => selector.includes("current-editor") ? issue === "ambiguous" ? [editor, editor] : [editor] : [] },
    };
    client.evaluate = async (expression: string) => { expressions.push(expression); return runInNewContext(expression, context); };
    assert.equal((await client.probeLayout(profile, "chat")).ok, issue === "ok", issue);
    assert.equal((await client.probeLayout(profile, "chat", undefined, true)).ok, ["ok", "draft"].includes(issue), `草稿预检：${issue}`);
    assert.ok(expressions.every(value => !/\.click\(|dispatchEvent|\.push\(/.test(value)));
    assert.throws(() => client.setLayoutProfile({ ...profile, identity: { ...profile.identity, pluginId: "qwenwork" } }), /其他插件/);
  }
});

test("豆包语义恢复只收起当前会话唯一的全屏预览并等输入区恢复", async () => {
  const client = new DoubaoCdpClient() as any;
  client.connected = () => true;
  let clicks = 0;
  let evaluations = 0;
  const restoreButton = { getClientRects: () => [1], closest: () => null, getAttribute: (name: string) => name === "aria-label" ? "恢复为侧栏" : null, click: () => { clicks++; } };
  client.evaluate = async (expression: string) => runInNewContext(expression, {
    location: { pathname: "/chat/123" },
    window: { "@flow-web/desktop:stable": [], __mab_doubao_request_id: undefined },
    document: { querySelector: () => null, querySelectorAll: (selector: string) => selector.includes("right-panel-fullpage-toggle") ? [restoreButton]
      : selector.includes("chat_input_input") ? (++evaluations > 1 ? [{ getClientRects: () => [1], closest: () => null }] : []) : [] },
    getComputedStyle: () => ({ visibility: "visible" }),
  });
  assert.equal(await client.restoreArtifactPreview(), true);
  assert.equal(clicks, 1);
  assert.equal(evaluations, 2);
});

test("豆包有原生任务运行时不切换全屏预览", async () => {
  const client = new DoubaoCdpClient() as any;
  client.connected = () => true;
  let clicks = 0;
  const button = { getClientRects: () => [1], closest: () => null, getAttribute: () => "恢复为侧栏", click: () => { clicks++; } };
  client.evaluate = async (expression: string) => runInNewContext(expression, {
    location: { pathname: "/chat/123" }, window: { "@flow-web/desktop:stable": [], __mab_doubao_request_id: "request-1", __mab_doubao_result: null },
    document: { querySelectorAll: () => [button], querySelector: () => null }, getComputedStyle: () => ({ visibility: "visible" }),
  });
  assert.equal(await client.restoreArtifactPreview(), false);
  assert.equal(clicks, 0);
});

for (const issue of ["重复按钮", "非聊天页面", "隐藏按钮", "禁用按钮", "正在生成", "原生模块缺失"] as const) {
  test(`豆包全屏预览恢复拒绝不确定页面：${issue}`, async () => {
    const client = new DoubaoCdpClient() as any;
    client.connected = () => true;
    let clicks = 0;
    const button = { getClientRects: () => issue === "隐藏按钮" ? [] : [1], closest: () => issue === "禁用按钮" ? {} : null,
      getAttribute: () => "恢复为侧栏", click: () => { clicks++; } };
    client.evaluate = async (expression: string) => runInNewContext(expression, {
      location: { pathname: issue === "非聊天页面" ? "/settings" : "/chat/123" },
      window: issue === "原生模块缺失" ? {} : { "@flow-web/desktop:stable": [] },
      document: { querySelectorAll: () => issue === "重复按钮" ? [button, button] : [button], querySelector: () => issue === "正在生成" ? {} : null },
      getComputedStyle: () => ({ visibility: "visible" }),
    });
    assert.equal(await client.restoreArtifactPreview(), false);
    assert.equal(clicks, 0);
  });
}

test("豆包语义布局采集可只验证聊天输入区，不要求新会话按钮", async () => {
  const client = new DoubaoCdpClient() as any;
  client.connected = () => true;
  const input = { innerText: "草稿", getClientRects: () => [1], closest: () => null };
  client.evaluate = async (expression: string) => runInNewContext(expression, {
    navigator: { userAgent: "Windows NT SamanthaDoubao/2.40.20" },
    window: { "chunk_@flow-web/desktop": [] }, location: { pathname: "/chat/123" },
    getComputedStyle: () => ({ visibility: "visible" }),
    document: { querySelectorAll: (selector: string) => selector.includes("chat_input_input") ? [input] : [] },
  });
  assert.equal(await client.captureLayout(undefined, "chat"), undefined);
  const controls = await client.captureLayout(undefined, "chat", true);
  assert.deepEqual(Object.keys(controls ?? {}), ["input"]);
});

test("豆包布局维护只采集脱敏窗口属性并隐藏真实会话 ID", async () => {
  const client = new DoubaoCdpClient() as any;
  client.connected = () => true;
  const editable: any = { tagName: "DIV", parentElement: null, innerText: "", getClientRects: () => [1], getAttribute: (name: string) => name === "contenteditable" ? "true" : null,
    matches: (selector: string) => selector === '[contenteditable="true"]', querySelectorAll: () => [], closest: () => null };
  const input = { tagName: "DIV", parentElement: null, innerText: "", getClientRects: () => [1], getAttribute: (name: string) => ({ "data-testid": "chat_input_input", "aria-label": "doc_editor" } as any)[name] ?? null,
    matches: () => false, querySelectorAll: (selector: string) => selector === '[contenteditable="true"]' ? [editable] : [], closest: () => null };
  editable.parentElement = input;
  const action = { tagName: "BUTTON", parentElement: null, getClientRects: () => [1], getAttribute: (name: string) => name === "data-testid" ? "create_conversation_button" : null,
    matches: () => false, querySelectorAll: () => [], closest: () => null, innerText: "PRIVATE_CONVERSATION_TITLE", value: "PRIVATE_VALUE" };
  const nodes = [input, editable];
  const context = {
    window: { "@flow-web/desktop:stable": [] }, location: { pathname: "/chat/123456789" },
    navigator: { userAgent: "Windows NT SamanthaDoubao/2.40.20" }, getComputedStyle: () => ({ visibility: "visible" }),
    document: { body: {}, querySelector: () => null, querySelectorAll: (selector: string) => selector === 'button,[role="button"]' ? [action]
      : selector === '[data-testid],[role="textbox"],[contenteditable="true"]' ? nodes : [] },
  };
  let expression = "";
  client.evaluate = async (value: string) => { expression = value; return runInNewContext(value, context); };

  const evidence = await client.captureLayoutEvidence();

  assert.equal(evidence.page, "/chat/:conversation");
  assert.equal(evidence.version, "2.40.20");
  assert.equal(evidence.inputs.length, 2);
  assert.equal(evidence.actions[0].attributes["data-testid"], "create_conversation_button");
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE_CONVERSATION_TITLE|PRIVATE_VALUE|123456789/);
  assert.doesNotMatch(expression, /textContent|\.value|href|innerHTML/);
});

for (const issue of ["聊天正文祖先", "侧栏新建入口", "禁止拖动侧栏", "真正禁用入口", "真实输入草稿"] as const) {
  test(`豆包布局证据保留真实窗口层次且正确判断空闲：${issue}`, async () => {
    const client = new DoubaoCdpClient() as any;
    client.connected = () => true;
    const editor: any = { tagName: "DIV", parentElement: null, innerText: issue === "真实输入草稿" ? "PRIVATE_DRAFT" : "",
      getClientRects: () => [1], getAttribute: (key: string) => key === "contenteditable" ? "true" : null,
      matches: (selector: string) => selector === '[contenteditable="true"]', querySelectorAll: () => [], closest: () => null };
    const input: any = { ...editor, innerText: editor.innerText, getAttribute: (key: string) => key === "data-testid" ? "chat_input_input" : null,
      matches: () => false, querySelectorAll: (selector: string) => selector === '[contenteditable="true"]' ? [editor] : [] };
    editor.parentElement = input;
    const ancestor = { ...input, innerText: "PRIVATE_CHAT_BODY", getAttribute: (key: string) => key === "data-testid" ? "chat-route-layout" : null };
    const disabled = { parentElement: null, hasAttribute: () => issue === "真正禁用入口", matches: () => issue === "禁止拖动侧栏" };
    const action = { tagName: "BUTTON", parentElement: null, getClientRects: () => [1],
      getAttribute: (key: string) => key === "data-testid" ? "create_office_task_button" : null,
      closest: (selector: string) => selector.includes('disabled') && ["禁止拖动侧栏", "真正禁用入口"].includes(issue) ? disabled
        : selector.includes('aside') && issue === "侧栏新建入口" ? {} : null };
    client.evaluate = async (expression: string) => runInNewContext(expression, {
      location: { pathname: "/chat/123" }, navigator: { userAgent: "Windows NT SamanthaDoubao/2.40.20" },
      window: { "@flow-web/desktop:stable": [] }, getComputedStyle: () => ({ visibility: "visible" }),
      document: { body: {}, querySelector: () => null, querySelectorAll: (selector: string) => selector === 'button,[role="button"]' ? [action]
        : selector === '[data-testid],[role="textbox"],[contenteditable="true"]' ? issue === "聊天正文祖先" ? [ancestor, input, editor] : [input, editor] : [] },
    });
    const evidence = await client.captureLayoutEvidence();
    if (["真正禁用入口", "真实输入草稿"].includes(issue)) assert.equal(evidence, undefined);
    else {
      assert.ok(evidence, issue);
      assert.equal(evidence.actions[0].attributes["data-testid"], "create_office_task_button");
      assert.equal(evidence.actions[0].inert, false);
      assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE_CHAT_BODY|PRIVATE_DRAFT/);
    }
  });
}

test("豆包真实输入外层带按钮文案时只把纯编辑区交给维护 Skill", async () => {
  const client = new DoubaoCdpClient() as any;
  const editor: any = { tagName: "DIV", parentElement: null, innerText: "", getClientRects: () => [1], closest: () => null,
    getAttribute: (key: string) => key === "contenteditable" ? "true" : null,
    matches: (selector: string) => selector === '[contenteditable="true"]', querySelectorAll: () => [] };
  const input: any = { ...editor, getAttribute: (key: string) => key === "data-testid" ? "chat_input_input" : null,
    matches: () => false, querySelectorAll: (selector: string) => selector === '[contenteditable="true"]' ? [editor] : [] };
  const outer: any = { ...input, innerText: "上传 项目", getAttribute: (key: string) => key === "data-testid" ? "chat_input" : null,
    querySelectorAll: (selector: string) => selector === '[contenteditable="true"]' ? [editor] : [{}] };
  input.parentElement = outer; editor.parentElement = input;
  const action = { ...editor, tagName: "BUTTON", matches: () => false, getAttribute: (key: string) => key === "data-testid" ? "create_conversation_button" : null };
  client.evaluate = async (expression: string) => runInNewContext(expression, {
    window: { "@flow-web/desktop:stable": [] }, location: { pathname: "/chat/123" }, navigator: { userAgent: "Windows NT SamanthaDoubao/2.40.20" },
    getComputedStyle: () => ({ visibility: "visible" }), document: { body: {}, querySelector: () => null,
      querySelectorAll: (selector: string) => selector === 'button,[role="button"]' ? [action] : [outer, input, editor] },
  });
  const evidence = await client.captureLayoutEvidence();
  assert.ok(evidence);
  assert.deepEqual(Array.from(evidence.inputs, (node: any) => node.attributes["data-testid"] ?? "editable"), ["chat_input_input", "editable"]);
  assert.equal(evidence.inputs[0].ancestors[0].attributes["data-testid"], "chat_input", "外层仍作为定位上下文提供");
});

for (const issue of ["已有桥接请求", "待用户选择", "桌面生成中", "非聊天页面", "原生模块缺失", "存在草稿"] as const) {
  test(`豆包布局维护不打断用户状态：${issue}`, async () => {
    const client = new DoubaoCdpClient() as any;
    client.connected = () => true;
    let clicked = 0;
    const input = { tagName: "DIV", innerText: issue === "存在草稿" ? "PRIVATE_DRAFT" : "", parentElement: null,
      getClientRects: () => [1], getAttribute: (key: string) => key === "data-testid" ? "chat_input_input" : key === "contenteditable" ? "true" : null,
      matches: () => true, querySelectorAll: () => [], closest: () => null, click: () => { clicked++; } };
    const context = {
      window: { "@flow-web/desktop:stable": issue === "原生模块缺失" ? undefined : [],
        __mab_doubao_request_id: issue === "已有桥接请求" ? "active-request" : undefined, __mab_doubao_result: null,
        __mab_doubao_question: issue === "待用户选择" ? { id: "pending-question" } : undefined },
      location: { pathname: issue === "非聊天页面" ? "/settings" : "/chat/123" }, navigator: { userAgent: "Windows NT SamanthaDoubao/2.40.20" },
      getComputedStyle: () => ({ visibility: "visible" }), document: { body: {}, querySelector: () => issue === "桌面生成中" ? {} : null,
        querySelectorAll: () => [input] },
    };
    client.evaluate = async (expression: string) => runInNewContext(expression, context);
    assert.equal(await client.captureLayoutEvidence(), undefined);
    assert.equal(clicked, 0);
    assert.equal(input.innerText, issue === "存在草稿" ? "PRIVATE_DRAFT" : "");
  });
}

test("豆包固定标记变化后从输入区层次和按钮语义采集新布局", async () => {
  const client = new DoubaoCdpClient() as any;
  client.connected = () => true;
  const node = (tagName: string, attributes: Record<string, string>, children: unknown[] = []) => ({
    tagName, innerText: "", getAttribute: (name: string) => attributes[name] ?? null,
    getClientRects: () => [1], closest: () => null, querySelectorAll: () => children,
  });
  const input = node("DIV", { "data-testid": "composer_message_input_v3" }, [{}]);
  const button = node("BUTTON", { "aria-label": "新工作任务" });
  const matches = (selector: string) => selector === '[data-testid],[role="textbox"]' ? [input]
    : selector === 'button,[role="button"]' ? [button]
    : selector.includes("composer_message_input_v3") ? [input]
    : selector.includes('新工作任务') || selector.includes('65b0 ') ? [button] : [];
  client.evaluate = async (expression: string) => runInNewContext(expression, {
    navigator: { userAgent: "Windows NT SamanthaDoubao/2.42.0" }, window: { "chunk_@flow-web/desktop": [] },
    location: { pathname: "/chat/123" }, getComputedStyle: () => ({ visibility: "visible" }),
    document: { querySelectorAll: matches },
  });
  const controls = await client.captureLayout();
  assert.equal(controls.input.attributes["data-testid"], "composer_message_input_v3");
  assert.equal(controls["new-session"].attributes["aria-label"], "新工作任务");
});

for (const entry of ["create_conversation_button", "create_office_task_button", "custom-new"]) {
  test(`豆包新建会话兼容入口 ${entry}，不发送占位任务`, async () => {
    const client = new DoubaoCdpClient({ timeoutMs: 100 }) as any;
    client.connect = async () => {};
    client.recoverDraft = async () => {};
    let clicks = 0;
    const page = {
      location: { pathname: "/chat/123" },
      document: {
        querySelector: (selector: string) => selector.includes("chat_input_input") || selector.includes("current-editor") ? { innerText: "" }
          : selector.includes(`[data-testid="${entry}"]`) ? { getAttribute: () => null, click: () => { clicks++; page.location.pathname = "/chat"; } } : null,
        querySelectorAll: () => [],
      },
    };
    if (entry === "custom-new") client.setLayoutProfile({ ...profile, controls: { ...profile.controls, "new-session": { attributes: { "data-testid": entry } } } });
    client.evaluate = async (expression: string) => runInNewContext(expression, page);
    await client.createSession();
    assert.equal(clicks, 1);
    assert.equal(page.location.pathname, "/chat");
  });
}

for (const entry of ["create_conversation_button", "create_office_task_button"]) {
  test(`豆包只读布局采集识别 ${entry}`, async () => {
    const client = new DoubaoCdpClient() as any;
    client.connected = () => true;
    const node = { innerText: "", getClientRects: () => [1], closest: () => null };
    const page = {
      navigator: { userAgent: "Windows NT SamanthaDoubao/2.40.20" },
      window: { "chunk_@flow-web/desktop": [] },
      location: { pathname: "/chat/123" },
      getComputedStyle: () => ({ visibility: "visible" }),
      document: { querySelectorAll: (selector: string) => selector.includes("chat_input_input") || selector.includes(entry) ? [node] : [] },
    };
    client.evaluate = async (expression: string) => runInNewContext(expression, page);
    const controls = await client.captureLayout();
    assert.equal(controls?.["new-session"].ancestor.attributes["data-testid"], entry);
  });
}

test("豆包新版工作入口与旧入口同时存在时优先使用新版入口", async () => {
  const client = new DoubaoCdpClient({ timeoutMs: 100 }) as any;
  client.connect = async () => {};
  client.recoverDraft = async () => {};
  const clicked: string[] = [];
  const nodes = new Map([
    ["create_conversation_button", { getAttribute: () => null, click: () => { clicked.push("create_conversation_button"); page.location.pathname = "/chat"; } }],
    ["create_office_task_button", { getAttribute: () => null, click: () => { clicked.push("create_office_task_button"); page.location.pathname = "/chat"; } }],
  ]);
  const page = {
    location: { pathname: "/chat/123" },
    document: {
      querySelector: (selector: string) => selector.includes("chat_input_input") || selector.includes("current-editor") ? { innerText: "" }
        : [...nodes].find(([id]) => selector.includes(`[data-testid="${id}"]`))?.[1] ?? null,
      querySelectorAll: () => [],
    },
  };
  client.evaluate = async (expression: string) => runInNewContext(expression, page);
  await client.createSession();
  assert.deepEqual(clicked, ["create_office_task_button"]);
});

for (const issue of ["drag-wrapper", "button-disabled", "ancestor-disabled", "other-wrapper"] as const) {
  test(`豆包新建入口只忽略排序容器的拖动禁用状态：${issue}`, async () => {
    const client = new DoubaoCdpClient() as any;
    client.connected = () => true;
    const outside = issue === "ancestor-disabled" ? { matches: () => false, hasAttribute: () => true } : undefined;
    const wrapper = {
      matches: () => issue !== "other-wrapper",
      hasAttribute: () => false,
      parentElement: { closest: () => outside },
    };
    const button = {
      innerText: "", getClientRects: () => [1],
      closest: (selector: string) => selector.includes("aria-hidden") ? null : issue === "button-disabled" ? button : wrapper,
    };
    const editor = { innerText: "", getClientRects: () => [1], closest: () => null };
    const page = {
      window: { "chunk_@flow-web/desktop": [] }, location: { pathname: "/chat/123" },
      getComputedStyle: () => ({ visibility: "visible" }),
      document: { querySelectorAll: (selector: string) => selector.includes("chat_input_input") ? [editor] : selector.includes("create_office_task_button") ? [button] : [] },
    };
    const current = { ...profile, controls: { input: { attributes: { "data-testid": "chat_input_input" } }, "new-session": { attributes: { role: "button" }, ancestor: { attributes: { "data-testid": "create_office_task_button" } } } } };
    client.evaluate = async (expression: string) => runInNewContext(expression, page);
    const probe = await client.probeLayout(current, "new-session");
    assert.equal(probe.ok, issue === "drag-wrapper");
    assert.equal(probe.controls["new-session"].blocked, issue !== "drag-wrapper");
  });
}
