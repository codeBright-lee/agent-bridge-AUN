import { mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { AutomaticSetup, Wizard } from "./automatic";
import { aidPattern, Api, BridgeApiError, isValidOnboardingProgress, Journal, Paths, readJson, saveJson } from "./common";

const operationPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
interface OwnerRecord {
  schemaVersion: 1; aid: string; ownerAid: string; createdAt: string;
  stage: "intent" | "submitted" | "waiting" | "unknown" | "confirmed";
  operationId?: string; submittedAt?: string; error?: string;
}
export interface OwnerRepairResult { status: "confirmed"; aid: string; ownerAid: string; operationId?: string; retainedPeers: string[]; }
export function validateOwnerInput(value: unknown): { ownerAid: string } {
  if (!object(value) || Object.keys(value).some(key => key !== "ownerAid") || typeof value.ownerAid !== "string" || value.ownerAid.length > 254 || value.ownerAid !== "" && !aidPattern.test(value.ownerAid)) throw new Error("Owner 修复只接受一个具体的 ownerAid，留空表示桥接自身。");
  return { ownerAid: value.ownerAid };
}

/** 先持久化意图再发出一次通知；取消和重开均沿用原 SDK 凭证，只查询归属。 */
export class DesktopOwner {
  readonly file: string;
  private readonly pollMs: number;
  constructor(readonly api: Api, readonly context: Paths, readonly log: Journal, options: { pollMs?: number } = {}) {
    this.file = join(context.state, "desktop-owner-repair.json"); this.pollMs = options.pollMs ?? 3000;
    if (!Number.isFinite(this.pollMs) || this.pollMs < 1 || this.pollMs > 60_000) throw new Error("Owner 查询间隔无效。");
  }
  private async record(): Promise<OwnerRecord | undefined> {
    try { if ((await stat(this.file)).size > 64 * 1024) throw new Error("Owner 修复记录过大，已保留原文件。"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    const value = await readJson<OwnerRecord>(this.file);
    if (!object(value) || value.schemaVersion !== 1 || !aidPattern.test(value.aid ?? "") || !aidPattern.test(value.ownerAid ?? "") || !["intent", "submitted", "waiting", "unknown", "confirmed"].includes(value.stage)
      || typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) || value.operationId !== undefined && (typeof value.operationId !== "string" || !operationPattern.test(value.operationId))
      || value.submittedAt !== undefined && (typeof value.submittedAt !== "string" || !Number.isFinite(Date.parse(value.submittedAt))) || value.operationId !== undefined && !value.submittedAt || ["submitted", "waiting"].includes(value.stage) && (!value.operationId || !value.submittedAt)) throw new Error("Owner 修复记录无效，已保留原文件，未自动重发。");
    return value;
  }
  async status(aid: string): Promise<Pick<OwnerRecord, "ownerAid" | "stage" | "operationId" | "submittedAt"> | undefined> {
    const value = await this.record();
    if (!value) return undefined;
    if (value.aid !== aid) throw new Error("Owner 修复记录与当前管理员不一致，请先核对原请求。");
    return { ownerAid: value.ownerAid, stage: value.stage, ...(value.operationId ? { operationId: value.operationId, submittedAt: value.submittedAt } : {}) };
  }
  private async manager(): Promise<string> {
    const data = await this.api.request<any>("/api/plugins/aun/identities");
    if (!object(data.bindings)) throw new Error("当前管理员关联不可读取。");
    const managers = Object.keys(data.bindings).filter(aid => data.bindings[aid] === "manager");
    if (managers.length !== 1 || !aidPattern.test(managers[0])) throw new Error("Owner 修复需要当前唯一的管理员身份。");
    return managers[0];
  }
  private check(data: any, aid: string, ownerAid: string): void {
    if (!object(data) || data.type !== "agent" || !object(data.ownership)) throw new Error("Owner 归属查询没有返回有效 Agent 状态，未继续修复。");
    if (data.declaredOwner !== undefined && (typeof data.declaredOwner !== "string" || !aidPattern.test(data.declaredOwner))) throw new Error("Owner 声明无效，已停止修复。");
    if (data.declaredOwner !== undefined && data.declaredOwner !== aid && data.declaredOwner !== ownerAid && !this.unlocked(data)) throw new Error(`管理员 ${aid} 已锁定其他外部 Owner ${data.declaredOwner}，需由原 Owner 正式转移。`);
  }
  private unlocked(data: any): boolean { return data.type === "agent" && ["unbound", "single_sided"].includes(data.ownership?.status) && data.ownership.lock === "unlocked" && data.ownership.owner_aid == null; }
  private async snapshot(aid: string, ownerAid: string, ui: Wizard): Promise<any> {
    ui.signal.throwIfAborted();
    if (await this.manager() !== aid) throw new Error("Owner 修复期间管理员关联已改变，已保留原意图。");
    const data = (await this.api.command<any>(["ownership", aid])).data;
    ui.signal.throwIfAborted(); this.check(data, aid, ownerAid); return data;
  }
  private confirmed(data: any, ownerAid: string): boolean { return data.declaredOwner === ownerAid && data.ownership.status === "consensus" && data.ownership.owner_aid === ownerAid; }
  private step(ui: Wizard, id: string, label: string, status: "running" | "done" | "preserved" | "failed", detail: string): void {
    this.log.write(detail); ui.progress({ id, label, status, detail }); ui.status(detail);
  }
  private async onboarding(aid: string): Promise<any> {
    const state = await readJson<any>(join(this.context.state, "installer-onboarding.json"), undefined);
    if (state !== undefined && (!isValidOnboardingProgress(state) || state.bridgeAid !== aid)) throw new Error("安装进度与当前管理员不一致，已保留原文件，未修改 Owner。");
    return state;
  }
  private async complete(record: OwnerRecord, ui: Wizard): Promise<OwnerRepairResult> {
    ui.signal.throwIfAborted();
    if (!this.confirmed(await this.snapshot(record.aid, record.ownerAid, ui), record.ownerAid)) throw new Error("Owner 共识在完成前改变，未确认修复成功。");
    if (await this.manager() !== record.aid) throw new Error("Owner 确认期间管理员关联已改变，未写入安装进度。");
    const state = await this.onboarding(record.aid) ?? { schemaVersion: 1, bridgeAid: record.aid, ownerAid: record.ownerAid, agents: {}, completed: false };
    if (record.operationId) state.ownerRequest = { operationId: record.operationId, submittedAt: record.submittedAt };
    else if (state.ownerAid !== record.ownerAid) delete state.ownerRequest;
    state.ownerAid = record.ownerAid;
    const config = await this.api.request<any>("/api/plugins/manager/config");
    if (!object(config) || config.allowedPeers !== undefined && (!Array.isArray(config.allowedPeers) || config.allowedPeers.some((aid: unknown) => typeof aid !== "string" || !aidPattern.test(aid)))) throw new Error("管理员允许列表无效，原列表已保留。");
    const peers: string[] = config.allowedPeers ?? [];
    if (!peers.includes(record.ownerAid) || config.allowedAgents === undefined) {
      await this.api.request("/api/plugins/manager/config", "PATCH", { allowedPeers: [...new Set([...peers, record.ownerAid])], ...(config.allowedAgents === undefined ? { allowedAgents: [] } : {}) });
      const actual = await this.api.request<any>("/api/plugins/manager/config");
      if (!Array.isArray(actual.allowedPeers) || ![...peers, record.ownerAid].every(aid => actual.allowedPeers.includes(aid))) throw new Error("管理员 Owner 允许列表回读不一致，未确认修复完成。");
    }
    if (!this.confirmed(await this.snapshot(record.aid, record.ownerAid, ui), record.ownerAid)) throw new Error("Owner 共识在允许列表同步期间改变，未确认修复成功。");
    await saveJson(join(this.context.state, "installer-onboarding.json"), state);
    record.stage = "confirmed"; delete record.error; await saveJson(this.file, record);
    const retainedPeers = peers.filter(aid => aid !== record.ownerAid);
    this.step(ui, "owner-confirmed", "已确认", "done", `已确认 ${record.aid} 的声明与归属共识均为 ${record.ownerAid}；原 Agent 绑定保留。原允许列表未删除，请自行核对旧 Owner 的额外访问权限。`);
    return { status: "confirmed", aid: record.aid, ownerAid: record.ownerAid, ...(record.operationId ? { operationId: record.operationId } : {}), retainedPeers };
  }
  async repair(ownerAid: string, ui: Wizard): Promise<OwnerRepairResult> {
    validateOwnerInput({ ownerAid }); ui.signal.throwIfAborted();
    const aid = await this.manager(); ownerAid ||= aid; await this.onboarding(aid);
    let record = await this.record();
    let data = await this.snapshot(aid, ownerAid, ui);
    this.step(ui, "owner-snapshot", "核验归属", "preserved", `当前已确认 Owner：${data.ownership.owner_aid ?? "无"}；目标 Owner：${ownerAid}。`);
    const replace = record?.aid === aid && record.ownerAid !== ownerAid && (this.unlocked(data) || record.stage === "confirmed" && this.confirmed(data, aid));
    if (record && (record.aid !== aid || record.ownerAid !== ownerAid) && record.stage !== "confirmed" && !replace) throw new Error("已有其他管理员或目标的 Owner 修复意图，必须先核对原请求，未发送新通知。");
    if (this.confirmed(data, ownerAid)) {
      if (record && record.aid === aid && record.ownerAid !== ownerAid) await saveJson(join(this.context.state, "desktop-owner-repair-history", randomUUID() + ".json"), record);
      record = record?.aid === aid && record.ownerAid === ownerAid ? record : { schemaVersion: 1, aid, ownerAid, stage: "confirmed", createdAt: new Date().toISOString() };
      this.step(ui, "owner-send", "发送通知", "preserved", "当前目标 Owner 共识已存在，未发送通知。");
      this.step(ui, "owner-operation", "已取得 operation_id", "preserved", record.operationId ? `沿用 operation_id=${record.operationId}。` : "只读核验已有共识，没有本次发送凭证。");
      this.step(ui, "owner-wait", "等待合法 Owner 确认", "done", "当前声明和合法 Owner 共识均已核验。");
      return this.complete(record, ui);
    }
    if (record && (record.aid !== aid || record.ownerAid !== ownerAid) && !replace) throw new Error("原 Owner 修复记录属于其他目标，已保留记录，未发送新通知。");
    if (record && !replace && (!record.operationId || record.stage === "unknown" || record.stage === "intent")) {
      this.step(ui, "owner-send", "发送通知", "failed", "原 Owner 通知结果未知，当前未取得目标共识；不会自动重发，请先核对原请求。");
      throw new Error("原 Owner 通知结果未知，已保留发送意图；不会自动重发。");
    }
    if (!record || replace) {
      const previous = record;
      record = { schemaVersion: 1, aid, ownerAid, stage: "intent", createdAt: new Date().toISOString() };
      // 原子占位使并发或进程中断后仍无法重复发送同一状态目录的通知。
      await mkdir(this.context.state, { recursive: true });
      let handle;
      const claim = previous ? this.file + ".replace" : this.file;
      try { handle = await open(claim, "wx"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("已有 Owner 发送意图正在处理或结果未知，请只查询原请求，未重复发送。"); throw error; }
      try {
        await handle.writeFile(JSON.stringify(record), "utf8"); await handle.sync();
        if (previous) {
          // 重新核验 Gateway；保留旧凭证后才能改写明确提交的新目标意图。
          const fresh = await this.snapshot(aid, ownerAid, ui);
          if (JSON.stringify(await this.record()) !== JSON.stringify(previous) || !(this.unlocked(fresh) || previous.stage === "confirmed" && this.confirmed(fresh, aid))) throw new Error("Owner 原记录或 Gateway 归属已改变，未替换发送意图。");
          await saveJson(join(this.context.state, "desktop-owner-repair-history", randomUUID() + ".json"), previous);
          await saveJson(this.file, record);
        }
      } finally { await handle.close(); if (previous) await rm(claim, { force: true }); }
      this.step(ui, "owner-send", "发送通知", "running", `发送 Owner 通知：${aid} → ${ownerAid}；发送意图已保存。`);
      try {
        ui.signal.throwIfAborted();
        const result = (await this.api.command<any>(["desktop-owner", aid, "--owner", ownerAid])).data;
        if (result?.aid !== aid || result?.ownerAid !== ownerAid || !["pending", "repaired"].includes(result?.status) || typeof result?.operationId !== "string" || !operationPattern.test(result.operationId)) throw new Error("Owner 通知结果未知，未取得有效 operation_id。");
        record.operationId = result.operationId; record.submittedAt = new Date().toISOString(); record.stage = "submitted";
        await saveJson(this.file, record);
      } catch (error) {
        // 即使取消或保存回执失败，也保留意图，不能把未知发送当成未发送。
        const details = error instanceof BridgeApiError ? error.data : undefined;
        if (details?.aid === aid && details.ownerAid === ownerAid && typeof details.operationId === "string" && operationPattern.test(details.operationId)) {
          record.operationId = details.operationId; record.submittedAt = new Date().toISOString();
        }
        record.stage = "unknown"; record.error = error instanceof Error ? error.message : String(error);
        await saveJson(this.file, record);
        this.step(ui, "owner-send", "发送通知", "failed", `Owner 通知结果未知，意图与已有凭证保留，未自动重发：${record.error}`);
        throw new Error("Owner 通知结果未知，未进入新发送；请核对原请求。", { cause: error });
      }
    }
    this.step(ui, "owner-send", "发送通知", "done", `Owner 通知已提交或沿用原请求：${aid} → ${ownerAid}；未重复发送。`);
    this.step(ui, "owner-operation", "已取得 operation_id", "done", `已取得 operation_id=${record.operationId}；提交时间=${record.submittedAt}。`);
    record.stage = "waiting"; await saveJson(this.file, record);
    this.step(ui, "owner-wait", "等待合法 Owner 确认", "running", `等待合法 Owner ${ownerAid} 确认 ${aid}；operation_id=${record.operationId}；取消后可恢复原请求。`);
    // 转移时旧自身声明可能继续存在；先用可取消轮询等到目标双重证据，再交给原审批器核验真实快照。
    const api: Api = {
      request: (path, method, body, timeout) => this.api.request(path, method, body, timeout),
      command: async <T>(args: string[]): Promise<T> => {
        if (args[0] !== "ownership") return this.api.command<T>(args);
        for (;;) {
          data = await this.snapshot(aid, ownerAid, ui);
          if (this.confirmed(data, ownerAid)) return { data } as T;
          this.log.write(`等待 Owner 声明与共识切换：AID=${aid}；目标=${ownerAid}；声明=${data.declaredOwner ?? "无"}；归属=${data.ownership.status}；共识Owner=${data.ownership.owner_aid ?? "无"}。`);
          await delay(this.pollMs, undefined, { signal: ui.signal });
        }
      },
    };
    await new AutomaticSetup(api, this.context, this.log, ui, async () => undefined).owner(aid, ownerAid, 0, { operationId: record.operationId!, submittedAt: record.submittedAt! });
    this.step(ui, "owner-wait", "等待合法 Owner 确认", "done", `合法 Owner ${ownerAid} 的声明和归属共识已确认。`);
    return this.complete(record, ui);
  }
}
