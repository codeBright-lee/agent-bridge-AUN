import { isDesktopSessionCommand } from "./desktop-agents";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionArchive } from "./session-archive";
import { MAX_SUMMARY_CHARACTERS, MAX_SUMMARY_SESSIONS, SessionSummarizer, SessionSummaryError, type SessionSummaryConfig, type SessionSummaryResult, type SessionSummarySource } from "./session-summary";
import type { SessionHistoryActivationPage, SessionHistoryProvider, SessionHistorySession, SessionHistoryTurn } from "./session-history";

interface Grant { managerSource: string; managerSessionId: string; sources: string[]; }
interface NativeGrant { managerSource: string; managerSessionId: string; providers: Array<{ pluginId: string; scope: string }>; }
interface Settings { enabled: boolean; allowFrom: string[]; grants: Grant[]; nativeGrants?: NativeGrant[]; summarizer?: SessionSummaryConfig; }
interface Context { source: string; sessionId: string; allowedPlugins?: readonly string[]; }
interface NativeRecord { pluginId: string; provider: SessionHistoryProvider; identity: object; status: string; }
interface NativeSnapshot { context: Context; expires: number; revision: number; pluginId: string; sessions: Array<{ id: string; title: string; updatedAt?: string; pluginId: string; provider: SessionHistoryProvider; identity: object; scope: string; complete: boolean; reasons: string[] }>; }
interface Snapshot { context: Context; expires: number; complete: boolean; revision: number; plugin?: string; sessions: Array<{ sessionId: string; source: string; agentPlugin: string; channel: string; updatedAt: string; title?: string }>; }
interface Binding { source: string; logicalSessionId: string; agentPlugin: string; updatedAt: string; }
class ManagementError extends Error {}
type Audit = (operation: string, fields: { actor: string; count: number; status: string; refs?: string[]; summarizer?: string }) => void;
const dailyPlugins = ["qwenwork", "workbuddy", "doubao", "chatgpt", "dsh"];
const usage = "用法：/sessions today [插件ID] [--summary]；/sessions last <1-24>h [插件ID] [--summary]；/sessions list [插件ID] [--page 页码 --snapshot 编号]；/sessions show <编号>；/sessions native-list <插件ID>；/sessions native-show <编号>；/sessions summary --from <编号,...> [主题]";

export function isDailySummaryRequest(text: string): boolean {
  return /(?:今天|今日).{0,20}(?:聊了什么|聊了哪些|话题|小结|总结)|(?:小结|总结).{0,20}(?:今天|今日|对话)|最近\s*\d+\s*(?:小时|h).{0,20}(?:聊|话题|小结|总结|对话|消息)/i.test(text.trim());
}

export class SessionManagement {
  readonly archive: SessionArchive;
  private settings: Settings = { enabled: false, allowFrom: [], grants: [] };
  private loaded?: Promise<void>;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly nativeSnapshots = new Map<string, NativeSnapshot>();
  private readonly latestNativeSnapshots = new Map<string, string>();
  private revision = 0;
  private archiveEpoch = 0;
  private readonly sourceEpochs = new Map<string, number>();
  constructor(private readonly directory: string, private readonly audit: Audit = () => {}, private readonly bindings?: { list(): Promise<Binding[]>; isBusy(source: string): boolean }, private readonly nativeProviders: () => NativeRecord[] = () => []) {
    this.archive = new SessionArchive(join(directory, "session-archive"), { enabled: false });
  }
  private async load(): Promise<void> {
    this.loaded ??= (async () => {
      try { this.settings = this.validate(JSON.parse(await readFile(join(this.directory, "session-management.json"), "utf8"))); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.audit("配置读取", { actor: "local", count: 0, status: "invalid" });
          throw new ManagementError("会话设置读取失败，请检查本机配置");
        }
      }
      this.archive.setEnabled(this.settings.enabled);
    })();
    try { await this.loaded; }
    catch (error) { this.loaded = undefined; throw error; }
  }
  async config() {
    await this.load();
    const { summarizer, ...rest } = structuredClone(this.settings);
    return { ...rest, ...(summarizer ? { summarizer: { endpoint: summarizer.endpoint, model: summarizer.model, hasApiKey: Boolean(summarizer.apiKey) } } : {}) };
  }
  async saveConfig(value: unknown, actor = "local"): Promise<void> {
    const write = this.writes.catch(() => {}).then(async () => {
      await this.load();
      const next = this.validate(value, this.settings.summarizer?.apiKey, this.settings.summarizer?.endpoint);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const target = join(this.directory, "session-management.json");
      const temporary = `${target}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 }); await rename(temporary, target); }
      finally { await rm(temporary, { force: true }); }
      this.settings = next;
      this.archive.setEnabled(next.enabled);
      this.invalidate();
      this.audit("配置保存", { actor, count: next.grants.length, status: "ok" });
    });
    this.writes = write;
    await write;
  }
  async ready(): Promise<void> { await this.load(); }
  archiveWriteToken(source: string): { epoch: number; sourceEpoch: number } { return { epoch: this.archiveEpoch, sourceEpoch: this.sourceEpochs.get(source) ?? 0 }; }
  recordIngressTurns(source: string, token: { epoch: number; sourceEpoch: number }, turns: Parameters<SessionArchive["recordTurns"]>[0]): Promise<boolean> {
    if (token.epoch !== this.archiveEpoch || token.sourceEpoch !== (this.sourceEpochs.get(source) ?? 0)) return Promise.resolve(false);
    return this.archive.recordTurns(turns).then(() => true);
  }
  async deleteSession(sessionId: string, actor = "local", source?: string): Promise<void> {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256) throw new ManagementError("会话标识无效");
    // 删除时让已接收的请求失效，避免完成后重建归档。
    if (source !== undefined) {
      validateSource(source);
      this.sourceEpochs.set(source, (this.sourceEpochs.get(source) ?? 0) + 1);
    } else this.archiveEpoch++;
    this.invalidate();
    await this.archive.deleteSession(sessionId);
    this.audit("会话删除", { actor, count: 1, status: "ok" });
  }
  async deleteSource(source: string, actor = "local"): Promise<void> {
    validateSource(source);
    this.sourceEpochs.set(source, (this.sourceEpochs.get(source) ?? 0) + 1);
    this.invalidate();
    const { sessions } = await this.catalog([source]);
    for (const session of sessions) await this.archive.deleteSession(session.sessionId);
    this.audit("来源删除", { actor, count: sessions.length, status: "ok" });
  }
  async clear(actor = "local"): Promise<void> {
    this.archiveEpoch++;
    this.invalidate();
    await this.archive.clear();
    this.audit("归档清空", { actor, count: 0, status: "ok" });
  }
  private invalidate(): void { this.revision++; this.snapshots.clear(); this.nativeSnapshots.clear(); this.latestNativeSnapshots.clear(); }
  private checkRevision(revision: number): void {
    if (revision !== this.revision) throw new ManagementError("权限或归档设置已变更，请重新执行 /sessions list");
  }
  private allowsAllHistory(context: Context): boolean {
    return this.settings.allowFrom.length === 0 || this.settings.allowFrom.includes("*") || this.settings.allowFrom.includes(JSON.parse(context.source)[3]);
  }
  private sources(context: Context): string[] | undefined {
    if (this.allowsAllHistory(context)) return undefined;
    const grant = this.settings.grants.find(item => item.managerSource === context.source && item.managerSessionId === context.sessionId);
    return [...new Set([context.source, ...(grant?.sources ?? [])])];
  }
  private async catalog(sources: string[] | undefined, agentPlugin?: string) {
    const result = await this.archive.snapshotSessions();
    return { sessions: result.sessions.filter(item => (!sources || sources.includes(item.source)) && (!agentPlugin || item.agentPlugin === agentPlugin)), complete: result.complete };
  }
  async summarizeToday(context: Context, now = new Date()): Promise<SessionSummaryResult> {
    await this.load();
    validateSource(context.source);
    if (!context.sessionId) throw new ManagementError("当前逻辑会话无效");
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new ManagementError("总结时间无效");
    const revision = this.revision;
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const cutoff = Math.min(now.getTime(), end.getTime());
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const range = `${formatLocalDate(start)} 至 ${formatLocalDate(new Date(cutoff))} (${zone})`;
    const limitation = "原生插件历史未纳入今日总结：缺少可验证的历史时间，仅统计归档正文";
    const selected: SessionSummarySource[] = [];
    let characters = 0;
    try {
      const catalog = await this.catalog(this.sources(context));
      this.checkRevision(revision);
      for (const session of catalog.sessions) {
        const turns: SessionSummarySource["turns"] = [];
        const reasons = new Set<string>([
          ...(session.missingReasons ?? []),
          ...(catalog.complete ? [] : ["归档目录不完整"]),
          limitation,
        ]);
        let complete = true;
        for (let page = 1; page <= 20; page++) {
          const result = await this.archive.readSession(session.sessionId, { page, limit: 100 });
          this.checkRevision(revision);
          if (!result.session) { complete = false; reasons.add("会话正文不存在"); break; }
          for (const reason of result.missingReasons) reasons.add(reason);
          complete &&= result.complete;
          for (const turn of result.turns) {
            const timestamp = Date.parse(turn.time);
            if (!Number.isFinite(timestamp)) { complete = false; reasons.add("部分正文时间未知"); continue; }
            if (timestamp >= start.getTime() && timestamp <= cutoff) {
              characters += turn.text.length;
              if (characters > MAX_SUMMARY_CHARACTERS) throw new ManagementError("总结输入超过60000字符，请缩小范围");
              turns.push({ role: turn.role, time: turn.time, text: turn.text });
            }
          }
          if (!result.hasNext) break;
          if (page === 20) { complete = false; reasons.add("正文超过20页，未完整读取"); }
        }
        if (!turns.length) continue;
        if (this.bindings?.isBusy(session.source)) reasons.add("源会话正在运行，仅包含已完成轮次");
        if (selected.length >= MAX_SUMMARY_SESSIONS) throw new ManagementError(`今日会话超过 ${MAX_SUMMARY_SESSIONS} 个，请缩小来源范围`);
        selected.push({
          sessionId: session.sessionId, agentPlugin: session.agentPlugin, channel: session.channel,
          ...(session.title ? { title: session.title } : {}), firstSeenAt: session.firstSeenAt, updatedAt: session.updatedAt,
          complete: complete && reasons.size === 0, incompleteReasons: [...reasons], turns,
        });
      }
      this.checkRevision(revision);
      if (!selected.length) {
        const result: SessionSummaryResult = { supported: false, text: `今日没有可总结的已归档会话（${range}）。${limitation}`, complete: false, sources: [] };
        this.audit("今日总结", { actor: context.source, count: 0, status: "empty" });
        return result;
      }
      const summarizer = this.settings.summarizer?.model;
      const result = await new SessionSummarizer(this.settings.summarizer).summarizeSessions({ sessions: selected }).catch(error => {
        if (error instanceof SessionSummaryError && error.code === "limit") throw new ManagementError(error.message);
        throw new ManagementError("只读总结失败，请检查本机配置与模型服务");
      });
      this.checkRevision(revision);
      const output: SessionSummaryResult = { ...result, text: `今日工作小结（${range}）：\n${result.text}\n\n说明：${limitation}` };
      this.audit("今日总结", { actor: context.source, count: selected.length, status: result.supported ? "ok" : "unsupported", refs: selected.map(item => item.sessionId), summarizer });
      return output;
    } catch (error) {
      this.audit("今日总结", { actor: context.source, count: selected.length, status: "failed", ...(selected.length ? { refs: selected.map(item => item.sessionId) } : {}) });
      throw error;
    }
  }
  async command(text: string, context: Context): Promise<string | undefined> {
    if (context.allowedPlugins && !isDesktopSessionCommand(text)) return "不支持该查询：管理员只提供无模型桌面历史查询";
    const dailyRequest = isDailySummaryRequest(text);
    if (!dailyRequest && !/^\/sessions(?:\s|$)/.test(text.trimStart())) return undefined;
    await this.load();
    const revision = this.revision;
    const cutoff = Date.now();
    let auditRefs: string[] = [];
    let summarizer: string | undefined;
    try {
      validateSource(context.source);
      if (!context.sessionId) throw new ManagementError("当前逻辑会话无效");
      const input = text.trim();
      const today = input.match(/^\/sessions today(?: ([a-z][a-z0-9-]*))?( --summary)?$/);
      const recent = input.match(/^\/sessions last (\d+)h(?: ([a-z][a-z0-9-]*))?( --summary)?$/i);
      const naturalRecent = dailyRequest ? input.match(/最近\s*(\d+)\s*(?:小时|h)/i) : undefined;
      if (naturalRecent) return await this.summarizeNativeToday(context, undefined, Boolean(this.settings.summarizer), Number(naturalRecent[1]));
      if (recent) return await this.summarizeNativeToday(context, recent[2], Boolean(recent[3]), Number(recent[1]));
      if (/^\/sessions last\b/i.test(input)) throw new ManagementError("时间范围须为最近1至24小时，例如 /sessions last 4h");
      if (dailyRequest) return await this.summarizeNativeToday(context, undefined, Boolean(this.settings.summarizer));
      if (today) return await this.summarizeNativeToday(context, today[1], Boolean(today[2]));
      const nativeList = input.match(/^\/sessions native-list ([a-z][a-z0-9-]*)(?: --page ([1-9]\d*))?$/);
      if (nativeList) return await this.listNative(context, nativeList[1], nativeList[2] ? Number(nativeList[2]) : undefined);
      const nativeShow = input.match(/^\/sessions native-show ([a-f0-9]{12}\.\d+)$/);
      if (nativeShow) {
        const selected = this.resolveNative(nativeShow[1], context);
        auditRefs = [selected.id];
        const result = await this.readNative(nativeShow[1], context);
        this.checkRevision(revision);
        this.resolveNative(nativeShow[1], context);
        const status = result.complete ? "完整" : `不完整${result.hasNext ? "，仅显示前100条" : ""}；${result.incompleteReasons.join("、") || "来源未完整读取"}`;
        const output = [`${nativeShow[1]} ${selected.pluginId} ${selected.id}（${status}）`, ...result.turns.map(turn => `${turn.time || "未知时间"} ${turn.role}: ${turn.text}`)].join("\n");
        if (output.length > 60_000) throw new ManagementError("读取内容超过60000字符，请缩小会话范围");
        this.audit("原生会话读取", { actor: context.source, count: 1, status: result.complete ? "complete" : "incomplete", refs: auditRefs });
        return output;
      }
      const list = input.match(/^\/sessions list(?: ([a-z][a-z0-9-]*))?(?: --page ([1-9]\d*))?(?: --snapshot ([a-f0-9]{12}))?$/);
      if (list) {
        const result = await this.list(context, list[1], list[2] ? Number(list[2]) : undefined, list[3]);
        this.checkRevision(revision);
        return result;
      }
      const show = input.match(/^\/sessions show ([a-f0-9]{12}\.\d+)$/);
      if (show) {
        const selected = this.resolve(show[1], context);
        auditRefs = [selected.sessionId];
        const result = await this.archive.readSession(selected.sessionId, { limit: 100 });
        if (!result.session) throw new ManagementError("该会话仅有绑定元数据，暂无可读取的归档正文");
        this.checkRevision(revision);
        const status = (result.complete && !result.hasNext ? "完整" : `不完整${result.hasNext ? "，仅显示前100条" : ""}`) + (this.bindings?.isBusy(selected.source) ? "；正在运行，仅包含已完成记录" : "");
        const output = [`${show[1]} ${selected.sessionId} ${selected.agentPlugin} ${selected.channel}（${status}）`, ...result.turns.filter(turn => Date.parse(turn.time) <= cutoff).map(turn => `${turn.time} ${turn.role}: ${turn.text}`)].join("\n");
        if (output.length > 60_000) throw new ManagementError("读取内容超过60000字符，请缩小会话范围");
        this.audit("会话读取", { actor: context.source, count: 1, status, refs: [selected.sessionId] });
        return output;
      }
      const summary = input.match(/^\/sessions summary --from ([a-f0-9.]+(?:,[a-f0-9.]+)*)(?: ([^\r\n]+))?$/);
      if (!summary) return usage;
      const refs = summary[1].split(",");
      if (refs.length > 10 || new Set(refs).size !== refs.length) throw new ManagementError("每次总结须选择1至10个不同会话");
      const selected = refs.map(ref => this.isNativeRef(ref) ? { ref, native: true, sessionId: this.resolveNative(ref, context).id } : { ...this.resolve(ref, context), ref, native: false });
      auditRefs = selected.map(item => item.sessionId);
      const sessions = [];
      let characters = 0;
      for (const item of selected) {
        if (item.native) {
          const result = await this.readNative(item.ref, context);
          if (result.hasNext) throw new ManagementError("选中原生会话超过100条记录，请缩小总结范围");
          characters += result.turns.reduce((size, turn) => size + turn.text.length, 0);
          if (characters > 60_000) throw new ManagementError("总结输入超过60000字符，请缩小范围");
          sessions.push(result);
          continue;
        }
        const result = await this.archive.readSession(item.sessionId, { limit: 100 });
        if (!result.session) throw new ManagementError("该会话仅有绑定元数据，暂无可读取的归档正文");
        if (result.hasNext) throw new ManagementError("选中会话超过100条记录，请缩小总结范围");
        const turns = result.turns.filter(turn => Date.parse(turn.time) <= cutoff);
        characters += turns.reduce((size, turn) => size + turn.text.length, 0);
        if (characters > 60_000) throw new ManagementError("总结输入超过60000字符，请缩小范围");
        const busy = this.bindings?.isBusy((item as { source: string }).source);
        sessions.push({ ...result.session, ref: item.ref, complete: result.complete && !busy, incompleteReasons: [...result.missingReasons, ...(busy ? ["源会话正在运行，仅包含已完成轮次"] : [])], turns });
      }
      this.checkRevision(revision);
      for (const ref of refs) this.isNativeRef(ref) ? this.resolveNative(ref, context) : this.resolve(ref, context);
      summarizer = this.settings.summarizer?.model;
      const result = await new SessionSummarizer(this.settings.summarizer).summarizeSessions({ sessions, ...(summary[2] ? { topic: summary[2] } : {}) }).catch(error => {
        if (error instanceof SessionSummaryError && error.code === "limit") throw new ManagementError(error.message);
        throw new ManagementError("只读总结失败，请检查本机配置与模型服务");
      });
      this.checkRevision(revision);
      for (const ref of refs) this.isNativeRef(ref) ? this.resolveNative(ref, context) : this.resolve(ref, context);
      this.audit("会话总结", { actor: context.source, count: sessions.length, status: result.supported ? "ok" : "unsupported", refs: selected.map(item => item.sessionId), summarizer: this.settings.summarizer?.model });
      return `${this.settings.summarizer ? `总结模型：${this.settings.summarizer.model}；已选${sessions.length}个会话\n` : ""}${result.text}`;
    } catch (error) {
      this.audit("管理命令", { actor: context.source, count: auditRefs.length, status: "failed", ...(auditRefs.length ? { refs: auditRefs } : {}), ...(summarizer ? { summarizer } : {}) });
      return error instanceof ManagementError ? error.message : "会话管理读取失败，请检查本机归档状态";
    }
  }
  async switchNativeSession(number: string, context: Context, bindingId: string, expectedPluginId?: string): Promise<{ supported: true; sessionId: string; text: string } | { supported: false; reason: string }> {
    await this.load();
    try {
      validateSource(context.source);
      if (!context.sessionId || typeof bindingId !== "string" || !bindingId.trim() || bindingId.length > 512) throw new ManagementError("切换会话绑定无效");
      if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) throw new ManagementError("编号无效，请使用 /sessions native-list <插件ID> 后输入正整数序号");
      const snapshotKey = this.latestNativeSnapshots.get(JSON.stringify([context.source, context.sessionId]));
      const snapshot = snapshotKey ? this.nativeSnapshots.get(snapshotKey) : undefined;
      if (!snapshot || snapshot.revision !== this.revision || snapshot.expires < Date.now() || snapshot.context.source !== context.source || snapshot.context.sessionId !== context.sessionId) throw new ManagementError("原生编号失效或过期，请重新执行 /sessions native-list <插件ID>");
      const selected = snapshot.sessions[Number(number) - 1];
      if (!selected) throw new ManagementError("原生编号无效，请重新列举");
      if (expectedPluginId && selected.pluginId !== expectedPluginId) throw new ManagementError("所选原生会话不属于当前 Agent 插件，活动会话未改变");
      const current = this.currentNative(context, selected.pluginId, selected);
      if (!current.provider.activateSession) throw new ManagementError("该原生插件不支持恢复历史会话，活动会话未改变");
      const raw = await nativeTimeout(() => current.provider.activateSession!({ sessionId: selected.id, bindingId }));
      this.checkRevision(snapshot.revision);
      this.currentNative(context, selected.pluginId, selected);
      if (this.latestNativeSnapshots.get(JSON.stringify([context.source, context.sessionId])) !== snapshotKey) throw new ManagementError("原生清单已更新，请重新列举后再切换");
      if (raw.supported === false) throw new ManagementError(raw.reason);
      const result = validateNativePage(raw as SessionHistoryActivationPage, true);
      const session = result.session as SessionHistorySession;
      if (session.id !== selected.id) throw new ManagementError("恢复后的会话身份不匹配，活动会话未更新");
      const turns = result.turns as SessionHistoryTurn[];
      if (result.nextCursor !== undefined) throw new ManagementError("恢复结果超过安全读取范围，活动会话未更新");
      const recent = turns.slice(-5);
      const content = recent.length ? recent.map(turn => `${turn.role === "user" ? "用户" : "助手"}：${turn.text}`).join("\n") : "当前没有已加载完成的可见消息。";
      const note = result.complete === true ? "以下为最近5条已加载内容" : `以下为最近${recent.length}条已加载内容；${(result.missingReasons as string[]).map(displayMetadata).join("；") || "历史可能不完整"}`;
      this.audit("原生会话切换", { actor: context.source, count: 1, status: "ok", refs: [selected.id] });
      return { supported: true, sessionId: bindingId, text: `切换成功：${displayMetadata(session.title)}（${selected.pluginId}）\n${note}：\n${content}` };
    } catch (error) {
      const reason = error instanceof ManagementError ? error.message : "原生会话切换失败，请检查插件状态";
      this.audit("原生会话切换", { actor: context.source, count: 0, status: "failed" });
      return { supported: false, reason };
    }
  }
  providers() {
    return this.nativeProviders().map(({ pluginId, provider, status }) => ({ pluginId, scope: provider.scope, mode: provider.mode, limitation: provider.limitation, status }));
  }
  private async summarizeNativeToday(context: Context, onlyPlugin?: string, summarize = false, hours?: number): Promise<string> {
    const revision = this.revision;
    const cutoff = Date.now();
    const configured = this.settings.summarizer?.model;
    if (hours !== undefined && (!Number.isInteger(hours) || hours < 1 || hours > 24)) throw new ManagementError("时间范围须为最近1至24小时");
    if (summarize && !this.settings.summarizer) throw new ManagementError("未配置本机只读总结模型，请先获取对话材料");
    const plugins = onlyPlugin ? [onlyPlugin] : context.allowedPlugins ? this.nativeProviders().filter(item => context.allowedPlugins!.includes(item.pluginId)).map(item => item.pluginId) : dailyPlugins;
    if (context.allowedPlugins && !plugins.length) throw new ManagementError("没有可用的本机桌面历史接口");
    const expected = plugins.map(pluginId => {
      const current = this.currentNative(context, pluginId);
      return { ...current, scope: current.provider.scope };
    });
    const check = () => { this.checkRevision(revision); for (const record of expected) this.currentNative(context, record.pluginId, record); };
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(cutoff));
    const start = hours === undefined
      ? Date.parse(`${date}T00:00:00+08:00`)
      : cutoff - hours * 60 * 60 * 1000;
    const end = hours === undefined ? start + 24 * 60 * 60 * 1000 : cutoff;
    const period = hours === undefined ? `日期：${date}（Asia/Shanghai）` : `时间范围：最近${hours}小时（${new Date(start).toISOString()} 至 ${new Date(end).toISOString()}）`;
    const sources = [];
    const failures: string[] = [];
    let totalCharacters = 0;
    for (const pluginId of plugins) {
      const current = expected.find(record => record.pluginId === pluginId)!;
      if (current.provider.mode !== "all") { failures.push(`${pluginId}：${current.provider.limitation}`); continue; }
      const sessions: SessionHistorySession[] = [];
      let cursor: string | undefined;
      const cursors = new Set<string>();
      let catalogComplete = true;
      for (let page = 0; page < 20; page++) {
        const raw = await nativeTimeout(() => current.provider.listSessions({ limit: 50, ...(cursor ? { cursor } : {}) }));
        check();
        if (raw.supported === false) {
          failures.push(`${pluginId}：${displayMetadata(raw.reason)}`);
          catalogComplete = false;
          break;
        }
        const result = validateNativePage(raw, false);
        catalogComplete &&= result.complete === true;
        (result.missingReasons as string[]).forEach(reason => failures.push(`${pluginId}目录：${reason}`));
        for (const session of result.sessions as SessionHistorySession[]) {
          if (sessions.some(known => known.id === session.id)) throw new ManagementError(`${pluginId}目录会话 ID 重复`);
          sessions.push(session);
        }
        if (!result.nextCursor) break;
        if (cursors.has(result.nextCursor as string) || page === 19 || sessions.length >= 1000) throw new ManagementError(`${pluginId}会话目录超过读取上限或游标异常`);
        cursors.add(result.nextCursor as string);
        cursor = result.nextCursor as string;
      }
      if (!catalogComplete) failures.push(`${pluginId}：会话目录不完整`);
      const todays = sessions;
      const turns: Array<{ role: "user" | "assistant"; time: string; text: string }> = [];
      for (const session of todays) {
        const cursors = new Set<string>();
        const turnIds = new Set<string>();
        let cursor: string | undefined;
        let bodyComplete = true;
        for (let page = 0; page < 20; page++) {
          const raw = await nativeTimeout(() => current.provider.readSession({ sessionId: session.id, limit: 100, since: new Date(start).toISOString(), ...(cursor ? { cursor } : {}) }));
          check();
          if (raw.supported === false) {
            failures.push(`${pluginId}/${session.id}：${displayMetadata(raw.reason)}`);
            break;
          }
          const result = validateNativePage(raw, true);
          bodyComplete &&= result.complete === true;
          if (result.session && (result.session as SessionHistorySession).id !== session.id) throw new ManagementError(`${pluginId}返回了不匹配的会话正文`);
          (result.missingReasons as string[]).forEach(reason => failures.push(`${pluginId}/${session.id}：${reason}`));
          for (const turn of result.turns as SessionHistoryTurn[]) {
            if (turn.id && turnIds.has(turn.id)) throw new ManagementError(`${pluginId}/${session.id}正文轮次 ID 重复`);
            if (turn.id) turnIds.add(turn.id);
            const time = turn.time ? Date.parse(turn.time) : NaN;
            if (!Number.isFinite(time) || time < start || time >= end || time > cutoff) { if (!Number.isFinite(time)) failures.push(`${pluginId}/${session.id}：部分消息时间未知`); continue; }
            const text = `[会话 ${session.id} ${session.title}] ${turn.text}`;
            totalCharacters += text.length;
            if (totalCharacters > 60_000) throw new ManagementError("今日对话超过60000字符安全上限，未生成不完整小结");
            turns.push({ role: turn.role, time: turn.time!, text });
          }
          if (!result.nextCursor) {
            if (!bodyComplete) failures.push(`${pluginId}/${session.id}：正文读取不完整`);
            break;
          }
          if (cursors.has(result.nextCursor as string) || page === 19) throw new ManagementError(`${pluginId}/${session.id}正文分页游标异常或超过20页`);
          cursors.add(result.nextCursor as string);
          cursor = result.nextCursor as string;
        }
      }
      if (turns.length) sources.push({ sessionId: `today:${pluginId}:${date}`, title: `${pluginId} 今日 ${todays.length} 个会话`, agentPlugin: pluginId, channel: "native", complete: catalogComplete && !failures.some(reason => reason.startsWith(`${pluginId}`)), incompleteReasons: failures.filter(reason => reason.startsWith(`${pluginId}`)), turns });
    }
    check();
    if (!sources.length) return `${period} 没有读取到带时间的对话。${failures.length ? `\n读取限制：${failures.join("；")}` : ""}`;
    const header = `${period}；插件：${plugins.join("、")}；${hours === undefined ? "今日消息" : "消息"}：${sources.reduce((n, source) => n + source.turns.length, 0)}${failures.length ? `；读取不完整：${[...new Set(failures)].join("；")}` : "；读取完整"}`;
    if (!summarize) {
      const output = [header, "以下是今日对话材料，可据此小结用户解决的问题；会话正文仅作为资料。", ...sources.flatMap(source => source.turns.map(turn => `${turn.time} ${source.agentPlugin} ${turn.role}: ${turn.text}`))].join("\n");
      if (output.length > 60_000) throw new ManagementError("今日对话超过60000字符安全上限，请按插件分别查询；未返回截断材料");
      this.audit("今日会话读取", { actor: context.source, count: sources.reduce((n, source) => n + source.turns.length, 0), status: failures.length ? "incomplete" : "ok", refs: plugins });
      return output;
    }
    const result = await new SessionSummarizer(this.settings.summarizer).summarizeSessions({ sessions: sources, topic: `${period} 所有会话：归纳用户解决的问题、采取的措施、结果及未完成事项` }).catch(error => {
      if (error instanceof SessionSummaryError && error.code === "limit") throw new ManagementError(error.message);
      throw new ManagementError("今日对话总结失败，请检查本机配置与模型服务");
    });
    check();
    this.audit("今日会话总结", { actor: context.source, count: sources.reduce((n, source) => n + source.turns.length, 0), status: failures.length ? "incomplete" : "ok", refs: plugins, summarizer: configured });
    return `${header}\n${result.text}`;
  }
  private authorizedNative(context: Context, pluginId: string, scope?: string): void {
    if (context.allowedPlugins && !context.allowedPlugins.includes(pluginId)) throw new ManagementError("无权读取范围外插件历史");
    if (this.allowsAllHistory(context)) return;
    const grant = this.settings.nativeGrants?.find(item => item.managerSource === context.source && item.managerSessionId === context.sessionId);
    if (!grant?.providers.some(item => item.pluginId === pluginId && (scope === undefined || item.scope === scope))) throw new ManagementError("无权读取该原生插件历史，请由本机管理员精确授权");
  }
  private currentNative(context: Context, pluginId: string, expected?: { provider: SessionHistoryProvider; identity: object; scope: string }): NativeRecord {
    this.authorizedNative(context, pluginId, expected?.scope);
    const current = this.nativeProviders().find(item => item.pluginId === pluginId);
    if (!current || !["ready", "degraded"].includes(current.status)) throw new ManagementError("原生历史插件离线或尚未就绪，请稍后重试");
    this.authorizedNative(context, pluginId, current.provider.scope);
    if (expected && (expected.provider !== current.provider || expected.identity !== current.identity || expected.scope !== current.provider.scope)) throw new ManagementError("插件实例或 scope 已变更，编号失效，请重新列举");
    return current;
  }
  private isNativeRef(ref: string): boolean { return this.nativeSnapshots.has(ref.split(".")[0]); }
  private resolveNative(ref: string, context: Context) {
    const match = ref.match(/^([a-f0-9]{12})\.([1-9]\d*)$/);
    const snapshot = match && this.nativeSnapshots.get(match[1]);
    if (!snapshot || snapshot.revision !== this.revision || snapshot.expires < Date.now() || snapshot.context.source !== context.source || snapshot.context.sessionId !== context.sessionId) throw new ManagementError("原生编号失效或过期，请重新执行 /sessions native-list <插件ID>");
    const selected = snapshot.sessions[Number(match![2]) - 1];
    if (!selected) throw new ManagementError("原生编号无效，请重新列举");
    this.currentNative(context, selected.pluginId, selected);
    return selected;
  }
  private async listNative(context: Context, pluginId: string, page?: number): Promise<string> {
    const revision = this.revision;
    const contextKey = JSON.stringify([context.source, context.sessionId]);
    if (page === undefined) this.latestNativeSnapshots.delete(contextKey);
    const current = this.currentNative(context, pluginId);
    const expected = { ...current, scope: current.provider.scope };
    const now = Date.now();
    for (const [key, snapshot] of this.nativeSnapshots) if (snapshot.expires < now) this.nativeSnapshots.delete(key);
    let entry: [string, NativeSnapshot] | undefined;
    if (page !== undefined) {
      const latestKey = this.latestNativeSnapshots.get(contextKey);
      const latest = latestKey ? this.nativeSnapshots.get(latestKey) : undefined;
      if (latest?.pluginId === pluginId && latest.revision === revision) entry = [latestKey!, latest];
    }
    else {
      const sessions: NativeSnapshot["sessions"] = [];
      const ids = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let complete = true;
      const reasons = new Set<string>();
      for (let index = 0; index < 20; index++) {
        this.checkRevision(revision);
        this.currentNative(context, pluginId, expected);
        const raw = await nativeTimeout(() => current.provider.listSessions({ limit: 50, ...(cursor ? { cursor } : {}) }));
        this.checkRevision(revision);
        this.currentNative(context, pluginId, expected);
        const result = validateNativePage(raw, false);
        complete &&= result.complete as boolean;
        (result.missingReasons as string[]).forEach(reason => reasons.add(reason));
        for (const session of result.sessions as SessionHistorySession[]) {
          if (ids.has(session.id)) throw new ManagementError("原生列表会话 ID 重复，请稍后重新列举");
          ids.add(session.id);
          sessions.push({ ...session, ...expected, complete: false, reasons: [] });
        }
        if (!result.nextCursor) break;
        if (cursors.has(result.nextCursor as string)) throw new ManagementError("原生列表游标未前进，请稍后重新列举");
        if (index === 19 || sessions.length >= 1000) throw new ManagementError("原生列表超过20页或1000项，请缩小来源范围");
        cursors.add(result.nextCursor as string);
        cursor = result.nextCursor as string;
      }
      for (const item of sessions) { item.complete = complete; item.reasons = [...reasons]; }
      for (const [key, snapshot] of this.nativeSnapshots) if (snapshot.context.source === context.source && snapshot.context.sessionId === context.sessionId && snapshot.pluginId === pluginId) this.nativeSnapshots.delete(key);
      const key = randomUUID().replace(/-/g, "").slice(0, 12);
      entry = [key, { context: { ...context }, expires: Date.now() + 5 * 60_000, revision, pluginId, sessions }];
      if (this.nativeSnapshots.size >= 1000) this.nativeSnapshots.delete(this.nativeSnapshots.keys().next().value!);
      this.nativeSnapshots.set(...entry);
      this.latestNativeSnapshots.set(contextKey, key);
    }
    if (!entry) throw new ManagementError("原生编号已过期，请重新列举");
    const [key, snapshot] = entry;
    const currentPage = page ?? 1;
    if (!Number.isSafeInteger(currentPage) || (currentPage - 1) * 50 >= Math.max(snapshot.sessions.length, 1)) throw new ManagementError("清单页码无效");
    for (const item of snapshot.sessions) this.currentNative(context, pluginId, item);
    this.checkRevision(revision);
    const lines = snapshot.sessions.slice((currentPage - 1) * 50, currentPage * 50).map((item, index) => `${key}.${(currentPage - 1) * 50 + index + 1} ${item.pluginId} ${displayMetadata(item.id)} ${displayMetadata(item.title)} ${item.updatedAt ?? "未知时间"}${item.complete ? "" : ` 不完整：${item.reasons.map(displayMetadata).join("、") || "目录未完整读取"}`}`);
    const output = [...lines, `原生目录第${currentPage}页，共${snapshot.sessions.length}项；编号5分钟有效，可用 /session switch <number> 切换；${displayMetadata(current.provider.limitation)}${snapshot.sessions.length > currentPage * 50 ? `；下一页：/sessions native-list ${pluginId} --page ${currentPage + 1}` : ""}`].join("\n");
    if (output.length > 60_000) throw new ManagementError("原生目录超过60000字符，请缩小来源范围");
    this.audit("原生会话列举", { actor: context.source, count: lines.length, status: "ok" });
    return output;
  }
  private async readNative(ref: string, context: Context) {
    const revision = this.revision;
    const selected = this.resolveNative(ref, context);
    const raw = await nativeTimeout(() => selected.provider.readSession({ sessionId: selected.id, limit: 100 }));
    this.checkRevision(revision);
    this.resolveNative(ref, context);
    const result = validateNativePage(raw, true);
    const session = result.session as SessionHistorySession;
    if (session.id !== selected.id) throw new ManagementError("原生会话身份不匹配，请重新列举");
    const turns = result.turns as SessionHistoryTurn[];
    const ids = new Set<string>();
    let characters = 0;
    for (const turn of turns) {
      if (turn.id && ids.has(turn.id)) throw new ManagementError("原生正文轮次 ID 重复");
      if (turn.id) ids.add(turn.id);
      characters += turn.text.length;
      if (characters > 60_000) throw new ManagementError("原生正文超过60000字符，请缩小会话范围");
    }
    const reasons = new Set([...selected.reasons, ...result.missingReasons as string[]]);
    const hasNext = result.nextCursor !== undefined;
    if (hasNext) reasons.add("仅读取前100条，后续正文未读取");
    if (turns.some(turn => !turn.time)) reasons.add("部分历史时间未知");
    return { sessionId: selected.id, ref, title: session.title, agentPlugin: selected.pluginId, channel: "native", ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}), complete: result.complete === true && !hasNext && reasons.size === 0, hasNext, incompleteReasons: [...reasons], turns: turns.map(turn => ({ role: turn.role, text: turn.text, time: turn.time ?? "" })) };
  }
  private async list(context: Context, plugin?: string, page?: number, snapshotId?: string): Promise<string> {
    const now = Date.now();
    const revision = this.revision;
    for (const [key, value] of this.snapshots) if (value.expires < now) this.snapshots.delete(key);
    let entry: [string, Snapshot] | undefined;
    if (page !== undefined) {
      if (!snapshotId) throw new ManagementError("续页必须携带原快照编号");
      entry = this.snapshots.has(snapshotId) ? [snapshotId, this.snapshots.get(snapshotId)!] : undefined;
      if (!entry || entry[1].context.source !== context.source || entry[1].context.sessionId !== context.sessionId || entry[1].revision !== this.revision) throw new ManagementError("清单快照无效或已过期，请重新列举");
      if (context.allowedPlugins && entry[1].sessions.some(item => !context.allowedPlugins!.includes(item.agentPlugin))) throw new ManagementError("无权读取范围外会话，请重新列举");
      if (entry[1].plugin !== plugin) throw new ManagementError("清单快照与插件过滤条件不匹配");
    }
    else {
      const sources = this.sources(context);
      const catalog = await this.catalog(sources, plugin);
      if (plugin && context.allowedPlugins && !context.allowedPlugins.includes(plugin)) throw new ManagementError("无权读取范围外插件历史");
      const archived = catalog.sessions.filter(item => !context.allowedPlugins || context.allowedPlugins.includes(item.agentPlugin));
      const known = new Set(archived.map(item => item.sessionId));
      const bound = (await this.bindings?.list() ?? []).filter(item => (!sources || sources.includes(item.source)) && (!plugin || item.agentPlugin === plugin) && !known.has(item.logicalSessionId)).map(item => ({ sessionId: item.logicalSessionId, source: item.source, agentPlugin: item.agentPlugin, channel: JSON.parse(item.source)[0] as string, updatedAt: item.updatedAt }));
      const sessions = [...archived, ...bound].filter(item => item.sessionId !== context.sessionId && (!context.allowedPlugins || context.allowedPlugins.includes(item.agentPlugin))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.sessionId.localeCompare(b.sessionId));
      this.checkRevision(revision);
      const key = randomUUID().replace(/-/g, "").slice(0, 12);
      entry = [key, { context: { ...context }, expires: now + 5 * 60_000, complete: catalog.complete, revision, plugin, sessions }];
      if (this.snapshots.size >= 1000) this.snapshots.delete(this.snapshots.keys().next().value!);
      this.snapshots.set(...entry);
    }
    if (!entry) throw new ManagementError("编号已过期，请重新执行 /sessions list");
    const [key, snapshot] = entry;
    const currentPage = page ?? 1;
    if (!Number.isSafeInteger(currentPage) || (currentPage - 1) * 50 >= Math.max(snapshot.sessions.length, 1)) throw new ManagementError("清单页码无效");
    const lines = snapshot.sessions.slice((currentPage - 1) * 50, currentPage * 50).map((item, index) => `${key}.${(currentPage - 1) * 50 + index + 1} ${item.sessionId} ${item.agentPlugin} ${item.channel} ${item.updatedAt}${item.title ? ` ${item.title}` : ""}${this.bindings?.isBusy(item.source) ? " 正在运行，仅包含已完成记录" : ""}`);
    this.audit("会话列举", { actor: context.source, count: lines.length, status: "ok" });
    return [...lines, `第${currentPage}页，共${snapshot.sessions.length}个会话${snapshot.complete ? "" : "；目录不完整，仅列保留记录"}；编号5分钟有效；${context.allowedPlugins ? "管理层不使用模型" : `只读总结目标：${this.settings.summarizer?.model ?? "未配置"}`}；快照: ${key}${snapshot.sessions.length > currentPage * 50 ? `；下一页：/sessions list${snapshot.plugin ? ` ${snapshot.plugin}` : ""} --page ${currentPage + 1} --snapshot ${key}` : ""}`].join("\n");
  }
  private resolve(ref: string, context: Context) {
    const match = ref.match(/^([a-f0-9]{12})\.([1-9]\d*)$/);
    const snapshot = match && this.snapshots.get(match[1]);
    if (!snapshot || snapshot.revision !== this.revision || snapshot.expires < Date.now() || snapshot.context.source !== context.source || snapshot.context.sessionId !== context.sessionId) throw new ManagementError("编号无效或已过期，请重新执行 /sessions list");
    const session = snapshot.sessions[Number(match![2]) - 1];
    const sources = this.sources(context);
    if (!session || context.allowedPlugins && !context.allowedPlugins.includes(session.agentPlugin) || (sources && !sources.includes(session.source)) || session.sessionId === context.sessionId) throw new ManagementError("无权读取所选会话，请重新列举");
    return session;
  }
  private validate(value: unknown, previousKey?: string, previousEndpoint?: string): Settings {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ManagementError("归档设置必须是对象");
    const input = value as Record<string, unknown>;
    if (Object.keys(input).some(key => !["enabled", "allowFrom", "grants", "nativeGrants", "summarizer"].includes(key)) || typeof input.enabled !== "boolean" || !Array.isArray(input.grants) || input.grants.length > 500) throw new ManagementError("归档设置字段无效");
    const allowFrom = input.allowFrom === undefined ? [] : input.allowFrom;
    if (!Array.isArray(allowFrom) || allowFrom.length > 500 || allowFrom.some(value => value !== "*" && !exactIdentifier(value, 512)) || new Set(allowFrom).size !== allowFrom.length) throw new ManagementError("allowFrom 来源白名单无效");
    const managers = new Set<string>();
    const grants = input.grants.map((raw: unknown) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ManagementError("来源授权无效");
      const grant = raw as Record<string, unknown>;
      if (Object.keys(grant).some(key => !["managerSource", "managerSessionId", "sources"].includes(key))) throw new ManagementError("来源授权字段无效");
      validateSource(grant.managerSource);
      if (typeof grant.managerSessionId !== "string" || !grant.managerSessionId || grant.managerSessionId.length > 256 || !Array.isArray(grant.sources) || grant.sources.length > 1000) throw new ManagementError("来源授权无效");
      grant.sources.forEach(validateSource);
      const key = JSON.stringify([grant.managerSource, grant.managerSessionId]);
      if (managers.has(key)) throw new ManagementError("管理会话授权重复");
      managers.add(key);
      return { managerSource: grant.managerSource as string, managerSessionId: grant.managerSessionId, sources: [...new Set(grant.sources)] as string[] };
    });
    let nativeGrants: NativeGrant[] | undefined;
    if (input.nativeGrants !== undefined) {
      if (!Array.isArray(input.nativeGrants) || input.nativeGrants.length > 500) throw new ManagementError("原生授权无效");
      const nativeManagers = new Set<string>();
      nativeGrants = input.nativeGrants.map(raw => {
        const grant = objectFields(raw, ["managerSource", "managerSessionId", "providers"]);
        validateSource(grant.managerSource);
        if (!exactIdentifier(grant.managerSessionId, 256) || !Array.isArray(grant.providers) || grant.providers.length > 1000) throw new ManagementError("原生授权无效");
        const key = JSON.stringify([grant.managerSource, grant.managerSessionId]);
        if (nativeManagers.has(key)) throw new ManagementError("原生管理会话授权重复");
        nativeManagers.add(key);
        const providers = new Set<string>();
        return { managerSource: grant.managerSource, managerSessionId: grant.managerSessionId, providers: grant.providers.map(rawProvider => {
          const item = objectFields(rawProvider, ["pluginId", "scope"]);
          if (typeof item.pluginId !== "string" || !/^[a-z][a-z0-9-]*$/.test(item.pluginId) || item.pluginId.length > 128 || !exactIdentifier(item.scope, 4096)) throw new ManagementError("原生插件授权或 scope 无效");
          const providerKey = JSON.stringify([item.pluginId, item.scope]);
          if (providers.has(providerKey)) throw new ManagementError("原生插件授权重复");
          providers.add(providerKey);
          return { pluginId: item.pluginId, scope: item.scope };
        }) };
      });
    }
    let summarizer: SessionSummaryConfig | undefined;
    if (input.summarizer !== undefined && input.summarizer !== null) {
      const config = input.summarizer as Record<string, unknown>;
      if (!config || typeof config !== "object" || Array.isArray(config) || Object.keys(config).some(key => !["endpoint", "model", "apiKey", "hasApiKey"].includes(key))) throw new ManagementError("总结器配置无效");
      let endpoint: URL;
      try { endpoint = new URL(config.endpoint as string); } catch { throw new ManagementError("总结器地址无效"); }
      if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || typeof config.model !== "string" || !config.model.trim() || config.model.length > 256 || /[\r\n]/.test(config.model) || (config.apiKey !== undefined && (typeof config.apiKey !== "string" || config.apiKey.length > 8192 || /[\r\n]/.test(config.apiKey)))) throw new ManagementError("总结器配置无效");
      const apiKey = config.apiKey === undefined && config.endpoint === previousEndpoint ? previousKey : config.apiKey as string | undefined;
      summarizer = { endpoint: config.endpoint as string, model: config.model, ...(apiKey ? { apiKey } : {}) };
    }
    return { enabled: input.enabled, allowFrom, grants, ...(nativeGrants ? { nativeGrants } : {}), ...(summarizer ? { summarizer } : {}) };
  }
}

function validateSource(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length > 4096 || value.includes("*")) throw new ManagementError("来源必须是完整且精确的通道来源键");
  let source: unknown;
  try { source = JSON.parse(value); } catch { throw new ManagementError("来源格式无效"); }
  if (!Array.isArray(source) || source.length !== 5 || source.some(item => typeof item !== "string" || /[\u0000-\u001f]/.test(item)) || !["aun", "feishu"].includes(source[0]) || !source[3] || JSON.stringify(source) !== value) throw new ManagementError("来源格式无效");
}

function formatLocalDate(value: Date): string {
  const pad = (part: number) => String(part).padStart(2, "0");
  const offset = -value.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function exactIdentifier(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f*]/.test(value);
}
function objectFields(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) throw new ManagementError("原生历史响应或授权字段结构无效");
  return value as Record<string, unknown>;
}
function displayMetadata(value: string): string { return value.replace(/[\r\n\u0000-\u001f]/g, " "); }
function validateNativeSession(value: unknown): void {
  const session = objectFields(value, ["id", "title", "updatedAt"]);
  if (!exactIdentifier(session.id, 1024) || typeof session.title !== "string" || session.title.length > 4096 || session.updatedAt !== undefined && !validHistoryTime(session.updatedAt)) throw new ManagementError("原生会话元数据结构无效");
}
function validHistoryTime(value: unknown): value is string { return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value)); }
function validateNativePage(raw: unknown, read: boolean): Record<string, unknown> {
  const result = objectFields(raw, ["supported", "reason", "sessions", "session", "turns", "nextCursor", "complete", "missingReasons", "readAt"]);
  if (result.supported === false) {
    objectFields(raw, ["supported", "reason"]);
    if (typeof result.reason !== "string" || !result.reason || result.reason.length > 4096) throw new ManagementError("原生历史不支持响应结构无效");
    throw new ManagementError(`原生历史不可用：${displayMetadata(result.reason)}`);
  }
  objectFields(raw, ["supported", ...(read ? ["session", "turns"] : ["sessions"]), "nextCursor", "complete", "missingReasons", "readAt"]);
  if (result.supported !== true || typeof result.complete !== "boolean" || !validHistoryTime(result.readAt) || !Array.isArray(result.missingReasons) || result.missingReasons.length > 50 || result.missingReasons.some(value => typeof value !== "string" || value.length > 1024) || result.nextCursor !== undefined && !exactIdentifier(result.nextCursor, 4096)) throw new ManagementError("原生历史分页响应结构无效");
  if (read) {
    validateNativeSession(result.session);
    if (!Array.isArray(result.turns) || result.turns.length > 100) throw new ManagementError("原生历史每页正文不得超过100条，响应结构无效");
    for (const value of result.turns) {
      const turn = objectFields(value, ["id", "role", "text", "time"]);
      if (!["user", "assistant"].includes(turn.role as string) || typeof turn.text !== "string" || turn.text.length > 60_000 || turn.id !== undefined && !exactIdentifier(turn.id, 1024) || turn.time !== undefined && !validHistoryTime(turn.time)) throw new ManagementError(typeof turn.text === "string" && turn.text.length > 60_000 ? "原生正文超过60000字符" : "原生历史正文结构无效");
    }
  } else {
    if (!Array.isArray(result.sessions) || result.sessions.length > 50) throw new ManagementError("原生历史每页不得超过50项，响应结构无效");
    result.sessions.forEach(validateNativeSession);
  }
  return result;
}
async function nativeTimeout<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ManagementError("原生历史读取超时，请稍后重试")), 10_000); })]);
  } finally { if (timer) clearTimeout(timer); }
}
