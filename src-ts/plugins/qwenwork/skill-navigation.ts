import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { qwenSkillRoutes, qwenSkillTemplate, type QwenSkillOpenResult, type QwenSkillRoute } from "./skill-routes";

interface NavigationClient {
  evaluate(expression: string): Promise<unknown>;
  editorSelector: string;
  editorExpression: string;
  taskStateExpression: string;
  timeoutMs: number;
}

/** 只重放已验证的页面链，所有模型发送入口均不在此模块中。 */
export async function openQwenSkillRoute(client: NavigationClient, route: QwenSkillRoute, signal?: AbortSignal): Promise<QwenSkillOpenResult> {
  const visible = "n => n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden' && !n.closest('[inert],[hidden],[aria-hidden=\"true\"]')";
  const initial = await client.evaluate(client.taskStateExpression) as { url: string; editor: number; input: string; chatId: string | null; subChatId: string | null; messages: number; generating: boolean };
  signal?.throwIfAborted();
  if (initial.generating) throw new Error("千问正在生成，未执行技能导航");
  if (!initial.url.includes(`/QwenWorkCN/${route.desktopVersion}/`) || !initial.url.includes("index.html#windowId=main")) throw new Error("当前千问窗口版本尚未验证该技能链路");
  const draft = await client.evaluate(`(() => {
    const e = ${client.editorExpression};
    const key = Object.keys(e).find(key => key.startsWith('__reactFiber'));
    let attachments;
    for (let f = key && e[key], depth = 0; f && depth < 256; f = f.return, depth++) {
      const p = f.memoizedProps;
      if (typeof p?.onAddAttachments === 'function') { attachments = [...(p.files ?? []), ...(p.images ?? []), ...(p.slashAddedFiles ?? [])].length; break; }
    }
    if (attachments === undefined) throw Error('未确认待发附件状态');
    if (attachments) throw Error('保留待发附件，未执行技能导航');
    if ([...document.querySelectorAll('[role="dialog"]')].some(${visible})) throw Error('保留已有弹窗，未执行技能导航');
    const m = e.querySelector('[data-mention-id]');
    return { text: e.innerText, mentionId: m?.getAttribute('data-mention-id') };
  })()`) as { text: string; mentionId?: string };
  const previous = qwenSkillRoutes.find(item => item.mentionId === draft.mentionId && qwenSkillTemplate(item).trim() === draft.text.trim());
  if (draft.text !== initial.input) throw new Error("千问草稿已变化，未执行技能导航");
  if (draft.text.trim() && (!previous || initial.chatId || initial.subChatId || initial.messages)) throw new Error("保留用户草稿，未执行技能导航");
  const path = ["技能 · 扩展", "技能", "技能市场", `搜索：${route.search}`, `技能详情：${route.name}`, "使用", "带技能的新对话"];
  const result = (status: QwenSkillOpenResult["status"]): QwenSkillOpenResult => ({ status, routeId: route.id, skillId: route.mentionId, skillName: route.name, path, modelInvoked: false });
  const token = randomUUID();
  const checkInitial = (expectedInput: string) => `
    const state = ${client.taskStateExpression}, e = ${client.editorExpression};
    if (state.url !== ${JSON.stringify(initial.url)} || state.editor !== ${initial.editor} || state.chatId !== ${JSON.stringify(initial.chatId)} || state.subChatId !== ${JSON.stringify(initial.subChatId)} || state.messages !== ${initial.messages}) throw Error('千问任务身份已变化，停止技能导航');
    if (state.input !== ${expectedInput} || state.generating) throw Error('保留已变化的草稿或生成中的任务');
    const key = Object.keys(e).find(key => key.startsWith('__reactFiber'));
    let attachments;
    for (let f = key && e[key], depth = 0; f && depth < 256; f = f.return, depth++) {
      const p = f.memoizedProps;
      if (typeof p?.onAddAttachments === 'function') { attachments = [...(p.files ?? []), ...(p.images ?? []), ...(p.slashAddedFiles ?? [])].length; break; }
    }
    if (attachments !== 0) throw Error('待发附件已变化或无法确认，停止技能导航');
  `;
  const guard = `(() => {
    if (location.href !== ${JSON.stringify(initial.url)}) throw Error('千问页面地址已变化，停止技能导航');
    const current = window.__agentBridgeQwenSkillNavigation;
    if (current?.token !== ${JSON.stringify(token)} || current.invalid) throw Error('千问页面被操作，停止技能导航');
    if (!current.leftChat) { ${checkInitial('current.input')} }
  })();`;
  const evaluate = async (expression: string) => {
    signal?.throwIfAborted();
    const value = await client.evaluate(`(() => { ${guard} return (${expression}); })()`);
    signal?.throwIfAborted();
    return value;
  };
  const waitFor = async (expression: string, reason: string) => {
    const deadline = Date.now() + Math.min(client.timeoutMs, 20_000);
    while (!await evaluate(expression)) {
      if (Date.now() >= deadline) throw new Error(reason);
      try { await delay(100, undefined, { signal }); }
      catch (error) { signal?.throwIfAborted(); throw error; }
    }
  };
  const click = async (selector: string, text: string | undefined, label: string, scope = "document", ariaLabel?: string, leaveChat = false) => {
    const expression = `(() => {
      const nodes = [...${scope}.querySelectorAll(${JSON.stringify(selector)})].filter(n => (${visible})(n)${text === undefined ? "" : ` && n.innerText.trim() === ${JSON.stringify(text)}`}${ariaLabel === undefined ? "" : ` && n.getAttribute('aria-label') === ${JSON.stringify(ariaLabel)}`});
      if (nodes.length > 1) throw Error('入口不唯一：' + ${JSON.stringify(label)});
      return nodes.length === 1 && !nodes[0].disabled && nodes[0].getAttribute('aria-disabled') !== 'true' ? nodes[0] : null;
    })()`;
    await waitFor(`Boolean(${expression})`, `千问入口未就绪：${label}`);
    await evaluate(`(() => { const n = ${expression}; if (!n) throw Error('入口已变化'); ${leaveChat ? 'window.__agentBridgeQwenSkillNavigation.leftChat = true;' : ''} n.click(); return true; })()`);
  };
  try {
    signal?.throwIfAborted();
    await client.evaluate(`(() => {
      ${checkInitial(JSON.stringify(draft.text))}
      if ([...document.querySelectorAll('[role="dialog"]')].some(${visible})) throw Error('保留已有弹窗，未执行技能导航');
      window.__agentBridgeQwenSkillNavigation?.clear();
      const current = { token: ${JSON.stringify(token)}, invalid: false, leftChat: false, input: ${JSON.stringify(draft.text)}, editing: null,
        invalidate: e => { if (e.isTrusted && !(current.editing === e.target && ['input','beforeinput'].includes(e.type))) current.invalid = true; },
        clear: () => { for (const type of ['pointerdown','keydown','drop','paste','beforeinput','input','change']) document.removeEventListener(type,current.invalidate,true); if (window.__agentBridgeQwenSkillNavigation === current) delete window.__agentBridgeQwenSkillNavigation; }
      };
      for (const type of ['pointerdown','keydown','drop','paste','beforeinput','input','change']) document.addEventListener(type,current.invalidate,true);
      window.__agentBridgeQwenSkillNavigation = current;
    })()`);
    if (previous?.mentionId === route.mentionId) { await evaluate("true"); return result("already-open"); }
    if (previous) {
      await evaluate(`(() => {
        const e = ${client.editorExpression};
        const unchanged = () => {
          ${guard}
          const now = ${client.taskStateExpression};
          if (now.editor !== ${initial.editor} || now.chatId || now.subChatId || now.messages || now.generating || e.innerText !== ${JSON.stringify(draft.text)}) throw Error('技能模板或任务身份已变化，保留草稿');
        };
        unchanged(); e.focus(); unchanged();
        if (document.activeElement !== e) throw Error('编辑器焦点已变化，保留草稿');
        const current = window.__agentBridgeQwenSkillNavigation;
        current.editing = e;
        try {
          let cleared = false;
          const key = Object.keys(e).find(key => key.startsWith('__reactFiber'));
          for (let f = key && e[key], depth = 0; f && depth < 24; f = f.return, depth++) {
            const controller = f.memoizedProps?.ref?.current;
            if (typeof controller?.clear === 'function') { controller.clear(); cleared = true; break; }
            if (typeof controller?.setValue === 'function') { controller.setValue(''); cleared = true; break; }
          }
          if (!cleared) {
            const selection = window.getSelection();
            if (!selection) throw Error('编辑器选区不可用');
            const range = document.createRange(); range.selectNodeContents(e); selection.removeAllRanges(); selection.addRange(range);
            unchanged();
            if (document.activeElement !== e) throw Error('编辑器焦点已变化，保留草稿');
            document.execCommand('delete');
          }
          if (e.innerText.trim()) throw Error('技能默认模板清理失败');
          current.input = '';
        } finally { current.editing = null; }
        return true;
      })()`);
    }
    await click("button", "技能 · 扩展", "技能与扩展页", "document", undefined, true);
    await click('[role="tab"]', "技能", "技能页");
    await click('[role="tab"]', "技能市场", "技能市场");
    const search = 'input[placeholder="搜索"]';
    if (!await evaluate(`Boolean([...document.querySelectorAll(${JSON.stringify(search)})].find(${visible}))`)) await click("button", undefined, "搜索", "document", "搜索");
    await waitFor(`Boolean([...document.querySelectorAll(${JSON.stringify(search)})].find(${visible}))`, "千问市场搜索框未出现");
    await evaluate(`(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(search)})].filter(${visible});
      if (nodes.length !== 1) throw Error('搜索框不唯一');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!setter) throw Error('搜索框原生输入不可用');
      setter.call(nodes[0], ${JSON.stringify(route.search)});
      nodes[0].dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await click("button", undefined, "目标技能详情", "document", "查看详情 " + route.name);
    const identity = route.name + "\n" + route.publisher + "\n" + route.version + "\n";
    const dialog = `(() => { const nodes = [...document.querySelectorAll('[role="dialog"]')].filter(${visible});
      if (nodes.length > 1) throw Error('技能详情弹窗不唯一');
      if (!nodes[0] || nodes[0].innerText.trim().split('\\n').length < 3) return null;
      if (!nodes[0].innerText.startsWith(${JSON.stringify(identity)})) throw Error('技能名称、发布者或版本身份不符');
      return nodes[0]; })()`;
    await waitFor(`Boolean(${dialog})`, "千问技能详情未出现");
    await click("button", "使用", "使用技能", dialog);
    await waitFor(`(() => {
      const editors = [...document.querySelectorAll(${JSON.stringify(client.editorSelector)})].filter(${visible});
      if (!editors.length) return false;
      const e = ${client.editorExpression}, m = e.querySelector('[data-mention-id]');
      return m?.getAttribute('data-mention-id') === ${JSON.stringify(route.mentionId)} && m.innerText === ${JSON.stringify(route.name)} && e.innerText.trim() === ${JSON.stringify(qwenSkillTemplate(route).trim())};
    })()`, "新对话未完成目标技能加载");
    const after = await evaluate(client.taskStateExpression) as typeof initial;
    if (after.chatId || after.subChatId || after.messages || after.generating) throw new Error("技能加载后新对话身份不符，未提交消息");
    return result("opened");
  } finally {
    await client.evaluate(`(() => { if (window.__agentBridgeQwenSkillNavigation?.token === ${JSON.stringify(token)}) window.__agentBridgeQwenSkillNavigation.clear(); })()`).catch(() => undefined);
  }
}
