import { runInNewContext } from "node:vm";
import { inputSelector } from "../src-ts/plugins/qwenwork/cdp-client";

/** 为旧版精简页面模型补齐可见编辑器和只读原生任务接口。 */
export function qwenTestPage(client: any, context: any): (expression: string) => Promise<any> {
  const document = context.document;
  const queryAll = document.querySelectorAll?.bind(document) ?? (() => []);
  const originalFibers = new WeakMap<object, any>();
  const composer = { querySelector: (selector: string) => document.querySelector(selector) ?? null };
  document.querySelectorAll = (selector: string) => {
    if (selector === '[data-slot="session-question"]') return [];
    if (selector !== inputSelector) return queryAll(selector);
    const editor = document.querySelector(inputSelector);
    if (!editor) return [];
    editor.getClientRects ??= () => [1];
    editor.closest ??= (selector: string) => selector.split(",").includes('[data-slot="composer"]') || selector === '[data-slot="composer"][data-appearance="hero"]' ? composer : null;
    const key = Object.keys(editor).find(key => key.startsWith("__reactFiber")) ?? "__reactFiberTest";
    if (!originalFibers.has(editor)) originalFibers.set(editor, editor[key]);
    const blank = Boolean(document.querySelector(".new-task-model-selector"));
    const id = new URL(context.location?.href ?? "file:///index.html").searchParams.get("chat") ?? "test-chat";
    const taskId = typeof context.qwenTaskIdentity === "function" ? context.qwenTaskIdentity() : blank ? undefined : id;
    editor[key] = { memoizedProps: taskId ? { chatId: taskId, subChatId: `${taskId}-sub` } : {}, return: originalFibers.get(editor) };
    return [editor];
  };
  context.URL ??= URL;
  context.globalThis ??= {};
  context.getComputedStyle ??= () => ({ visibility: "visible" });
  context.document.addEventListener ??= () => undefined;
  context.document.removeEventListener ??= () => undefined;
  client.trpc = async (path: string, _type: string, input: any) => ({ result: { type: "data", data: { json:
    path === "auth.getLocalIdentityStatus" ? { state: "active", validUntil: Date.now() + 60_000, scope: { identityKey: "test", identityVersion: 1, activationId: "test" } }
      : path === "auth.checkLocalIdentityScope" ? { valid: true }
        : { id: input.id, subChats: [{ id: `${input.id}-sub`, chatId: input.id }] },
  } } });
  return async expression => runInNewContext(expression, context);
}
