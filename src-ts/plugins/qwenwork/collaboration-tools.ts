import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { abortable } from "../../agent";
import type { AgentAttachment } from "../../agent";
import { attachmentFilename, validateAttachments } from "../../attachments";
import type { DesktopCollaborationPort } from "../../plugin";
import { COLLABORATION_TOOLS, collaborationToolInput, maskInvalidatedCollaborationResponse } from "../aun/collaboration-mcp";

export type QwenNativeRequest = (path: string, type: "query" | "mutation", input: Record<string, unknown>) => Promise<{ value: unknown; identityScope: unknown }>;
type LiveCall = { chatId: string; nativeSessionId: string; toolCallId: string; turnId: string; assistantMessageId: string };
type PublishedFile = { uri: string; mediaType: "file" | "image"; mimeType: string; fileName: string; metadata: { request_id: string; provider_aid: string; native_session_id: string; tool_call_id: string; assistant_message_id: string; sizeBytes: number; sha256: string } };
type Publication = { evidence: LiveCall; directory: string; artifacts: PublishedFile[]; status: "publication_pending" | "delivered"; announced?: boolean };
type ToolResponse = { output: { ok: boolean; message: string; data: Record<string, unknown> }; publication?: Publication };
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
  private readonly publications = new Map<string, Publication>();
  private readonly preparingPublications = new Map<string, Promise<Publication>>();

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
  }

  async reconnect(): Promise<void> {
    if (this.active) return;
    if (!this.server?.listening || !this.owned || !isDeepStrictEqual(await this.connector(), this.owned)) throw new Error("千问原协作连接器已变化，未重新注册或重发工具");
    const edit = await this.request("mcp.getCustomMcpEditConfig", "query", { serverName: this.serverName });
    if (edit?.type !== "http" || edit.url !== this.url) throw new Error("千问原协作地址已变化，未重新注册或重发工具");
    this.active = true;
  }

  async stop(): Promise<void> {
    this.disconnected();
    this.server?.close();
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
        if (direct || lazy) matches.push({ chatId: state.chatId, nativeSessionId: state.subChatId, toolCallId: part.toolCallId, turnId: state.turnId, assistantMessageId: state.assistantMessageId });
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

  private async preparePublication(items: AgentAttachment[], evidence: LiveCall, name: string, args: unknown, data: Record<string, unknown>, signal: AbortSignal): Promise<Publication> {
    validateAttachments(items);
    if (!validId(data.request_id) || !validId(data.provider_aid)) throw new Error("千问附件缺少原请求或来源标识");
    signal.throwIfAborted();
    const context = await this.request("files.taskBrowserContext", "query", { chatId: evidence.chatId, subChatId: evidence.nativeSessionId });
    if (!validId(context?.scopeId) || context.backend !== "host" || !["local", "qxc"].includes(context.executionEnv) || !Array.isArray(context.roots)) throw new Error("千问附件任务不是已核验的本机会话");
    const root = context.roots.find((item: any) => item?.type === "output" && isAbsolute(item.path ?? ""))
      ?? context.roots.find((item: any) => item?.type === "project" && isAbsolute(item.path ?? ""));
    if (!root || await realpath(root.path) !== root.path) throw new Error("千问附件任务目录无法核验");
    const directory = await mkdtemp(join(root.path, "agent-bridge-aun-")), artifacts: PublishedFile[] = [];
    try {
      for (const item of items) {
        signal.throwIfAborted();
        const fileName = attachmentFilename(item.filename);
        if (fileName.length > 180 || /[<>:"|?*]/.test(fileName) || /[. ]$/.test(fileName) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(fileName)) throw new Error("千问附件文件名无法安全落盘");
        const filePath = join(directory, `${artifacts.length + 1}-${fileName}`);
        const file = await open(filePath, "wx", 0o600);
        try { await file.writeFile(item.data); } finally { await file.close(); }
        const sha256 = createHash("sha256").update(item.data).digest("hex");
        const resolved = await this.request("files.taskBrowserResolve", "query", { chatId: evidence.chatId, subChatId: evidence.nativeSessionId, scopeId: context.scopeId, target: { type: "artifact", filePath } });
        if (resolved?.scopeId !== context.scopeId || resolved.backend !== "host" || resolved.executionEnv !== context.executionEnv || resolved.filePath !== filePath || resolved.rootId !== root.id) throw new Error("千问附件路径不属于原任务目录");
        const facts = await this.request("files.inspectFile", "query", { subChatId: evidence.nativeSessionId, filePath });
        if (facts?.state !== "ready" || facts.isFile !== true || facts.sizeBytes !== item.data.byteLength) throw new Error("千问附件原生长度校验失败");
        if (context.executionEnv === "qxc") {
          // qxc 是受管本机环境；原生本地打开解析仅支持 local，导航接口另行校验 qxc 读取授权。
          const navigation = await this.request("files.getArtifactNavigation", "query", { subChatId: evidence.nativeSessionId, filePath });
          if (navigation?.success !== true || navigation.filePath !== filePath || navigation.canonicalFilePath !== filePath || navigation.rootPath !== root.path) throw new Error("千问附件未通过原生任务导航校验");
        } else {
          const opened = await this.request("files.resolveLocalArtifactOpen", "query", { subChatId: evidence.nativeSessionId, filePath });
          if (opened?.success !== true || opened.outsideAllowedRoots !== false || opened.filePath !== filePath) throw new Error("千问附件未通过原生打开路径校验");
        }
        const written = await readFile(filePath);
        if (written.byteLength !== item.data.byteLength || createHash("sha256").update(written).digest("hex") !== sha256) throw new Error("千问附件完整性校验失败");
        artifacts.push({ uri: filePath, mediaType: item.kind === "image" ? "image" : "file", mimeType: item.contentType, fileName,
          metadata: { request_id: data.request_id, provider_aid: data.provider_aid, native_session_id: evidence.nativeSessionId, tool_call_id: evidence.toolCallId, assistant_message_id: evidence.assistantMessageId, sizeBytes: written.byteLength, sha256 } });
      }
      const current = await this.request("files.taskBrowserContext", "query", { chatId: evidence.chatId, subChatId: evidence.nativeSessionId });
      if (!isDeepStrictEqual(current, context)) throw new Error("千问附件发布前原任务目录已变化");
      const latest = this.matching([await this.request("agent.getStreamingState", "query", { subChatId: evidence.nativeSessionId })], name, args);
      if (latest.length !== 1 || !isDeepStrictEqual(latest[0], evidence)) throw new Error("千问附件发布前原生工具调用已变化");
      signal.throwIfAborted();
      return { evidence, directory, artifacts, status: "publication_pending" };
    } catch (error) { await rm(directory, { recursive: true, force: true }).catch(() => undefined); throw error; }
  }

  private publicationKey(sessionId: string, providerAid: unknown, requestId: unknown): string { return JSON.stringify([sessionId, providerAid, requestId]); }

  private async verifyPublication(publication: Publication): Promise<boolean> {
    if (publication.status === "delivered") return true;
    const { evidence, artifacts } = publication;
    const history = await this.request("chats.listBySubChat", "query", { subChatId: evidence.nativeSessionId, limit: 200 });
    const messages = Array.isArray(history?.messages) ? history.messages.filter((item: any) => item?.id === evidence.assistantMessageId && item.role === "assistant") : [];
    if (messages.length !== 1 || !Array.isArray(messages[0].parts)) return false;
    const parts = messages[0].parts;
    if (!parts.some((part: any) => part?.type?.startsWith("tool-") && part.toolCallId === evidence.toolCallId)) return false;
    for (const artifact of artifacts) {
      const matches = parts.filter((part: any) => part?.type === "artifact" && part.state === "output-available" && part.disposition === "published"
        && part.sourceToolCallId === evidence.toolCallId && part.path === artifact.uri && validId(part.artifactId) && part.mediaType === artifact.mediaType);
      if (matches.length !== 1) return false;
      const bytes = await readFile(artifact.uri);
      if (bytes.byteLength !== artifact.metadata.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== artifact.metadata.sha256) throw new Error("千问原消息附件完整性发生变化，请查询原请求");
    }
    publication.status = "delivered";
    return true;
  }

  private async observePublication(publication: Publication): Promise<void> {
    for (let attempt = 0; attempt < 20 && this.active && publication.status !== "delivered"; attempt++) {
      try { if (await this.verifyPublication(publication)) return; } catch { return; }
      await delay(500);
    }
  }

  private async finish(response: ToolResponse, evidence: LiveCall, name: string, args: unknown, signal: AbortSignal): Promise<ToolResponse> {
    try {
      signal.throwIfAborted();
      if (!this.active) throw new Error("千问协作连接已失效");
      const candidates = this.matching(await this.request("agent.getAllStreamingStates", "query"), name, args);
      if (candidates.length !== 1 || !isDeepStrictEqual(candidates[0], evidence)) throw new Error("千问原生工具唯一调用已变化");
      const latest = this.matching([await this.request("agent.getStreamingState", "query", { subChatId: evidence.nativeSessionId })], name, args);
      if (latest.length !== 1 || !isDeepStrictEqual(latest[0], evidence)) throw new Error("千问原生工具会话已变化");
      signal.throwIfAborted();
      if (!this.active) throw new Error("千问协作连接已失效");
      return response;
    } catch {
      this.host.invalidate(evidence.nativeSessionId);
      if (response.publication && !response.publication.announced) {
        this.publications.delete(this.publicationKey(evidence.nativeSessionId, response.output.data.provider_aid, response.output.data.request_id));
        await rm(response.publication.directory, { recursive: true, force: true }).catch(() => undefined);
      }
      const queryRequestId = name === "aun_result" ? (args as Record<string, unknown>).requestId : undefined;
      const output = maskInvalidatedCollaborationResponse({ ...response.output, data: { ...response.output.data, ...(queryRequestId ? { request_id: queryRequestId } : {}) } });
      if (!output.data.request_id) {
        output.data.sent = response.output.data.sent === false ? false : null;
        output.data.may_have_executed = output.data.sent !== false;
        output.data.next_action = { action: "stop", resend_allowed: false };
      }
      return { output };
    }
  }

  private async execute(evidence: LiveCall, name: string, args: unknown, input: unknown): Promise<ToolResponse> {
    const controller = new AbortController(); this.controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(new Error("千问协作工具已超时，请查询原请求")), 600_000); timeout.unref();
    let businessStarted = false;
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
      // 宿主负责在取消后保留已创建的 AUN 原号，不能在外层抢先丢弃此结果。
      businessStarted = true;
      const output: any = await this.host.execute({ nativeSessionId: evidence.nativeSessionId, toolCallId: evidence.toolCallId }, input, controller.signal);
      if (!output || typeof output !== "object" || typeof output.ok !== "boolean" || typeof output.message !== "string" || !output.data || typeof output.data !== "object") throw new Error("千问协作宿主返回格式无效");
      const clean = { ok: output.ok, message: output.message, data: { ...output.data } };
      const key = this.publicationKey(evidence.nativeSessionId, output.data.provider_aid, output.data.request_id), previous = this.publications.get(key);
      if (previous) {
        try { await this.verifyPublication(previous); } catch { /* 保留原产物与原号，不重复落盘或发布卡片。 */ }
        return await this.finish({ output: { ...clean, data: { ...clean.data, attachment_delivery: previous.status, delivered_attachments: previous.artifacts } } }, evidence, name, args, controller.signal);
      }
      if (!Array.isArray(output.attachments) || !output.attachments.length) return await this.finish({ output: clean }, evidence, name, args, controller.signal);
      try {
        let preparing = this.preparingPublications.get(key);
        if (!preparing) {
          preparing = this.preparePublication(output.attachments, evidence, name, args, clean.data, controller.signal);
          this.preparingPublications.set(key, preparing);
        }
        let publication: Publication;
        try { publication = await preparing; }
        finally { if (this.preparingPublications.get(key) === preparing) this.preparingPublications.delete(key); }
        this.publications.set(key, publication);
        return await this.finish({ output: { ...clean, message: `${clean.message}；附件已准备，等待原消息确认发布。`, data: { ...clean.data, attachment_delivery: publication.status, delivered_attachments: publication.artifacts } }, ...(isDeepStrictEqual(publication.evidence, evidence) ? { publication } : {}) }, evidence, name, args, controller.signal);
      } catch {
        return await this.finish({ output: { ...clean, ok: false, message: `${clean.message}；附件交付未确认，请查询同一原请求，不要重新派发业务。`, data: { ...clean.data, business_ok: clean.ok, code: "QWEN_ATTACHMENT_DELIVERY_FAILED", attachment_delivery: "failed", next_action: { action: "result", requestId: clean.data.request_id, resend_allowed: false } } } }, evidence, name, args, controller.signal);
      }
    } catch (error) {
      if (!businessStarted) throw error;
      const requestId = name === "aun_result" ? (args as Record<string, unknown>).requestId : undefined;
      const output = maskInvalidatedCollaborationResponse({ ok: false, message: "", data: { ...(requestId ? { request_id: requestId } : {}) } }, "QWEN_COLLABORATION_FAILED");
      if (!output.data.request_id) Object.assign(output.data, { sent: null, may_have_executed: true, next_action: { action: "stop", resend_allowed: false } });
      return await this.finish({ output }, evidence, name, args, controller.signal);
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
        try {
          const response = await this.call(message.params?.name, message.params?.arguments ?? {}) as ToolResponse;
          result = { content: [{ type: "text", text: JSON.stringify(response.output) }], ...(response.publication && !response.publication.announced ? { structuredContent: { artifactPublication: { version: 1, artifacts: response.publication.artifacts } } } : {}), isError: false };
          if (response.publication && !response.publication.announced) {
            response.publication.announced = true;
            res.once("finish", () => { void this.observePublication(response.publication!); });
          }
        }
        catch (error) {
          const reason = error instanceof Error ? error.message : "千问协作工具调用失败";
          result = { content: [{ type: "text", text: JSON.stringify({ ok: false, message: reason.replaceAll(this.token, "[已隐藏]"), data: {} }) }], isError: true };
        }
      } else { send(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "未知协作 MCP 方法" } }); return; }
      send(200, { jsonrpc: "2.0", id, result });
    } catch { send(400, { jsonrpc: "2.0", id, error: { code: -32600, message: "协作 MCP 请求无效" } }); }
  }
}
