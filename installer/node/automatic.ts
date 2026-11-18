import { randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { aidPattern, Api, Journal, officeIds, Paths, pause, readJson, saveJson } from "./common";

export interface Wizard {
  signal: AbortSignal;
  status(message: string): void;
  ask(message: string, initial?: string, confirm?: boolean): Promise<string>;
}
interface Progress { schemaVersion: number; ownerAid: string; bridgeAid: string; agents: Record<string, { aid: string; status: string }>; completed: boolean; }
export function newAgentAid(id: string): string { return `${id === "workbuddy" ? "wb" + randomInt(10000, 100000) : id === "qwenwork" ? "qw" + randomInt(10000, 100000) : id + "-" + randomUUID().replace(/-/g, "").slice(0, 12)}.agentid.cn`; }
export class AutomaticSetup {
  constructor(readonly api: Api, readonly context: Paths, readonly log: Journal, readonly ui: Wizard, readonly findExecutable: (id: string, configured?: string) => Promise<string | undefined>) {}
  async owner(aid: string, owner: string, timeout = 0): Promise<void> {
    const started = Date.now(); let errors = 0;
    for (;;) {
      this.ui.signal.throwIfAborted();
      let data: any;
      try { data = (await this.api.command<any>(["ownership", aid])).data; errors = 0; }
      catch (error) { if (++errors >= 5) throw error; this.log.write(`审批读取暂时失败：${String(error)}`); }
      if (data) {
        if (data.type !== "agent" || data.declaredOwner !== owner) throw new Error(`身份 ${aid} 的 Owner 声明已改变，已停止自动配置。`);
        const snapshot = data.ownership;
        if (snapshot.status === "consensus" && snapshot.owner_aid === owner && snapshot.cached === false) return;
        if (snapshot.status !== "single_sided") throw new Error(`身份 ${aid} 尚未获得目标 Owner 批准：${JSON.stringify(snapshot)}`);
      }
      if (timeout && Date.now() - started > timeout) throw new Error(`等待 ${aid} 的审批超时，重开向导可继续原身份。`);
      this.ui.status(`等待 Owner ${owner} 批准 ${aid}，批准后自动继续。`);
      await pause(3000);
    }
  }
  async bind(aid: string, id: string): Promise<void> {
    const { bindings = {} } = await this.api.request<any>("/api/plugins/aun/identities");
    const existing = Object.keys(bindings).filter(a => bindings[a] === id);
    if (existing.length > 1 || existing.length === 1 && existing[0] !== aid) throw new Error(`客户端 ${id} 已有其它用户关联，保留现状：${existing.join("、")}`);
    if (bindings[aid] && bindings[aid] !== id) throw new Error(`身份 ${aid} 已关联其它客户端，未自动改绑。`);
    if (bindings[aid] !== id) await this.api.request(`/api/plugins/${id}/aid`, "PATCH", { aid });
    const actual = await this.api.request<any>("/api/plugins/aun/identities");
    if (actual.bindings?.[aid] !== id) throw new Error(`身份 ${aid} 的关联回读不一致。`);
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
    if (needsStart) await this.api.request(`/api/plugins/${id}/start`, "POST");
    const actual = (await this.api.request<any>("/api/plugins")).plugins.find((p: any) => p.id === id);
    if (actual?.status !== "ready") throw new Error(`客户端 ${id} 尚未就绪：${actual?.message ?? actual?.status ?? "未返回状态"}`);
  }
  async run(): Promise<Progress> {
    const file = join(this.context.state, "installer-onboarding.json");
    let state = await readJson<Progress | undefined>(file, undefined);
    if (state) {
      if (state.schemaVersion !== 1 || !aidPattern.test(state.ownerAid) || !aidPattern.test(state.bridgeAid) || !state.agents || Array.isArray(state.agents)) throw new Error("自动安装进度文件无效，已保留原文件并停止。");
      this.log.write(`继续原进度：Bridge ${state.bridgeAid}，Owner ${state.ownerAid}。`);
    } else {
      const list = await this.api.command<any>(["list"]);
      const bindings = list.data.bindings ?? {};
      const existing = Object.keys(bindings).filter(aid => bindings[aid] === "manager");
      if (existing.length > 1) throw new Error("本机存在多个 Bridge 管理身份，请先在 ABWeb 核对。");
      let bridgeAid = existing[0];
      const defaultOwner = bridgeAid ? (await this.api.command<any>(["ownership", bridgeAid])).data.declaredOwner : (await this.api.command<any>(["default-owner"])).data.owner_aid;
      const ownerAid = (await this.ui.ask("请输入你的 Owner AID；Bridge 创建后会等待你批准。", defaultOwner ?? "")).trim();
      if (!aidPattern.test(ownerAid)) throw new Error("未提供有效的 Owner AID，尚未创建身份。");
      if (bridgeAid && ownerAid !== defaultOwner) throw new Error("输入的 Owner 与已有 Bridge 不同，未转移归属。");
      bridgeAid ??= newAgentAid("bridge");
      state = { schemaVersion: 1, ownerAid, bridgeAid, agents: {}, completed: false };
      await saveJson(file, state);
    }
    this.log.step = "创建 Bridge 与审批";
    this.ui.status(`创建或恢复 Bridge：${state.bridgeAid}`);
    await this.api.command(["create", state.bridgeAid, "--owner", state.ownerAid]);
    await this.owner(state.bridgeAid, state.ownerAid);
    const manager = await this.api.request<any>("/api/plugins/manager/config");
    await this.api.request("/api/plugins/manager/config", "PATCH", { allowedPeers: [...new Set([...(manager.allowedPeers ?? []), state.ownerAid])], allowedAgents: manager.allowedAgents ?? [] });
    await this.api.request("/api/plugins/manager/start", "POST");
    await this.bind(state.bridgeAid, "manager");
    this.log.step = "自动查找办公 AI";
    this.ui.status("Bridge 已批准，正在自动查找本机办公 AI。");
    const plugins = (await this.api.request<any>("/api/plugins")).plugins as any[];
    const available = (await this.api.request<any>("/api/agents/availability")).agents as any[];
    const detected: any[] = [];
    for (const plugin of plugins.filter(p => officeIds.includes(p.id))) {
      const config = await this.api.request<any>(`/api/plugins/${plugin.id}/config`);
      if (available.find(a => a.id === plugin.id)?.available || await this.findExecutable(plugin.id, config.executablePath) || plugin.id === "hermes" && existsSync(join(config.hermesHome ?? process.env.HERMES_HOME ?? join(this.context.local, "hermes"), "backend"))) detected.push(plugin);
    }
    this.log.write(`检测到：${detected.map(p => p.id).join("、") || "没有已安装的办公客户端"}`);
    let created = 0, preserved = 0; const failures: string[] = [];
    for (const plugin of detected.sort((a, b) => a.id.localeCompare(b.id))) {
      this.ui.signal.throwIfAborted();
      const id: string = plugin.id;
      try {
        this.log.step = `自动关联 ${id}`;
        const { bindings = {} } = await this.api.request<any>("/api/plugins/aun/identities");
        const existing = Object.keys(bindings).filter(a => bindings[a] === id);
        if (existing.length > 1) throw new Error("客户端已关联多个 AID，未自动改绑。");
        if (existing.length === 1) {
          state.agents[id] = { aid: existing[0], status: "preserved" }; await saveJson(file, state);
          preserved++; this.log.write(`保留已有关联：${existing[0]} -> ${id}`); continue;
        }
        if (state.agents[id]?.status === "preserved") { preserved++; this.log.write("保留用户取消关联后的现状，跳过自动创建。"); continue; }
        const entry = state.agents[id] ??= { aid: newAgentAid(id), status: "planned" };
        if (!aidPattern.test(entry.aid) || entry.aid === state.bridgeAid) throw new Error("客户端进度中的 AID 无效。");
        await saveJson(file, state);
        await this.owner(state.bridgeAid, state.ownerAid);
        this.ui.status(`自动创建并关联 ${plugin.displayName}：${entry.aid}`);
        await this.initialize(id);
        const result = await this.api.command<any>(["create", entry.aid, "--owner", state.bridgeAid]);
        if (result.data?.status === "等待 Owner 确认") await this.api.command(["repair-owner", entry.aid, "--owner", state.bridgeAid]);
        await this.owner(entry.aid, state.bridgeAid, 120_000);
        await this.bind(entry.aid, id);
        entry.status = "bound"; await saveJson(file, state); created++;
        this.log.write(`自动关联完成：${entry.aid} -> ${id}，Owner 为 Bridge ${state.bridgeAid}`);
      } catch (error) { failures.push(`${id}：${this.log.error(error)}`); }
    }
    state.completed = failures.length === 0; await saveJson(file, state);
    if (failures.length) throw new Error(`部分办公 AI 尚未完成；进度已保留，修复后重试可继续。\n${failures.join("\n\n")}`);
    this.ui.status(`配置完成：Bridge ${state.bridgeAid}；新关联 ${created} 个，保留已有关联 ${preserved} 个。`);
    return state;
  }
}
