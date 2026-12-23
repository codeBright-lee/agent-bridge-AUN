import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { aidPattern, Api, BridgeApi, Journal, Paths, paths, readJson, saveJson } from "./common";
import { DesktopChat, validateChatInput } from "./desktop-chat";
import { DesktopTasks } from "./desktop-tasks";
import { launchDesktopProcess } from "./desktop-process";

type InspectionState = "passed" | "wrong" | "timeout" | "unknown" | "pending" | "error";
interface InspectionAgent {
  aid: string; label: string; question: string; expected: string; status: InspectionState;
  reply?: string; replies?: string[]; error?: string; threadId?: string; batchId?: string;
}
interface InspectionReport { aids?: string[]; runId: string; startedAt: number; finishedAt?: number; agents: InspectionAgent[]; error?: string; }
interface InspectionConfig { aids?: string[]; enabled: boolean; time: string; }
interface InspectionOptions { launch?: (id: string) => Promise<void>; now?: () => number; pollMs?: number; quietMs?: number; timeoutMs?: number; }
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 4096);

export function validateInspectionInput(operation: string, input: unknown): Record<string, any> {
  const allowed: Record<string, string[]> = { "inspection-status": [], "inspection-list": ["page"], "inspection-read": ["runId"], "inspection-configure": ["enabled", "time", "aids"], "inspection-run": ["aids"], "inspection-tick": [] };
  if (!allowed[operation] || !object(input) || Object.keys(input).some(key => !allowed[operation].includes(key))) throw new Error("巡检操作包含不支持的参数。");
  if (operation === "inspection-list" && input.page !== undefined && (!Number.isSafeInteger(input.page) || input.page < 1)) throw new Error("巡检历史页码无效。");
  if (operation === "inspection-read") DesktopTasks.assertId(input.runId);
  if (operation === "inspection-configure" && (typeof input.enabled !== "boolean" || typeof input.time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.time))) throw new Error("巡检配置参数需为启用开关及 HH:mm 时间。");
  if (input.aids !== undefined && (!Array.isArray(input.aids) || !input.aids.length || input.aids.some((aid: unknown) => typeof aid !== "string" || !aidPattern.test(aid) || aid.length > 254) || new Set(input.aids).size !== input.aids.length)) throw new Error("请选择至少一个有效且不重复的巡检目标。");
  return input;
}

/** 每个目标独立话题、一次发送；存储与互斥作用域随用户状态目录保留。 */
export class DesktopInspection {
  readonly root: string;
  readonly chat: Pick<DesktopChat, "run">;
  private readonly tasks: DesktopTasks;
  private readonly gate: DesktopTasks;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly quietMs: number;
  private readonly timeoutMs: number;
  constructor(chat: Pick<DesktopChat, "run"> | Api, readonly context: Paths, private readonly options: InspectionOptions = {}) {
    this.chat = "run" in chat ? chat : new DesktopChat(chat, context);
    this.root = join(context.user, "desktop-inspection", digest(context.state));
    this.now = options.now ?? Date.now; this.pollMs = options.pollMs ?? 1000; this.quietMs = options.quietMs ?? 2000; this.timeoutMs = options.timeoutMs ?? 180_000;
    if (!Number.isFinite(this.pollMs) || this.pollMs < 1 || !Number.isFinite(this.quietMs) || this.quietMs < 1 || !Number.isFinite(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 180_000) throw new Error("巡检查询间隔或观察窗口无效。");
    const log = new Journal(context);
    this.tasks = new DesktopTasks({ ...context, install: this.root }, log, id => this.launch(id));
    this.gate = new DesktopTasks({ ...context, install: join(this.root, "configuration") }, log);
  }
  private directory(id: string): string { DesktopTasks.assertId(id); return join(this.root, "runs", id); }
  private async read<T>(file: string, fallback?: T): Promise<T> {
    try { if ((await stat(file)).size > 64 * 1024 * 1024) throw new Error("巡检记录过大，请查阅原始结果目录。"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && arguments.length > 1) return fallback!; throw error; }
    return readJson<T>(file);
  }
  private async config(): Promise<InspectionConfig> {
    const config = await this.read<InspectionConfig>(join(this.root, "config.json"), { enabled: false, time: "10:00" });
    validateInspectionInput("inspection-configure", config); return config;
  }
  private date(): { day: string; time: string } {
    const date = new Date(this.now()), pad = (value: number) => String(value).padStart(2, "0");
    if (!Number.isFinite(date.getTime())) throw new Error("巡检当前时间无效。");
    return { day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`, time: `${pad(date.getHours())}:${pad(date.getMinutes())}` };
  }
  private async report(id: string): Promise<InspectionReport> {
    const report = await this.read<InspectionReport>(join(this.directory(id), "report.json"));
    if (!object(report) || report.runId !== id || !Number.isFinite(report.startedAt) || !Array.isArray(report.agents)) throw new Error("巡检记录无效，已保留原文件。");
    return report;
  }
  private async save(report: InspectionReport, agent?: InspectionAgent): Promise<void> {
    await saveJson(join(this.directory(report.runId), "report.json"), report);
    for (const item of agent ? [agent] : report.agents) await saveJson(join(this.directory(report.runId), digest(item.aid), "result.json"), item);
  }
  private preview(report: InspectionReport): InspectionReport & { truncated?: boolean; agentCount?: number } {
    let budget = 256 * 1024, truncated = report.agents.length > 128;
    const agents = report.agents.slice(0, 128).map(agent => {
      const copy = { ...agent };
      delete copy.replies;
      for (const field of ["reply", "error"] as const) if (copy[field] !== undefined) {
        const text = Buffer.from(copy[field]!);
        const size = Math.min(text.length, budget, 16 * 1024);
        if (size < text.length) { copy[field] = text.subarray(0, size).toString("utf8") + "\n（完整内容保存在巡检结果目录）"; truncated = true; }
        budget -= size;
      }
      return copy;
    });
    return { ...report, agents, ...(truncated ? { truncated: true, agentCount: report.agents.length } : {}) };
  }
  private async status(): Promise<any> {
    const config = await this.config(), task = await this.tasks.latest();
    if (!task) return { ...config, running: false, root: this.root };
    const report = await this.report(task.id);
    if (task.status !== "running" && report.finishedAt === undefined) {
      report.finishedAt = this.now(); report.error = task.error ?? "巡检工作进程已退出；原批次保留，不会自动重发。";
      const processDirectory = join(this.directory(task.id), "desktop-process-" + task.id);
      if (task.status === "failed" && await this.read(join(processDirectory, "started.json"), undefined)) {
        const exitPath = join(processDirectory, "exit.json");
        let ended: any;
        for (let attempt = 0; attempt < 5; attempt++) {
          ended = await this.read(exitPath, undefined); if (ended) break; await delay(20);
        }
        report.error = ended ? `巡检工作进程已退出（退出码 ${ended.code ?? "未知"}${ended.signal ? "，信号 " + ended.signal : ""}）；原批次保留，不会自动重发。`
          : "巡检工作进程已退出且未保存退出回执；原批次保留，不会自动重发。";
        report.error += "诊断：" + join(this.directory(task.id), "worker-stderr.log");
      }
      for (const agent of report.agents) if (agent.status === "pending") { agent.status = "unknown"; agent.error = report.error; }
      await this.save(report);
    }
    return { ...config, running: task.status === "running", root: this.root, report: this.preview(report) };
  }
  private paths(id: string): Record<string, string> {
    const directory = this.directory(id);
    return {
      runDirectory: directory,
      reportPath: join(directory, "report.json"),
      workerLogPath: join(directory, "worker-stderr.log"),
      processDirectory: join(directory, "desktop-process-" + id),
      processStartedPath: join(directory, "desktop-process-" + id, "started.json"),
      processExitPath: join(directory, "desktop-process-" + id, "exit.json"),
    };
  }
  private counts(report: InspectionReport): Record<InspectionState, number> {
    const result: Record<InspectionState, number> = { passed: 0, wrong: 0, timeout: 0, unknown: 0, pending: 0, error: 0 };
    for (const agent of report.agents) {
      if (!object(agent) || !Object.hasOwn(result, agent.status)) throw new Error("巡检记录包含无效的目标状态，已保留原文件。");
      result[agent.status]++;
    }
    return result;
  }
  private async history(rawPage = 1): Promise<any> {
    const runs = join(this.root, "runs");
    let entries;
    try { entries = await readdir(runs, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { root: this.root, runs: [], page: rawPage, pageSize: 20, total: 0, hasNext: false };
      throw error;
    }
    const summaries: any[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try { DesktopTasks.assertId(entry.name); } catch { continue; }
      const paths = this.paths(entry.name);
      try {
        const report = await this.report(entry.name);
        summaries.push({ runId: report.runId, startedAt: report.startedAt, ...(report.finishedAt === undefined ? {} : { finishedAt: report.finishedAt }), counts: this.counts(report), agentCount: report.agents.length,
          ...(report.error ? { error: String(report.error).slice(0, 4096) } : {}), reportPath: paths.reportPath });
      } catch (error) {
        summaries.push({ runId: entry.name, counts: {}, error: "巡检记录读取失败：" + message(error), reportPath: paths.reportPath });
      }
    }
    summaries.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    const page = Math.max(1, Math.floor(rawPage) || 1), pageSize = 20, start = (page - 1) * pageSize;
    return { root: this.root, runs: summaries.slice(start, start + pageSize), page, pageSize, total: summaries.length, hasNext: start + pageSize < summaries.length };
  }
  private async historyRead(id: string): Promise<any> {
    const report = await this.report(id), paths = this.paths(id);
    return { root: this.root, ...paths, report: this.preview(report) };
  }
  private async atomic<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.gate.exclusive(work); }
      catch (error) {
        if (attempt >= 199 || !message(error).includes("另一个桌面维护任务正在运行")) throw error;
        await delay(10);
      }
    }
  }
  private async ready(): Promise<boolean> {
    try {
      const api = (this.chat as DesktopChat).api;
      if (api) return (await api.request<any>("/api/health", "GET", undefined, 2000)).status === "ok";
      await this.chat.run("chat-list", {}); return true;
    } catch { return false; }
  }
  private launchAids?: string[];
  private async launch(id: string): Promise<void> {
    await this.save({ runId: id, startedAt: this.now(), agents: [], aids: this.launchAids });
    if (this.options.launch) return this.options.launch(id);
    await launchDesktopProcess(this.context, {
      id, directory: this.directory(id), executable: this.context.node,
      args: [__filename, "--run", id], cwd: this.context.install,
      env: { USERPROFILE: this.context.home, LOCALAPPDATA: this.context.local, TMPDIR: this.context.temp, AGENT_BRIDGE_STATE_DIR: this.context.state, AGENT_BRIDGE_INSTALL_ROOT: this.context.install },
      logPath: join(this.directory(id), "worker-stderr.log"),
    });
  }
  async run(operation: string, raw: unknown): Promise<any> {
    const input = validateInspectionInput(operation, raw);
    if (operation === "inspection-status") return this.status();
    if (operation === "inspection-list") return this.history(input.page ?? 1);
    if (operation === "inspection-read") return this.historyRead(input.runId);
    return this.atomic(async () => {
      if (operation === "inspection-configure") { await saveJson(join(this.root, "config.json"), input); return this.status(); }
      const status = await this.status(), date = this.date(), dailyFile = join(this.root, "daily", date.day + ".json");
      if (status.running) {
        if (operation === "inspection-run") throw new Error("巡检已有批次正在运行，未重复启动。");
        return status;
      }
      if (operation === "inspection-tick" && (!status.enabled || date.time < status.time || await this.read(dailyFile, undefined))) return status;
      if (!await this.ready()) {
        if (operation === "inspection-tick") return status;
        throw new Error("后台未运行或健康检查未通过，未开始巡检。");
      }
      // 先占当日名额；启动失败或进程中断也不能自动补发同一天。
      await saveJson(dailyFile, { claimedAt: this.now() });
      this.launchAids = input.aids ?? status.aids;
      const task = await this.tasks.start("onboard", {});
      await saveJson(dailyFile, { claimedAt: this.now(), runId: task.id });
      return this.status();
    });
  }
  private async inspect(agent: InspectionAgent, persist: (agent?: InspectionAgent) => Promise<void>): Promise<void> {
    let attempted = false, uncertain = false, observed = false, lastReplyAt = 0, streaming = false, streamed = false;
    let deadline = Date.now() + this.timeoutMs;
    const replies = new Map<string, { text: string; timestamp: number }>();
    try {
      const created = await this.chat.run("chat-create", { peerAid: agent.aid, name: "每日巡检 " + this.date().day + " " + agent.batchId!.slice(0, 6) });
      validateChatInput("chat-read", { peerAid: agent.aid, threadId: created?.thread?.threadId });
      if (created.thread.peerAid !== agent.aid) throw new Error("巡检话题不属于目标 Agent。");
      agent.threadId = created.thread.threadId; await persist(agent);
      attempted = true;
      try {
        const sent = await this.chat.run("chat-send", { batchId: agent.batchId, text: agent.question, targets: [{ peerAid: agent.aid, threadId: agent.threadId }] });
        const outcome = sent?.results?.find((item: any) => item.peerAid === agent.aid && item.threadId === agent.threadId);
        if (!outcome || !["pending", "completed", "unknown", "failed"].includes(outcome.status)) throw new Error("巡检发送回执无效。");
        if (outcome.status === "failed") { agent.status = "error"; agent.error = outcome.error ?? "消息发送失败。"; return; }
        if (outcome.status === "unknown") { uncertain = true; agent.error = String(outcome.error ?? "消息投递状态未知，不会重发。").slice(0, 4096); }
      } catch (error) { uncertain = true; agent.error = message(error); }
      await persist(agent);
      deadline = Date.now() + this.timeoutMs;
      while (streaming || Date.now() < deadline) {
        try {
          const read = await this.chat.run("chat-read", { peerAid: agent.aid, threadId: agent.threadId });
          if (read?.thread?.peerAid !== agent.aid || read.thread.threadId !== agent.threadId || !Array.isArray(read.messages)) throw new Error("巡检查询返回了不一致的话题。");
          const turn = read.messages.find((item: any) => item.role === "user" && item.id === agent.batchId && item.text === agent.question);
          observed ||= !!turn;
          const wasStreaming = streaming;
          streaming = turn?.streaming === true;
          streamed ||= streaming || turn?.streamed === true;
          if (wasStreaming && !streaming) deadline = Date.now() + this.timeoutMs;
          const currentReplies = read.messages.filter((item: any) => item.role === "assistant" && typeof item.text === "string"
            && typeof item.id === "string" && item.id.startsWith(agent.batchId + ":") && Number.isFinite(item.timestamp));
          let newReply = false;
          for (const reply of currentReplies) if (!replies.has(reply.id)) {
            replies.set(reply.id, { text: reply.text, timestamp: reply.timestamp }); newReply = true;
          }
          if (newReply) {
            lastReplyAt = Date.now(); deadline = lastReplyAt + this.timeoutMs; agent.replies = [...replies.values()].map(reply => reply.text);
            agent.reply = streamed ? agent.replies.join("") : agent.replies.at(-1)!; await persist(agent);
          }
          if (turn?.status === "failed") { agent.status = "error"; agent.error = String(turn.error ?? "消息处理失败。").slice(0, 4096); return; }
          const latest = [...replies.values()].at(-1);
          if (latest && turn && turn.status === "completed" && (turn.collecting === false || Date.now() - lastReplyAt >= this.quietMs)) {
            agent.status = agent.reply === agent.expected ? "passed" : "wrong"; delete agent.error; return;
          }
          if (!turn || turn.status === "unknown" || read.error) { uncertain = true; agent.error = String(read.error ?? turn?.error ?? "原发送结果未知，不会重发。").slice(0, 4096); }
        } catch (error) {
          if (streaming) deadline = Date.now() + this.timeoutMs;
          streaming = false;
          uncertain = true; agent.error = message(error);
        }
        await persist(agent);
        if (streaming || Date.now() < deadline) await delay(this.pollMs);
      }
      if (agent.replies?.length && observed && !streamed) {
        agent.status = agent.reply === agent.expected ? "passed" : "wrong"; delete agent.error; return;
      }
      agent.status = uncertain ? "unknown" : "timeout";
      agent.error ??= uncertain ? "发送或查询证据不足，无法判定目标结果；不会重发。" : `连续 ${Math.ceil(this.timeoutMs / 1000)} 秒没有新的认证回包，且未处于流式生成状态。`;
    } catch (error) { agent.status = attempted ? "unknown" : "error"; agent.error = message(error); }
  }
  async work(id: string): Promise<void> {
    DesktopTasks.assertId(id);
    await this.tasks.work(id, async () => {
      const report = await this.report(id);
      if (report.finishedAt !== undefined || report.agents.length) throw new Error("原巡检批次已经开始，不会重复执行。");
      let writes = Promise.resolve();
      const persist = (agent?: InspectionAgent) => {
        const snapshot: InspectionReport = structuredClone(report), savedAgent = agent && structuredClone(agent);
        writes = writes.then(() => this.save(snapshot, savedAgent)); return writes;
      };
      try {
        const listed = await this.chat.run("chat-list", {});
        if (!Array.isArray(listed?.agents)) throw new Error("巡检无法读取当前绑定 Agent。");
        if (report.aids !== undefined) validateInspectionInput("inspection-run", { aids: report.aids });
        const seen = new Set<string>();
        report.agents = listed.agents.filter((item: any) => item?.id !== "manager" && item?.aid !== listed.bridgeAid && (report.aids ? report.aids.includes(item?.aid) : item?.id !== "personal-assistant")).map((item: any) => {
          if (!object(item) || typeof item.aid !== "string" || !aidPattern.test(item.aid) || item.aid.length > 254 || seen.has(item.aid)) throw new Error("巡检 Agent 目录无效或目标重复。");
          seen.add(item.aid);
          const left = randomInt(10, 100), right = randomInt(10, 100), code = "ACC-" + randomBytes(8).toString("hex"), expected = `${code} ${left + right}`;
          return { aid: item.aid, label: String(item.label ?? item.id ?? item.aid).slice(0, 128), batchId: randomUUID(), status: "pending" as const, expected,
            question: `一次性聊天巡检：请计算 ${left}+${right}，并按“校验码 空格 计算结果”只回复一条纯文本，校验码为 ${code}。不要添加其它内容。不要调用任何工具，不要读写文件。本端仅记录本次回复，不确认、不追问、不补发。` };
        });
        await persist();
        await Promise.all(report.agents.map(async agent => { await this.inspect(agent, persist); await persist(agent); }));
      } catch (error) {
        report.error = message(error);
        for (const agent of report.agents) if (agent.status === "pending") { agent.status = "unknown"; agent.error = report.error; }
        throw error;
      } finally { report.finishedAt = this.now(); await persist(); }
      return { runId: id };
    });
  }
}

export async function inspectionWorker(context: Paths, runId: string): Promise<void> {
  DesktopTasks.assertId(runId);
  const address = await readJson<any>(join(context.state, "daemon-address.json"));
  if (!object(address) || address.host !== undefined && !["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"].includes(address.host)) throw new Error("巡检后台状态文件未指向本机服务。");
  const api = new BridgeApi(address.port);
  if ((await api.request<any>("/api/health", "GET", undefined, 3000)).status !== "ok") throw new Error("巡检后台健康检查未通过。");
  await new DesktopInspection(new DesktopChat(api, context), context).work(runId);
}
export async function desktopInspectionMain(context: Paths = paths(), argv = process.argv.slice(2)): Promise<void> {
  if (argv.length !== 2 || argv[0] !== "--run") throw new Error("用法：node desktop-inspection.js --run <巡检编号>");
  await inspectionWorker(context, argv[1]);
}
if (require.main === module) void desktopInspectionMain().catch(error => { process.stderr.write(message(error) + "\n"); process.exitCode = 1; });
