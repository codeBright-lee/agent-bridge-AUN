import { randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { aidPattern, Api, BridgeApi, isValidOnboardingProgress, Journal, officeIds, Paths, pause, readJson, saveJson } from "./common";

export interface IdentitySelection { bridgeAid: string; ownerAid: string; }
export interface IdentityInput extends IdentitySelection { locked: boolean; }
export interface DesktopSelection { mode: "create" | "bind" | "skip"; aid?: string; }
export interface DesktopInput { id: string; label: string; aid: string; existingAids: string[]; }
export interface SetupOptions { bridgeAid?: string; ownerAid?: string; agents?: Record<string, DesktopSelection>; }
export interface Wizard {
  signal: AbortSignal;
  status(message: string): void;
  progress(step: SetupStep): void;
  ask(message: string, initial?: string, confirm?: boolean): Promise<string>;
  identity?(initial: IdentityInput): Promise<IdentitySelection>;
  desktop?(input: DesktopInput): Promise<DesktopSelection>;
}
export interface SetupStep { id: string; label: string; status: "pending" | "running" | "done" | "preserved" | "failed" | "skipped"; detail: string; error?: string; }
interface Progress { schemaVersion: number; ownerAid: string; bridgeAid: string; agents: Record<string, { aid?: string; status: string; mode?: DesktopSelection["mode"] }>; completed: boolean; failures?: string[]; }
class OwnershipError extends Error {}
export function newAgentAid(id: string): string { return `${id === "workbuddy" ? "wb" + randomInt(10000, 100000) : id === "qwenwork" ? "qw" + randomInt(10000, 100000) : id + "-" + randomUUID().replace(/-/g, "").slice(0, 12)}.agentid.cn`; }
export class AutomaticSetup {
  constructor(readonly api: Api, readonly context: Paths, readonly log: Journal, readonly ui: Wizard, readonly findExecutable: (id: string, configured?: string) => Promise<string | undefined>, readonly options: SetupOptions = {}) {}
  private validateOptions(): void {
    if (!this.options || typeof this.options !== "object" || Array.isArray(this.options)) throw new Error("安装选项无效，尚未创建身份。");
    for (const field of ["bridgeAid", "ownerAid"] as const) if (this.options[field] !== undefined && (typeof this.options[field] !== "string" || !aidPattern.test(this.options[field]!))) throw new Error("管理员或 Owner AID 格式无效，尚未创建身份。");
    if (this.options.agents !== undefined && (!this.options.agents || typeof this.options.agents !== "object" || Array.isArray(this.options.agents))) throw new Error("桌面身份选项无效，尚未创建身份。");
    for (const [id, choice] of Object.entries(this.options.agents ?? {})) {
      if (!officeIds.includes(id) || id === "dsh-chrome") throw new Error(`不支持自动配置客户端：${id}`);
      this.validateDesktop(choice);
    }
  }
  private validateDesktop(choice: DesktopSelection): void {
    if (!choice || typeof choice !== "object" || Array.isArray(choice) || !["create", "bind", "skip"].includes(choice.mode)
      || choice.aid !== undefined && (typeof choice.aid !== "string" || !aidPattern.test(choice.aid)) || choice.mode === "bind" && !choice.aid || choice.mode === "skip" && choice.aid !== undefined) throw new Error("桌面身份选择无效，尚未创建或关联身份。");
  }
  private async localIdentities(): Promise<{ aids: string[]; managedAids: string[]; bindings: Record<string, string> }> {
    const [listed, identities] = await Promise.all([this.api.command<any>(["list"]), this.identities("读取本机可管理身份")]);
    const data = listed.data, managedAids = identities.groups?.muAgentBridge;
    if (!data || !Array.isArray(data.aids) || !data.aids.every((aid: unknown) => typeof aid === "string" && aidPattern.test(aid)) || !data.bindings || typeof data.bindings !== "object" || Array.isArray(data.bindings)
      || !Object.entries(data.bindings).every(([aid, id]) => aidPattern.test(aid) && typeof id === "string")) throw new Error("本机 AUN 身份列表无效，未创建或关联身份。");
    if (!Array.isArray(managedAids) || !managedAids.every(aid => typeof aid === "string" && aidPattern.test(aid))) throw new Error("本工程创建账本身份列表无效，未创建或关联身份。");
    return { ...data, managedAids: managedAids.filter(aid => data.aids.includes(aid)) };
  }
  private async identities(stage: string, api: Api = this.api): Promise<{ bindings?: Record<string, string>; bindingTimes?: Record<string, string>; groups?: { muAgentBridge?: string[] } }> {
    const path = "/api/plugins/aun/identities", started = Date.now();
    this.log.write(`读取 AUN 身份关联开始：阶段=${stage}；接口=GET ${path}`);
    try {
      const result = await api.request<{ bindings?: Record<string, string>; bindingTimes?: Record<string, string>; groups?: { muAgentBridge?: string[] } }>(path);
      this.log.write(`读取 AUN 身份关联完成：阶段=${stage}；耗时=${Date.now() - started}ms；关联数=${Object.keys(result.bindings ?? {}).length}`);
      return result;
    } catch (error) {
      this.log.write(`读取 AUN 身份关联失败：阶段=${stage}；耗时=${Date.now() - started}ms；错误类型=${error instanceof Error ? error.name : typeof error}`);
      throw error;
    }
  }
  async owner(aid: string, owner: string, timeout = aid === owner ? 120_000 : 0): Promise<void> {
    const started = Date.now(); let errors = 0;
    for (;;) {
      this.ui.signal.throwIfAborted();
      let data: any;
      try { data = (await this.api.command<any>(["ownership", aid])).data; errors = 0; }
      catch (error) { if (++errors >= 5) throw error; this.log.write(`审批读取暂时失败：${String(error)}`); }
      if (data) {
        if (data.type !== "agent" || data.declaredOwner !== owner) throw new OwnershipError(`身份 ${aid} 的 Owner 声明已改变，已停止自动配置。`);
        const snapshot = data.ownership;
        // AUN 命令已校验签名和归属档案有效期，不因 SDK 复用有效缓存拒绝共识。
        if (snapshot.status === "consensus" && snapshot.owner_aid === owner) return;
        if (snapshot.status !== "single_sided") throw new OwnershipError(`身份 ${aid} 尚未获得目标 Owner 批准：${JSON.stringify(snapshot)}`);
      }
      if (timeout && Date.now() - started > timeout) throw new Error(aid === owner
        ? `身份 ${aid} 的自身 Owner 确认超时，请检查 AUN 插件更新和服务状态后重试；原身份已保留。`
        : `等待 ${aid} 的审批超时，重开向导可继续原身份。`);
      this.ui.status(aid === owner ? `正在确认 ${aid} 的自身 Owner 共识，确认后自动继续。` : `等待 Owner ${owner} 批准 ${aid}，批准后自动继续。`);
      await pause(3000);
    }
  }
  async bind(aid: string, id: string): Promise<{ written: boolean; bindingTime?: string }> {
    const { bindings = {} } = await this.identities(`关联 ${id} 前检查`);
    const existing = Object.keys(bindings).filter(a => bindings[a] === id);
    if (existing.length > 1 || existing.length === 1 && existing[0] !== aid) throw new Error(`客户端 ${id} 已有其它用户关联，保留现状：${existing.join("、")}`);
    if (bindings[aid] && bindings[aid] !== id) throw new Error(`身份 ${aid} 已关联其它客户端，未自动改绑。`);
    if (bindings[aid] !== id) await this.api.request(`/api/plugins/${id}/aid`, "PATCH", { aid });
    const actual = await this.identities(`关联 ${id} 后核验`);
    if (actual.bindings?.[aid] !== id) throw new Error(`身份 ${aid} 的关联回读不一致。`);
    return { written: bindings[aid] !== id, bindingTime: actual.bindingTimes?.[aid] };
  }
  private async rollbackBinding(aid: string, id: string, receipt: { written: boolean; bindingTime?: string }): Promise<void> {
    if (!receipt.written) return;
    const api = this.api instanceof BridgeApi ? new BridgeApi(this.api.port, AbortSignal.timeout(10_000)) : this.api;
    const current = await this.identities(`回滚 ${id} 前检查`, api);
    if (!receipt.bindingTime || current.bindings?.[aid] !== id || current.bindingTimes?.[aid] !== receipt.bindingTime) { this.log.write(`保留 ${aid} 的当前关联：绑定时间或客户端已改变，未回滚。`); return; }
    await api.request("/api/plugins/aun/unbind", "POST", { aid });
    const actual = await this.identities(`回滚 ${id} 后核验`, api);
    if (actual.bindings?.[aid] === id && actual.bindingTimes?.[aid] === receipt.bindingTime) throw new Error(`身份 ${aid} 的关联回滚回读不一致。`);
    this.log.write(`已回滚本次未通过归属核验的关联：${aid} -> ${id}。`);
  }
  private async verifyBinding(aid: string, id: string, receipt: { written: boolean; bindingTime?: string }): Promise<void> {
    try {
      const ownership = (await this.api.command<any>(["ownership", aid])).data;
      if (!ownership || typeof ownership.declaredOwner !== "string" || !aidPattern.test(ownership.declaredOwner)) throw new OwnershipError(`身份 ${aid} 的 Owner 声明无效，已停止配置。`);
      await this.owner(aid, ownership.declaredOwner, 120_000);
    } catch (error) {
      try { await this.rollbackBinding(aid, id, receipt); } catch (rollbackError) { this.log.error(rollbackError); }
      throw error;
    }
  }
  async initialize(id: string): Promise<void> {
    const current = (await this.api.request<any>("/api/plugins")).plugins.find((p: any) => p.id === id);
    if (current?.status === "ready") {
      if (id !== "workbuddy") return;
      const health = await this.api.request<any>("/api/plugins/workbuddy/health");
      if (health.status === "ready" && health.details?.transport === "cdp") { this.log.write("WorkBuddy CDP 已就绪，复用现有连接。"); return; }
    }
    const config = await this.api.request<any>(`/api/plugins/${id}/config`);
    const executablePath = await this.findExecutable(id, config.executablePath);
    let needsStart = current?.status !== "ready";
    if (id === "workbuddy" && (current?.status !== "ready" || config.transport !== "cdp")) {
      const confirmed = await this.ui.ask("WorkBuddy 需要切换为 CDP；这会关闭并重新打开 WorkBuddy。请先保存工作，是否继续？", "", true);
      if (confirmed !== "yes") throw new Error("用户取消 WorkBuddy 重启，身份进度已保留。");
      await this.api.request("/api/plugins/workbuddy/stop", "POST");
      await this.api.request("/api/plugins/workbuddy/config", "PATCH", { transport: "cdp", ...(executablePath ? { executablePath } : {}) });
      await this.api.request("/api/plugins/workbuddy/restart-desktop", "POST");
      needsStart = false;
    } else if (executablePath && executablePath.toLowerCase() !== String(config.executablePath ?? "").toLowerCase()) {
      await this.api.request(`/api/plugins/${id}/config`, "PATCH", { executablePath }); needsStart = true;
    }
    if (needsStart) {
      this.log.write(`启动 ${id}：程序=${executablePath ?? config.executablePath ?? "后台自动查找"}；自动启动=${config.autoStart !== false}；CDP端口=${config.localCdpPort ?? (id === "chatgpt" ? 9230 : "默认")}。`);
      try { await this.api.request(`/api/plugins/${id}/start`, "POST"); }
      catch (error) {
        if (id !== "chatgpt") throw error;
        throw new Error(`ChatGPT（Codex）桌面连接未就绪。调试地址：http://127.0.0.1:${config.localCdpPort ?? 9230}/json；程序：${executablePath ?? config.executablePath ?? "后台自动查找"}。请检查客户端能否正常打开及 ABWeb 中的程序路径、CDP 配置；保存工作后再重试此项。其余办公 Agent 会继续配置。`, { cause: error });
      }
    }
    const actual = (await this.api.request<any>("/api/plugins")).plugins.find((p: any) => p.id === id);
    if (actual?.status !== "ready") throw new Error(`客户端 ${id} 尚未就绪：${actual?.message ?? actual?.status ?? "未返回状态"}`);
  }
  async run(): Promise<Progress> {
    this.ui.progress({ id: "bridge", label: "Bridge 身份与审批", status: "running", detail: "准备创建或恢复身份，等待 Owner 批准。" });
    const file = join(this.context.state, "installer-onboarding.json");
    this.validateOptions();
    let state = await readJson<Progress | undefined>(file, undefined);
    if (state !== undefined && !isValidOnboardingProgress(state)) throw new Error("自动安装进度文件无效，已保留原文件并停止。");
    let local = await this.localIdentities();
    const existing = Object.keys(local.bindings).filter(aid => local.bindings[aid] === "manager");
    if (existing.length > 1) throw new Error("本机存在多个 Bridge 管理身份，请先在 ABWeb 核对。");
    const managerAid = existing[0];
    if (state !== undefined) {
      if (this.options.bridgeAid !== undefined && this.options.bridgeAid !== state.bridgeAid || this.options.ownerAid !== undefined && this.options.ownerAid !== state.ownerAid) throw new Error("指定身份或 Owner 与原安装进度不同，未转移归属。");
      for (const [id, choice] of Object.entries(this.options.agents ?? {})) {
        const saved = state.agents[id];
        if (saved && ((saved.mode ?? (saved.status === "skipped" ? "skip" : "create")) !== choice.mode || choice.aid !== undefined && choice.aid !== saved.aid)) throw new Error(`客户端 ${id} 的选择与原安装进度不同，已保留原选择。`);
      }
    }
    const managerOwner = managerAid ? state?.bridgeAid === managerAid ? state.ownerAid : (await this.api.command<any>(["ownership", managerAid])).data.declaredOwner : undefined;
    if (managerAid && (!aidPattern.test(managerOwner ?? "") || state && (state.bridgeAid !== managerAid || state.ownerAid !== managerOwner)
      || this.options.bridgeAid !== undefined && this.options.bridgeAid !== managerAid || this.options.ownerAid !== undefined && this.options.ownerAid !== managerOwner)) throw new Error("指定身份或 Owner 与已有 Bridge 不同，未转移归属。");
    if (state !== undefined) {
      this.log.write(`继续原进度：Bridge ${state.bridgeAid}，Owner ${state.ownerAid}。`);
    } else {
      const bridgeAid = managerAid ?? this.options.bridgeAid ?? newAgentAid("bridge");
      const initial: IdentityInput = { bridgeAid, ownerAid: managerOwner ?? this.options.ownerAid ?? bridgeAid, locked: !!managerAid };
      const selection = managerAid || this.options.bridgeAid !== undefined || this.options.ownerAid !== undefined ? initial
        : this.ui.identity ? await this.ui.identity(initial)
        : { bridgeAid, ownerAid: (await this.ui.ask("请输入 Owner AID；使用管理员自身时无需另一个 AID 批准。", bridgeAid)).trim() };
      this.ui.signal.throwIfAborted();
      if (!selection || typeof selection.bridgeAid !== "string" || !aidPattern.test(selection.bridgeAid) || typeof selection.ownerAid !== "string" || !aidPattern.test(selection.ownerAid)) throw new Error("管理员或 Owner AID 格式无效，尚未创建身份。");
      local = await this.localIdentities();
      if (!managerAid && Object.values(local.bindings).includes("manager")) throw new Error("等待期间 manager 关联已改变，保留现状，尚未创建身份。");
      if (!managerAid && (local.aids.includes(selection.bridgeAid) || local.bindings[selection.bridgeAid])) throw new Error("管理员 AID 已在本机使用，尚未创建身份。");
      state = { schemaVersion: 1, ownerAid: selection.ownerAid, bridgeAid: selection.bridgeAid, agents: {}, completed: false };
      await saveJson(file, state);
    }
    state.completed = false; state.failures = []; await saveJson(file, state);
    this.log.step = "创建 Bridge 与审批";
    this.ui.status(`创建或恢复 Bridge：${state.bridgeAid}`);
    await this.api.command(["create", state.bridgeAid, "--owner", state.ownerAid]);
    await this.owner(state.bridgeAid, state.ownerAid);
    const manager = await this.api.request<any>("/api/plugins/manager/config");
    await this.api.request("/api/plugins/manager/config", "PATCH", { allowedPeers: [...new Set([...(manager.allowedPeers ?? []), state.ownerAid])], allowedAgents: manager.allowedAgents ?? [] });
    await this.api.request("/api/plugins/manager/start", "POST");
    await this.bind(state.bridgeAid, "manager");
    this.ui.progress({ id: "bridge", label: "Bridge 身份与审批", status: "done", detail: `${state.bridgeAid}；Owner 已批准，管理关联已核验。` });
    this.log.step = "自动查找办公 AI";
    this.ui.progress({ id: "discovery", label: "查找办公 AI", status: "running", detail: "正在检查已安装的办公客户端。" });
    this.ui.status("Bridge 已批准，正在自动查找本机办公 AI。");
    const plugins = (await this.api.request<any>("/api/plugins")).plugins as any[];
    const available = (await this.api.request<any>("/api/agents/availability")).agents as any[];
    const detected: any[] = [];
    const failures: string[] = [];
    for (const id of officeIds.filter(id => id !== "dsh-chrome")) {
      try {
        let plugin = plugins.find(p => p.id === id);
        const config = plugin ? await this.api.request<any>(`/api/plugins/${id}/config`) : {};
        const executable = await this.findExecutable(id, config.executablePath);
        if (!available.find(a => a.id === id)?.available && !executable && !(id === "hermes" && existsSync(join(config.hermesHome ?? process.env.HERMES_HOME ?? join(this.context.local, "hermes"), "backend")))) continue;
        if (!plugin) {
          this.ui.status(`检测到 ${id}，正在下载对应插件。`);
          plugin = await this.api.request<any>("/api/plugins/install", "POST", { packageName: `agent-bridge-${id}` }, 600_000);
          if (plugin?.id !== id) throw new Error("安装返回的插件 ID 与请求不一致。");
        }
        detected.push(plugin);
      } catch (error) {
        this.ui.signal.throwIfAborted();
        const detail = this.log.error(error);
        failures.push(`${id}：${detail}`);
        this.ui.progress({ id, label: id, status: "failed", detail: "插件探测或下载未完成，其它客户端继续配置。", error: detail });
      }
    }
    this.log.write(`检测到：${detected.map(p => p.id).join("、") || "没有已安装的办公客户端"}`);
    this.ui.progress({ id: "discovery", label: "查找办公 AI", status: "done", detail: `发现 ${detected.length} 个办公客户端。` });
    for (const plugin of detected) this.ui.progress({ id: plugin.id, label: plugin.displayName, status: "pending", detail: "等待检查关联。" });
    let created = 0, preserved = 0;
    for (const plugin of detected.sort((a, b) => a.id.localeCompare(b.id))) {
      this.ui.signal.throwIfAborted();
      const id: string = plugin.id;
      const report = (status: SetupStep["status"], detail: string, error?: string) => this.ui.progress({ id, label: plugin.displayName, status, detail, error });
      report("running", "正在检查已有 AID 关联。");
      try {
        this.log.step = `自动关联 ${id}`;
        const { bindings = {} } = await this.identities(`自动关联 ${id} 前检查`);
        const existing = Object.keys(bindings).filter(a => bindings[a] === id);
        if (existing.length > 1) throw new Error("客户端已关联多个 AID，未自动改绑。");
        if (existing.length === 1) {
          const saved = state.agents[id];
          if (saved?.mode === "bind" && saved.status === "planned" && saved.aid === existing[0]) await this.verifyBinding(existing[0], id, { written: false });
          state.agents[id] = { aid: existing[0], status: "preserved", mode: state.agents[id]?.aid === existing[0] ? state.agents[id].mode : undefined }; await saveJson(file, state);
          preserved++; this.log.write(`保留已有关联：${existing[0]} -> ${id}`); report("preserved", `${existing[0]}；保留已有关联。`); continue;
        }
        if (state.agents[id]?.status === "preserved") { preserved++; this.log.write("保留用户取消关联后的现状，跳过自动创建。"); report("skipped", "用户已取消原关联，保持现状。" ); continue; }
        if (state.agents[id]?.status === "skipped") { report("skipped", "已选择暂不绑定，保留原选择。"); continue; }
        let entry = state.agents[id];
        let identities = await this.localIdentities();
        if (!entry) {
          const input: DesktopInput = { id, label: plugin.displayName, aid: newAgentAid(id), existingAids: identities.managedAids.filter(aid => aid !== state!.bridgeAid && !identities.bindings[aid] && !Object.values(state!.agents).some(agent => agent.aid === aid)) };
          const choice = this.options.agents?.[id] ?? (this.ui.desktop ? await this.ui.desktop(input) : { mode: "create", aid: input.aid });
          this.ui.signal.throwIfAborted(); this.validateDesktop(choice);
          identities = await this.localIdentities();
          if (choice.mode === "create" && identities.aids.includes(choice.aid ?? input.aid)) throw new Error("新建 AID 已存在，请改选绑定已有身份。");
          entry = state.agents[id] = choice.mode === "skip" ? { mode: "skip", status: "skipped" } : { mode: choice.mode, aid: choice.aid ?? input.aid, status: "planned" };
          await saveJson(file, state);
        }
        if (entry.mode === "skip") { report("skipped", "已选择暂不绑定。"); continue; }
        const aid = entry.aid;
        if (!aid || !aidPattern.test(aid) || aid === state.bridgeAid || Object.entries(state.agents).some(([other, agent]) => other !== id && agent.aid === aid)
          || bindings[aid] || identities.bindings[aid]) throw new Error("客户端 AID 已被使用，未创建或改绑。");
        await this.owner(state.bridgeAid, state.ownerAid);
        if (entry.mode === "bind" && !identities.managedAids.includes(aid)) throw new Error("仅可绑定本工程创建账本内可用的本地身份，未创建或接管外部身份。");
        this.ui.status(`${entry.mode === "bind" ? "绑定已有" : "创建并关联"} ${plugin.displayName}：${aid}`);
        report("running", `${aid}；正在连接桌面客户端。`);
        await this.initialize(id);
        if (entry.mode !== "bind") {
          report("running", `${aid}；正在创建身份，等待 Bridge 批准并关联。`);
          const current = await this.localIdentities();
          if (current.bindings[aid] || Object.values(current.bindings).includes(id)) throw new Error("等待期间客户端或身份已有其它关联，保留现状。");
          const result = await this.api.command<any>(["create", aid, "--owner", state.bridgeAid]);
          const ownership = (await this.api.command<any>(["ownership", aid])).data;
          if (ownership?.type !== "agent" || ownership.declaredOwner !== state.bridgeAid) throw new OwnershipError(`身份 ${aid} 的 Owner 声明已改变，已停止自动配置。`);
          if (result.data?.status === "等待 Owner 确认") await this.api.command(["repair-owner", aid, "--owner", state.bridgeAid]);
          await this.owner(aid, state.bridgeAid, 120_000);
          await this.bind(aid, id);
        } else {
          const current = await this.localIdentities();
          if (!current.managedAids.includes(aid)) throw new Error("本工程本地身份已不可用，未关联。");
          let receipt: Awaited<ReturnType<AutomaticSetup["bind"]>>;
          try { receipt = await this.bind(aid, id); }
          catch (error) { this.log.write(`身份 ${aid} 的关联结果待核验；已保留原计划，续装将重新验签。`); throw error; }
          await this.verifyBinding(aid, id, receipt);
        }
        entry.status = "bound"; await saveJson(file, state); created++;
        this.log.write(`关联完成：${aid} -> ${id}；${entry.mode === "bind" ? "保留原 Owner" : `Owner 为 Bridge ${state.bridgeAid}`}`);
        report("done", `${aid}；已关联${entry.mode === "bind" ? "，保留原 Owner" : "，Owner 为 Bridge"}。`);
      } catch (error) {
        this.ui.signal.throwIfAborted();
        const detail = this.log.error(error);
        report("failed", "本项关联未完成，原 AID 和其它成功项已保留。", detail);
        if (error instanceof OwnershipError) throw error;
        failures.push(`${plugin.displayName}：${detail}`);
      }
    }
    state.completed = failures.length === 0; state.failures = failures; await saveJson(file, state);
    this.ui.status(`${failures.length ? "安装完成，部分关联未完成" : "配置完成"}：Bridge ${state.bridgeAid}；新关联 ${created} 个，保留 ${preserved} 个，关联失败 ${failures.length} 个。${failures.length ? "可以直接完成，或重试未完成项。" : ""}`);
    return state;
  }
}
