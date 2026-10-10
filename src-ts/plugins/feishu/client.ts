import type { ChannelMessage } from "../../channel";

export interface FeishuConfig { app_id: string; app_secret: string; ws_url?: string; api_base?: string; }
export interface FeishuTransport { fetch(input: string, init?: RequestInit): Promise<Response>; WebSocket: new (url: string) => WebSocket; }
export interface FeishuEvent { messageId: string; peerId: string; chatId?: string; threadId?: string; text: string; }

const defaultTransport: FeishuTransport = { fetch, WebSocket };

export function parseFeishuEvent(input: unknown): FeishuEvent | undefined {
  if (!input || typeof input !== "object") return undefined;
  const root = input as Record<string, any>;
  if (root.type === "ping" || root.type === "challenge") return undefined;
  const event = root.event ?? root.data?.event ?? root;
  const message = event?.message;
  const messageId = typeof message?.message_id === "string" ? message.message_id : typeof event?.message_id === "string" ? event.message_id : "";
  const peerId = typeof event?.sender?.sender_id?.open_id === "string" ? event.sender.sender_id.open_id : typeof event?.sender?.sender_id?.user_id === "string" ? event.sender.sender_id.user_id : "";
  const chatId = typeof message?.chat_id === "string" ? message.chat_id : undefined;
  const threadId = typeof message?.thread_id === "string" ? message.thread_id : undefined;
  if (!messageId || !peerId || typeof message?.message_type !== "undefined" && message.message_type !== "text") return undefined;
  let text = "";
  try { const content = typeof message.content === "string" ? JSON.parse(message.content) : message.content; text = typeof content?.text === "string" ? content.text : ""; } catch { return undefined; }
  if (!text.trim()) return undefined;
  return { messageId, peerId, ...(chatId ? { chatId } : {}), ...(threadId ? { threadId } : {}), text: text.trim() };
}

export class FeishuClient {
  private socket?: WebSocket;
  private token = "";
  private tokenExpires = 0;
  constructor(private readonly config: FeishuConfig, private readonly transport: FeishuTransport = defaultTransport) {}

  async start(onMessage: (event: FeishuEvent) => Promise<void>, signal?: AbortSignal): Promise<void> {
    const url = this.config.ws_url ?? await this.endpoint();
    const socket = new this.transport.WebSocket(url);
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("飞书长连接失败"));
    });
    socket.onmessage = (event) => { void this.receive(String(event.data), onMessage); };
    signal?.addEventListener("abort", () => this.close(), { once: true });
  }

  close(): void { this.socket?.close(); this.socket = undefined; }

  async send(peerId: string, text: string, threadId?: string): Promise<void> {
    const token = await this.accessToken();
    const body: Record<string, unknown> = { receive_id: peerId, msg_type: "text", content: JSON.stringify({ text }) };
    if (threadId) body.reply_in_thread = true;
    const response = await this.transport.fetch(`${this.apiBase()}/open-apis/im/v1/messages?receive_id_type=open_id`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`飞书发送消息失败：HTTP ${response.status}`);
    const result = await response.json() as { code?: number; msg?: string };
    if (result.code && result.code !== 0) throw new Error(`飞书发送消息失败：${result.msg ?? result.code}`);
  }

  private async receive(raw: string, onMessage: (event: FeishuEvent) => Promise<void>): Promise<void> {
    let payload: any; try { payload = JSON.parse(raw); } catch { return; }
    if (payload.type === "ping") { this.socket?.send(JSON.stringify({ type: "pong" })); return; }
    if (payload.type === "url_verification" && payload.challenge) { this.socket?.send(JSON.stringify({ challenge: payload.challenge })); return; }
    const event = parseFeishuEvent(payload); if (event) await onMessage(event);
  }

  private async endpoint(): Promise<string> {
    const response = await this.transport.fetch(`${this.apiBase()}/open-apis/callback/ws/endpoint?app_id=${encodeURIComponent(this.config.app_id)}&app_secret=${encodeURIComponent(this.config.app_secret)}`);
    if (!response.ok) throw new Error(`获取飞书长连接地址失败：HTTP ${response.status}`);
    const result = await response.json() as { code?: number; msg?: string; data?: { URL?: string; url?: string } };
    const url = result.data?.URL ?? result.data?.url;
    if (result.code && result.code !== 0 || !url) throw new Error(`获取飞书长连接地址失败：${result.msg ?? "响应无 URL"}`);
    return url;
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpires) return this.token;
    const response = await this.transport.fetch(`${this.apiBase()}/open-apis/auth/v3/tenant_access_token/internal`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: this.config.app_id, app_secret: this.config.app_secret }) });
    if (!response.ok) throw new Error(`获取飞书令牌失败：HTTP ${response.status}`);
    const result = await response.json() as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (result.code && result.code !== 0 || !result.tenant_access_token) throw new Error(`获取飞书令牌失败：${result.msg ?? "响应无令牌"}`);
    this.token = result.tenant_access_token; this.tokenExpires = Date.now() + Math.max(60, (result.expire ?? 7200) - 60) * 1000; return this.token;
  }

  private apiBase(): string { return (this.config.api_base || "https://open.feishu.cn").replace(/\/$/, ""); }
}
