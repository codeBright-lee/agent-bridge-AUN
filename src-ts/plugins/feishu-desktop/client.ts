import { spawn } from "node:child_process";
import { join } from "node:path";
import type { DesktopLayoutsContext, DesktopLayoutInspection } from "../../desktop-layouts/service";
import type { LayoutProfile, LayoutProbe, LayoutOperation } from "../../desktop-layouts/profile";

export interface FeishuNode { key: string; kind: "text" | "button"; text: string; }
export interface FeishuSnapshot {
  key: string;
  sessionId: string;
  editorText: string;
  busy: boolean;
  nodes: FeishuNode[];
  clientVersion?: string;
}
export interface FeishuDriverResult extends FeishuSnapshot { ok?: boolean; error?: string; submitted?: boolean; layoutControls?: LayoutProfile["controls"]; layoutProbe?: LayoutProbe; }
export type FeishuTransport = (operation: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<FeishuDriverResult>;
export type FeishuProgressHandler = (text: string, options?: { delta?: boolean }) => Promise<void>;
export class FeishuDesktopError extends Error {
  constructor(message: string, readonly submitted = false) { super(message); }
}

const nativeId = /^\d{1,32}$/;
export function validateFeishuSnapshot(value: FeishuDriverResult): FeishuSnapshot {
  if (!value || typeof value.key !== "string" || !value.key || typeof value.sessionId !== "string"
    || value.sessionId !== "" && !nativeId.test(value.sessionId) || typeof value.editorText !== "string"
    || typeof value.busy !== "boolean" || !Array.isArray(value.nodes) || value.nodes.length > 5000
    || value.nodes.some(node => !node || typeof node.key !== "string" || !["text", "button"].includes(node.kind) || typeof node.text !== "string")) {
    throw new FeishuDesktopError("飞书辅助功能快照无效");
  }
  return value;
}

/** 只从本次用户消息之后的新消息段提取正文，旧回复和侧栏不参与匹配。 */
export function freshFeishuReply(before: FeishuSnapshot, after: FeishuSnapshot, task: string): string | undefined {
  return freshFeishuReplyText(before, after, task, false);
}

/** 从本轮新消息提取当前正文；生成中允许没有“朗读”完成控件。 */
export function freshFeishuProgress(before: FeishuSnapshot, after: FeishuSnapshot, task: string): string | undefined {
  return freshFeishuReplyText(before, after, task, true);
}

function freshFeishuReplyText(before: FeishuSnapshot, after: FeishuSnapshot, task: string, allowBusy: boolean): string | undefined {
  if (!allowBusy && after.busy) return undefined;
  const known = new Set(before.nodes.map(node => node.key));
  const prompts = after.nodes.flatMap((node, index) => node.kind === "text" && node.text.trim() === task.trim() && !known.has(node.key) ? [index] : []);
  if (prompts.length !== 1) return undefined;
  const markers = after.nodes.flatMap((node, index) => index > prompts[0] && node.kind === "button" && node.text === "朗读" && !known.has(node.key) ? [index] : []);
  if (markers.length > 1 || !allowBusy && markers.length !== 1) return undefined;
  // 思考或生成可能短暂停顿，只有本轮完成控件才能确认最终回复。
  const end = markers.length === 1 ? markers[0] : after.nodes.length;
  const text: string[] = [];
  for (let index = prompts[0] + 1; index < end; index++) {
    const node = after.nodes[index];
    if (node.kind === "button") continue;
    const value = node.text.trim();
    if (!value) continue;
    if (!markers.length && value === "正在思考") continue;
    if (/^(?:今天|昨天|\d{4}年|\d{4}-\d{2}-\d{2})\s*\d.*\d:\d{2}$/.test(value)) {
      // 消息尾部的时间戳不是回复正文；正文已经出现时它同时标记了本轮消息段结束。
      if (text.length) break;
      continue;
    }
    text.push(node.text);
  }
  return text.join("\n").trim() || undefined;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export class FeishuDesktopClient {
  private layouts?: DesktopLayoutsContext;
  private layoutControls?: LayoutProfile["controls"];
  constructor(private readonly transport: FeishuTransport = windowsTransport) {}
  setDesktopLayouts(layouts?: DesktopLayoutsContext): void { this.layouts = layouts; this.layoutControls = undefined; }
  async inspectLayout(signal?: AbortSignal): Promise<DesktopLayoutInspection> {
    const result = await this.transport("inspect-layout", {}, signal);
    signal?.throwIfAborted();
    if (result.ok === false) throw new FeishuDesktopError(result.error || "飞书布局采集失败");
    const snapshot = validateFeishuSnapshot(result);
    if (snapshot.busy || snapshot.editorText) return { state: "busy" };
    if (!snapshot.clientVersion || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(snapshot.clientVersion) || !result.layoutControls) return { state: "disconnected" };
    return { state: "idle", identity: { pluginId: "feishu-desktop", desktopVersion: snapshot.clientVersion, platform: "win32", channel: "stable", language: "zh-CN" }, controls: result.layoutControls };
  }
  async probeLayout(profile: LayoutProfile, operation: LayoutOperation, signal?: AbortSignal): Promise<LayoutProbe> {
    if (profile.identity.pluginId !== "feishu-desktop" || !["chat", "new-session"].includes(operation)) return { ok: false, reason: "飞书布局身份或操作无效", controls: {} };
    const result = await this.transport("probe-layout", { layoutControls: profile.controls }, signal);
    signal?.throwIfAborted();
    if (result.ok === false) return { ok: false, reason: result.error || "飞书只读探测失败", controls: {} };
    const state = validateFeishuSnapshot(result), probe = result.layoutProbe;
    return probe?.ok && state.clientVersion === profile.identity.desktopVersion && !state.busy && !state.editorText
      ? probe : { ok: false, reason: "飞书版本、控件或空闲状态未通过验证", controls: probe?.controls ?? {} };
  }
  private async prepareLayout(operation: LayoutOperation, signal?: AbortSignal): Promise<void> {
    this.layoutControls = undefined;
    if (!this.layouts || await this.layouts.enabled?.() === false) return;
    const inspected = await this.inspectLayout(signal);
    if (inspected.state !== "idle") throw new FeishuDesktopError("飞书桌面不空闲或无法确认布局身份");
    const result = await this.layouts.resolve(inspected.identity, signal);
    if (result.status === "disabled") return;
    for (const candidate of result.candidates) {
      if ((await this.probeLayout(candidate.profile, operation, signal)).ok) {
        this.layoutControls = structuredClone(candidate.profile.controls);
        return;
      }
    }
    throw new FeishuDesktopError("飞书桌面布局未通过只读验证，未提交任务");
  }
  private async command(operation: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<FeishuSnapshot> {
    signal?.throwIfAborted();
    const result = await this.transport(operation, { ...params, ...(this.layoutControls ? { layoutControls: this.layoutControls } : {}) }, signal);
    if (result.ok === false) throw new FeishuDesktopError(result.error || "飞书桌面操作失败", result.submitted === true);
    try { return validateFeishuSnapshot(result); }
    catch (error) { throw new FeishuDesktopError(error instanceof Error ? error.message : String(error), operation === "submit"); }
  }
  async connect(signal?: AbortSignal): Promise<FeishuSnapshot> { return this.command("open", {}, signal); }
  async snapshot(signal?: AbortSignal): Promise<FeishuSnapshot> { return this.command("snapshot", {}, signal); }
  async newSession(signal?: AbortSignal): Promise<FeishuSnapshot> { await this.prepareLayout("new-session", signal); return this.command("new", {}, signal); }
  async complete(task: string, sessionId: string | undefined, timeoutMs: number, signal?: AbortSignal, blankKey?: string, onMessage?: FeishuProgressHandler): Promise<{ text: string; sessionId: string }> {
    if (!task.trim() || task.length > 20_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(task)) throw new FeishuDesktopError("飞书任务需为 1 至 20,000 字符的文本");
    if (sessionId !== undefined && !nativeId.test(sessionId)) throw new FeishuDesktopError("飞书原生会话 ID 无效");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1_200_000) throw new FeishuDesktopError("飞书回复等待时间需为 1,000 至 1,200,000 毫秒");
    task = task.replace(/\r\n?/g, "\n").trim();
    await this.prepareLayout("chat", signal);
    const before = blankKey ? await this.snapshot(signal) : sessionId ? await this.command("switch", { sessionId }, signal) : await this.newSession(signal);
    if (blankKey && (before.key !== blankKey || before.sessionId || before.nodes.length)) throw new FeishuDesktopError("飞书空白任务已变化，请重新新建话题，未提交任务");
    if (sessionId && before.sessionId !== sessionId) throw new FeishuDesktopError("飞书当前会话与请求不一致，未提交任务");
    if (before.editorText || before.busy) throw new FeishuDesktopError("豆包工作有未发送草稿或正在执行任务");
    let submitted = false;
    let waiting = false;
    try {
      // 从调用提交开始保守按已提交处理；网络或进程中断不触发自动重发。
      submitted = true;
      await this.command("submit", { task, expectedKey: before.key, sessionId: before.sessionId }, signal);
      waiting = true;
      const deadline = Date.now() + timeoutMs;
      let previous = "";
      let streamedText = "";
      let confirmedId: string | undefined = sessionId ?? (before.sessionId || undefined);
      while (Date.now() < deadline) {
        await pause(Math.min(700, deadline - Date.now()), signal);
        if (Date.now() >= deadline) break;
        const current = await this.snapshot(signal);
        if (confirmedId && current.sessionId !== confirmedId) throw new FeishuDesktopError("回复期间豆包工作已切换会话", true);
        confirmedId ||= current.sessionId || undefined;
        const progress = freshFeishuProgress(before, current, task);
        if (progress && onMessage && progress.startsWith(streamedText) && progress.length > streamedText.length) {
          const delta = progress.slice(streamedText.length);
          await onMessage(delta, { delta: true });
          streamedText = progress;
        }
        const reply = freshFeishuReply(before, current, task);
        if (reply && reply === previous && confirmedId) return { text: reply, sessionId: confirmedId };
        previous = reply ?? "";
      }
      throw new FeishuDesktopError("等待豆包工作最终回复超时，请先核对飞书中的执行结果", true);
    } catch (error) {
      if (error instanceof FeishuDesktopError && !waiting) throw error;
      throw new FeishuDesktopError(error instanceof Error ? error.message : String(error), submitted);
    }
  }
}

export function windowsTransport(operation: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<FeishuDriverResult> {
  if (process.platform !== "win32") return Promise.reject(new FeishuDesktopError("飞书桌面插件目前仅支持 Windows"));
  const script = join(__dirname, "ui-driver.ps1").replace(/'/g, "''");
  const command = `[Console]::InputEncoding=[Text.Encoding]::UTF8;[Console]::OutputEncoding=[Text.Encoding]::UTF8;Invoke-Expression ([IO.File]::ReadAllText('${script}',[Text.Encoding]::UTF8))`;
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], signal });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 40_000);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; if (stdout.length > 2_000_000) child.kill(); });
    child.stderr.setEncoding("utf8").on("data", chunk => { if (stderr.length < 4000) stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error(stderr.trim() || `飞书辅助功能进程退出：${code}`);
        resolve(JSON.parse(stdout.replace(/^\uFEFF/, "").trim()));
      } catch (error) { reject(error); }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify({ operation, ...params }) + "\n");
  });
}
