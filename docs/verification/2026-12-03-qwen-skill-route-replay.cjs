// 重放已发现的技能窗口链，仅加载技能，不发送模型任务或自动安装。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const routes = require("./2026-12-03-qwen-skill-routes.json");
const [root, portText, routeName, output] = process.argv.slice(2);
assert.ok(root && portText && routeName && output, "用法：node 本脚本 编译目录 CDP转发端口 stock或drama 新证据文件");
const port = Number(portText), route = routes.routes[routeName];
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, "CDP 端口无效");
assert.ok(route, "未发现该语义对应的技能链路，须先从真实页面采集");
assert.ok(!fs.existsSync(output), "证据文件已存在，不覆盖原记录");
const { QwenCdpClient } = require(path.resolve(root, "dist/src-ts/plugins/qwenwork/cdp-client.js"));
const template = item => item.name + "\n \n请描述你想完成的任务和期望结果。也可以附上相关文件，并说明输出格式或其他要求";
const client = new QwenCdpClient({ port, timeoutMs: 20000, fetchImpl: async (url, options) => {
  const response = await fetch(url, options);
  assert.equal(response.ok, true, "CDP 目标列表读取失败");
  const targets = await response.json();
  return new Response(JSON.stringify(targets.map(target => {
    if (!target.webSocketDebuggerUrl) return target;
    const socket = new URL(target.webSocketDebuggerUrl);
    socket.hostname = "127.0.0.1"; socket.port = String(port);
    return { ...target, webSocketDebuggerUrl: socket.href };
  })), { status: response.status });
} });
const hashFile = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const report = { at: new Date().toISOString(), routeName, route,
  runnerSha256: hashFile(__filename), routesSha256: hashFile(path.join(__dirname, "2026-12-03-qwen-skill-routes.json")),
  steps: [], passed: false };
const save = () => fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
const visible = "n => n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden' && !n.closest('[hidden],[aria-hidden=\"true\"]')";
const snapshot = () => client.evaluate(`(() => ({ url: location.href, title: document.title,
  tabs: [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].filter(${visible}).map(n => n.innerText),
  dialogs: [...document.querySelectorAll('[role="dialog"]')].filter(${visible}).map(n => ({ heading: n.querySelector('h1,h2,h3')?.innerText, text: n.innerText.slice(0,300) })),
  search: [...document.querySelectorAll('input[placeholder="搜索"]')].filter(${visible}).map(n => n.value),
  mentions: [...document.querySelectorAll('[contenteditable="true"] [data-mention-id]')].map(n => ({ id: n.getAttribute('data-mention-id'), name: n.innerText }))
}))()`);
async function waitFor(expression, message) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await client.evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(message);
}
async function click(step) {
  const match = `n => (${visible})(n)${step.text === undefined ? "" : ` && n.innerText.trim() === ${JSON.stringify(step.text)}`}`;
  await waitFor(`(() => {
    const nodes = [...document.querySelectorAll(${JSON.stringify(step.selector)})].filter(${match});
    if (nodes.length > 1) throw Error('入口不唯一：' + ${JSON.stringify(step.view)});
    return nodes.length === 1 && !nodes[0].disabled && nodes[0].getAttribute('aria-disabled') !== 'true';
  })()`, "入口未就绪：" + step.view);
  const result = await client.evaluate(`(() => {
    const nodes = [...document.querySelectorAll(${JSON.stringify(step.selector)})].filter(${match});
    if (nodes.length !== 1 || nodes[0].disabled || nodes[0].getAttribute('aria-disabled') === 'true') throw Error('入口不唯一或不可用：' + ${JSON.stringify(step.view)});
    nodes[0].click(); return { selector: ${JSON.stringify(step.selector)}, text: nodes[0].innerText.trim() };
  })()`);
  report.steps.push({ view: step.view, action: result, snapshot: await snapshot() }); save();
}
(async () => {
  try {
    await client.connect();
    report.before = await client.readTaskState();
    assert.ok(report.before.url.includes(routes.window) && report.before.url.includes("/" + routes.desktopVersion + "/"), "尚未在此桌面版本验证链路");
    assert.equal(report.before.generating, false, "任务仍在生成，保留现场");
    const attachmentCount = await client.evaluate(`(() => {
      const e = document.querySelector('[data-voice-input-target="chat-input"][contenteditable="true"]');
      const key = Object.keys(e ?? {}).find(key => key.startsWith('__reactFiber'));
      for (let f = key && e[key]; f; f = f.return) {
        const p = f.memoizedProps;
        if (typeof p?.onAddAttachments === 'function') return [...(p.files ?? []), ...(p.images ?? []), ...(p.slashAddedFiles ?? [])].length;
      }
      throw Error('未确认待发附件状态');
    })()`);
    assert.equal(attachmentCount, 0, "保留待发附件，不导航");
    if (report.before.input.trim()) {
      const previous = Object.values(routes.routes).find(item => report.before.input.trim() === template(item).trim());
      assert.ok(previous && !report.before.chatId && !report.before.subChatId && report.before.messages === 0, "保留用户草稿，不导航");
      await client.evaluate(`(() => {
        const e = document.querySelector('[data-voice-input-target="chat-input"][contenteditable="true"]');
        if (e?.innerText.trim() !== ${JSON.stringify(template(previous).trim())} || e.querySelector('[data-mention-id]')?.getAttribute('data-mention-id') !== ${JSON.stringify(previous.mentionId)}) throw Error('技能模板已变化，停止重放');
        e.focus(); const r = document.createRange(); r.selectNodeContents(e); const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      })()`);
      await client.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      await client.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      assert.equal((await client.readTaskState()).input.trim(), "", "旧验收模板未清除");
      report.clearedTemplate = previous.mentionId;
    }
    assert.equal(await client.evaluate("document.querySelectorAll('[role=\"dialog\"]').length"), 0, "保留已有弹窗，停止导航");
    for (const step of routes.steps) {
      if (step.unless && await client.evaluate(`Boolean([...document.querySelectorAll(${JSON.stringify(step.unless)})].find(${visible}))`)) continue;
      await click(step);
    }
    await waitFor(`Boolean([...document.querySelectorAll('input[placeholder="搜索"]')].find(${visible}))`, "市场搜索框未出现");
    await client.evaluate(`(() => {
      const inputs = [...document.querySelectorAll('input[placeholder="搜索"]')].filter(${visible});
      if (inputs.length !== 1) throw Error('市场搜索框不唯一'); inputs[0].focus(); inputs[0].select();
    })()`);
    await client.cdp("Input.insertText", { text: route.search });
    const detail = 'button[aria-label=' + JSON.stringify("查看详情 " + route.name) + ']';
    await waitFor(`Boolean([...document.querySelectorAll(${JSON.stringify(detail)})].find(${visible}))`, "未找到已记录的目标技能，不猜测其他技能");
    report.steps.push({ view: "市场搜索结果", action: { method: "Input.insertText", text: route.search }, snapshot: await snapshot() }); save();
    await click({ selector: detail, view: "目标技能详情弹窗" });
    const identity = route.name + "\n" + route.publisher + "\n" + route.version + "\n";
    await waitFor(`Boolean([...document.querySelectorAll('[role="dialog"]')].filter(${visible}).find(n => n.innerText.startsWith(${JSON.stringify(identity)})))`, "技能发布者或版本不符");
    report.detail = await snapshot(); save();
    await click({ selector: '[role="dialog"] button', text: "使用", view: "带技能的新对话" });
    await waitFor(`(() => {
      const e = document.querySelector('[data-voice-input-target="chat-input"][contenteditable="true"]');
      const m = e?.querySelector('[data-mention-id]');
      return m?.getAttribute('data-mention-id') === ${JSON.stringify(route.mentionId)} && m.innerText === ${JSON.stringify(route.name)} && e.innerText.trim() === ${JSON.stringify(template(route).trim())};
    })()`, "新对话技能标记或名称尚未加载完成");
    report.after = await client.readTaskState(); report.loaded = await snapshot();
    assert.equal(report.after.chatId, null); assert.equal(report.after.subChatId, null);
    assert.equal(report.after.messages, 0); assert.equal(report.after.generating, false);
    assert.equal(report.after.input.trim(), template(route).trim());
    assert.deepEqual(report.loaded.mentions, [{ id: route.mentionId, name: route.name }]);
    report.passed = true; report.finishedAt = new Date().toISOString();
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally { save(); client.close(); }
  console.log(JSON.stringify({ passed: report.passed, routeName, loaded: report.loaded, error: report.error }, null, 2));
})();
