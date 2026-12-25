import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { AutomaticSetup, DesktopProcessStop, DesktopSelection, hasHermesBackend, SetupOptions } from "./automatic";
import { aidPattern, Api, BridgeApi, isValidOnboardingProgress, Journal, officeIds, Paths, readJson, saveJson } from "./common";
import { installNpmBackend, npmInstallOptions, updatePlugins } from "./npm-install";
import { WindowsBridge } from "./windows";
import { DesktopOperation, DesktopTasks, Task } from "./desktop-tasks";
import { DesktopChat, validateChatInput } from "./desktop-chat";
import { DesktopNetwork, validateNetworkInput } from "./desktop-network";
import { DesktopInspection, validateInspectionInput } from "./desktop-inspection";
import { DesktopOwner, validateOwnerInput } from "./desktop-owner";
import { DesktopFriends, validateFriendsInput } from "./desktop-friends";

export interface DesktopAgent { id: string; label: string; detected: boolean; bound: boolean; identityPrepared?: boolean; autoBindEligible?: boolean; aids?: string[]; executablePath?: string; aid?: string; status?: string; existingAids?: string[]; connectionStatus?: "ready" | "unavailable" | "unknown"; connectionError?: string; testPassed?: boolean; error?: string; }
export interface DesktopInput extends SetupOptions { pluginId?: string; pluginIds?: string[]; noAutostart?: boolean; autoDiscover?: boolean; agents?: Record<string, DesktopSelection & { executablePath?: string }>; }
const labels: Record<string, string> = { workbuddy: "WorkBuddy", qwenwork: "千问", doubao: "豆包", dsh: "DeepSeek Harness", chatgpt: "ChatGPT（Codex）", zcode: "ZCode", hermes: "Hermes", "dsh-chrome": "DSH Chrome", "feishu-desktop": "飞书桌面" };
const operations = ["status", "scan", "start", "stop", "restart", "ensure-running", "setup", "setup-agent", "plugin-update", "onboard", "task", "cancel", "autostart", "agent-unbind", "agent-connect", "agent-test", "calls-list", "calls-read"];
const reconnectableAgentIds = ["qwenwork", "doubao", "workbuddy", "dsh", "chatgpt", "zcode"];
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
export function validateDesktopInput(operation: string, value: unknown): Record<string, any> {
  if (operation.startsWith("chat-")) return validateChatInput(operation, value);
  if (operation.startsWith("network-")) return validateNetworkInput(operation, value);
  if (operation.startsWith("inspection-")) return validateInspectionInput(operation, value);
  if (operation.startsWith("friends-")) return validateFriendsInput(operation, value);
  if (operation === "owner-repair") return validateOwnerInput(value);
  if (operation === "calls-list" || operation === "calls-read") {
    const field = operation === "calls-list" ? "page" : "id";
    if (!object(value) || Object.keys(value).some(key => key !== field)
      || operation === "calls-list" && value.page !== undefined && (!Number.isSafeInteger(value.page) || value.page < 1)
      || operation === "calls-read" && (typeof value.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.id))) throw new Error("通话记录查询参数无效。");
    return value;
  }
  if (operation === "agent-unbind") {
    if (!object(value) || Object.keys(value).some(key => !["pluginId", "aids"].includes(key))
      || typeof value.pluginId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.pluginId) || value.pluginId === "manager"
      || !Array.isArray(value.aids) || value.aids.length === 0 || value.aids.length > 100 || new Set(value.aids).size !== value.aids.length
      || value.aids.some((aid: unknown) => typeof aid !== "string" || !aidPattern.test(aid))) throw new Error("解除关联参数无效。");
    return value;
  }
  if (["setup-agent", "plugin-update"].includes(operation)) {
    if (!object(value) || Object.keys(value).some(key => key !== "pluginId") || typeof value.pluginId !== "string"
      || operation === "setup-agent" && (!officeIds.includes(value.pluginId) || value.pluginId === "dsh-chrome")
      || operation === "plugin-update" && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.pluginId)) throw new Error("安装单项重试参数无效。");
    return value;
  }
  if (["agent-connect", "agent-test"].includes(operation)) {
    if (!object(value) || Object.keys(value).some(key => !["pluginId", "pluginIds"].includes(key))) throw new Error("桌面 Agent 操作参数无效。");
    if (operation === "agent-test" && value.pluginIds !== undefined) throw new Error("桌面 Agent 操作参数无效，消息测试每次只处理一个客户端。");
    const ids = value.pluginIds ?? (typeof value.pluginId === "string" ? [value.pluginId] : []);
    if (value.pluginIds !== undefined && (!Array.isArray(value.pluginIds) || value.pluginId !== undefined)
      || !ids.length || ids.length > officeIds.length || new Set(ids).size !== ids.length
      || ids.some((id: unknown) => typeof id !== "string" || !officeIds.includes(id) || id === "dsh-chrome" || operation === "agent-connect" && !reconnectableAgentIds.includes(id)))
      throw new Error("桌面 Agent 操作参数无效。");
    return value;
  }
  if (!operations.includes(operation)) throw new Error("未知桌面维护操作：" + operation);
  if (!object(value)) throw new Error("输入必须是 JSON 对象。");
  const allowed = operation === "onboard" ? ["bridgeAid", "ownerAid", "agents", "noDesktopRestart", "autoDiscover", "identitiesOnly"] : operation === "setup" ? ["noAutostart"] : ["task", "cancel"].includes(operation) ? ["taskId"] : operation === "autostart" ? ["enabled"] : [];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("包含不支持的桌面维护参数。");
  if (["task", "cancel"].includes(operation)) DesktopTasks.assertId(value.taskId);
  if (operation === "autostart" && typeof value.enabled !== "boolean") throw new Error("enabled 必须是布尔值。");
  if (operation === "setup" && value.noAutostart !== undefined && typeof value.noAutostart !== "boolean") throw new Error("noAutostart 必须是布尔值。");
  if (operation === "onboard") {
    for (const key of ["bridgeAid", "ownerAid"]) if (value[key] !== undefined && (typeof value[key] !== "string" || !aidPattern.test(value[key]))) throw new Error("管理员或 Owner AID 格式无效。");
    if (typeof value.noDesktopRestart !== "boolean") throw new Error("noDesktopRestart 必须是布尔值。");
    if (value.autoDiscover !== undefined && typeof value.autoDiscover !== "boolean") throw new Error("autoDiscover 必须是布尔值。");
    if (value.identitiesOnly !== undefined && typeof value.identitiesOnly !== "boolean") throw new Error("identitiesOnly 必须是布尔值。");
    if (value.identitiesOnly && (!value.autoDiscover || value.noDesktopRestart !== true)) throw new Error("预创建身份必须使用无重启自动发现。");
    if (!object(value.agents)) throw new Error("agents 必须是显式选择的客户端对象。");
    if (value.autoDiscover && (Object.keys(value.agents).length || value.noDesktopRestart !== true)) throw new Error("自动发现不能混用手工身份选择或重启客户端。");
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
  constructor(readonly context: Paths, readonly log: Journal, readonly windows = new WindowsBridge(context, log), readonly platform = process.platform, readonly stopDesktop?: DesktopProcessStop) {
    this.tasks = new DesktopTasks(context, log);
  }
  private automaticSetup(api: Api, wizard: import("./automatic").Wizard, options: SetupOptions): AutomaticSetup {
    const find = (id: string, configured?: string) => this.windows.findExecutable(id, configured);
    return this.stopDesktop
      ? new AutomaticSetup(api, this.context, this.log, wizard, find, options, this.stopDesktop)
      : new AutomaticSetup(api, this.context, this.log, wizard, find, options);
  }
  async api(signal?: AbortSignal): Promise<BridgeApi | undefined> {
    if (this.platform !== "win32") return undefined;
    const address = await this.windows.address(); if (!address) return undefined;
    const api = new BridgeApi(address.port, signal), health = await api.request<any>("/api/health", "GET", undefined, 3000);
    if (health.status !== "ok") throw new Error("后台健康检查未通过。");
    return api;
  }
  async scan(api?: Api): Promise<DesktopAgent[]> {
    const progress = await readJson<any>(join(this.context.state, "installer-onboarding.json"), undefined);
    if (progress !== undefined && !isValidOnboardingProgress(progress)) throw new Error("自动安装进度文件无效，已保留原文件。");
    let plugins: any[] = [], available: any[] = [], bindings: Record<string, string> = {}, managed: string[] = [], sharedError: string | undefined;
    if (api) {
      try { const result = await api.request<any>("/api/plugins"); if (!Array.isArray(result.plugins)) throw new Error("插件列表无效。"); plugins = result.plugins; }
      catch (error) { sharedError = String(error); this.log.error(error); }
      try { const result = await api.request<any>("/api/agents/availability"); if (!Array.isArray(result.agents)) throw new Error("客户端可用性列表无效。"); available = result.agents; }
      catch (error) { sharedError = [sharedError, String(error)].filter(Boolean).join("；"); this.log.error(error); }
      try {
        const identities = await api.request<any>("/api/plugins/aun/identities");
        if (!object(identities.bindings)) throw new Error("当前身份关联列表无效。");
        bindings = identities.bindings;
        const listed = await api.command<any>(["list"]);
        if (!Array.isArray(identities.groups?.muAgentBridge) || !Array.isArray(listed.data?.aids)) throw new Error("本地身份列表无效。");
        managed = identities.groups.muAgentBridge.filter((aid: unknown) => typeof aid === "string" && aidPattern.test(aid) && listed.data.aids.includes(aid) && !bindings[aid]);
      } catch (error) { sharedError = [sharedError, String(error)].filter(Boolean).join("；"); this.log.error(error); }
    }
    const agents: DesktopAgent[] = [];
    const ids = [...new Set([...officeIds, "feishu-desktop", ...Object.values(bindings).filter(id => typeof id === "string" && id && id !== "manager")])];
    for (const id of ids) {
      const plugin = plugins.find(item => item.id === id), agent: DesktopAgent = { id, label: labels[id] ?? id, bound: false, detected: !!available.find(item => item.id === id)?.available, status: plugin?.status, existingAids: [...managed] };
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
      agent.bound = aids.length > 0; agent.aids = aids;
      if (aids.length === 1) agent.aid = aids[0];
      if (aids.length > 1) errors.push("客户端存在多个 AID 关联，请在管理页核对。");
      const saved = progress?.agents?.[id];
      agent.identityPrepared = !agent.bound && saved?.status === "created" && managed.includes(saved.aid);
      if (agent.identityPrepared) agent.aid = saved.aid;
      agent.testPassed = saved?.aid === agent.aid && saved?.messageTest?.reply === saved?.messageTest?.token && !!saved?.messageTest?.token;
      if (agent.bound && api && plugin) {
        try {
          const health = await api.request<any>(`/api/plugins/${id}/health`);
          const ready = health.status === "ready" && (id !== "workbuddy" || health.details?.transport === "cdp");
          agent.connectionStatus = ready ? "ready" : "unavailable";
          if (!ready) agent.connectionError = health.message ?? health.details?.transport ?? health.status ?? "连接状态未知";
        } catch (error) { agent.connectionStatus = "unknown"; agent.connectionError = String(error); }
      }
      if (!officeIds.includes(id) || id === "dsh-chrome") agent.status = "manual-only";
      if (errors.length) { agent.error = errors.join("；"); if (!agent.detected) agent.status = "unknown"; }
      agent.autoBindEligible = !!api && agent.detected && !agent.bound && !agent.error && officeIds.includes(id) && id !== "dsh-chrome" && !progress?.agents[id];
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
    let bindings: Record<string, string> = {}, bindingsAvailable = false, bridgeAid: string | undefined = progress?.bridgeAid, ownerAid: string | undefined = progress?.ownerAid;
    let ownerEditable = false, ownerTargetLocked = false, ownershipStatus: string | undefined;
    let ownerRepair: Awaited<ReturnType<DesktopOwner["status"]>>;
    if (api) try {
      const identities = await api.request<any>("/api/plugins/aun/identities", "GET", undefined, 3000);
      if (!object(identities.bindings)) throw new Error("当前身份关联列表无效。");
      bindings = identities.bindings; bindingsAvailable = true;
      bridgeAid = undefined; ownerAid = undefined;
      const managers = Object.keys(bindings).filter(aid => aidPattern.test(aid) && bindings[aid] === "manager");
      if (managers.length > 1) throw new Error("存在多个桥接管理员，请先在 ABWeb 核对。");
      if (managers.length === 1) {
        bridgeAid = managers[0];
      }
      if (bridgeAid) {
        ownerAid = undefined;
        const ownership = await api.command<any>(["ownership", bridgeAid]);
        if (typeof ownership.data?.declaredOwner === "string" && aidPattern.test(ownership.data.declaredOwner)) ownerAid = ownership.data.declaredOwner;
        ownershipStatus = ownership.data?.ownership?.status;
        ownerRepair = await new DesktopOwner(api, this.context, this.log).status(bridgeAid);
        if (ownerRepair?.stage === "confirmed" && ownerAid === bridgeAid && ownershipStatus === "consensus" && ownership.data?.ownership?.owner_aid === bridgeAid) ownerRepair = undefined;
        const unlocked = ["unbound", "single_sided"].includes(ownershipStatus ?? "") && ownership.data?.ownership?.lock === "unlocked" && ownership.data.ownership.owner_aid == null;
        ownerTargetLocked = !unlocked && (!!ownerRepair || !!ownerAid && ownerAid !== bridgeAid);
        ownerEditable = ownership.data?.type === "agent" && ["unbound", "single_sided", "consensus"].includes(ownershipStatus ?? "")
          && (unlocked || !ownerRepair || !ownerAid || ownerAid === bridgeAid || ownerAid === ownerRepair.ownerAid);
      }
    } catch (cause) { error = [error, String(cause)].filter(Boolean).join("；"); this.log.error(cause); }
    const agents = [...new Set([...officeIds, "feishu-desktop", ...Object.values(bindings).filter(id => typeof id === "string" && id && id !== "manager")])].map(id => {
      const saved = progress?.agents?.[id], label = labels[id] ?? id;
      const aids = Object.keys(bindings).filter(aid => aidPattern.test(aid) && bindings[aid] === id);
      const identityPrepared = bindingsAvailable && aids.length === 0 && saved?.status === "created" && !bindings[saved.aid];
      const aid = aids.length === 1 ? aids[0] : identityPrepared ? saved.aid : bindingsAvailable ? undefined : saved?.aid;
      return { id, label, detected: false, bound: bindingsAvailable && aids.length > 0, identityPrepared, aids, ...(aid ? { aid } : {}), ...(saved?.status ? { status: saved.status } : {}), existingAids: [] as string[] };
    });
    let autostart = false, autostartAvailable = this.platform === "win32";
    if (autostartAvailable) try { autostart = await this.autostart(); }
    catch (cause) { autostartAvailable = false; error = [error, String(cause)].filter(Boolean).join("；"); this.log.error(cause); }
    const data = { installed: existsSync(this.context.cli) && existsSync(join(this.context.install, "bundle.json")), running: !!api, backendStopped: await this.windows.backendStopped(),
      bridgeAid, ownerAid, ownerEditable, ownerTargetLocked, ownerRepair, ownershipStatus, bindingsAvailable,
      needsInitialization: !!api && bindingsAvailable && !Object.values(bindings).includes("manager") && !progress && (!task || task.operation === "setup" && task.status === "completed"),
      agents, task, autostart, autostartAvailable,
      logPath: this.log.file, webUrl: api ? "http://127.0.0.1:" + api.port + "/abweb/" : undefined, error,
      supported: this.platform === "win32" };
    return data;
  }
  async run(operation: string, raw: unknown): Promise<any> {
    const input = validateDesktopInput(operation, raw);
    if (operation === "calls-list" || operation === "calls-read") {
      const api = await this.api(); if (!api) throw new Error("后台未运行，请先启动后台再查看通话记录。");
      return api.request(operation === "calls-list" ? `/api/calls?page=${input.page ?? 1}` : `/api/calls/${encodeURIComponent(input.id)}`);
    }
    if (operation.startsWith("friends-")) {
      const api = await this.api(); if (!api) throw new Error("后台未运行，请先启动后台再查看好友与申请。");
      return new DesktopFriends(api).run(operation, input);
    }
    if (operation.startsWith("chat-")) {
      const api = await this.api(); if (!api) throw new Error("后台未运行，请先启动后台再聊天。");
      return new DesktopChat(api, this.context).run(operation, input);
    }
    if (operation.startsWith("network-")) {
      let api: BridgeApi | undefined;
      if (["network-start", "network-status"].includes(operation)) api = await this.api();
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
    if (operation === "agent-unbind") return this.tasks.exclusive(async () => {
      const api = await this.api(); if (!api) throw new Error("后台未运行，无法解除关联。");
      const identities = await api.request<any>("/api/plugins/aun/identities");
      if (!object(identities.bindings)) throw new Error("后台关联列表无效。");
      const current = Object.keys(identities.bindings).filter(aid => identities.bindings[aid] === input.pluginId).sort();
      if (JSON.stringify(current) !== JSON.stringify([...input.aids].sort())) throw new Error("客户端关联已变化，请刷新后再操作。");
      const file = join(this.context.state, "installer-onboarding.json");
      let progress = await readJson<any>(file, undefined);
      if (progress !== undefined && !isValidOnboardingProgress(progress)) throw new Error("自动安装进度文件无效，未解除关联。");
      if (!progress && officeIds.includes(input.pluginId)) {
        const managers = Object.keys(identities.bindings).filter(aid => aidPattern.test(aid) && identities.bindings[aid] === "manager");
        if (managers.length === 1) {
          const ownership = (await api.command<any>(["ownership", managers[0]])).data;
          if (ownership?.type !== "agent" || !aidPattern.test(ownership?.declaredOwner ?? "")) throw new Error("管理员归属无法核验，未解除关联。");
          progress = { schemaVersion: 1, bridgeAid: managers[0], ownerAid: ownership.declaredOwner, agents: {}, completed: false };
        }
      }
      for (const aid of input.aids) await api.request("/api/plugins/aun/unbind", "POST", { aid });
      const verified = await api.request<any>("/api/plugins/aun/identities");
      if (!object(verified.bindings) || input.aids.some((aid: string) => verified.bindings[aid])) throw new Error("解除关联回读不一致，请刷新核对。");
      if (progress && officeIds.includes(input.pluginId)) {
        progress.agents[input.pluginId] = { mode: "skip", status: "skipped" };
        await saveJson(file, progress);
      }
      return { pluginId: input.pluginId, aids: input.aids };
    });
    if (operation === "cancel") return { task: await this.tasks.cancel(input.taskId) };
    if (["setup", "setup-agent", "plugin-update", "onboard", "owner-repair", "agent-connect", "agent-test"].includes(operation)) {
      if (operation !== "setup" && !await this.api()) throw new Error("后台未运行，请先安装或启动后台。");
      return { task: await this.tasks.start(operation as DesktopOperation, input) };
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
      if (operation === "ensure-running") await this.windows.ensureRunning();
      else if (["start", "restart"].includes(operation)) { if (operation === "restart" || !await this.api()) await this.windows.start(); }
      return this.status();
    });
  }
  async work(operation: DesktopOperation, input: DesktopInput, wizard: import("./automatic").Wizard): Promise<unknown> {
    validateDesktopInput(operation, input);
    if (operation === "setup") {
      const options = { ...npmInstallOptions([]), noAutostart: input.noAutostart ?? false, noDesktopRestart: true };
      const result = await installNpmBackend(this.context, this.context.install, options, this.log, wizard);
      await new AutomaticSetup(result.api, this.context, this.log, wizard, async () => undefined).renewLegacyAids();
      await new DesktopNetwork(result.api, this.context).renewLegacyIdentity(wizard);
      const state = await this.automaticSetup(result.api, wizard, { identitiesOnly: true, noDesktopRestart: true, deferDesktopConnection: true }).run();
      const failures = [...result.pluginFailures, ...(state.failures ?? [])];
      return { ...state, failures, version: result.version, partial: failures.length > 0,
        message: `后台与身份准备已完成${failures.length ? "；部分插件更新或身份准备未完成，可逐项重试或跳过" : ""}。请选择现在关联的桌面 Agent；未选择的 AID 保留，客户端不会重启。` };
    }
    const api = await this.api(wizard.signal); if (!api) throw new Error("后台未运行，未创建身份。");
    if (operation === "plugin-update") {
      const failures = await updatePlugins(api, wizard, input.pluginId);
      return { failures, partial: failures.length > 0, message: failures.length ? `插件更新未完成：${failures.join("；")}` : `${input.pluginId} 插件更新已完成。` };
    }
    if (operation === "setup-agent") {
      const result = await this.automaticSetup(api, wizard, { selectedAgentIds: [input.pluginId!], identitiesOnly: true, noDesktopRestart: true, deferDesktopConnection: true }).run();
      return { ...result, partial: !result.completed, message: `${input.pluginId} 身份准备已处理；原有 AID、关联和其它客户端保留。` };
    }
    if (operation === "owner-repair") return new DesktopOwner(api, this.context, this.log).repair(input.ownerAid!, wizard);
    if (operation === "agent-connect") {
      const connected: unknown[] = [], failures: string[] = [];
      for (const id of input.pluginIds ?? [input.pluginId!]) {
        try { connected.push(await this.automaticSetup(api, wizard, {}).reconnectBoundAgent(id)); }
        catch (error) { wizard.signal.throwIfAborted(); const detail = this.log.error(error); failures.push(`${id}：${detail}`); }
      }
      return { connected, failures, partial: failures.length > 0,
        message: failures.length ? `重连完成：成功 ${connected.length} 个，失败 ${failures.length} 个；关联均已保留。${failures.join("；")}` : `重连成功：${connected.length} 个桌面 Agent 已连接；连通性消息测试尚未执行。` };
    }
    if (operation === "agent-test") return this.automaticSetup(api, wizard, {}).testBoundAgent(input.pluginId!);
    const options: SetupOptions = { ...input, selectedAgentIds: input.autoDiscover ? undefined : Object.keys(input.agents ?? {}), noDesktopRestart: input.noDesktopRestart ?? true, deferDesktopConnection: true };
    const executablePaths = new Map<string, string>();
    for (const [id, choice] of Object.entries(input.agents ?? {})) if (choice.executablePath !== undefined) {
      const actual = await this.windows.findExecutable(id, choice.executablePath);
      if (!actual || resolve(actual).toLowerCase() !== resolve(choice.executablePath).toLowerCase()) throw new Error("指定的客户端主程序未通过核验：" + id);
      executablePaths.set(id, actual);
    }
    const find = (id: string, configured?: string) => this.windows.findExecutable(id, executablePaths.get(id) ?? configured);
    const result = await new AutomaticSetup(api, this.context, this.log, wizard, find, options, this.stopDesktop).run();
    return { ...result, partial: !result.completed, message: options.identitiesOnly
      ? `身份准备已完成${result.failures?.length ? "；部分身份待核对" : ""}；未执行桌面关联或重启。请在桌面 Agent 页选择“关联并连接”。`
      : `身份发现与关联已完成${result.failures?.length ? "；部分客户端连接待处理" : ""}，可在“桌面 Agent”中确认重启连接并单独执行连通性测试。` };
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
