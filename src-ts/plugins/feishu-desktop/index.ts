import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentRequest, AgentResponse } from "../../agent";
import { abortable } from "../../agent";
import type { PluginContext, PluginHealth } from "../../plugin";
import { createTaskAbility, createTaskAliases } from "../agent-task-ability";
import { FeishuDesktopClient, FeishuDesktopError } from "./client";
import type { DesktopLayoutAdapter } from "../../desktop-layouts/service";

export const feishuDesktopManifest = {
  id: "feishu-desktop", version: "0.1.3", type: "agent" as const, displayName: "飞书桌面豆包工作",
  entry: "dist/src-ts/plugins/feishu-desktop/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

export class FeishuDesktopPlugin {
  readonly manifest = feishuDesktopManifest;
  readonly desktopLayoutAdapter: DesktopLayoutAdapter = {
    operations: ["chat", "new-session"],
    versions: async () => ({}),
    inspect: signal => this.enqueue(async () => {
      signal?.throwIfAborted();
      if (!this.context) return { state: "disconnected" };
      if (this.unresolved) return { state: "busy" };
      return this.client.inspectLayout(signal);
    }),
    probe: (profile, operation, signal) => this.enqueue(async () => {
      signal?.throwIfAborted();
      if (!this.context || this.unresolved) return { ok: false, reason: "飞书未就绪或上次任务未确认", controls: {} };
      return this.client.probeLayout(profile, operation, signal);
    }),
  };
  readonly attachmentInput = false;
  readonly sessionOperations = ["new"] as const;
  readonly abilities = (() => {
    const task = createTaskAbility(request => this.handle(request));
    task.definition.summary = "在飞书桌面已登录的“豆包工作”中新建会话执行文本任务并回传新回复，继承当前登录权限；只支持文本输入，结果未知时不会自动重发。";
    return [task, ...createTaskAliases(task)];
  })();
  private context?: PluginContext;
  private lifetime = new AbortController();
  private queue: Promise<unknown> = Promise.resolve();
  private unresolved = false;
  private timeoutMs = 180_000;
  private dispose?: () => void;
  private blank?: { sessionId: string; key: string };
  constructor(private readonly client = new FeishuDesktopClient()) {}

  async activate(context: PluginContext): Promise<void> {
    this.context = context;
    this.client.setDesktopLayouts(context.desktopLayouts);
    this.lifetime = new AbortController();
    const timeout = context.config.timeoutMs ?? 180_000;
    if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1000 || timeout > 1_200_000) throw new Error("飞书回复等待时间需为 1,000 至 1,200,000 毫秒");
    this.timeoutMs = timeout;
    try {
      const saved = JSON.parse(await readFile(join(context.dataDir, "submission-state.json"), "utf8"));
      if (typeof saved.unresolved !== "boolean") throw new Error("飞书提交状态文件无效");
      this.unresolved = saved.unresolved;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await this.client.connect(context.signal);
    const dispose = context.http.register({ method: "POST", path: "/api/plugins/feishu-desktop/acknowledge", handler: async (request, response) => {
      if (!context.managementActor?.(request)) { response.statusCode = 403; response.end("仅本机或已认证管理调用可确认飞书任务结果"); return; }
      let text = "";
      for await (const chunk of request) { text += chunk; if (text.length > 1024) throw new Error("确认请求过大"); }
      let value;
      try { value = JSON.parse(text); } catch {}
      if (!value || Object.keys(value).length !== 1 || value.acknowledgeUnknown !== true) { response.statusCode = 400; response.end("请先在飞书核对上次任务，再确认执行结果"); return; }
      await this.enqueue(async () => { await this.setUnresolved(false); });
      response.setHeader("content-type", "application/json"); response.end('{"ok":true}');
    } });
    this.dispose = typeof dispose === "function" ? dispose : undefined;
  }
  async deactivate(): Promise<void> { this.lifetime.abort(new Error("飞书桌面插件已停用")); this.client.setDesktopLayouts(undefined); this.dispose?.(); this.blank = undefined; this.context = undefined; }
  async health(): Promise<PluginHealth> {
    if (!this.context) return { status: "failed", message: "飞书桌面插件未启动" };
    if (this.unresolved) return { status: "degraded", message: "上次任务提交结果未确认，请先在飞书核对后确认", details: { transport: "windows-uia", unresolved: true } };
    try {
      const state = await this.client.snapshot(this.lifetime.signal);
      const draftPresent = Boolean(state.editorText);
      const details = { transport: "windows-uia", clientVersion: state.clientVersion, sessionId: state.sessionId, busy: state.busy, draftPresent };
      return state.busy || draftPresent
        ? { status: "degraded", message: "飞书豆包工作有未发送草稿或正在执行任务，暂不可提交", details }
        : { status: "ready", details };
    }
    catch (error) { return { status: "degraded", message: error instanceof Error ? error.message : String(error), details: { transport: "windows-uia" } }; }
  }
  async controlSession(request: import("../../agent").SessionControlRequest): Promise<AgentResponse> {
    if (request.operation !== "new") throw new Error("飞书桌面插件只支持新建会话");
    return this.enqueue(async () => {
      if (!this.context) throw new Error("飞书桌面插件未启动");
      if (this.unresolved) throw new Error("上次飞书任务结果未确认，请先核对后再新建会话");
      const state = await this.client.newSession(request.signal ?? this.lifetime.signal);
      this.blank = state.sessionId ? undefined : { sessionId: `feishu-pending:${randomUUID()}`, key: state.key };
      return { text: "已在飞书豆包工作新建会话", sessionId: state.sessionId || this.blank!.sessionId };
    });
  }
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.catch(() => undefined).then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }
  private async setUnresolved(value: boolean): Promise<void> {
    const context = this.context;
    if (!context) throw new Error("飞书桌面插件已停止");
    await mkdir(context.dataDir, { recursive: true });
    const file = join(context.dataDir, "submission-state.json");
    const staged = file + ".pending";
    await writeFile(staged, JSON.stringify({ unresolved: value }) + "\n", { mode: 0o600 });
    await rename(staged, file);
    this.unresolved = value;
  }
  handle(request: AgentRequest): Promise<AgentResponse> {
    const signal = request.signal ? AbortSignal.any([request.signal, this.lifetime.signal]) : this.lifetime.signal;
    const operation = this.enqueue(async () => {
      signal.throwIfAborted();
      if (!this.context) throw new Error("飞书桌面插件未启动");
      if (this.unresolved) throw new Error("上次飞书任务结果未确认，不会重复提交，请先在飞书核对");
      if (request.attachments?.length) throw new Error("飞书桌面插件当前仅支持文本输入");
      if (!request.task.trim()) throw new Error("飞书任务内容不能为空");
      const sessionId = request.sessionId?.startsWith("feishu-pending:") ? request.sessionId : request.newSession ? undefined : request.sessionId;
      const pending = sessionId?.startsWith("feishu-pending:");
      if (pending && this.blank?.sessionId !== sessionId) throw new Error("飞书空白任务绑定已失效，请重新新建话题");
      if (sessionId && !pending && !/^\d{1,32}$/.test(sessionId)) throw new Error("飞书原生会话 ID 无效，请新建话题");
      const blankKey = pending ? this.blank!.key : undefined;
      if (!pending) this.blank = undefined;
      await this.setUnresolved(true);
      try {
        const result = await this.client.complete(request.task, pending ? undefined : sessionId, request.timeoutMs ?? this.timeoutMs, signal, blankKey, request.onMessage);
        this.blank = undefined;
        await this.setUnresolved(false);
        return result;
      } catch (error) {
        if (error instanceof FeishuDesktopError && !error.submitted) await this.setUnresolved(false);
        else this.blank = undefined;
        throw error;
      }
    });
    return abortable(operation, signal);
  }
}
export default FeishuDesktopPlugin;
