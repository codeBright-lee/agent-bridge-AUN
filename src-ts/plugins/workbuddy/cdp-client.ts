import type { AgentAttachment, AgentRequest, AgentResponse } from "../../agent";
import { randomUUID } from "node:crypto";
import { attachmentFilename, detectImageContentType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "../../attachments";
function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
type Target = { type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };
export interface WorkbuddyClient {
  connect(): Promise<void>;
  close(): void;
  direct(text: string, timeoutMs?: number, expert?: string, newTask?: boolean): Promise<string>;
  readonly attachmentInput?: boolean;
  complete?(request: AgentRequest, expert?: string, newTask?: boolean): Promise<AgentResponse>;
  connected(): boolean;
  createTask?(name?: string): Promise<void>;
}
export interface WorkbuddyCdpOptions { port?: number; timeoutMs?: number; fetchImpl?: typeof fetch }
export const editorSelector = '[data-slate-editor][contenteditable="true"]';
export const assistantSelector = '.cr-agent[data-message-id] [data-assistant-content]';
export class WorkbuddyCdpClient implements WorkbuddyClient {
  readonly attachmentInput = true;
  private socket?: WebSocket; private sequence = 0; private readonly pending = new Map<number, Pending>();
  private readonly port: number; private readonly timeoutMs: number; private readonly fetchImpl: typeof fetch;
  constructor(options: WorkbuddyCdpOptions = {}) { this.port = options.port ?? Number(process.env.WORKBUDDY_CDP_PORT ?? "9229"); this.timeoutMs = options.timeoutMs ?? 30_000; this.fetchImpl = options.fetchImpl ?? fetch; }
  connected(): boolean { return Boolean(this.socket); }
  async connect(): Promise<void> {
    if (this.socket) return;
    const response = await this.fetchImpl(`http://127.0.0.1:${this.port}/json`);
    if (!response.ok) throw new Error(`WorkBuddy CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Target[];
    const page = targets.find((target) => target.type === "page" && /workbuddy/i.test(`${target.title} ${target.url}`));
    if (!page?.webSocketDebuggerUrl) throw new Error(`未找到 WorkBuddy 页面 target（端口 ${this.port}）`);
    this.socket = new WebSocket(page.webSocketDebuggerUrl); this.socket.onmessage = (event) => this.onMessage(String(event.data));
    try { await new Promise<void>((resolve, reject) => { const socket = this.socket!; socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("WorkBuddy CDP WebSocket 连接失败")); }); } catch (error) { this.close(); throw error; }
  }
  close(): void { this.socket?.close(); this.socket = undefined; for (const pending of this.pending.values()) pending.reject(new Error("WorkBuddy CDP 已关闭")); this.pending.clear(); }
  async createTask(): Promise<void> {
    const snapshot = `(() => {
      const selected = [...document.querySelectorAll('[data-conversation-id]')].find((item) => String(item.className).includes('_selected_'));
      const editor = document.querySelector(${JSON.stringify(editorSelector)})?.cloneNode(true);
      for (const placeholder of editor?.querySelectorAll('[data-slate-placeholder]') ?? []) placeholder.remove();
      return { url: location.href.split(/[?#]/, 1)[0], conversationId: selected?.getAttribute('data-conversation-id') ?? null, messages: document.querySelectorAll('.cr-agent[data-message-id]').length, editor: editor?.textContent?.replace(/[\\uFEFF\\u200B]/g, '').trim() ?? null };
    })()`;
    const before = await this.evaluate(snapshot) as { url: string; conversationId: string | null; messages: number; editor: string | null };
    if (!await this.evaluate(`(() => { const button = [...document.querySelectorAll('button,[role="button"]')].find((item) => item.textContent?.trim() === '新建任务'); if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false; button.click(); return true; })()`)) throw new Error("WorkBuddy 新建任务入口未找到或不可用");
    // 落地页在首条消息前没有任务 ID；旧任务 ID 消失或启动时已经空白均可确认落地状态。
    const wasLanding = before.conversationId === null && before.messages === 0 && before.editor === "";
    await this.waitFor(`(() => { const state = ${snapshot}; return state.editor === '' && state.messages === 0 && (state.conversationId !== ${JSON.stringify(before.conversationId)} || state.url !== ${JSON.stringify(before.url)} || (${wasLanding} && state.conversationId === null)); })()`, "WorkBuddy 新任务状态校验失败");
  }
  async direct(text: string, timeoutMs = 240_000, expert?: string, newTask = false): Promise<string> {
    return (await this.complete({ task: text, timeoutMs }, expert, newTask)).text;
  }
  async complete(request: AgentRequest, expert?: string, newTask = false): Promise<AgentResponse> {
    validateAttachments(request.attachments);
    const text = request.task;
    const timeoutMs = request.timeoutMs ?? 240_000;
    if (expert) await this.selectExpert(expert);
    else if (newTask) await this.createTask();
    await this.waitFor(`Boolean(document.querySelector(${JSON.stringify(editorSelector)}))`, "WorkBuddy 输入框未就绪");
    const before = JSON.parse(String(await this.evaluate(`JSON.stringify([...document.querySelectorAll('.cr-agent[data-message-id]')].map(element => ({ id: element.getAttribute('data-message-id') })))`))) as Array<{ id: string | null }>;
    const beforeIds = new Set(before.map((item) => item.id).filter((id): id is string => Boolean(id)));
    if (!await this.evaluate(`(() => { const element = document.querySelector(${JSON.stringify(editorSelector)}); if (!element) return false; element.focus(); const selection = window.getSelection(); const range = document.createRange(); range.selectNodeContents(element); selection?.removeAllRanges(); selection?.addRange(range); return true; })()`)) throw new Error("WorkBuddy 输入框未找到");
    await this.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace" });
    await this.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace" });
    await this.cdp("Input.insertText", { text });
    if (!await this.evaluate(`document.querySelector(${JSON.stringify(editorSelector)})?.innerText.trim() === ${JSON.stringify(text.trim())}`)) throw new Error("WorkBuddy 输入内容校验失败，未发送消息");
    const temporaryPaths: string[] = [];
    let failure: unknown;
    try {
    if (request.attachments?.length) {
      await this.injectAttachments(request.attachments, temporaryPaths);
      if (!await this.evaluate(`(() => {
        const editor = document.querySelector(${JSON.stringify(editorSelector)}); if (!editor) return false;
        const clone = editor.cloneNode(true);
        for (const tag of clone.querySelectorAll('[class*="_fileTag"]')) tag.remove();
        clone.style.position = 'absolute'; clone.style.left = '-100000px'; document.body.appendChild(clone);
        try { return clone.innerText.replace(/[\\uFEFF\\u200B]/g, '').trim() === ${JSON.stringify(text.trim())}; }
        finally { clone.remove(); }
      })()`)) throw new Error("WorkBuddy 附件上传后的正文校验失败，未发送消息");
    }
    await this.waitFor(`(() => { const button = document.querySelector('button[aria-label="发送"]'); return Boolean(button && !button.disabled); })()`, "WorkBuddy 发送按钮未就绪");
    if (!await this.evaluate(`(() => { const button = document.querySelector('button[aria-label="发送"]'); if (!button || button.disabled) return false; button.click(); return true; })()`)) throw new Error("WorkBuddy 发送按钮不可用");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(1_000);
      const current = JSON.parse(String(await this.evaluate(`JSON.stringify([...document.querySelectorAll('.cr-agent[data-message-id]')].map(element => ({ id: element.getAttribute('data-message-id'), text: element.querySelector('[data-assistant-content]')?.innerText, finished: Boolean(element.querySelector('[data-testid="conversation-finished-footer"]')) })))`))) as Array<{ id: string | null; text?: string; finished: boolean }>;
      const completed = current.filter((item) => item.id && !beforeIds.has(item.id) && item.finished);
      const reply = completed.filter((item) => item.text?.trim()).at(-1)?.text?.trim();
      if (completed.length) {
        const attachments = await this.readArtifacts(new Set(completed.map((item) => item.id!)));
        if (attachments.length) return { text: reply ?? "", attachments };
        if (reply) return { text: reply };
      }
    }
    throw new Error("WorkBuddy UI 回复超时");
    } catch (error) { failure = error; throw error; }
    finally {
      if (temporaryPaths.length) {
        try { await this.cleanupTemporaryFiles(temporaryPaths); }
        catch (error) {
          if (failure !== undefined) throw new AggregateError([failure, error], `${failure instanceof Error ? failure.message : String(failure)}；临时附件清理失败`, { cause: failure });
          throw error;
        }
      }
    }
  }
  private async injectAttachments(items: readonly AgentAttachment[], temporaryPaths: string[] = []): Promise<void> {
    const before = await this.evaluate(`JSON.stringify([...document.querySelector(${JSON.stringify(editorSelector)}).querySelectorAll('[class*="_fileTag"]')].map(element => element.textContent?.trim()).filter(Boolean))`);
    if ((JSON.parse(String(before)) as string[]).length) throw new Error("WorkBuddy 输入框已有附件，未发送消息");
    const files = items.map((item) => ({ kind: item.kind, filename: attachmentFilename(item.filename), contentType: item.contentType, data: Buffer.from(item.data).toString("base64") }));
    const uploadSlot = `__agentBridgeUpload_${randomUUID().replaceAll("-", "")}`;
    const expression = `(async () => {
       const paths = []; globalThis[${JSON.stringify(uploadSlot)}] = { paths };
       try {
        const editor = document.querySelector(${JSON.stringify(editorSelector)});
        if (!editor || typeof DataTransfer === 'undefined' || typeof File === 'undefined') throw new Error('WorkBuddy 当前页面不支持附件输入');
        const fiberKey = Object.keys(editor).find(key => key.startsWith('__reactFiber'));
        let adapter;
        for (let fiber = editor[fiberKey]; fiber && !adapter; fiber = fiber.return) {
          const candidate = fiber.memoizedProps?.value?.adapter;
          if (candidate && typeof candidate.downloadFileToLocal === 'function' && typeof candidate.cleanupDownloadedTemporaryFile === 'function') adapter = candidate;
        }
        const transfer = new DataTransfer();
        for (const item of ${JSON.stringify(files)}) {
          const binary = atob(item.data); const bytes = new Uint8Array(binary.length);
          for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
          const file = new File([bytes], item.filename, { type: item.contentType });
          if (item.kind === 'file') {
            if (!adapter) throw new Error('WorkBuddy 当前页面不支持附件文件物化');
            const written = await adapter.downloadFileToLocal({ url: '', fileName: item.filename, contentBase64: item.data });
            if (!written?.success || typeof written.filePath !== 'string' || !written.filePath) throw new Error('WorkBuddy 附件文件物化失败');
            paths.push(written.filePath);
            Object.defineProperty(file, 'path', { value: written.filePath });
          }
          transfer.items.add(file);
        }
        editor.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
        return { paths };
       } catch (error) { return { paths, error: error instanceof Error ? error.message : String(error) }; }
    })()`;
    let result: { paths: string[]; error?: string };
    let pathsRecovered = false;
    try {
      result = await this.evaluate(expression) as typeof result;
      if (!result || !Array.isArray(result.paths)) throw new Error("WorkBuddy 附件投递结果无效，未重复投递");
      temporaryPaths.push(...result.paths);
      pathsRecovered = true;
    } catch (error) {
      try { temporaryPaths.push(...await this.evaluate(`globalThis[${JSON.stringify(uploadSlot)}]?.paths ?? []`) as string[]); pathsRecovered = true; }
      catch { /* 连接中断时保留页面路径记录与原始错误。 */ }
      throw error;
    }
    finally {
      if (pathsRecovered) {
        try { await this.evaluate(`delete globalThis[${JSON.stringify(uploadSlot)}]`); }
        catch { /* 页面重载会释放已恢复的路径记录。 */ }
      }
    }
    if (result.error) throw new Error(result.error);
    const names = files.map((item) => item.filename);
    await this.waitFor(`(() => {
      const names = ${JSON.stringify(names)}; const current = [...document.querySelector(${JSON.stringify(editorSelector)}).querySelectorAll('[class*="_fileTag"]')].map(element => element.textContent?.trim()).filter(Boolean);
      return current.length === names.length && names.every(name => current.filter(value => value === name).length === names.filter(value => value === name).length);
    })()`, "WorkBuddy 附件上传未确认");
  }
  private async cleanupTemporaryFiles(paths: readonly string[]): Promise<void> {
    await this.evaluate(`(async () => {
      const editor = document.querySelector(${JSON.stringify(editorSelector)});
      const key = editor && Object.keys(editor).find(key => key.startsWith('__reactFiber'));
      let adapter;
      for (let fiber = editor?.[key]; fiber && !adapter; fiber = fiber.return) {
        const candidate = fiber.memoizedProps?.value?.adapter;
        if (typeof candidate?.cleanupDownloadedTemporaryFile === 'function') adapter = candidate;
      }
      if (!adapter) throw new Error('WorkBuddy 临时附件清理接口不可用');
      let failed = false;
      for (const path of ${JSON.stringify(paths)}) {
        try { const result = await adapter.cleanupDownloadedTemporaryFile(path); if (!result?.success) failed = true; }
        catch { failed = true; }
      }
      if (failed) throw new Error('WorkBuddy 临时附件清理失败');
    })()`);
  }
  private async readArtifacts(messageIds: Set<string>): Promise<AgentAttachment[]> {
    const result = await this.evaluate(`(async () => {
      const ids = new Set(${JSON.stringify([...messageIds])});
      const urls = [];
      for (const message of document.querySelectorAll('.cr-agent[data-message-id]')) {
        if (!ids.has(message.getAttribute('data-message-id'))) continue;
        const panel = message.querySelector('.artifact-slot-panel');
        const fiberKey = panel && Object.keys(panel).find(key => key.startsWith('__reactFiber'));
        let artifactProps; let requestId;
        // shortcut: WorkBuddy 未公开产物接口，DOM 改版时应替换这段只读的面板属性适配。
        for (let fiber = panel?.[fiberKey]; fiber; fiber = fiber.return) {
          const props = fiber.memoizedProps;
          if (Array.isArray(props?.allArtifacts) && !artifactProps) artifactProps = props;
          if (typeof props?.artifactRequestId === 'string') { requestId = props.artifactRequestId; break; }
          if (!requestId && typeof props?.requestId === 'string') requestId = props.requestId;
        }
        if (artifactProps && requestId && artifactProps.taskId) {
          for (const item of artifactProps.allArtifacts) {
            if (item.conversationId === artifactProps.taskId && [item.requestId, item.lastModifiedRequestId, item._meta?.createdByRequestId].includes(requestId)) urls.push(item.uri || item.url || '');
          }
        } else {
          for (const card of message.querySelectorAll('.artifact-slot-panel__card[data-dir][data-share]')) urls.push(card.getAttribute('data-share') || '');
        }
      }
      const output = []; const seen = new Set(); let total = 0;
      for (const value of urls) {
        if (typeof value !== 'string' || !value.startsWith('file:///')) continue;
        const url = new URL(value);
        if (url.hostname || url.pathname.startsWith('//') || url.search || url.hash || seen.has(url.href)) continue;
        seen.add(url.href); if (seen.size > ${MAX_ATTACHMENTS}) throw new Error('单条消息最多包含 8 个附件');
        const response = await fetch(url.href); if (!response.ok || !response.body) throw new Error('WorkBuddy 产物读取失败');
        if (Number(response.headers.get('content-length')) > ${MAX_ATTACHMENT_BYTES}) { await response.body.cancel(); throw new Error('单个附件不能超过 32 MiB'); }
        const reader = response.body.getReader(); let size = 0; let binary = '';
        try {
          while (true) {
            const { done, value: chunk } = await reader.read(); if (done) break;
            size += chunk.byteLength; total += chunk.byteLength;
            if (size > ${MAX_ATTACHMENT_BYTES}) throw new Error('单个附件不能超过 32 MiB');
            if (total > ${MAX_TOTAL_ATTACHMENT_BYTES}) throw new Error('单条消息附件总大小不能超过 64 MiB');
            for (let index = 0; index < chunk.length; index += 0x8000) binary += String.fromCharCode(...chunk.subarray(index, index + 0x8000));
          }
        } finally { await reader.cancel(); }
        output.push({ filename: decodeURIComponent(url.pathname.split('/').pop() || ''), data: btoa(binary), contentType: response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream' });
      }
      return output;
    })()`);
    const attachments = Array.from(result as Array<{ filename: string; data: string; contentType: string }>, (item) => {
      const data = new Uint8Array(Buffer.from(item.data, "base64"));
      const imageType = detectImageContentType(data);
      const contentType = imageType ?? (item.contentType.startsWith("image/") ? "application/octet-stream" : item.contentType);
      return { kind: imageType ? "image" as const : "file" as const, data, filename: attachmentFilename(item.filename), contentType };
    });
    validateAttachments(attachments);
    return attachments;
  }
  private async selectExpert(name: string): Promise<void> {
    if (!await this.evaluate(`(() => { const element = [...document.querySelectorAll('button,[role="button"],a')].find((item) => item.textContent?.trim() === '专家·技能·连接器'); if (!element) return false; element.click(); return true; })()`)) throw new Error("WorkBuddy 专家入口未找到");
    await this.waitFor(`Boolean(document.querySelector('input[placeholder="搜索专家"]'))`, "WorkBuddy 专家搜索框未就绪");
    if (!await this.evaluate(`(() => { const element = document.querySelector('input[placeholder="搜索专家"]'); if (!element) return false; element.focus(); return true; })()`)) throw new Error("WorkBuddy 专家搜索框未找到");
    for (const query of [...new Set([name, name.replace(/专家(?:团)?$/, "")])]) {
      if (!await this.evaluate(`(() => { const element = document.querySelector('input[placeholder="搜索专家"]'); if (!element) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set; setter?.call(element, ''); element.dispatchEvent(new Event('input', { bubbles: true })); element.focus(); return true; })()`)) throw new Error("WorkBuddy 专家搜索框未找到");
      await this.cdp("Input.insertText", { text: query });
      await this.waitFor(`(() => { const input = document.querySelector('input[placeholder="搜索专家"]'); const cards = document.querySelectorAll('article[role="button"] button[data-track-id="expert_summon_click"]'); return input?.value === ${JSON.stringify(query)} && cards.length > 0; })()`, "WorkBuddy 专家搜索超时");
      const result = await this.evaluate(`(() => {
        const cards = [...document.querySelectorAll('article[role="button"]')].filter(card => card.querySelector('button[data-track-id="expert_summon_click"]'));
        const title = card => card.querySelector('[class*="_role_"]')?.textContent?.trim() || card.querySelector('img')?.alt || card.innerText.split('\\n').filter(Boolean)[1];
        const exact = cards.filter(card => title(card) === ${JSON.stringify(name)});
        const alias = cards.filter(card => card.querySelector('img')?.alt === ${JSON.stringify(name)} || card.querySelector('button[data-track-id="expert_summon_click"]')?.getAttribute('aria-label') === ${JSON.stringify(`召唤${name}`)});
        const related = cards.filter(card => title(card)?.includes(${JSON.stringify(name)}) || ${JSON.stringify(name)}.includes(title(card) || ''));
        const matches = exact.length ? exact : related.length === 1 ? related : alias.length === 1 ? alias : related;
        if (matches.length !== 1) return { names: matches.map(title) };
        const button = matches[0].querySelector('button[data-track-id="expert_summon_click"]');
        button.click(); return { selected: true };
      })()` ) as { selected?: boolean; names?: string[] };
      if (result.selected) return;
      if (result.names?.length) throw new Error(`WorkBuddy 专家匹配不唯一，请指定完整名称：${result.names.join("、")}`);
    }
    throw new Error(`未找到 WorkBuddy 专家：${name}`);
  }
  private async waitFor(expression: string, message: string): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression)) return;
      await sleep(200);
    }
    throw new Error(message);
  }
  private onMessage(raw: string): void { let message: { id?: number }; try { message = JSON.parse(raw) as { id?: number }; } catch { return; } if (message.id === undefined) return; const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id); pending.resolve(message); }
  private async cdp(method: string, params: Record<string, unknown> = {}): Promise<any> { if (!this.socket) throw new Error("WorkBuddy CDP 尚未连接"); const id = ++this.sequence; const result = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject })); this.socket.send(JSON.stringify({ id, method, params })); return Promise.race([result, sleep(this.timeoutMs).then(() => { throw new Error(`CDP ${method} 超时`); })]); }
  private async evaluate(expression: string): Promise<unknown> {
    const slot = `__agentBridgeEvaluation_${randomUUID().replaceAll("-", "")}`;
    try {
      const wrapped = `(() => { const state = {}; globalThis[${JSON.stringify(slot)}] = state; state.promise = Promise.resolve((${expression})); return state.promise; })()`;
      const response = await this.cdp("Runtime.evaluate", { expression: wrapped, returnByValue: true, awaitPromise: true });
      if (response.error) throw new Error(`WorkBuddy CDP Runtime.evaluate 失败：${response.error.message ?? response.error.code}`);
      if (response.result?.exceptionDetails) throw new Error(`WorkBuddy 页面 JS 异常：${JSON.stringify(response.result.exceptionDetails).slice(0, 300)}`);
      return response.result?.result?.value;
    } finally {
      try { await this.cdp("Runtime.evaluate", { expression: `delete globalThis[${JSON.stringify(slot)}]`, returnByValue: true }); }
      catch { /* 连接中断时保留原始错误，页面重载会释放槽位。 */ }
    }
  }
}
