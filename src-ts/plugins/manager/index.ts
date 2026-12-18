import type { AgentRequest, AgentResponse } from "../../agent";
import type { AgentAbility, PluginContext, PluginHealth } from "../../plugin";
import { isDesktopAgent, isDesktopSessionCommand } from "../../desktop-agents";
import { managerHelp } from "./commands";
import { bridgeCatalog, checkDesktop, desktopAgents, requireImage, TASK_ABILITY_PATHS } from "./abilities";
import { AID_PATTERN } from "../../aid-pattern";

export const managerManifest = {
  id: "manager", version: "1.0.8", displayName: "桌面 Agent 管理员", type: "agent" as const,
  entry: "dist/src-ts/plugins/manager/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "management", "health"], configSchema: "config.schema.json",
};
const aidPattern = AID_PATTERN;

function agentTable(agents: AgentAbility[]): string {
  const cell = (value: string) => value.replaceAll("&", "&amp;").replaceAll("|", "&#124;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/[\r\n]+/g, " ");
  const statuses = { discovered: "已发现", installed: "已安装", starting: "启动中", ready: "就绪", degraded: "降级", stopping: "停止中", failed: "失败", disabled: "已停用" };
  const rows = agents.map(agent => {
    const tasks = (agent.abilities ?? []).filter(ability => /^(agent\/(task|chat)\/run|agent\/(image|video|document)\/generate)$/.test(ability.path));
    const other = (agent.abilities?.length ?? 0) - tasks.length;
    const abilities = agent.abilityStatus === "known"
      ? [...tasks.map(ability => ability.name), ...(other ? [`其他 ${other} 项`] : [])].join("、") || "未声明"
      : agent.abilityReason || "能力未知";
    const connection = agent.connection ? `CDP ${agent.connection.host}:${agent.connection.port}` : "端口未知";
    return `| ${[agent.id, agent.displayName, statuses[agent.status], agent.callable ? "是" : "否", connection, abilities, agent.aids.join("、") || "未绑定", agent.reason || "—"].map(cell).join(" | ")} |`;
  });
  return ["本机桌面 Agent", "", "| 桌面ID | 名称 | 状态 | 可调用 | 实际连接地址 | 声明的任务能力 | 绑定 AID | 说明 |", "| --- | --- | --- | --- | --- | --- | --- | --- |", ...rows,
    "", "表格展示主要任务能力；发送 /ablist --json 查看全部 abilities（path、name、summary）及 abilityStatus。",
    "连接地址属于桥接所在主机，仅反映本次查询；端口未知不能按默认端口判断监听失败。",
    "生图需同时满足 callable=true、abilityStatus=known 且声明 agent/image/generate；未声明或未知不能当成支持。",
    "能力来自本机插件声明，不代表 AUN 已发布、已授权或本次一定成功；按用户偏好显式 /abcall <桌面ID> <任务>。"].join("\n");
}

export class ManagerPlugin {
  readonly manifest = managerManifest;
  readonly attachmentInput = true;
  private context?: Pick<PluginContext, "config" | "pluginVersion" | "runtime">;
  private failure = "插件尚未启动";
  async activate(context: PluginContext): Promise<void> {
    this.context = context;
    const peers = context.config.allowedPeers;
    const agents = context.config.allowedAgents;
    this.failure = peers !== undefined && (!Array.isArray(peers) || !peers.every(peer => typeof peer === "string" && aidPattern.test(peer)))
      ? "allowedPeers 只能配置具体 AUN AID，空数组表示没有额外来源"
      : !Array.isArray(agents) || !agents.every(id => typeof id === "string" && isDesktopAgent(id)) ? "allowedAgents 只允许本机桌面 ID" : "";
  }
  async deactivate(): Promise<void> { this.context = undefined; this.failure = "插件已停止"; }
  async health(): Promise<PluginHealth> { return { status: this.failure ? "degraded" : "ready", ...(this.failure ? { message: this.failure } : {}), details: { modelConfigured: false } }; }
  private async catalogAgents(request: AgentRequest): Promise<AgentAbility[]> {
    const context = this.context;
    const agents = desktopAgents(await request.management!.listAgents()).filter(agent => {
      const allowed = context?.config.allowedAgents;
      return Array.isArray(allowed) && (!allowed.length || allowed.includes(agent.id));
    });
    if (!context?.runtime?.controlUrl) return agents;
    const origin = new URL(context.runtime.controlUrl);
    if (origin.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname) || origin.username || origin.password) return agents;
    const signal = request.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000);
    const read = async (id: string, kind: "health" | "config") => {
      const response = await fetch(new URL(`/api/plugins/${id}/${kind}`, origin), { signal, redirect: "error" });
      if (!response.ok) throw Error("桌面运行状态读取失败");
      return response.json();
    };
    const result = await Promise.all(agents.map(async agent => {
      if (agent.connection || agent.status !== "ready" || !["workbuddy", "qwenwork", "doubao", "dsh", "dsh-chrome"].includes(agent.id)) return agent;
      try {
        const health = await read(agent.id, "health");
        const details = health?.details;
        if (health?.status !== "ready") return agent;
        // 已发布后台没有连接字段；只从当前健康状态取实际端口，千问另核对是否为中继模式。
        if (agent.id === "qwenwork" && (details?.relayTarget || (await read(agent.id, "config"))?.relayTarget)) return agent;
        const port = details?.transport === "cdp" ? details.port : agent.id === "qwenwork" ? details?.cdpPort : undefined;
        return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535
          ? { ...agent, connection: { transport: "cdp" as const, host: "127.0.0.1" as const, port } } : agent;
      } catch { request.signal?.throwIfAborted(); return agent; }
    }));
    request.signal?.throwIfAborted();
    if (this.context !== context) throw Error("管理员已重载，请重新查询");
    await request.management!.getCaller!();
    return result;
  }
  async handle(request: AgentRequest): Promise<AgentResponse> {
    request.signal?.throwIfAborted();
    const management = request.management;
    if (this.failure) return { text: this.failure };
    if (!management?.getCaller) return { text: "请通过已授权 AUN 管理身份访问。" };
    const help = async (error?: string): Promise<AgentResponse> => {
      let catalog;
      try { catalog = bridgeCatalog((await management.getCaller!()).recipientId ?? String(this.context?.config.aid || ""), await this.catalogAgents(request)); }
      catch { request.signal?.throwIfAborted(); return { text: JSON.stringify({ ...managerHelp(error), catalogError: "桌面能力目录暂不可用，请稍后重查 /ablist --json。" }) }; }
      return { text: JSON.stringify({ ...managerHelp(error), ...catalog }) };
    };
    const usage = () => help("不支持该命令或参数。请按以下格式和示例发送消息。");
    try {
      const caller = await management.getCaller();
      if (caller.channel !== "aun") return { text: "当前来源未获授权。" };
      const text = request.task.trim();
      // 旧宿主的双参数接口同时缺少附件透传和限定范围查询，不能静默忽略这些限制。
      if (management.callAgent.length < 3 && (request.attachments?.length || text.startsWith("/absessions "))) {
        return await help("旧版后台不支持管理员附件透传或限定范围的历史查询，请升级后台后重试；本次未派发任务。");
      }
      const call = request.task.match(/^\/abcall[ \t]+([a-z][a-z0-9-]*)[ \t]([\s\S]+)$/);
      if (request.attachments?.length && !call) return await help("附件仅支持 /abcall <桌面ID> <消息正文> 透传。");
      if (text === "/abhelp") return await help();
      if (text === "/ablist" || text === "/ablist --json") {
        const catalog = bridgeCatalog((await management.getCaller!()).recipientId ?? String(this.context?.config.aid || ""), await this.catalogAgents(request));
        return { text: text === "/ablist --json" ? JSON.stringify(catalog) : agentTable(catalog.agents) };
      }
      if (text === "/abstatus") return { text: `桌面 Agent 管理员：就绪\n后台版本：${this.context?.pluginVersion?.("core") ?? "未知"}\n管理 AID：${this.context?.config.aid || "未配置"}\n管理层不使用模型` };
      const checkTarget = async (id: string, callable = false) => {
        const targets = this.context?.config.allowedAgents as string[];
        const agent = isDesktopAgent(id) && (await management.listAgents()).find(item => item.id === id && !item.capabilities.includes("management"));
        if (!agent || targets.length && !targets.includes(id) || callable && !agent.callable) throw new Error("目标不是已授权本机桌面，或当前不可调用");
      };
      if (call) {
        if (!call[2].trim()) return await usage();
        let body = call[2];
        let path: string | undefined;
        if (/^[ \t]*--ability(?:\s|$)/.test(body)) {
          const option = body.match(/^[ \t]*--ability[ \t]+([^\s]+)[ \t]([\s\S]+)$/);
          if (!option || !option[2].trim() || !(TASK_ABILITY_PATHS as readonly string[]).includes(option[1])) return await help(`能力参数格式：/abcall <桌面ID> --ability <任务能力路径> <非空正文>；仅支持 ${TASK_ABILITY_PATHS.join("、")}。agent/task/new、recent、read、switch 属于独立的会话管理 Ability，不能通过 /abcall 执行。`);
          path = option[1]; body = option[2];
        }
        try { await checkDesktop(management, this.context?.config.allowedAgents as string[], call[1], path); }
        catch (error) { return await help(error instanceof Error ? error.message : String(error)); }
        const response = await management.callAgent(call[1], body, request.attachments);
        try { requireImage(response, path); }
        catch (error) { return { ...response, text: `${response.text}\n\n${error instanceof Error ? error.message : String(error)}`, sessionId: request.sessionId }; }
        request.signal?.throwIfAborted();
        return { ...response, sessionId: request.sessionId };
      }
      if (text === "/abaid list") return { text: JSON.stringify(await management.listAunIdentities()) };
      const create = text.match(/^\/abaid create ([A-Za-z0-9][A-Za-z0-9._-]{2,255})(?: --owner ([A-Za-z0-9][A-Za-z0-9._-]{2,255}))?$/);
      if (create) {
        try { return { text: JSON.stringify(await management.createAunIdentity({ aid: create[1], ...(create[2] ? { ownerAid: create[2] } : {}) })) }; }
        catch { return { text: "身份创建未能确认完成，请先查询 /abaid list，不要重复创建。" }; }
      }
      const bind = text.match(/^\/abaid bind ([A-Za-z0-9][A-Za-z0-9._-]{2,255}) ([a-z][a-z0-9-]*)( --replace)?$/);
      if (bind) {
        if (bind[1] === this.context?.config.aid) return { text: "拒绝改绑管理员自身 AID，请使用本机配置入口。" };
        await checkTarget(bind[2]);
        return { text: JSON.stringify(await management.bindAunIdentity({ aid: bind[1], agentId: bind[2], replace: Boolean(bind[3]) })) };
      }
      if (text.startsWith("/absessions ")) {
        const command = text.replace(/^\/absessions/, "/sessions");
        if (!isDesktopSessionCommand(command)) return await usage();
        return { text: (await management.runSessionCommand(command)).replaceAll("/sessions", "/absessions") };
      }
      return await usage();
    } catch {
      request.signal?.throwIfAborted();
      return await help("操作被拒绝或未能确认完成：请检查授权、本机桌面目标及状态；写操作请先查询结果，不要自动重试。");
    }
  }
}
export function createPlugin(): ManagerPlugin { return new ManagerPlugin(); }

export default ManagerPlugin;
