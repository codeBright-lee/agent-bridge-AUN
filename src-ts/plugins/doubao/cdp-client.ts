import { randomUUID } from "node:crypto";
import type { AgentImage, AgentResponse } from "../../agent";

type Target = { type?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

export interface DoubaoClient { connect(): Promise<void>; close(): Promise<void>; connected(): boolean; direct(text: string, signal?: AbortSignal): Promise<string>; complete?(text: string, signal?: AbortSignal): Promise<AgentResponse>; }
export interface DoubaoClientOptions { port?: number; conversationId?: string; botId?: string; pluginList?: string[]; fetchImpl?: typeof fetch; timeoutMs?: number; }

export function doubaoStreamErrorMessage(data: string): string {
  let code = "";
  let message = "";
  try {
    const value = JSON.parse(data) as { code?: unknown; error_code?: unknown; error_msg?: unknown; message?: unknown; error?: { code?: unknown; error_code?: unknown; message?: unknown } };
    code = String(value.error_code ?? value.code ?? value.error?.error_code ?? value.error?.code ?? "");
    message = String(value.error_msg ?? value.message ?? value.error?.message ?? "").trim();
  } catch { /* 平台可能返回非 JSON 错误 */ }
  if (message.length > 300) message = message.slice(0, 300);
  message = message.replace(/[\r\n\t]+/g, " ");
  if (message) return `豆包平台返回错误${code ? `（错误码 ${code}）` : ""}：${message}`;
  return `豆包平台返回流式错误${code ? `（错误码 ${code}）` : ""}`;
}

const defaults = { port: Number(process.env.DOUBAO_CDP_PORT ?? "9227"), conversationId: process.env.DOUBAO_CONVERSATION_ID ?? "759450172544514", botId: process.env.DOUBAO_BOT_ID ?? "7338286299411103781", timeoutMs: Number(process.env.DOUBAO_TIMEOUT_MS ?? "180000") };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("请求已取消"));
  return new Promise((resolve, reject) => { const timer = setTimeout(resolve, ms); signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("请求已取消")); }, { once: true }); });
}

export function requestBody(text: string, conversationId: string, botId: string, pluginList: string[] = []): string {
  const general = { runtime_type: 0, agent_task_param: {}, agent_task_param_change: { runtime_changed: false, device_changed: false, sandbox_auth_type_changed: false }, project_id: "", need_modify_conversation: false };
  const block = { block_type: 10000, content: { text_block: { text, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" }, block_id: randomUUID(), parent_id: "", meta_info: [], append_fields: [] };
  return JSON.stringify({ client_meta: { conversation_id: conversationId, bot_id: botId, last_section_id: "", last_message_index: null, local_permissions: [{ permission_name: "ACCESS_COARSE_LOCATION", status: 1 }, { permission_name: "ACCESS_FINE_LOCATION", status: 1 }, { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 1 }] }, messages: [{ local_message_id: randomUUID(), content_block: [block], message_status: 0 }], option: { send_message_scene: "", create_time_ms: Date.now(), collect_id: "", is_audio: false, answer_with_suggest: false, agent_mode: 2, tts_switch: false, need_deep_think: 0, click_clear_context: false, is_regen: false, is_replace: false, is_from_click_option: false, is_from_click_softlink: false, disable_sse_cache: false, scene_type: 0, unique_key: randomUUID(), start_seq: 0, need_create_conversation: false, regen_query_id: [], edit_query_id: [], message_from: 0, sse_recv_event_options: { support_chunk_delta: true }, support_lazy_fetch_stream: true, is_ai_playground: false, is_old_user: true, general_task_param: general, recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1000), append_sse_event_scene: 0 }, message_storage_type: 0, related_deleted_message_ids: {}, connector_info_list: [], model_config: { model_item_key: "0", model_extra_params: {}, reasoning_effort: 5 }, aggregate_params: { mention_skill_list: "[]", mention_plugin_list: JSON.stringify(pluginList), mention_ext: "[{}]", conversation_mode: "", mode_id: "1", model_item_key: "0", agent_mode: "2", reasoning_effort: "5", provider_id: "" } }, user_context: [], ext: { agent_mode: "2", use_deep_think: "0", general_task_param: JSON.stringify(general), collection_id: "", is_finish: "1", commerce_credit_config_enable: "0" } });
}

export const responseTextScript = `(value) => { const texts = []; const visit = (item) => { if (Array.isArray(item)) { for (const child of item) visit(child); return; } if (!item || typeof item !== 'object') return; if (item.text_block && typeof item.text_block.text === 'string') texts.push(item.text_block.text); for (const child of Object.values(item)) visit(child); }; visit(value); return texts; }`;

export function mergeDoubaoReply(current: string, next: string): string {
  if (!next) return current;
  if (!current) return next;
  if (current.endsWith(next)) return current;
  if (next.includes(current)) return next;
  const limit = Math.min(current.length, next.length);
  let overlap = 0;
  for (let size = 1; size <= limit; size++) if (current.endsWith(next.slice(0, size))) overlap = size;
  return current + (overlap >= 2 ? next.slice(overlap) : next);
}

export function cleanDoubaoReply(reply: string, prompt: string): string {
  const value = reply.trim();
  const input = prompt.trim();
  if (input && value.startsWith(input) && value.length > input.length) return value.slice(input.length).trim();
  return value;
}

export const responseImagesScript = `(value) => {
  const urls = new Set();
  const visit = (item) => {
    if (Array.isArray(item)) { for (const child of item) visit(child); return; }
    if (!item || typeof item !== 'object') return;
    for (const creation of item.creation_block?.creations || []) {
      const image = creation.image;
      if (image?.status === 2 && typeof image.image_ori?.url === 'string' && image.image_ori.url) urls.add(image.image_ori.url);
    }
    for (const child of Object.values(item)) visit(child);
  };
  visit(value); return [...urls];
}`;

export async function downloadDoubaoImage(address: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<AgentImage> {
  const url = new URL(address);
  if (url.protocol !== "https:" || !/^p\d+-flow-imagex-sign\.byteimg\.com$/.test(url.hostname) || url.username || url.password || (url.port && url.port !== "443")) throw new Error("豆包图片地址无效");
  const response = await fetchImpl(url.href, { redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`下载豆包图片 HTTP ${response.status}`);
  const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
  const extension = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as Record<string, string>)[contentType];
  if (!extension) throw new Error("豆包图片类型不支持");
  const limit = 32 * 1024 * 1024;
  if (Number(response.headers.get("content-length")) > limit) { await response.body?.cancel(); throw new Error("豆包图片过大（上限 32 MiB）"); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("豆包图片内容为空");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Error("豆包图片过大（上限 32 MiB）"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const data = Buffer.concat(chunks);
  const valid = contentType === "image/png" ? data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
    : contentType === "image/jpeg" ? data.subarray(0, 3).toString("hex") === "ffd8ff"
    : data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP";
  if (!valid) throw new Error("豆包图片内容与类型不符");
  return { data, contentType, filename: `doubao-${randomUUID()}.${extension}` };
}

export class DoubaoCdpClient implements DoubaoClient {
  private socket?: WebSocket;
  private sequence = 0;
  private readonly closeController = new AbortController();
  private readonly pending = new Map<number, Pending>();
  private readonly options: Required<Pick<DoubaoClientOptions, "port" | "conversationId" | "botId" | "timeoutMs" | "pluginList">> & Pick<DoubaoClientOptions, "fetchImpl">;
  constructor(options: DoubaoClientOptions = {}) { this.options = { port: options.port ?? defaults.port, conversationId: options.conversationId ?? defaults.conversationId, botId: options.botId ?? defaults.botId, pluginList: options.pluginList ?? [], timeoutMs: options.timeoutMs ?? defaults.timeoutMs, fetchImpl: options.fetchImpl }; }
  connected(): boolean { return this.socket?.readyState === 1; }
  async connect(): Promise<void> {
    if (this.closeController.signal.aborted) throw new Error("豆包 CDP 已关闭");
    if (this.connected()) return;
    const response = await (this.options.fetchImpl ?? fetch)(`http://127.0.0.1:${this.options.port}/json`);
    if (!response.ok) throw new Error(`豆包 CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Target[];
    const page = targets.find(t => t.type === "page" && (t.url ?? "").includes(`/chat/${this.options.conversationId}`)) ?? targets.find(t => t.type === "page" && (t.url ?? "").includes("doubao-chat/chat")) ?? targets.find(t => t.type === "page" && (t.url ?? "").includes("/chat/"));
    if (!page?.webSocketDebuggerUrl) throw new Error(`未找到豆包 chat 页面（CDP ${this.options.port}）`);
    const socket = new WebSocket(page.webSocketDebuggerUrl); this.socket = socket; socket.onmessage = event => this.onMessage(String(event.data));
    await new Promise<void>((resolve, reject) => {
      const disconnect = (error: Error) => {
        if (this.socket === socket) {
          this.socket = undefined;
          for (const pending of this.pending.values()) pending.reject(error);
          this.pending.clear();
        }
        reject(error);
      };
      socket.onopen = () => resolve();
      socket.onclose = () => disconnect(new Error("豆包 CDP 已断开"));
      socket.onerror = () => { disconnect(new Error("豆包 CDP WebSocket 连接失败")); socket.close(); };
    });
  }
  async cancel(): Promise<void> {
    this.closeController.abort();
    if (this.socket) {
      try { await this.cdp("Runtime.evaluate", { expression: "window.__mab_doubao_controller?.abort()", returnByValue: true }, 3_000); } catch { /* CDP 已断开时无需等待页面确认 */ }
    }
  }
  async close(): Promise<void> {
    await this.cancel();
    this.socket?.close(); this.socket = undefined;
    for (const pending of this.pending.values()) pending.reject(new Error("豆包 CDP 已关闭"));
    this.pending.clear();
  }
  async direct(text: string, signal?: AbortSignal): Promise<string> {
    return (await this.complete(text, signal)).text;
  }
  async complete(text: string, signal?: AbortSignal): Promise<AgentResponse> {
    await this.connect();
    await this.evaluate(buildInjection(requestBody(text, this.options.conversationId, this.options.botId, this.options.pluginList)));
    const deadline = Date.now() + this.options.timeoutMs;
    const requestSignal = signal ? AbortSignal.any([signal, this.closeController.signal]) : this.closeController.signal;
    while (Date.now() < deadline) {
      await sleep(1000, requestSignal);
      const result = await this.evaluate("window.__mab_doubao_result"); if (typeof result !== "string") continue;
      const parsed = JSON.parse(result) as { ok?: boolean; reply?: string; reason?: string; images?: string[] };
      if (!parsed.ok) throw new Error(`豆包请求失败: ${parsed.reason ?? "未知错误"}`);
      const images: AgentImage[] = [];
      for (const address of new Set(parsed.images ?? [])) images.push(await downloadDoubaoImage(address, this.options.fetchImpl, requestSignal));
      const reply = cleanDoubaoReply(parsed.reply ?? "", text);
      if (images.length || reply) return { text: reply || "图片已生成。", ...(images.length ? { images } : {}) };
    }
    throw new Error("等待豆包回复超时");
  }
  private onMessage(raw: string): void { let message: { id?: number }; try { message = JSON.parse(raw); } catch { return; } if (message.id === undefined) return; const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id); pending.resolve(message); }
  private async cdp(method: string, params: Record<string, unknown> = {}, timeoutMs = this.options.timeoutMs): Promise<any> { const socket = this.socket; if (!socket || !this.connected()) throw new Error("豆包 CDP 尚未连接"); const id = ++this.sequence; const result = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject })); let timer: NodeJS.Timeout; try { socket.send(JSON.stringify({ id, method, params })); return await Promise.race([result, new Promise((_, reject) => { timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} 超时`)); }, timeoutMs); })]); } finally { clearTimeout(timer!); } }
  private async evaluate(expression: string): Promise<unknown> { const response = await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: false }); if (response.result?.exceptionDetails) throw new Error(`豆包页面 JS 异常: ${JSON.stringify(response.result.exceptionDetails).slice(0, 300)}`); return response.result?.result?.value; }
}

function buildInjection(body: string): string {
  const url = "https://www.doubao.com/chat/completion?aid=582478&channel=win&client_platform=pc_client&device_platform=web&doubao_device_platform=desktop&language=zh&pkg_type=release_version&real_aid=582478&region=CN&runtime=web&samantha_web=1&sys_region=CN&tz_name=Asia%2FShanghai&use-olympus-account=1&version_code=20800&web_platform=desktop";
  return String.raw`(() => {
    window.__mab_doubao_result = null;
    window.__mab_doubao_controller?.abort();
    window.__mab_doubao_controller = new AbortController();
    const merge = ${mergeDoubaoReply.toString()};
    (async () => {
      try {
        const requestUrl = new URL(${JSON.stringify(url)});
        const resources = [];
        for (const entry of performance.getEntriesByType('resource')) { try { const u = new URL(entry.name); if (u.origin === requestUrl.origin) resources.push(u); } catch {} }
        resources.reverse();
        // 优先读取客户端原生请求，避免复用插件上次注入的旧版参数。
        const sources = [...resources.filter(u => u.pathname !== '/chat/completion'), ...resources.filter(u => u.pathname === '/chat/completion')];
        for (const key of [...requestUrl.searchParams.keys(), 'device_id', 'tea_uuid', 'fp', 'pc_version', 'doubao_pc_version', 'chromium_version', 'runtime_version', 'web_id', 'web_tab_id']) {
          const value = sources.find(u => u.searchParams.get(key))?.searchParams.get(key);
          if (value) requestUrl.searchParams.set(key, value);
        }
        const userAgent = navigator.userAgent;
        const version = userAgent.match(/SamanthaDoubao\/([\d.]+)/i)?.[1];
        const chromium = userAgent.match(/Chrome\/([\d.]+)/i)?.[1];
        if (version) { requestUrl.searchParams.set('pc_version', version); requestUrl.searchParams.set('doubao_pc_version', version); }
        if (chromium) requestUrl.searchParams.set('chromium_version', chromium);
        const response = await fetch(requestUrl.href, { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'include', body: ${JSON.stringify(body)}, signal: window.__mab_doubao_controller.signal });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const reader = response.body?.getReader(); if (!reader) throw new Error('响应无 body');
        const decoder = new TextDecoder(); let buffer = '', reply = '', events = []; const images = new Set();
        const consume = (block) => { const event = (block.match(/^event:\s*(.+)$/m) || [])[1] || ''; const data = (block.match(/^data:\s*(.+)$/m) || [])[1] || ''; if (event) events.push(event); if (event === 'STREAM_ERROR') throw new Error((${doubaoStreamErrorMessage.toString()})(data)); if (!data) return; try { const json = JSON.parse(data); if (['STREAM_CHUNK', 'STREAM_MSG_NOTIFY', 'FULL_MSG_NOTIFY'].includes(event)) for (const url of (${responseImagesScript})(json)) images.add(url); if (event === 'STREAM_CHUNK') for (const patch of (json.patch_op || [])) reply = merge(reply, patch.patch_value?.tts_content || ''); if (event === 'CHUNK_DELTA' && typeof json.text === 'string') reply = merge(reply, json.text); if (event === 'STREAM_MSG_NOTIFY' || event === 'FULL_MSG_NOTIFY') for (const text of (${responseTextScript})(json)) reply = merge(reply, text); if (event === 'SSE_REPLY_END') reply = merge(reply, json.msg_finish_attr?.brief || json.data?.msg_finish_attr?.brief || ''); } catch {} };
        for (;;) { const item = await reader.read(); if (item.done) break; buffer += decoder.decode(item.value, { stream: true }).replace(/\r\n/g, '\n'); let index; while ((index = buffer.indexOf('\n\n')) >= 0) { consume(buffer.slice(0, index)); buffer = buffer.slice(index + 2); } }
        if (buffer.trim()) consume(buffer);
        window.__mab_doubao_result = JSON.stringify({ ok: Boolean(reply.trim() || images.size), reply, images: [...images], reason: reply.trim() || images.size ? '' : 'SSE 未提取到文本或图片; events=' + events.slice(0, 20).join(',') });
      } catch (error) { window.__mab_doubao_result = JSON.stringify({ ok: false, reason: String(error) }); }
    })(); return 'started';
  })()`;
}
