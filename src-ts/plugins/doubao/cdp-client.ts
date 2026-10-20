import { randomUUID } from "node:crypto";
import type { AgentAttachment, AgentImage, AgentResponse } from "../../agent";
import { attachmentFilename, validateAttachments } from "../../attachments";
import { buildUploadInjection, uploadStateScript, cleanupUploadScript, type DoubaoUploadedAttachment } from "./attachments";

type Target = { type?: string; url?: string; webSocketDebuggerUrl?: string };
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

export interface DoubaoClient { connect(): Promise<void>; close(): Promise<void>; connected(): boolean; direct(text: string, signal?: AbortSignal): Promise<string>; complete?(text: string, signal?: AbortSignal, attachments?: AgentAttachment[]): Promise<AgentResponse>; }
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

export function requestBody(text: string, conversationId: string, botId: string, pluginList: string[] = [], attachments: DoubaoUploadedAttachment[] = []): string {
  const general = { runtime_type: 0, agent_task_param: {}, agent_task_param_change: { runtime_changed: false, device_changed: false, sandbox_auth_type_changed: false }, project_id: "", need_modify_conversation: false };
  const block = { block_type: 10000, content: { text_block: { text, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" }, block_id: randomUUID(), parent_id: "", meta_info: [], append_fields: [] };
  const messages: { local_message_id: string; content_block: Record<string, unknown>[]; message_status: number }[] = [{ local_message_id: randomUUID(), content_block: [block], message_status: 0 }];
  if (attachments.length) messages.unshift({ local_message_id: randomUUID(), content_block: [{ ...block, block_type: 10052, block_id: randomUUID(), content: { attachment_block: { attachments: attachments.map(item => ({
    type: item.type === "image" ? 1 : 3, identifier: item.localKey,
    ...(item.type === "image" ? { image: { name: item.fileName, uri: item.fileKey, image_ori: { url: "", width: item.imageWidth, height: item.imageHeight, format: item.fileName.split(".").pop()?.toLowerCase(), url_formats: {} } } }
      : { file: { uri: item.fileKey, url: "", file_type: 0, name: item.fileName, size: item.size } }),
    parse_state: item.type === "image" ? 0 : 1, review_state: 1, upload_status: 1, progress: 100, src: "",
  })) }, pc_event_block: "" } }], message_status: 0 });
  return JSON.stringify({ client_meta: { conversation_id: conversationId, bot_id: botId, last_section_id: "", last_message_index: null, local_permissions: [{ permission_name: "ACCESS_COARSE_LOCATION", status: 1 }, { permission_name: "ACCESS_FINE_LOCATION", status: 1 }, { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 1 }] }, messages, option: { send_message_scene: "", create_time_ms: Date.now(), collect_id: "", is_audio: false, answer_with_suggest: false, agent_mode: 2, tts_switch: false, need_deep_think: 0, click_clear_context: false, is_regen: false, is_replace: false, is_from_click_option: false, is_from_click_softlink: false, disable_sse_cache: false, scene_type: 0, unique_key: randomUUID(), start_seq: 0, need_create_conversation: false, regen_query_id: [], edit_query_id: [], message_from: 0, sse_recv_event_options: { support_chunk_delta: true }, support_lazy_fetch_stream: true, is_ai_playground: false, is_old_user: true, general_task_param: general, recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1000), append_sse_event_scene: 0 }, message_storage_type: 0, related_deleted_message_ids: {}, connector_info_list: [], model_config: { model_item_key: "0", model_extra_params: {}, reasoning_effort: 5 }, aggregate_params: { mention_skill_list: "[]", mention_plugin_list: JSON.stringify(pluginList), mention_ext: "[{}]", conversation_mode: "", mode_id: "1", model_item_key: "0", agent_mode: "2", reasoning_effort: "5", provider_id: "" } }, user_context: [], ext: { agent_mode: "2", use_deep_think: "0", general_task_param: JSON.stringify(general), collection_id: "", is_finish: "1", commerce_credit_config_enable: "0" } });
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
  connected(): boolean { return Boolean(this.socket); }
  async connect(): Promise<void> {
    if (this.socket) return;
    const response = await (this.options.fetchImpl ?? fetch)(`http://127.0.0.1:${this.options.port}/json`);
    if (!response.ok) throw new Error(`豆包 CDP /json HTTP ${response.status}`);
    const targets = await response.json() as Target[];
    const page = targets.find(t => t.type === "page" && (t.url ?? "").includes(`/chat/${this.options.conversationId}`)) ?? targets.find(t => t.type === "page" && (t.url ?? "").includes("doubao-chat/chat")) ?? targets.find(t => t.type === "page" && (t.url ?? "").includes("/chat/"));
    if (!page?.webSocketDebuggerUrl) throw new Error(`未找到豆包 chat 页面（CDP ${this.options.port}）`);
    const socket = new WebSocket(page.webSocketDebuggerUrl); this.socket = socket; socket.onmessage = event => this.onMessage(String(event.data));
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("豆包 CDP WebSocket 连接失败")); });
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
  async complete(text: string, signal?: AbortSignal, attachments?: AgentAttachment[]): Promise<AgentResponse> {
    validateAttachments(attachments);
    for (const item of attachments ?? []) {
      if (item.contentType.toLowerCase().startsWith("video/")) throw new Error("豆包桌面端不支持视频附件输入");
      if (!/\.(pdf|txt|csv|docx?|xlsx?|pptx?|md|mobi|epub|png|jpe?g|webp|py|java|js|ts|c|cpp|h|hpp|cc|cxx|html|css|php|rb|pl|sh|bash|swift|kt|kts|ktm|go|dart|scala|cs|aspx|xaml|vue|mod|proto|tsx|jsx|rs|json|yaml|yml|xml|env|config|properties|ini|toml|plist|markdown|adoc|feature|sum|bat|cmd|ps1|vbs|lua|vmx|vbox|dockerfile)$/i.test(attachmentFilename(item.filename))) throw new Error("豆包桌面端不支持此文件类型");
    }
    const requestSignal = signal ? AbortSignal.any([signal, this.closeController.signal]) : this.closeController.signal;
    if (requestSignal.aborted) throw new Error("请求已取消");
    const uploaded = attachments?.length ? await this.uploadAttachments(attachments, requestSignal) : [];
    await this.evaluate(buildInjection(requestBody(text, this.options.conversationId, this.options.botId, this.options.pluginList, uploaded)));
    const deadline = Date.now() + this.options.timeoutMs;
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
  private async uploadAttachments(attachments: AgentAttachment[], signal: AbortSignal): Promise<DoubaoUploadedAttachment[]> {
    const token = randomUUID();
    const items = attachments.map((item, index) => ({ name: attachmentFilename(item.filename), uploadName: `${token}-${index}-${attachmentFilename(item.filename)}`, type: item.contentType, size: item.data.byteLength, base64: Buffer.from(item.data).toString("base64") }));
    let uploadError: unknown;
    try {
      const started = await this.evaluate(buildUploadInjection(items));
      if (started !== "started") throw new Error(String(started));
      const deadline = Date.now() + Math.min(this.options.timeoutMs, 90_000);
      while (Date.now() < deadline) {
        await sleep(500, signal);
        const states = await this.evaluate(`(${uploadStateScript})()`) as DoubaoUploadedAttachment[];
        const own = items.map(item => states.find(state => state.fileName === item.uploadName && state.size === item.size));
        if (own.some(item => item && /error|fail/i.test(item.status ?? ""))) throw new Error("豆包附件上传或解析失败");
        if (own.every(item => item?.fileKey && item.status === "Normal" && (item.type === "image" || item.parseState === 1))) {
          return own.map((item, index) => ({ ...item!, fileName: items[index].name }));
        }
      }
      throw new Error("等待豆包附件上传或解析超时");
    } catch (error) {
      uploadError = error;
      throw error;
    } finally {
      try { await this.evaluate(`(${cleanupUploadScript})(${JSON.stringify(items.map(item => item.uploadName))})`); }
      catch (cleanupError) {
        if (uploadError) throw new AggregateError([uploadError, cleanupError], "豆包附件上传失败，且清理附件草稿失败");
        throw cleanupError;
      }
    }
  }
  private onMessage(raw: string): void { let message: { id?: number }; try { message = JSON.parse(raw); } catch { return; } if (message.id === undefined) return; const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id); pending.resolve(message); }
  private async cdp(method: string, params: Record<string, unknown> = {}, timeoutMs = this.options.timeoutMs): Promise<any> { if (!this.socket) throw new Error("豆包 CDP 尚未连接"); const id = ++this.sequence; const result = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject })); let timer: NodeJS.Timeout; try { this.socket.send(JSON.stringify({ id, method, params })); return await Promise.race([result, new Promise((_, reject) => { timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} 超时`)); }, timeoutMs); })]); } finally { clearTimeout(timer!); } }
  private async evaluate(expression: string): Promise<unknown> { const response = await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: false }); if (response.result?.exceptionDetails) throw new Error(`豆包页面 JS 异常: ${JSON.stringify(response.result.exceptionDetails).slice(0, 300)}`); return response.result?.result?.value; }
}

function buildInjection(body: string): string {
  const url = "https://www.doubao.com/chat/completion?aid=582478&channel=win&chromium_version=147.0.7727.149&client_platform=pc_client&device_id=2750296938275162&device_platform=web&doubao_device_platform=desktop&doubao_pc_version=2.30.4&fp=verify_2750296938275162&language=zh&pc_version=2.30.4&pkg_type=release_version&real_aid=582478&region=CN&runtime=web&runtime_version=3.37.7&samantha_web=1&sys_region=CN&tea_uuid=2750296938275162&tz_name=Asia%2FShanghai&use-olympus-account=1&version_code=20800&web_platform=desktop";
  return String.raw`(() => {
    window.__mab_doubao_result = null;
    window.__mab_doubao_controller?.abort();
    window.__mab_doubao_controller = new AbortController();
    const merge = ${mergeDoubaoReply.toString()};
    (async () => {
      try {
        let webId = '', tabId = '';
        for (const entry of performance.getEntriesByType('resource')) { try { const u = new URL(entry.name); if (u.host === 'www.doubao.com') { webId ||= u.searchParams.get('web_id') || ''; tabId ||= u.searchParams.get('web_tab_id') || ''; } } catch {} if (webId && tabId) break; }
        webId ||= '7689385646880933426'; tabId ||= '98f6fc8e-a1f7-4585-aa08-89b9a10aa451';
        let requestUrl = ${JSON.stringify(url)} + '&web_id=' + encodeURIComponent(webId) + '&web_tab_id=' + encodeURIComponent(tabId);
        for (const entry of performance.getEntriesByType('resource')) if (entry.name.includes('/chat/completion?')) requestUrl = entry.name;
        const response = await fetch(requestUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'include', body: ${JSON.stringify(body)}, signal: window.__mab_doubao_controller.signal });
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
