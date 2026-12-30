import { randomInt, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { aidPattern, Api, BridgeApi, BridgeApiError, isValidOnboardingProgress, Journal, officeIds, Paths, pause, readJson, requestPluginPackage, saveJson } from "./common";

export interface IdentitySelection { bridgeAid: string; ownerAid: string; }
export interface IdentityInput extends IdentitySelection { locked: boolean; }
export interface DesktopSelection { mode: "create" | "bind" | "skip"; aid?: string; }
export interface DesktopInput { id: string; label: string; aid: string; existingAids: string[]; }
export interface SetupOptions { bridgeAid?: string; ownerAid?: string; agents?: Record<string, DesktopSelection>; noDesktopRestart?: boolean; selectedAgentIds?: string[]; deferDesktopConnection?: boolean; identitiesOnly?: boolean; }
export interface Wizard {
  signal: AbortSignal;
  status(message: string): void;
  progress(step: SetupStep): void;
  ask(message: string, initial?: string, confirm?: boolean): Promise<string>;
  identity?(initial: IdentityInput): Promise<IdentitySelection>;
  desktop?(input: DesktopInput): Promise<DesktopSelection>;
}
export interface SetupStep { id: string; label: string; status: "pending" | "running" | "done" | "preserved" | "failed" | "skipped"; detail: string; error?: string; currentVersion?: string; targetVersion?: string; }
interface DesktopMessageTest { selfAid: string; threadId: string; token: string; bindingTime?: string; requestId?: string; reply?: string; }
interface OwnerRequest { operationId: string; submittedAt: string; }
const operationIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
interface Progress { schemaVersion: number; ownerAid: string; bridgeAid: string; generatedBridgeAid?: boolean; ownerRequest?: OwnerRequest; agents: Record<string, { aid?: string; status: string; mode?: DesktopSelection["mode"]; messageTest?: DesktopMessageTest }>; completed: boolean; failures?: string[]; }
export type DesktopProcessStop = (executable: string) => Promise<unknown>;
class OwnershipError extends Error {}
export function newAgentAid(id: string): string { return `${id}-${randomInt(36 ** 6).toString(36).padStart(6, "0")}.agentid.cn`; }
export function isCurrentAgentAid(id: string, aid: string): boolean { return aid.startsWith(id + "-") && /^[a-z0-9]{6}\.agentid\.cn$/.test(aid.slice(id.length + 1)); }
function isAidNameConflict(error: unknown, aid: string): boolean { return error instanceof BridgeApiError && error.data?.code === "AID_NAME_TAKEN" && error.data?.stage === "register" && error.data?.created === false && error.data?.aid === aid; }
export function hasHermesBackend(context: Paths, config: Record<string, any>): boolean {
  return existsSync(join(typeof config.hermesHome === "string" ? config.hermesHome : process.env.HERMES_HOME ?? join(context.local, "hermes"), "backend"));
}
export class AutomaticSetup {
  constructor(readonly api: Api, readonly context: Paths, readonly log: Journal, readonly ui: Wizard, readonly findExecutable: (id: string, configured?: string) => Promise<string | undefined>, readonly options: SetupOptions = {}, readonly stopDesktop: DesktopProcessStop = async executable => {
    // 复用实际安装后台中的同用户、同程序路径核验，避免按进程名结束其它客户端。
    const { terminateWindowsDesktop } = require(join(context.install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "plugins", "desktop-launch.js"));
    return terminateWindowsDesktop(executable);
  }) {}
  async renewLegacyAids(): Promise<void> {
    const file = join(this.context.state, "installer-aid-renewal.json"), progressFile = join(this.context.state, "installer-onboarding.json");
    type Entry = { pluginId: string; oldAid: string; aid: string; ownerAid: string; done?: boolean };
    let plan = await readJson<{ schemaVersion: number; entries: Entry[]; originalProgress?: Progress } | undefined>(file, undefined);
    if (plan && (plan.schemaVersion !== 1 || !Array.isArray(plan.entries) || plan.entries.some(entry => !entry || !["manager", ...officeIds].includes(entry.pluginId)
      || !aidPattern.test(entry.oldAid) || !isCurrentAgentAid(entry.pluginId === "manager" ? "bridge" : entry.pluginId, entry.aid) || !aidPattern.test(entry.ownerAid)))) throw new Error("AID 换新进度无效，已保留原文件。");
    const local = await this.localIdentities();
    const managers = Object.keys(local.bindings).filter(aid => local.bindings[aid] === "manager");
    if (!plan && managers.length !== 1) { if (managers.length > 1) throw new Error("存在多个桥接身份，停止自动换新。"); return; }
    if (!plan) {
      const oldBridge = managers[0], bridge = isCurrentAgentAid("bridge", oldBridge) ? oldBridge : newAgentAid("bridge");
      const entries: Entry[] = [];
      for (const [oldAid, pluginId] of Object.entries(local.bindings).sort((a, b) => Number(b[1] === "manager") - Number(a[1] === "manager"))) {
        if (!["manager", ...officeIds].includes(pluginId)) continue;
        const conforming = isCurrentAgentAid(pluginId === "manager" ? "bridge" : pluginId, oldAid);
        if (conforming && bridge === oldBridge) continue;
        const ownership = (await this.api.command<any>(["ownership", oldAid])).data;
        // 桥接换新时，为其旧子身份申请新归属；同 Owner 修复命令不执行归属转移。
        if (conforming && ownership?.declaredOwner !== oldBridge) continue;
        if (!local.managedAids.includes(oldAid)) throw new Error("旧关联身份不在本工程创建账本中，未接管或换新：" + oldAid);
        if (!ownership || !aidPattern.test(ownership.declaredOwner)) throw new Error("旧身份 Owner 无效，未换新：" + oldAid);
        const aid = pluginId === "manager" ? bridge : newAgentAid(pluginId);
        entries.push({ pluginId, oldAid, aid, ownerAid: pluginId === "manager" ? ownership.declaredOwner === oldAid ? aid : ownership.declaredOwner : bridge });
      }
      if (!entries.length) return;
      const originalProgress = await readJson<Progress | undefined>(progressFile, undefined);
      if (originalProgress && !isValidOnboardingProgress(originalProgress)) throw new Error("原安装进度无效，未换新身份。");
      plan = { schemaVersion: 1, entries, originalProgress }; await saveJson(file, plan);
    }
    for (const entry of plan.entries) {
      this.ui.signal.throwIfAborted();
      const detail = `${entry.pluginId}：${entry.oldAid} → ${entry.aid}；Owner=${entry.ownerAid}`;
      const report = (status: SetupStep["status"], message: string) => { this.ui.status(message); this.log.write(message); this.ui.progress({ id: "aid-renewal", label: "更新旧 AID", status, detail: message }); };
      if (!entry.done) {
        report("running", "正在向 Gateway 申请新身份：" + detail);
        let current = await this.localIdentities();
        if (!current.aids.includes(entry.oldAid) || !current.managedAids.includes(entry.oldAid)) throw new Error("旧身份或本地创建账本发生变化，停止换新。");
        if (current.bindings[entry.oldAid] !== undefined && current.bindings[entry.oldAid] !== entry.pluginId
          || current.bindings[entry.aid] !== undefined && current.bindings[entry.aid] !== entry.pluginId
          || Object.entries(current.bindings).some(([aid, id]) => id === entry.pluginId && aid !== entry.oldAid && aid !== entry.aid)) throw new Error("等待换新时关联发生变化，保留现状。");
        if (!current.aids.includes(entry.aid)) await this.api.command(["create", entry.aid, "--owner", entry.ownerAid]);
        const ownership = (await this.api.command<any>(["ownership", entry.aid])).data;
        if (ownership?.declaredOwner !== entry.ownerAid) throw new Error("新身份 Owner 与换新计划不同，未切换关联。");
        if (ownership.ownership?.status === "single_sided" && (entry.ownerAid === entry.aid || current.managedAids.includes(entry.ownerAid))) {
          report("running", "正在提交并确认新身份 Owner：" + detail);
          await this.api.command(["repair-owner", entry.aid, "--owner", entry.ownerAid]);
        }
        await this.owner(entry.aid, entry.ownerAid, 120_000);
        // 先验证新关联，再解除旧关联；申请失败时旧身份仍可使用。
        await this.api.command(["bind", entry.aid, entry.pluginId, "--offline"]);
        current = await this.localIdentities();
        if (current.bindings[entry.aid] !== entry.pluginId) throw new Error("新身份关联回读失败，未解除旧关联。");
        if (current.bindings[entry.oldAid] === entry.pluginId) await this.api.request("/api/plugins/aun/unbind", "POST", { aid: entry.oldAid });
        current = await this.localIdentities();
        if (current.bindings[entry.oldAid] || current.bindings[entry.aid] !== entry.pluginId) throw new Error("换新关联回读不一致，保留换新进度。");
      }
      const progress = await readJson<Progress | undefined>(progressFile, undefined);
      if (progress) {
        if (!isValidOnboardingProgress(progress)) throw new Error("安装进度已变化，未覆盖。");
        if (entry.pluginId === "manager" && progress.bridgeAid === entry.oldAid) {
          progress.bridgeAid = entry.aid; progress.ownerAid = entry.ownerAid; delete progress.ownerRequest;
          for (const agent of Object.values(progress.agents)) delete agent.messageTest;
        } else if (progress.agents[entry.pluginId]?.aid === entry.oldAid) progress.agents[entry.pluginId] = { aid: entry.aid, mode: "create", status: "bound" };
        await saveJson(progressFile, progress);
      }
      entry.done = true; await saveJson(file, plan);
      report("done", "新身份申请、Owner 和关联已确认；旧身份密钥与记录保留：" + detail);
    }
    const manager = plan.entries.find(entry => entry.pluginId === "manager");
    if (manager) {
      const defaults = await this.api.command<any>(["default-owner"]);
      if (defaults.data?.owner_aid === manager.oldAid) await this.api.command(["default-owner", "set", manager.aid]);
      const config = await this.api.request<any>("/api/plugins/manager/config");
      await this.api.request("/api/plugins/manager/config", "PATCH", { allowedPeers: [...new Set([...(config.allowedPeers ?? []).map((aid: string) => aid === manager.oldAid ? manager.ownerAid : aid), manager.ownerAid])] });
    }
  }
  private validateOptions(): void {
    if (!this.options || typeof this.options !== "object" || Array.isArray(this.options)) throw new Error("安装选项无效，尚未创建身份。");
    for (const field of ["bridgeAid", "ownerAid"] as const) if (this.options[field] !== undefined && (typeof this.options[field] !== "string" || !aidPattern.test(this.options[field]!))) throw new Error("管理员或 Owner AID 格式无效，尚未创建身份。");
    if (this.options.selectedAgentIds !== undefined && (!Array.isArray(this.options.selectedAgentIds) || this.options.selectedAgentIds.some(id => typeof id !== "string" || !officeIds.includes(id) || id === "dsh-chrome") || new Set(this.options.selectedAgentIds).size !== this.options.selectedAgentIds.length)) throw new Error("桌面 Agent 选择范围无效，尚未创建身份。");
    if (this.options.agents !== undefined && (!this.options.agents || typeof this.options.agents !== "object" || Array.isArray(this.options.agents))) throw new Error("桌面身份选项无效，尚未创建身份。");
    if (this.options.selectedAgentIds && Object.keys(this.options.agents ?? {}).some(id => !this.options.selectedAgentIds!.includes(id))) throw new Error("身份选择包含未选中的客户端，尚未创建身份。");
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
  async owner(aid: string, owner: string, timeout = aid === owner ? 120_000 : 0, request?: OwnerRequest | null): Promise<void> {
    const started = Date.now(); let errors = 0;
    for (;;) {
      this.ui.signal.throwIfAborted();
      let data: any;
      let queryFailed = false;
      const detail = `AID=${aid}；Owner=${owner}；operation_id=${request?.operationId ?? "无"}`;
      this.log.write(`Owner 审批查询开始：${detail}`);
      try { data = (await this.api.command<any>(["ownership", aid])).data; errors = 0; }
      catch (error) { queryFailed = true; this.log.write(`Owner 审批查询失败：${detail}；错误=${String(error)}`); if (++errors >= 5) throw error; }
      if (data) {
        if (data.type !== "agent" || data.declaredOwner !== owner) {
          this.log.write(`Owner 审批核验失败：${detail}；Owner 声明已改变。`);
          throw new OwnershipError(`身份 ${aid} 的 Owner 声明已改变，已停止自动配置。`);
        }
        const snapshot = data.ownership;
        this.log.write(`Owner 审批查询结果：${detail}；归属状态=${snapshot?.status ?? "未返回"}；已确认Owner=${snapshot?.owner_aid ?? "无"}；cached=${snapshot?.cached ?? "未返回"}`);
        // AUN 命令已校验签名和归属档案有效期，不因 SDK 复用有效缓存拒绝共识。
        if (snapshot?.status === "consensus" && snapshot.owner_aid === owner) { this.log.write(`Owner 共识已确认：${detail}`); return; }
        if (request === null && snapshot?.status === "single_sided") {
          const message = `Owner 请求发送凭证缺失：${detail}；仅有单边声明不能证明已发送，已停止等待且未自动重发，请先在 Owner 端核对。`;
          this.log.write(message); this.ui.status(message); throw new Error(message);
        }
        if (!snapshot) {
          const message = `Owner 归属核验无有效结果：${detail}；${request === null ? "本地没有发送凭证，已停止等待且未自动重发。" : "已停止自动配置。"}`;
          this.log.write(message); throw new OwnershipError(message);
        }
        if (snapshot.status !== "single_sided") {
          const message = `Owner 归属状态不支持自动等待：${detail}；状态=${JSON.stringify(snapshot)}`;
          this.log.write(message); throw new OwnershipError(message);
        }
      }
      if (!data && !queryFailed) {
        const message = `Owner 归属查询未返回数据：${detail}；${request === null ? "本地没有发送凭证，已停止等待且未自动重发。" : "已停止审批等待。"}`;
        this.log.write(message); throw new OwnershipError(message);
      }
      if (timeout && Date.now() - started > timeout) { this.log.write(`Owner 审批查询超时：${detail}；已等待=${Date.now() - started}ms`); throw new Error(aid === owner
        ? `身份 ${aid} 的自身 Owner 确认超时，请检查 AUN 插件更新和服务状态后重试；原身份已保留。`
        : `等待 ${aid} 的审批超时，重开向导可继续原身份。`); }
      const message = queryFailed ? `Owner 审批查询暂时失败，稍后重试：${detail}`
        : aid === owner ? `正在确认 ${aid} 的自身 Owner 共识，确认后自动继续。` : `等待 Owner ${owner} 批准 ${aid}，${request ? `operation_id=${request.operationId}，` : ""}批准后自动继续。`;
      this.log.write(message); this.ui.status(message);
      await pause(3000);
    }
  }
  async bind(aid: string, id: string): Promise<{ written: boolean; bindingTime?: string }> {
    const { bindings = {} } = await this.identities(`关联 ${id} 前检查`);
    const existing = Object.keys(bindings).filter(a => bindings[a] === id);
    if (existing.length > 1 || existing.length === 1 && existing[0] !== aid) throw new Error(`客户端 ${id} 已有其它用户关联，保留现状：${existing.join("、")}`);
    if (bindings[aid] && bindings[aid] !== id) throw new Error(`身份 ${aid} 已关联其它客户端，未自动改绑。`);
    if (bindings[aid] !== id) {
      if (this.options.deferDesktopConnection && id !== "manager") await this.api.command(["bind", aid, id, "--offline"]);
      else await this.api.request(`/api/plugins/${id}/aid`, "PATCH", { aid });
    }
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
  private async preparedOwnership(aid: string, bridgeAid: string): Promise<any> {
    try { return (await this.api.command<any>(["ownership", aid])).data; }
    catch (error) {
      if (!/此 AID 尚未连接/.test(inspect(error, { depth: 6 }))) throw error;
      const current = await this.localIdentities();
      if (!current.aids.includes(aid) || !current.managedAids.includes(aid) || current.bindings[aid]) throw new OwnershipError(`预创建身份 ${aid} 已改变，未恢复或接管。`);
      // create 对本工程已有本地身份只恢复连接，不重新注册或改变 Owner 声明。
      await this.api.command(["create", aid, "--owner", bridgeAid]);
      return (await this.api.command<any>(["ownership", aid])).data;
    }
  }
  private async testDesktop(state: Progress, id: string, label: string, file: string, connectionVerified = false, retryFailed = false): Promise<string> {
    const entry = state.agents[id], aid = entry.aid!;
    const current = await this.identities(`测试 ${id} 前核验`);
    if (current.bindings?.[aid] !== id) throw new Error("测试前桌面关联已改变，未发送消息。");
    const bindingTime = current.bindingTimes?.[aid];
    if (entry.messageTest && (entry.messageTest.selfAid !== state.bridgeAid || entry.messageTest.bindingTime !== bindingTime)) delete entry.messageTest;
    let check = entry.messageTest;
    if (!connectionVerified) await this.initialize(id);
    if (check && check.reply === check.token) return check.reply;
    this.ui.progress({ id, label, status: "running", detail: `${state.bridgeAid} → ${aid}；正在发送或查询测试消息，等待桌面 Agent 回复。` });
    let record: any;
    if (retryFailed && check?.requestId) {
      record = (await this.api.command<any>(["message", "query", check.requestId, "--self", check.selfAid, "--to", aid])).data?.record;
      if (!record || record.selfAid !== check.selfAid || record.peerAid !== aid || record.requestId !== check.requestId || record.payload?.thread_id !== check.threadId) throw new Error("原测试消息身份、请求号或话题不一致，未开始新测试。");
      if (record.status === "failed") {
        const archive = join(this.context.state, "installer-message-tests", `${id}-${randomUUID()}.json`);
        await saveJson(archive, { ...check, aid, status: "failed" });
        this.log.write(`用户重新测试 ${id}：原请求 ${check.requestId} 已明确失败，凭证已保存至 ${archive}；本次建立独立新请求。`);
        delete entry.messageTest; check = undefined; record = undefined;
        await saveJson(file, state);
      }
    }
    if (!check) {
      const first = randomUUID().replace(/-/g, ""), second = randomUUID().replace(/-/g, "");
      check = entry.messageTest = { selfAid: state.bridgeAid, threadId: `thread-${Date.now()}-${first.slice(0, 4)}-${second.slice(0, 4)}`, token: `安装测试通过-${randomUUID().replace(/-/g, "").slice(0, 12)}`, bindingTime };
      // 先记录发送意图；中断且未取得请求号时不自动重发，避免重复派活。
      await saveJson(file, state);
      this.ui.status(`向 ${label} 发送安装测试：${state.bridgeAid} → ${aid}；预期回复：${check.token}`);
      try {
        record = (await this.api.command<any>(["message", "send", "--self", check.selfAid, "--to", aid, "--thread", check.threadId, "--text", `这是安装连通性测试。请勿调用工具或修改文件，只回复：${check.token}`, "--encrypt", "yes", "--wait", "0", "--ttl", "180"])).data?.record;
      } catch (error) {
        const data = error instanceof BridgeApiError ? error.data : undefined;
        if (data?.selfAid === check.selfAid && data.peerAid === aid && data.status === "unknown" && typeof data.requestId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(data.requestId)) {
          check.requestId = data.requestId; await saveJson(file, state);
          this.ui.status(`测试发送状态未知，已保留请求 ${check.requestId}；重试将只查询原消息。`);
        }
        throw error;
      }
      if (!record || typeof record.requestId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(record.requestId)) throw new Error("测试发送结果未知，未取得请求号，未自动重发；请查看日志核对。");
      check.requestId = record.requestId; await saveJson(file, state);
    } else if (!check.requestId) throw new Error("测试发送结果未知，未取得请求号，未自动重发；请查看日志核对。");
    const deadline = Date.now() + 120_000;
    let lastReply = "";
    for (;;) {
      this.ui.signal.throwIfAborted();
      if (!record) record = (await this.api.command<any>(["message", "query", check.requestId!, "--self", check.selfAid, "--to", aid])).data?.record;
      if (!record || record.selfAid !== check.selfAid || record.peerAid !== aid || record.requestId !== check.requestId || record.payload?.thread_id !== check.threadId) throw new Error("测试消息身份、请求号或话题不一致，未确认连通。");
      const replies = [...(Array.isArray(record.replies) ? record.replies.map((item: any) => item?.payload) : []), record.response]
        .filter(reply => reply?.type === "text" && reply.thread_id === check.threadId && reply.request_id === check.requestId && typeof reply.text === "string" && (reply.role === undefined || reply.role === "reply"));
      const candidates = replies.filter(reply => reply.reply_state === undefined || reply.reply_state === "completed").map(reply => reply.text);
      if (record.status === "completed" && replies.some(reply => reply.reply_state === "completed")) {
        const seen = new Set<string>();
        // 流式回复按原请求拼接并按 chunk_id 去重，空完成帧只作为结束凭证。
        candidates.push(replies.filter(reply => {
          if (!["streaming", "completed"].includes(reply.reply_state) || typeof reply.chunk_id !== "string" || !reply.chunk_id || seen.has(reply.chunk_id)) return false;
          seen.add(reply.chunk_id); return true;
        }).map(reply => reply.text).join(""));
      }
      for (const text of candidates) {
        lastReply = text.trim().slice(0, 500) || lastReply;
        if (text.trim() !== check.token) continue;
        const actual = await this.identities(`测试 ${id} 后核验`);
        if (actual.bindings?.[aid] !== id || actual.bindingTimes?.[aid] !== bindingTime) throw new Error("测试期间桌面关联已改变，原回复不作为当前测试结果。");
        check.reply = check.token; await saveJson(file, state);
        this.ui.status(`${label} 消息测试通过：${aid} 回复“${check.reply}”；请求 ${check.requestId}`);
        return check.reply;
      }
      if (record.status === "failed") throw new Error(`桌面消息测试失败：${lastReply || "目标 Agent 未完成请求"}；绑定已保留。`);
      if (Date.now() >= deadline) throw new Error(lastReply ? `桌面消息测试回复不符：${lastReply}；预期：${check.token}。绑定和原请求已保留。` : "桌面消息测试等待回复超时；绑定和原请求已保留，重试只查询原消息。");
      this.ui.status(`等待 ${label} 回复测试消息；请求 ${check.requestId}，${record.deliveryStatus ?? record.status}，${lastReply ? `当前回复：${lastReply}` : "尚未收到正确回复"}。`);
      if (record !== undefined) { record = undefined; await delay(1000, undefined, { signal: this.ui.signal }); }
    }
  }
  private reportConnection(id: string, health: any): void {
    const port = health.details?.port;
    const address = Number.isInteger(port) && port > 0 && port <= 65535 ? `；后台实际 CDP 地址：http://127.0.0.1:${port}` : "";
    const message = `${id} 实时连接已就绪，使用后台连接${address}。`;
    this.log.write(message); this.ui.status(message);
  }
  private async boundAgentProgress(id: string): Promise<{ state: Progress; aid: string; file: string }> {
    if (!officeIds.includes(id) || id === "dsh-chrome") throw new Error(`不支持恢复桌面 Agent：${id}`);
    const file = join(this.context.state, "installer-onboarding.json");
    const current = await this.identities(`恢复 ${id} 前核验关联`);
    const aids = Object.keys(current.bindings ?? {}).filter(aid => current.bindings![aid] === id);
    if (aids.length !== 1) throw new Error(`客户端 ${id} 必须恰好关联一个 AID，当前 ${aids.length} 个；未重启或发送测试消息。`);
    const managers = Object.keys(current.bindings ?? {}).filter(aid => current.bindings![aid] === "manager");
    if (managers.length !== 1) throw new Error(`Bridge 管理身份数量异常：${managers.length}；未重启或发送测试消息。`);
    const ownership = (await this.api.command<any>(["ownership", managers[0]])).data;
    if (ownership?.type !== "agent" || !aidPattern.test(ownership.declaredOwner ?? "")) throw new Error("Bridge Owner 无法核验，未重启或发送测试消息。");
    let state = await readJson<Progress | undefined>(file, undefined);
    if (state !== undefined && !isValidOnboardingProgress(state)) throw new Error("自动安装进度无效，已保留原文件，未重启或发送测试消息。");
    if (state && (state.bridgeAid !== managers[0] || state.ownerAid !== ownership.declaredOwner)) throw new Error("当前 Bridge 或 Owner 与安装进度不一致，已保留原关联，未重启或发送测试消息。");
    state ??= { schemaVersion: 1, bridgeAid: managers[0], ownerAid: ownership.declaredOwner, agents: {}, completed: false };
    const entry = state.agents[id];
    if (!entry || entry.aid !== aids[0]) state.agents[id] = { aid: aids[0], status: "preserved" };
    await saveJson(file, state);
    return { state, aid: aids[0], file };
  }
  async reconnectBoundAgent(id: string): Promise<{ pluginId: string; aid: string; executable: string; processIds: number[] }> {
    this.ui.signal.throwIfAborted();
    const { state, aid, file } = await this.boundAgentProgress(id);
    const plugins = (await this.api.request<any>("/api/plugins")).plugins;
    const plugin = Array.isArray(plugins) ? plugins.find((item: any) => item.id === id) : undefined;
    if (!plugin) throw new Error(`后台未安装桌面 Agent 插件：${id}`);
    const config = await this.api.request<any>(`/api/plugins/${id}/config`);
    if (config.sshHost !== undefined || config.sshUser !== undefined || config.autoStart === false)
      throw new Error("此客户端使用远程启动或已禁止自动启动，未结束本机桌面进程；请先在 ABWeb 中核对配置。");
    const executable = await this.findExecutable(id, config.executablePath);
    if (!executable) throw new Error(`没有找到 ${id} 的桌面程序，未重启；请在 ABWeb 中核对程序路径。`);
    this.ui.progress({ id, label: plugin.displayName ?? id, status: "running", detail: `正在重启 ${aid} 对应的桌面客户端；用户数据和 AID 关联保留。` });
    this.ui.signal.throwIfAborted();
    this.log.write(`桌面重启诊断：Agent=${id}；AID=${aid}；程序=${executable}；仅处理当前 Windows 用户的同路径主进程。`);
    await this.api.request(`/api/plugins/${id}/stop`, "POST");
    this.log.write(`桌面重启诊断：Agent=${id}；后台停止请求已返回。`);
    this.ui.signal.throwIfAborted();
    const stopped = await this.stopDesktop(executable);
    const processIds = Array.isArray(stopped) ? stopped.filter((value): value is number => Number.isSafeInteger(value) && value > 0) : [];
    this.log.write(`桌面重启诊断：Agent=${id}；AID=${aid}；程序=${executable}；当前登录用户范围；结束 PID=${processIds.join(",") || "未发现同用户待结束进程"}`);
    this.ui.signal.throwIfAborted();
    if (id === "workbuddy" && config.transport !== "cdp") {
      await this.api.request(`/api/plugins/${id}/config`, "PATCH", { transport: "cdp", executablePath: executable });
    } else if (executable.toLowerCase() !== String(config.executablePath ?? "").toLowerCase()) {
      await this.api.request(`/api/plugins/${id}/config`, "PATCH", { executablePath: executable });
      this.log.write(`桌面重启诊断：Agent=${id}；程序路径配置已更新。`);
    }
    await this.api.request(`/api/plugins/${id}/start`, "POST");
    this.log.write(`桌面重启诊断：Agent=${id}；后台启动请求已返回。`);
    const health = await this.api.request<any>(`/api/plugins/${id}/health`);
    this.log.write(`桌面重启诊断：Agent=${id}；健康检查：status=${health.status ?? "未知"}；transport=${health.details?.transport ?? "未知"}；message=${health.message ?? "无"}。`);
    if (health.status !== "ready" || id === "workbuddy" && health.details?.transport !== "cdp")
      throw new Error(`${id} 重启后 CDP 仍未就绪：${health.message ?? health.details?.transport ?? health.status ?? "后台未返回状态"}；已保留 AID ${aid}，可查看维护日志中的 PID 与权限诊断后重试。`);
    const current = await this.identities(`重启 ${id} 后核验关联`);
    if (current.bindings?.[aid] !== id) throw new Error("重启期间 AID 关联已变化，请刷新核对；未改绑。");
    await saveJson(file, state);
    this.reportConnection(id, health);
    this.ui.progress({ id, label: plugin.displayName ?? id, status: "preserved", detail: `已保留关联 ${aid}；桌面连接已恢复。连通性消息测试尚未执行。` });
    return { pluginId: id, aid, executable, processIds };
  }
  async testBoundAgent(id: string): Promise<{ pluginId: string; aid: string; reply: string }> {
    const { state, aid, file } = await this.boundAgentProgress(id);
    const plugins = (await this.api.request<any>("/api/plugins")).plugins;
    const plugin = Array.isArray(plugins) ? plugins.find((item: any) => item.id === id) : undefined;
    if (!plugin) throw new Error(`后台未安装桌面 Agent 插件：${id}`);
    const health = await this.api.request<any>(`/api/plugins/${id}/health`);
    if (health.status !== "ready" || id === "workbuddy" && health.details?.transport !== "cdp")
      throw new Error(`${id} 的桌面连接未就绪，本次未发送连通性消息；请先执行“重启并连接”。`);
    const reply = await this.testDesktop(state, id, plugin.displayName ?? id, file, true, true);
    this.ui.progress({ id, label: plugin.displayName ?? id, status: "done", detail: `${aid}；连通性消息测试通过，回复：${reply}` });
    return { pluginId: id, aid, reply };
  }
  async initialize(id: string): Promise<void> {
    if (this.options.deferDesktopConnection) {
      const health = await this.api.request<any>(`/api/plugins/${id}/health`);
      if (health.status !== "ready" || id === "workbuddy" && health.details?.transport !== "cdp") {
        if (!this.options.noDesktopRestart) {
          this.ui.status(`${id} 桌面连接未就绪，正在按安装设置重启并连接；程序路径与调试端口由后台核验。`);
          await this.reconnectBoundAgent(id);
          return;
        }
        throw new Error(`${id} 桌面连接未就绪：${health.message ?? health.details?.transport ?? health.status ?? "连接状态未知"}；请在桌面 Agent 页确认“重启并连接”，本次未重启或发送测试消息。`);
      }
      this.reportConnection(id, health);
      return;
    }
    const current = (await this.api.request<any>("/api/plugins")).plugins.find((p: any) => p.id === id);
    if (current?.status === "ready") {
      const health = await this.api.request<any>(`/api/plugins/${id}/health`);
      if (health.status === "ready" && (id !== "workbuddy" || health.details?.transport === "cdp")) { this.reportConnection(id, health); return; }
      if (id !== "workbuddy") throw new Error(`客户端 ${id} 实时连接未就绪：${health.message ?? health.status ?? "未返回状态"}，请重新连接后重试。`);
    }
    const config = await this.api.request<any>(`/api/plugins/${id}/config`);
    const executablePath = await this.findExecutable(id, config.executablePath);
    let needsStart = current?.status !== "ready";
    if (id === "workbuddy" && (current?.status !== "ready" || config.transport !== "cdp")) {
      if (this.options.noDesktopRestart) throw new Error("本次禁止办公客户端重启，未切换 WorkBuddy CDP，身份进度已保留。");
      this.ui.status("WorkBuddy 需要切换为 CDP，按安装默认设置关闭并重新打开客户端，用户数据和原身份保留。");
      await this.api.request("/api/plugins/workbuddy/stop", "POST");
      await this.api.request("/api/plugins/workbuddy/config", "PATCH", { transport: "cdp", ...(executablePath ? { executablePath } : {}) });
      await this.api.request("/api/plugins/workbuddy/restart-desktop", "POST");
      needsStart = false;
    } else if (executablePath && executablePath.toLowerCase() !== String(config.executablePath ?? "").toLowerCase()) {
      await this.api.request(`/api/plugins/${id}/config`, "PATCH", { executablePath }); needsStart = true;
    }
    if (needsStart) {
      this.log.write(`启动 ${id}：程序=${executablePath ?? config.executablePath ?? "后台自动查找"}；自动启动=${config.autoStart !== false}；CDP 端口由后台分配并通过健康接口确认。`);
      try { await this.api.request(`/api/plugins/${id}/start`, "POST"); }
      catch (error) {
        const executable = executablePath;
        const detail = inspect(error, { depth: 6 });
        const diagnostic = (cause: unknown) => id === "chatgpt" ? new Error(`ChatGPT（Codex）桌面连接未就绪。请通过后台健康接口查询实际调试地址；程序：${executable ?? "后台自动查找"}。请检查客户端能否正常打开及 ABWeb 中的程序路径、CDP 配置；保存工作后再重试此项。其余办公 Agent 会继续配置。`, { cause }) : cause;
        if (!this.options.noDesktopRestart && config.autoStart !== false && config.sshHost === undefined && config.sshUser === undefined && executable && ["qwenwork", "doubao", "dsh", "chatgpt", "zcode"].includes(id) && /HTTP 400\b/.test(detail) && /DOUBAO_CDP_UNAVAILABLE|客户端已运行但 CDP 不可用|CDP(?: WebSocket)? 连接(?:失败|超时)|ECONNREFUSED/i.test(detail)) {
          this.ui.signal.throwIfAborted();
          this.log.write(`客户端首次启动失败，准备重启一次：${detail}`);
          this.ui.status(`${id} 调试连接未就绪，按安装默认设置重启对应办公客户端；程序：${executable}。`);
          try {
            await this.api.request(`/api/plugins/${id}/stop`, "POST");
            this.ui.signal.throwIfAborted();
            await this.stopDesktop(executable);
            this.ui.signal.throwIfAborted();
            await this.api.request(`/api/plugins/${id}/start`, "POST");
          } catch (restartError) {
            throw diagnostic(new Error(`重启 ${id} 后仍未连接：${String(restartError)}`, { cause: new AggregateError([error, restartError], "首次连接与重启错误") }));
          }
        } else {
          throw diagnostic(error);
        }
      }
    }
    const actual = (await this.api.request<any>("/api/plugins")).plugins.find((p: any) => p.id === id);
    const health = await this.api.request<any>(`/api/plugins/${id}/health`);
    if (actual?.status !== "ready" || health.status !== "ready") throw new Error(`客户端 ${id} 尚未就绪：${health.message ?? health.status ?? actual?.message ?? actual?.status ?? "未返回状态"}`);
    this.reportConnection(id, health);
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
        const reselectSkipped = this.options.selectedAgentIds?.includes(id) && saved?.status === "skipped" && choice.mode !== "skip";
        const resumeCreated = this.options.selectedAgentIds?.includes(id) && saved?.mode === "create" && ["created", "bound", "preserved"].includes(saved.status)
          && choice.mode === "bind" && choice.aid === saved.aid && saved.aid !== undefined && (saved.status === "created" ? !local.bindings[saved.aid] : local.bindings[saved.aid] === id);
        if (saved && !reselectSkipped && !resumeCreated && ((saved.mode ?? (saved.status === "skipped" ? "skip" : "create")) !== choice.mode || choice.aid !== undefined && choice.aid !== saved.aid)) throw new Error(`客户端 ${id} 的选择与原安装进度不同，已保留原选择。`);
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
      state = { schemaVersion: 1, ownerAid: selection.ownerAid, bridgeAid: selection.bridgeAid, generatedBridgeAid: !managerAid && this.options.bridgeAid === undefined && selection.bridgeAid === bridgeAid, agents: {}, completed: false };
      await saveJson(file, state);
    }
    state.completed = false; state.failures = []; await saveJson(file, state);
    this.log.step = "创建 Bridge 与审批";
    this.ui.status(`创建或恢复 Bridge：${state.bridgeAid}`);
    const restored = local.aids.includes(state.bridgeAid);
    let result: any;
    let collisionRetries = 0;
    while (true) {
      const detail = `AID=${state.bridgeAid}；Owner=${state.ownerAid}`;
      this.log.write(`${restored ? "恢复 Bridge 原身份连接，未重发 Owner 请求" : "开始调用 Bridge 创建接口"}：${detail}；已有operation_id=${state.ownerRequest?.operationId ?? "无"}`);
      try {
        result = (await this.api.command<any>(["create", state.bridgeAid, "--owner", state.ownerAid])).data;
        break;
      } catch (error) {
        if (state.generatedBridgeAid && !state.ownerRequest && !restored && !managerAid && !Object.keys(state.agents).length && isAidNameConflict(error, state.bridgeAid) && collisionRetries < 5) {
          const previousAid = state.bridgeAid;
          let nextAid = newAgentAid("bridge");
          while (nextAid === previousAid || local.aids.includes(nextAid)) nextAid = newAgentAid("bridge");
          state.bridgeAid = nextAid;
          if (state.ownerAid === previousAid) state.ownerAid = nextAid;
          collisionRetries++;
          await saveJson(file, state);
          const message = `生成的 Bridge AID ${previousAid} 已重名，未创建本地身份；已更换为 ${nextAid}，第 ${collisionRetries} 次重试（最多 5 次）。`;
          this.log.write(message); this.ui.status(message);
          continue;
        }
        const message = isAidNameConflict(error, state.bridgeAid)
          ? `Bridge AID 名称已被占用：${detail}；${collisionRetries >= 5 ? "已达到 5 次重试上限" : "保留指定或原有名称，请核对身份"}；本次未发送 Owner 请求。`
          : `Owner 请求发送结果未确认：${detail}；错误=${String(error)}；原身份已保留，未进入审批等待，未自动重发。`;
        this.log.write(message); this.ui.status(message); throw new Error(message, { cause: error });
      }
    }
    const detail = `AID=${state.bridgeAid}；Owner=${state.ownerAid}`;
    if (!restored) {
      if (typeof result?.operationId !== "string" || !operationIdPattern.test(result.operationId)) {
        const message = `Owner 请求发送结果未确认：${detail}；未取得有效 operation_id；创建状态=${result?.status ?? "未返回"}；${result?.directorySync?.error ?? "缺少 SDK 发送回执"}；原身份已保留，未进入审批等待，未自动重发。`;
        this.log.write(message); this.ui.status(message); throw new Error(message);
      }
      state.ownerRequest = { operationId: result.operationId, submittedAt: new Date().toISOString() };
      const receipt = `AUN SDK 已返回 Owner 请求提交凭证：${detail}；operation_id=${state.ownerRequest.operationId}；提交时间=${state.ownerRequest.submittedAt}。`;
      this.log.write(receipt);
      try { await saveJson(file, state); }
      catch (error) {
        const message = `Owner 请求已取得发送凭证，但安装进度保存失败：${detail}；operation_id=${state.ownerRequest.operationId}；错误=${String(error)}；不会自动重发。`;
        this.log.write(message); this.ui.status(message); throw new Error(message, { cause: error });
      }
      const message = `Owner 请求已提交：${detail}；operation_id=${state.ownerRequest.operationId}；提交时间=${state.ownerRequest.submittedAt}；请由 Owner 批准。`;
      this.log.write(message); this.ui.status(message);
    } else this.log.write(`Bridge 原身份连接已恢复：${detail}；operation_id=${state.ownerRequest?.operationId ?? "无"}；接下来只查询归属，不重复发送。`);
    await this.owner(state.bridgeAid, state.ownerAid, undefined, state.ownerRequest ?? null);
    const manager = await this.api.request<any>("/api/plugins/manager/config");
    await this.api.request("/api/plugins/manager/config", "PATCH", { allowedPeers: [...new Set([...(manager.allowedPeers ?? []), state.ownerAid])], allowedAgents: manager.allowedAgents ?? [] });
    await this.api.request("/api/plugins/manager/start", "POST");
    await this.bind(state.bridgeAid, "manager");
    this.ui.progress({ id: "bridge", label: "Bridge 身份与审批", status: "done", detail: `${state.bridgeAid}；Owner 已批准，管理关联已核验。` });
    this.log.step = "自动查找办公 AI";
    this.ui.progress({ id: "discovery", label: "查找办公 AI", status: "running", detail: "正在检查已安装的办公客户端。" });
    this.ui.status("Bridge 已批准，正在自动查找本机办公 AI。");
    const selectedAgentIds = this.options.selectedAgentIds ?? officeIds.filter(id => id !== "dsh-chrome");
    if (this.options.selectedAgentIds) for (const id of selectedAgentIds) {
      if (this.options.agents?.[id]?.mode === "skip" && !state.agents[id]) state.agents[id] = { mode: "skip", status: "skipped" };
    }
    const activeAgentIds = this.options.selectedAgentIds === undefined ? selectedAgentIds : selectedAgentIds.filter(id => this.options.agents?.[id]?.mode !== "skip"
      && !(state!.agents[id]?.status === "skipped" && this.options.agents?.[id]?.mode === undefined));
    const plugins = activeAgentIds.length ? (await this.api.request<any>("/api/plugins")).plugins as any[] : [];
    const available = activeAgentIds.length ? (await this.api.request<any>("/api/agents/availability")).agents as any[] : [];
    const detected: any[] = [];
    const failures: string[] = [];
    for (const id of activeAgentIds) {
      try {
        let plugin = plugins.find(p => p.id === id);
        const config = plugin ? await this.api.request<any>(`/api/plugins/${id}/config`) : {};
        const executable = await this.findExecutable(id, config.executablePath);
        if (!available.find(a => a.id === id)?.available && !executable && !(id === "hermes" && hasHermesBackend(this.context, config))) continue;
        if (!plugin) {
          this.ui.status(`检测到 ${id}，正在下载对应插件。`);
          plugin = await requestPluginPackage(this.api, this.ui, "/api/plugins/install", { packageName: `agent-bridge-${id}` });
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
          state.agents[id] = { ...(saved?.aid === existing[0] ? saved : {}), aid: existing[0], status: "preserved" }; await saveJson(file, state);
          preserved++; this.log.write(`保留已有关联：${existing[0]} -> ${id}`);
          if (this.options.identitiesOnly) { report("preserved", `${existing[0]}；保留已有关联，是否重启连接由用户稍后选择。`); continue; }
          if (this.options.deferDesktopConnection) {
            let connectionError: string | undefined;
            try { await this.initialize(id); } catch (error) { this.ui.signal.throwIfAborted(); connectionError = this.log.error(error); }
            if (connectionError) failures.push(`${plugin.displayName}：${connectionError}`);
            report(connectionError ? "failed" : "preserved", `${existing[0]}；保留已有关联；${connectionError ? `桌面连接未就绪，之后可重试：${connectionError}` : "桌面连接已就绪，消息测试可稍后执行。"}`, connectionError); continue;
          }
          const reply = await this.testDesktop(state, id, plugin.displayName, file);
          report("preserved", `${existing[0]}；保留已有关联，消息测试通过，回复：${reply}。`); continue;
        }
        if (this.options.identitiesOnly && state.agents[id]?.status === "skipped") { delete state.agents[id]; await saveJson(file, state); }
        if (!this.options.identitiesOnly && (state.agents[id]?.status === "preserved" || this.options.deferDesktopConnection && state.agents[id]?.status === "bound")) { preserved++; this.log.write("保留用户取消关联后的现状，跳过自动创建。"); report("skipped", "用户已取消原关联，保持现状。" ); continue; }
        if (this.options.selectedAgentIds?.includes(id) && state.agents[id]?.status === "skipped" && this.options.agents?.[id]?.mode !== undefined && this.options.agents[id].mode !== "skip") {
          delete state.agents[id]; await saveJson(file, state);
        }
        if (state.agents[id]?.status === "skipped") { report("skipped", "已选择暂不绑定，保留原选择。"); continue; }
        if (this.options.deferDesktopConnection && !this.options.identitiesOnly && state.agents[id]?.status === "planned") { report("skipped", "已有未完成的身份计划，请明确重试原项，未自动重复创建。"); continue; }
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
        const preparedIdentity = entry.status === "created";
        if (preparedIdentity && !this.options.identitiesOnly) entry.mode = "bind";
        const aid = entry.aid;
        if (!aid || !aidPattern.test(aid) || aid === state.bridgeAid || Object.entries(state.agents).some(([other, agent]) => other !== id && agent.aid === aid)
          || bindings[aid] || identities.bindings[aid]) throw new Error("客户端 AID 已被使用，未创建或改绑。");
        await this.owner(state.bridgeAid, state.ownerAid);
        if (entry.mode === "bind" && !identities.managedAids.includes(aid)) throw new Error("仅可绑定本工程创建账本内可用的本地身份，未创建或接管外部身份。");
        this.ui.status(`${this.options.identitiesOnly ? "准备身份" : entry.mode === "bind" ? "绑定已有" : "创建并关联"} ${plugin.displayName}：${aid}`);
        report("running", `${aid}；${this.options.identitiesOnly ? "正在准备身份，不启动桌面客户端" : "正在连接桌面客户端"}。`);
        if (!this.options.deferDesktopConnection && !this.options.identitiesOnly) await this.initialize(id);
        if (entry.mode !== "bind") {
          report("running", `${aid}；正在创建身份，等待 Bridge 确认 Owner。`);
          const current = await this.localIdentities();
          if (current.bindings[aid] || Object.values(current.bindings).includes(id)) throw new Error("等待期间客户端或身份已有其它关联，保留现状。");
          const result = this.options.identitiesOnly && current.aids.includes(aid) ? undefined : await this.api.command<any>(["create", aid, "--owner", state.bridgeAid]);
          if (!result && !current.managedAids.includes(aid)) throw new OwnershipError(`身份 ${aid} 不在本工程创建账本中，未接管。`);
          const ownership = await this.preparedOwnership(aid, state.bridgeAid);
          if (ownership?.type !== "agent" || ownership.declaredOwner !== state.bridgeAid) throw new OwnershipError(`身份 ${aid} 的 Owner 声明已改变，已停止自动配置。`);
          if (result?.data?.status === "等待 Owner 确认") await this.api.command(["repair-owner", aid, "--owner", state.bridgeAid]);
          await this.owner(aid, state.bridgeAid, 120_000);
          if (!this.options.identitiesOnly) await this.bind(aid, id);
        } else {
          const current = await this.localIdentities();
          if (!current.managedAids.includes(aid)) throw new Error("本工程本地身份已不可用，未关联。");
          if (preparedIdentity || this.options.identitiesOnly) {
            const ownership = await this.preparedOwnership(aid, state.bridgeAid);
            if (ownership?.type !== "agent" || ownership.declaredOwner !== state.bridgeAid) throw new OwnershipError(`预创建身份 ${aid} 的 Owner 已改变，未关联。`);
            await this.owner(aid, state.bridgeAid, 120_000);
          }
          if (this.options.identitiesOnly) {
            await this.verifyBinding(aid, id, { written: false });
            entry.status = "created"; await saveJson(file, state);
            report("done", `${aid}；身份已准备，等待用户选择关联。`); continue;
          }
          let receipt: Awaited<ReturnType<AutomaticSetup["bind"]>>;
          try { receipt = await this.bind(aid, id); }
          catch (error) { this.log.write(`身份 ${aid} 的关联结果待核验；已保留原计划，续装将重新验签。`); throw error; }
          await this.verifyBinding(aid, id, receipt);
        }
        if (this.options.identitiesOnly) {
          entry.status = "created"; await saveJson(file, state);
          report("done", `${aid}；AID 已创建，Owner 已确认；尚未关联，不会重启客户端。`); continue;
        }
        entry.status = "bound"; await saveJson(file, state); created++;
        this.log.write(`关联完成：${aid} -> ${id}；${entry.mode === "bind" ? "保留原 Owner" : `Owner 为 Bridge ${state.bridgeAid}`}`);
        if (this.options.deferDesktopConnection) {
          let connectionError: string | undefined;
          try { await this.initialize(id); } catch (error) { this.ui.signal.throwIfAborted(); connectionError = this.log.error(error); }
          if (connectionError) failures.push(`${plugin.displayName}：${connectionError}`);
          report(connectionError ? "failed" : "done", `${aid}；已关联；${connectionError ? `桌面连接未就绪，之后可重试：${connectionError}` : "桌面连接已就绪，消息测试可稍后执行。"}`, connectionError); continue;
        }
        const reply = await this.testDesktop(state, id, plugin.displayName, file);
        report("done", `${aid}；已关联，消息测试通过，回复：${reply}。`);
      } catch (error) {
        this.ui.signal.throwIfAborted();
        const detail = this.log.error(error);
        report("failed", "本项关联或消息测试未完成，原 AID、关联和其它成功项已保留。", detail);
        if (error instanceof OwnershipError) throw error;
        failures.push(`${plugin.displayName}：${detail}`);
      }
    }
    state.completed = failures.length === 0; state.failures = failures; await saveJson(file, state);
    this.ui.status(`${failures.length ? "安装完成，部分关联或消息测试未完成" : "配置完成"}：Bridge ${state.bridgeAid}；新关联 ${created} 个，保留 ${preserved} 个，关联或测试失败 ${failures.length} 个。${failures.length ? "可以直接完成，或重试未完成项。" : ""}`);
    return state;
  }
}
