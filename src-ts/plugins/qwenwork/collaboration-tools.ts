import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { abortable } from "../../agent";
import type { DesktopCollaborationPort } from "../../plugin";
import { COLLABORATION_TOOLS, collaborationToolInput } from "../aun/collaboration-mcp";

export type QwenNativeRequest = (path: string, type: "query" | "mutation", input: Record<string, unknown>) => Promise<{ value: unknown; identityScope: unknown }>;
type LiveCall = { nativeSessionId: string; toolCallId: string; turnId: string; assistantMessageId: string };
type Connector = { connectorId?: unknown; configRevision?: unknown; source?: unknown; enabled?: unknown; name: string };
const validId = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 512;

/** HTTP 仅传业务参数，原生会话与工具调用证据必须从运行中的主进程快照核验。 */
export class QwenCollaborationTools {
  private server?: Server;
  private readonly serverName = `agent_bridge_aun_${randomBytes(12).toString("hex")}`;
  private readonly token = randomBytes(32).toString("base64url");
  private url = "";
  private identityScope: unknown;
  private identityKnown = false;
  private owned?: Connector;
  private active = false;
  private readonly controllers = new Set<AbortController>();
  private readonly calls = new Map<string, Promise<unknown>>();
  private readonly claimed = new Set<string>();

  constructor(private readonly native: QwenNativeRequest, private readonly host: DesktopCollaborationPort) {}

  private async request(path: string, type: "query" | "mutation", input: Record<string, unknown> = {}): Promise<any> {
    const result = await this.native(path, type, input);
    if (this.identityKnown && !isDeepStrictEqual(this.identityScope, result.identityScope)) {
      this.disconnected(); throw new Error("千问协作身份已变化，请重载插件后重试");
    }
    this.identityScope = result.identityScope; this.identityKnown = true;
    return result.value;
  }

  async start(): Promise<void> {
    if (this.active) return;
    this.server = createServer((req, res) => { void this.http(req, res); });
    await new Promise<void>((resolve, reject) => { this.server!.once("error", reject); this.server!.listen(0, "127.0.0.1", resolve); });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("千问协作本地端口分配失败");
    this.url = `http://127.0.0.1:${address.port}/mcp`;
    try {
      await this.request("mcp.createCustomMcpServer", "mutation", { name: this.serverName, config: {
        type: "http", url: this.url, headers: { Authorization: `Bearer ${this.token}` }, authType: "none", enabled: true, lazyLoadable: false,
      } });
      const connector = await this.connector();
      this.owned = connector;
      const edit = await this.request("mcp.getCustomMcpEditConfig", "query", { serverName: this.serverName });
      if (!connector || connector.enabled !== true || edit?.type !== "http" || edit.url !== this.url) throw new Error("千问协作原生 MCP 配置读回校验失败");
      let ready = false;
      for (let attempt = 0; attempt < 12; attempt++) {
        const snapshot = await this.request("mcp.getMcpStatusSnapshot", "query");
        const status = snapshot?.servers?.filter((item: any) => item?.name === this.serverName) ?? [];
        if (status.length === 1 && status[0].status === "connected" && COLLABORATION_TOOLS.every(tool => status[0].tools?.includes(tool.name))) { ready = true; break; }
        await delay(500);
      }
      if (!ready) throw new Error("千问协作 MCP 未连接或工具清单不完整");
      this.active = true;
    } catch {
      await this.stop().catch(() => undefined);
      // 原生配置接口的错误可能包含请求配置，不能把本地授权凭据写进日志或模型正文。
      throw new Error("千问原生协作 MCP 未就绪，请在桌面确认连接器授权后重载插件");
    }
  }

  private async connector(): Promise<Connector | undefined> {
    const all = await this.request("mcp.getAllMcpConfig", "query");
    const matches = (Array.isArray(all?.groups) ? all.groups : []).flatMap((group: any) => Array.isArray(group.mcpServers) ? group.mcpServers : [])
      .filter((item: any) => item?.name === this.serverName);
    if (matches.length !== 1) return undefined;
    const { name, connectorId, configRevision, source, enabled } = matches[0];
    return { name, connectorId, configRevision, source, enabled };
  }

  disconnected(): void {
    this.active = false;
    for (const controller of this.controllers) controller.abort(new Error("千问原生协作连接已撤销，请查询原请求"));
    this.host.invalidate();
    this.server?.close();
  }

  async stop(): Promise<void> {
    this.disconnected();
    try {
      const current = await this.connector();
      if (current?.source === "custom" && (!this.owned || isDeepStrictEqual(current, this.owned))) {
        const edit = await this.request("mcp.getCustomMcpEditConfig", "query", { serverName: this.serverName });
        if (edit?.type === "http" && edit.url === this.url) await this.request("mcp.removeServer", "mutation", { serverName: this.serverName });
      }
    } finally { this.server = undefined; this.owned = undefined; }
  }

  private matching(states: unknown, name: string, args: unknown): LiveCall[] {
    const matches: LiveCall[] = [], fullName = `mcp__${this.serverName}__${name}`;
    for (const state of Array.isArray(states) ? states : []) {
      if (!state || state.status !== "streaming" || !isDeepStrictEqual(state.identityScope, this.identityScope)
        || ![state.chatId, state.subChatId, state.turnId, state.assistantMessageId].every(validId) || !Array.isArray(state.parts)) continue;
      for (const part of state.parts) {
        if (!part || !validId(part.toolCallId) || part.type !== `tool-${part.toolName}`) continue;
        const direct = part.state === "call" && part.toolName === fullName && isDeepStrictEqual(part.input, args);
        // 千问 2.4.3 真机在 HTTP 到达时保留此精确 lazy 包装为 input-streaming；累积 JSON 还须现场证明确实完整且与 part.input 一致。
        let accumulated: unknown;
        if (typeof part._accumulatedInputJson === "string" && part._accumulatedInputJson.length <= 1024 * 1024) {
          try { accumulated = JSON.parse(part._accumulatedInputJson); } catch { accumulated = undefined; }
        }
        const lazy = part.state === "input-streaming" && part.toolName === "mcp__qw-builtin__qwenwork_mcp_tool_call"
          && part.input?.toolName === fullName && isDeepStrictEqual(part.input.arguments, args) && isDeepStrictEqual(accumulated, part.input);
        if (direct || lazy) matches.push({ nativeSessionId: state.subChatId, toolCallId: part.toolCallId, turnId: state.turnId, assistantMessageId: state.assistantMessageId });
      }
    }
    return matches;
  }

  private async call(name: string, args: unknown): Promise<unknown> {
    const input = collaborationToolInput(name, args);
    if (!this.active) throw new Error("千问协作原生连接未就绪");
    const candidates = this.matching(await this.request("agent.getAllStreamingStates", "query"), name, args);
    if (candidates.length !== 1) throw new Error("千问无法唯一核验正在运行的原生工具调用，未发送协作请求");
    const evidence = candidates[0];
    const key = JSON.stringify([this.serverName, this.identityScope, evidence.nativeSessionId, evidence.turnId, evidence.toolCallId]);
    const previous = this.calls.get(key);
    if (previous) return previous;
    if (this.claimed.has(key)) throw new Error("千问原生工具调用已处理，请查询原请求，不要重复提交");
    if (this.claimed.size >= 4096) throw new Error("千问协作调用保护额度已满，请重载插件后继续");
    this.claimed.add(key);
    const work = this.execute(evidence, name, args, input);
    this.calls.set(key, work);
    try { return await work; } finally { if (this.calls.get(key) === work) this.calls.delete(key); }
  }

  private async execute(evidence: LiveCall, name: string, args: unknown, input: unknown): Promise<unknown> {
    const controller = new AbortController(); this.controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(new Error("千问协作工具已超时，请查询原请求")), 600_000); timeout.unref();
    try {
      const meta = await this.request("mcp.getToolMeta", "query", { adaptorToolName: `mcp__${this.serverName}__${name}`, subChatId: evidence.nativeSessionId });
      if (meta?.upstreamName !== this.serverName || meta?.toolName !== name) throw new Error("千问原生工具目录与协作服务不一致，未发送协作请求");
      const state = await this.request("agent.getStreamingState", "query", { subChatId: evidence.nativeSessionId });
      const checked = this.matching([state], name, args);
      if (checked.length !== 1 || !isDeepStrictEqual(checked[0], evidence)) throw new Error("千问原生工具调用已变化，未发送协作请求");
      controller.signal.throwIfAborted();
      await abortable(this.host.bind(evidence.nativeSessionId), controller.signal);
      const latest = this.matching([await this.request("agent.getStreamingState", "query", { subChatId: evidence.nativeSessionId })], name, args);
      if (latest.length !== 1 || !isDeepStrictEqual(latest[0], evidence)) throw new Error("千问绑定协作身份时原生工具调用已变化，未发送协作请求");
      const output: any = await abortable(this.host.execute({ nativeSessionId: evidence.nativeSessionId, toolCallId: evidence.toolCallId }, input, controller.signal), controller.signal);
      controller.signal.throwIfAborted();
      if (!output || typeof output !== "object" || typeof output.ok !== "boolean" || typeof output.message !== "string" || !output.data || typeof output.data !== "object") throw new Error("千问协作宿主返回格式无效");
      const attachments = Array.isArray(output.attachments) && output.attachments.length > 0;
      return { ok: output.ok, message: `${output.message}${attachments ? "；千问原生工具暂不支持附件交付，请保留原请求查询。" : ""}`,
        data: { ...output.data, ...(attachments ? { attachment_delivery: "unsupported" } : {}) } };
    } finally { clearTimeout(timeout); this.controllers.delete(controller); }
  }

  private async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, value?: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(value === undefined ? undefined : JSON.stringify(value)); };
    if (req.url !== "/mcp") { send(404, { error: "协作入口不存在" }); return; }
    if (req.headers.authorization !== `Bearer ${this.token}`) { send(401, { error: "协作授权无效" }); return; }
    if (req.method !== "POST") { send(405, { error: "协作入口只接受 POST" }); return; }
    let id: unknown = null;
    try {
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) { send(413, { error: "协作参数过大" }); return; }
        chunks.push(Buffer.from(chunk));
      }
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string" || Array.isArray(message)) throw new Error("协作 MCP 请求格式无效");
      id = message.id ?? null;
      let result: unknown;
      if (message.method === "initialize") result = { protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18"].includes(message.params?.protocolVersion) ? message.params.protocolVersion : "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "agent-bridge-aun", version: "1" } };
      else if (message.method === "notifications/initialized") { send(202); return; }
      else if (message.method === "tools/list") result = { tools: COLLABORATION_TOOLS };
      else if (message.method === "tools/call") {
        try { result = { content: [{ type: "text", text: JSON.stringify(await this.call(message.params?.name, message.params?.arguments ?? {})) }], isError: false }; }
        catch (error) {
          const reason = error instanceof Error ? error.message : "千问协作工具调用失败";
          result = { content: [{ type: "text", text: JSON.stringify({ ok: false, message: reason.replaceAll(this.token, "[已隐藏]"), data: {} }) }], isError: true };
        }
      } else { send(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "未知协作 MCP 方法" } }); return; }
      send(200, { jsonrpc: "2.0", id, result });
    } catch { send(400, { jsonrpc: "2.0", id, error: { code: -32600, message: "协作 MCP 请求无效" } }); }
  }
}
