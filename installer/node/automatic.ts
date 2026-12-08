import { randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { aidPattern, Api, Journal, officeIds, Paths, pause, readJson, saveJson } from "./common";

export interface Wizard {
  signal: AbortSignal;
  status(message: string): void;
  progress(step: SetupStep): void;
  ask(message: string, initial?: string, confirm?: boolean): Promise<string>;
}
export interface SetupStep { id: string; label: string; status: "pending" | "running" | "done" | "preserved" | "failed" | "skipped"; detail: string; error?: string; }
interface Progress { schemaVersion: number; ownerAid: string; bridgeAid: string; agents: Record<string, { aid: string; status: string }>; completed: boolean; failures?: string[]; }
class OwnershipError extends Error {}
export function newAgentAid(id: string): string { return `${id === "workbuddy" ? "wb" + randomInt(10000, 100000) : id === "qwenwork" ? "qw" + randomInt(10000, 100000) : id + "-" + randomUUID().replace(/-/g, "").slice(0, 12)}.agentid.cn`; }
export class AutomaticSetup {
  constructor(readonly api: Api, readonly context: Paths, readonly log: Journal, readonly ui: Wizard, readonly findExecutable: (id: string, configured?: string) => Promise<string | undefined>) {}
  private async identities(stage: string): Promise<{ bindings?: Record<string, string> }> {
    const path = "/api/plugins/aun/identities", started = Date.now();
    this.log.write(`读取 AUN 身份关联开始：阶段=${stage}；接口=GET ${path}`);
    try {
      const result = await this.api.request<{ bindings?: Record<string, string> }>(path);
      this.log.write(`读取 AUN 身份关联完成：阶段=${stage}；耗时=${Date.now() - started}ms；关联数=${Object.keys(result.bindings ?? {}).length}`);
      return result;
    } catch (error) {
      this.log.write(`读取 AUN 身份关联失败：阶段=${stage}；耗时=${Date.now() - started}ms；错误类型=${error instanceof Error ? error.name : typeof error}`);
      throw error;
    }
  }
  async owner(aid: string, owner: string, timeout = 0): Promise<void> {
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
      if (timeout && Date.now() - started > timeout) throw new Error(`等待 ${aid} 的审批超时，重开向导可继续原身份。`);
      this.ui.status(`等待 Owner ${owner} 批准 ${aid}，批准后自动继续。`);
      await pause(3000);
    }
  }
  async bind(aid: string, id: string): Promise<void> {
    const { bindings = {} } = await this.identities(`关联 ${id} 前检查`);
    const existing = Object.keys(bindings).filter(a => bindings[a] === id);
    if (existing.length > 1 || existing.length === 1 && existing[0] !== aid) throw new Error(`客户端 ${id} 已有其它用户关联，保留现状：${existing.join("、")}`);
    if (bindings[aid] && bindings[aid] !== id) throw new Error(`身份 ${aid} 已关联其它客户端，未自动改绑。`);
    if (bindings[aid] !== id) await this.api.request(`/api/plugins/${id}/aid`, "PATCH", { aid });
    const actual = await this.identities(`关联 ${id} 后核验`);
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
          state.agents[id] = { aid: existing[0], status: "preserved" }; await saveJson(file, state);
          preserved++; this.log.write(`保留已有关联：${existing[0]} -> ${id}`); report("preserved", `${existing[0]}；保留已有关联。`); continue;
        }
        if (state.agents[id]?.status === "preserved") { preserved++; this.log.write("保留用户取消关联后的现状，跳过自动创建。"); report("skipped", "用户已取消原关联，保持现状。" ); continue; }
        const entry = state.agents[id] ??= { aid: newAgentAid(id), status: "planned" };
        if (!aidPattern.test(entry.aid) || entry.aid === state.bridgeAid) throw new Error("客户端进度中的 AID 无效。");
        await saveJson(file, state);
        await this.owner(state.bridgeAid, state.ownerAid);
        this.ui.status(`自动创建并关联 ${plugin.displayName}：${entry.aid}`);
        report("running", `${entry.aid}；正在连接桌面客户端。`);
        await this.initialize(id);
        report("running", `${entry.aid}；正在创建身份，等待 Bridge 批准并关联。`);
        const result = await this.api.command<any>(["create", entry.aid, "--owner", state.bridgeAid]);
        if (result.data?.status === "等待 Owner 确认") await this.api.command(["repair-owner", entry.aid, "--owner", state.bridgeAid]);
        await this.owner(entry.aid, state.bridgeAid, 120_000);
        await this.bind(entry.aid, id);
        entry.status = "bound"; await saveJson(file, state); created++;
        this.log.write(`自动关联完成：${entry.aid} -> ${id}，Owner 为 Bridge ${state.bridgeAid}`);
        report("done", `${entry.aid}；已关联，Owner 为 Bridge。`);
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
