import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { AutomaticSetup, DesktopSelection, hasHermesBackend, SetupOptions } from "./automatic";
import { aidPattern, Api, BridgeApi, isValidOnboardingProgress, Journal, officeIds, Paths, readJson, saveJson } from "./common";
import { installNpmBackend, npmInstallOptions } from "./npm-install";
import { WindowsBridge } from "./windows";
import { DesktopTasks, Task } from "./desktop-tasks";
import { DesktopChat, validateChatInput } from "./desktop-chat";
import { DesktopNetwork, validateNetworkInput } from "./desktop-network";
import { DesktopInspection, validateInspectionInput } from "./desktop-inspection";

export interface DesktopAgent { id: string; label: string; detected: boolean; executablePath?: string; aid?: string; status?: string; existingAids?: string[]; error?: string; }
export interface DesktopInput extends SetupOptions { noAutostart?: boolean; agents?: Record<string, DesktopSelection & { executablePath?: string }>; }
const labels: Record<string, string> = { workbuddy: "WorkBuddy", qwenwork: "千问", doubao: "豆包", dsh: "DeepSeek Harness", chatgpt: "ChatGPT（Codex）", zcode: "ZCode", hermes: "Hermes", "dsh-chrome": "DSH Chrome", "feishu-desktop": "飞书桌面" };
const operations = ["status", "scan", "start", "stop", "restart", "setup", "onboard", "task", "cancel", "autostart"];
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
export function validateDesktopInput(operation: string, value: unknown): Record<string, any> {
  if (operation.startsWith("chat-")) return validateChatInput(operation, value);
  if (operation.startsWith("network-")) return validateNetworkInput(operation, value);
  if (operation.startsWith("inspection-")) return validateInspectionInput(operation, value);
  if (!operations.includes(operation)) throw new Error("未知桌面维护操作：" + operation);
  if (!object(value)) throw new Error("输入必须是 JSON 对象。");
  const allowed = operation === "onboard" ? ["bridgeAid", "ownerAid", "agents", "noDesktopRestart"] : operation === "setup" ? ["noAutostart"] : ["task", "cancel"].includes(operation) ? ["taskId"] : operation === "autostart" ? ["enabled"] : [];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("包含不支持的桌面维护参数。");
  if (["task", "cancel"].includes(operation)) DesktopTasks.assertId(value.taskId);
  if (operation === "autostart" && typeof value.enabled !== "boolean") throw new Error("enabled 必须是布尔值。");
  if (operation === "setup" && value.noAutostart !== undefined && typeof value.noAutostart !== "boolean") throw new Error("noAutostart 必须是布尔值。");
  if (operation === "onboard") {
    for (const key of ["bridgeAid", "ownerAid"]) if (value[key] !== undefined && (typeof value[key] !== "string" || !aidPattern.test(value[key]))) throw new Error("管理员或 Owner AID 格式无效。");
    if (typeof value.noDesktopRestart !== "boolean") throw new Error("noDesktopRestart 必须是布尔值。");
    if (!object(value.agents)) throw new Error("agents 必须是显式选择的客户端对象。");
    for (const [id, choice] of Object.entries(value.agents)) {
      if (!officeIds.includes(id) || id === "dsh-chrome" || !object(choice) || Object.keys(choice).some(key => !["mode", "aid", "executablePath"].includes(key))
        || !["create", "bind", "skip"].includes(choice.mode) || choice.aid !== undefined && (typeof choice.aid !== "string" || !aidPattern.test(choice.aid))
        || choice.mode === "bind" && !choice.aid || choice.mode === "skip" && (choice.aid !== undefined || choice.executablePath !== undefined)
        || choice.executablePath !== undefined && (typeof choice.executablePath !== "string" || !choice.executablePath.trim() || choice.executablePath.includes("\0"))) throw new Error("桌面 Agent 选择无效：" + id);
    }
  }
  return value;
}
export async function readDesktopInput(input: Readable): Promise<unknown> {
  const chunks: Buffer[] = []; let length = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); length += buffer.length;
    if (length > 1024 * 1024) throw new Error("桌面维护输入不得超过 1 MiB。");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  try { return text ? JSON.parse(text) : {}; } catch { throw new Error("桌面维护输入不是有效 JSON。"); }
}

export class DesktopMaintenance {
  readonly tasks: DesktopTasks;
  constructor(readonly context: Paths, readonly log: Journal, readonly windows = new WindowsBridge(context, log), readonly platform = process.platform) {
    this.tasks = new DesktopTasks(context, log);
  }
  async api(signal?: AbortSignal): Promise<BridgeApi | undefined> {
    if (this.platform !== "win32") return undefined;
    const address = await this.windows.address(); if (!address) return undefined;
    const api = new BridgeApi(address.port, signal), health = await api.request<any>("/api/health", "GET", undefined, 3000);
    if (health.status !== "ok") throw new Error("后台健康检查未通过。");
    return api;
  }
  async scan(api?: Api): Promise<DesktopAgent[]> {
    let plugins: any[] = [], available: any[] = [], bindings: Record<string, string> = {}, managed: string[] = [], sharedError: string | undefined;
    if (api) {
      try { const result = await api.request<any>("/api/plugins"); if (!Array.isArray(result.plugins)) throw new Error("插件列表无效。"); plugins = result.plugins; }
      catch (error) { sharedError = String(error); this.log.error(error); }
      try { const result = await api.request<any>("/api/agents/availability"); if (!Array.isArray(result.agents)) throw new Error("客户端可用性列表无效。"); available = result.agents; }
      catch (error) { sharedError = [sharedError, String(error)].filter(Boolean).join("；"); this.log.error(error); }
      try {
        const identities = await api.request<any>("/api/plugins/aun/identities"), listed = await api.command<any>(["list"]);
        if (!object(identities.bindings) || !Array.isArray(identities.groups?.muAgentBridge) || !Array.isArray(listed.data?.aids)) throw new Error("本地身份列表无效。");
        bindings = identities.bindings;
        managed = identities.groups.muAgentBridge.filter((aid: unknown) => typeof aid === "string" && aidPattern.test(aid) && listed.data.aids.includes(aid) && !bindings[aid]);
      } catch (error) { sharedError = [sharedError, String(error)].filter(Boolean).join("；"); this.log.error(error); }
    }
    const agents: DesktopAgent[] = [];
    for (const id of [...officeIds, "feishu-desktop"]) {
      const plugin = plugins.find(item => item.id === id), agent: DesktopAgent = { id, label: labels[id] ?? id, detected: !!available.find(item => item.id === id)?.available, status: plugin?.status, existingAids: [...managed] };
      const errors: string[] = sharedError ? [sharedError] : [];
      let config: any = {};
      if (plugin && api) try { config = await api.request<any>("/api/plugins/" + id + "/config"); if (!object(config)) throw new Error("插件配置无效。"); }
      catch (error) { errors.push(String(error)); config = {}; this.log.error(error); }
      if (this.platform === "win32") {
        try {
          const executable = await this.windows.findExecutable(id, typeof config.executablePath === "string" ? config.executablePath : undefined);
          if (executable) { agent.executablePath = executable; agent.detected = true; }
          if (id === "hermes" && hasHermesBackend(this.context, config)) agent.detected = true;
        } catch (error) { errors.push(String(error)); this.log.error(error); }
      }
      const aids = Object.keys(bindings).filter(aid => aidPattern.test(aid) && bindings[aid] === id);
      if (aids.length === 1) agent.aid = aids[0];
      if (aids.length > 1) errors.push("客户端存在多个 AID 关联，请在管理页核对。");
      if (["dsh-chrome", "feishu-desktop"].includes(id)) agent.status = "manual-only";
      if (errors.length) { agent.error = errors.join("；"); if (!agent.detected) agent.status = "unknown"; }
      agents.push(agent);
    }
    return agents;
  }
  async autostart(): Promise<boolean> {
    for (const name of ["aba", "mab"]) {
      const content = await this.windows.taskXml(name);
      if (!content) continue;
      this.windows.assertTask(content, name);
      if (!/<Enabled>\s*false\s*<\/Enabled>/i.test(content)) return true;
    }
    return false;
  }
  async status() {
    let api: BridgeApi | undefined, error: string | undefined;
    try { api = await this.api(); } catch (cause) { error = String(cause); this.log.error(cause); }
    const progress = await readJson<any>(join(this.context.state, "installer-onboarding.json"), undefined);
    if (progress !== undefined && !isValidOnboardingProgress(progress)) throw new Error("自动安装进度文件无效，已保留原文件。");
    const task = await this.tasks.latest();
    let bindings: Record<string, string> = {}, bridgeAid: string | undefined = progress?.bridgeAid, ownerAid: string | undefined = progress?.ownerAid;
    if (api) try {
      const identities = await api.request<any>("/api/plugins/aun/identities", "GET", undefined, 3000);
      if (object(identities.bindings)) bindings = identities.bindings;
      const managers = Object.keys(bindings).filter(aid => aidPattern.test(aid) && bindings[aid] === "manager");
      if (!bridgeAid && managers.length === 1) {
        bridgeAid = managers[0];
        const ownership = await api.command<any>(["ownership", bridgeAid]);
        if (typeof ownership.data?.declaredOwner === "string" && aidPattern.test(ownership.data.declaredOwner)) ownerAid = ownership.data.declaredOwner;
      }
    } catch (cause) { error = [error, String(cause)].filter(Boolean).join("；"); this.log.error(cause); }
    const agents = [...officeIds, "feishu-desktop"].map(id => {
      const saved = progress?.agents?.[id], label = labels[id] ?? id;
      const aids = Object.keys(bindings).filter(aid => aidPattern.test(aid) && bindings[aid] === id);
      const aid = aids.length === 1 ? aids[0] : saved?.aid;
      return { id, label, detected: false, ...(aid ? { aid } : {}), ...(saved?.status ? { status: saved.status } : {}), existingAids: [] as string[] };
    });
    let autostart = false, autostartAvailable = this.platform === "win32";
    if (autostartAvailable) try { autostart = await this.autostart(); }
    catch (cause) { autostartAvailable = false; error = [error, String(cause)].filter(Boolean).join("；"); this.log.error(cause); }
    const data = { installed: existsSync(this.context.cli) && existsSync(join(this.context.install, "bundle.json")), running: !!api,
      bridgeAid, ownerAid, agents, task, autostart, autostartAvailable,
      logPath: this.log.file, webUrl: api ? "http://127.0.0.1:" + api.port + "/abweb/" : undefined, error,
      supported: this.platform === "win32" };
    return data;
  }
  async run(operation: string, raw: unknown): Promise<any> {
    const input = validateDesktopInput(operation, raw);
    if (operation.startsWith("chat-")) {
      const api = await this.api(); if (!api) throw new Error("后台未运行，请先启动后台再聊天。");
      return new DesktopChat(api, this.context).run(operation, input);
    }
    if (operation.startsWith("network-")) {
      let api: BridgeApi | undefined;
      if (operation === "network-start") api = await this.api();
      return new DesktopNetwork(api, this.context).run(operation, input);
    }
    if (operation.startsWith("inspection-")) {
      let api: BridgeApi | undefined;
      if (["inspection-run", "inspection-tick"].includes(operation)) {
        try { api = await this.api(); } catch (error) { this.log.error(error); }
      }
      const chat = api ? new DesktopChat(api, this.context) : { run: async () => { throw new Error("后台未运行，请先启动后台再执行巡检。"); } };
      return new DesktopInspection(chat, this.context).run(operation, input);
    }
    if (operation === "status") return this.status();
    if (operation === "scan") { let api: Api | undefined; try { api = await this.api(); } catch (error) { this.log.error(error); } return { agents: await this.scan(api) }; }
    if (operation === "task") return { task: await this.tasks.get(input.taskId) };
    if (this.platform !== "win32") throw new Error("桌面维护修改操作目前仅支持 Windows。");
    if (operation === "cancel") return { task: await this.tasks.cancel(input.taskId) };
    if (["setup", "onboard"].includes(operation)) {
      if (operation === "onboard" && !await this.api()) throw new Error("后台未运行，请先安装或启动后台。");
      return { task: await this.tasks.start(operation as "setup" | "onboard", input) };
    }
    return this.tasks.exclusive(async () => {
      if (operation === "autostart") {
        if (input.enabled) await this.windows.registerTask();
        else {
          const commands: string[][] = [];
          for (const name of ["aba", "mab"]) { const content = await this.windows.taskXml(name); if (content) { this.windows.assertTask(content, name); commands.push(["/Delete", "/TN", name, "/F"]); } }
          await this.windows.changeTasks(commands);
        }
        const enabled = await this.autostart();
        if (enabled !== input.enabled) throw new Error("登录启动任务回读与设置不一致。");
        const path = join(this.context.user, "paths.json"); await saveJson(path, { ...await readJson<any>(path, {}), autostart: enabled });
        return { enabled, autostart: enabled };
      }
      if (["stop", "restart"].includes(operation)) await this.windows.stop();
      if (["start", "restart"].includes(operation)) { if (operation === "restart" || !await this.api()) await this.windows.start(); }
      return this.status();
    });
  }
  async work(operation: "setup" | "onboard", input: DesktopInput, wizard: import("./automatic").Wizard): Promise<unknown> {
    validateDesktopInput(operation, input);
    if (operation === "setup") {
      const options = { ...npmInstallOptions([]), noAutostart: input.noAutostart ?? false };
      const result = await installNpmBackend(this.context, this.context.install, options, this.log, wizard);
      if (result.pluginFailures.length) throw new Error("后台已准备，部分插件更新失败：" + result.pluginFailures.join("；"));
      return { version: result.version };
    }
    const api = await this.api(wizard.signal); if (!api) throw new Error("后台未运行，未创建身份。");
    const options: SetupOptions = { ...input, selectedAgentIds: Object.keys(input.agents ?? {}), noDesktopRestart: input.noDesktopRestart ?? true };
    const executablePaths = new Map<string, string>();
    for (const [id, choice] of Object.entries(input.agents ?? {})) if (choice.executablePath !== undefined) {
      const actual = await this.windows.findExecutable(id, choice.executablePath);
      if (!actual || resolve(actual).toLowerCase() !== resolve(choice.executablePath).toLowerCase()) throw new Error("指定的客户端主程序未通过核验：" + id);
      executablePaths.set(id, actual);
    }
    const find = (id: string, configured?: string) => this.windows.findExecutable(id, executablePaths.get(id) ?? configured);
    const result = await new AutomaticSetup(api, this.context, this.log, wizard, find, options).run();
    if (!result.completed) throw new Error("部分客户端配置未完成：" + (result.failures ?? []).join("；"));
    return result;
  }
}
export async function desktopMain(context: Paths, log: Journal, operation: string | undefined): Promise<void> {
  try {
    const data = await new DesktopMaintenance(context, log).run(operation ?? "status", await readDesktopInput(process.stdin));
    process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: true, message: "操作完成。", data }) + "\n");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error); log.error(error);
    process.stderr.write(message + "\n"); process.stdout.write(JSON.stringify({ protocolVersion: 1, ok: false, message, data: {} }) + "\n"); process.exitCode = 1;
  }
}

