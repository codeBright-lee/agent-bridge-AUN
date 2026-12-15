import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { aidPattern, Api, BridgeApiError, Journal, Paths, readJson, saveJson, systemExe } from "./common";
import { createServer } from "node:net";
import { DesktopTasks } from "./desktop-tasks";
import { launchDesktopProcess } from "./desktop-process";
import { AutomaticSetup, isCurrentAgentAid, newAgentAid, Wizard } from "./automatic";
const { WebSocket } = require("ws");
const qrcode = require("qrcode");
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const labels: Record<string, string> = { doubao: "豆包", dsh: "DSH", workbuddy: "WorkBuddy", qwenwork: "千问", chatgpt: "ChatGPT", zcode: "ZCode", hermes: "Hermes" };
// 与随安装包锁定的 T3 内置默认实例一致，首次启动前就关闭本机凭证探测。
const defaultProviders = ["codex", "claudeAgent", "cursor", "fx", "opencode", "antigravity", "kiro", "pi", "muse"];
function restrictedProviders(settings: any, expected = new Set<string>()) {
  const providerInstances: Record<string, any> = { ...Object.fromEntries(defaultProviders.map(driver => [driver, { driver }])), ...settings.providerInstances };
  for (const [id, instance] of Object.entries(providerInstances)) if (!expected.has(id)) providerInstances[id] = { ...instance, enabled: false };
  const projectSettingsOverrides: Record<string, any> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides ?? {}) as [string, any][]) {
    const providers = { ...entry.providerInstances };
    for (const [id, value] of Object.entries(providers) as [string, any][]) if (!expected.has(id)) providers[id] = { ...value, enabled: false };
    projectSettingsOverrides[projectId] = { ...entry, providerInstances: providers };
  }
  return { providerInstances, projectSettingsOverrides };
}
interface Runtime { pid: number; port: number; origin: string; startedAt: string; ownerId?: string; }
interface Owner { pid: number; stamp: string; startedAt?: string; ownerId?: string; }
interface RpcConnection { socket: any; ready: Promise<void>; next: number; pending: Map<string, { finish(error?: Error, value?: any): void }>; }
interface IdentityIntent { hostAid: string; creation: "pending" | "unknown" | "ready"; }
interface NetworkIO {
  execute(file: string, args: string[]): Promise<string>;
  launch(file: string, args: string[], options: any): Promise<number>;
  stamp(pid: number): Promise<string | undefined>;
  alive(pid: number): boolean;
  terminate(pid: number): Promise<void>;
}
export function validateNetworkInput(operation: string, input: unknown): Record<string, any> {
  const allowed: Record<string, string[]> = { "network-status": [], "network-start": ["hostAid"], "network-stop": [], "network-qr": [], "network-revoke": ["peerAid"] };
  if (!allowed[operation] || !object(input) || Object.keys(input).some(key => !allowed[operation].includes(key))) throw new Error("手机共享操作包含不支持的参数。");
  if (input.hostAid !== undefined && (typeof input.hostAid !== "string" || input.hostAid.length > 254 || !aidPattern.test(input.hostAid))) throw new Error("共享宿主 AID 格式无效。");
  if (operation === "network-revoke" && (typeof input.peerAid !== "string" || input.peerAid.length > 254 || !aidPattern.test(input.peerAid))) throw new Error("待撤销的手机 AID 格式无效。");
  return input;
}

/** 独立 T3 环境负责手机协议与授权，本层只管理本工程的运行凭证和正式管理接口。 */
export class DesktopNetwork {
  readonly data: string;
  readonly node: string;
  readonly server: string;
  readonly ownerFile: string;
  readonly identityFile: string;
  readonly io: NetworkIO;
  readonly tasks: DesktopTasks;
  private readonly connections = new Map<string, RpcConnection>();
  constructor(readonly api: Api | undefined, readonly context: Paths, io: Partial<NetworkIO> = {}) {
    this.data = join(context.user, "mobile-environment", digest(resolve(context.state)).slice(0, 20));
    this.node = join(context.install, "mobile", "runtime", "node.exe");
    this.server = join(context.install, "mobile", "server", "bin.mjs");
    this.tasks = new DesktopTasks({ ...context, install: this.data }, new Journal(context));
    this.ownerFile = join(this.data, "bridge-process.json"); this.identityFile = join(this.data, "bridge-identity.json");
    this.io = {
      execute: async (file, args) => {
        try { return (await promisify(execFile)(file, args, { shell: false, windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout; }
        catch { throw new Error("T3 本地管理命令失败，请检查手机共享运行组件。"); }
      },
      launch: async (file, args, options) => {
        const id = randomUUID();
        const logPath = join(this.data, "server-stderr.log");
        const launched = await launchDesktopProcess(this.context, { id, directory: join(this.data, "processes"), executable: file, args,
          cwd: options.cwd, env: options.env ?? {}, logPath });
        return launched.pid;
      },
      stamp: pid => this.processStamp(pid),
      alive: pid => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } },
      terminate: async pid => { process.kill(pid, "SIGTERM"); },
      ...io,
    };
  }
  available(): boolean { return existsSync(this.node) && existsSync(this.server); }
  async processStamp(pid: number): Promise<string | undefined> {
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
    try {
      if (process.platform === "linux") {
        const [cmd, stat] = await Promise.all([readFile(`/proc/${pid}/cmdline`, "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]);
        const args = cmd.split("\0");
        if (!args.includes(this.server) || args[args.indexOf("--base-dir") + 1] !== this.data) return undefined;
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return digest(cmd + fields[19]);
      }
      if (process.platform === "win32") {
        const script = `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}';if($p){$p|Select-Object ProcessId,CreationDate,ExecutablePath,CommandLine|ConvertTo-Json -Compress}`;
        const raw = await this.io.execute(systemExe("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script]);
        if (!raw.trim()) return undefined;
        const value = JSON.parse(raw);
        if (typeof value.CommandLine !== "string" || !value.CommandLine.includes(this.server) || !value.CommandLine.includes(this.data) || resolve(value.ExecutablePath).toLowerCase() !== resolve(this.node).toLowerCase()) return undefined;
        return digest(JSON.stringify(value));
      }
      throw new Error("当前平台不能核验手机共享进程凭证。");
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw error;
    }
  }
  async runtime(): Promise<Runtime | undefined> {
    const value = await readJson<any>(join(this.data, "userdata", "server-runtime.json"), undefined);
    if (!value) return undefined;
    if (value.version !== 1 || !Number.isSafeInteger(value.pid) || value.pid <= 0 || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || value.origin !== `http://127.0.0.1:${value.port}` || typeof value.startedAt !== "string" || !Number.isFinite(Date.parse(value.startedAt))) throw new Error("手机共享运行状态文件无效，未连接其它服务。");
    return value;
  }
  async ownedRuntime(): Promise<Runtime | undefined> {
    const owner = await readJson<Owner | undefined>(this.ownerFile, undefined);
    if (!owner) return undefined;
    if (!Number.isSafeInteger(owner.pid) || typeof owner.stamp !== "string") throw new Error("手机共享进程凭证无效。");
    const stamp = await this.io.stamp(owner.pid);
    if (!stamp) return undefined;
    if (stamp !== owner.stamp) throw new Error("手机共享进程凭证已变化，拒绝接管或结束其它进程。");
    const runtime = await this.runtime();
    if (!runtime || runtime.pid !== owner.pid || owner.startedAt && owner.startedAt !== runtime.startedAt || owner.ownerId && owner.ownerId !== runtime.ownerId) throw new Error("手机共享运行状态与本工程进程凭证不匹配。");
    return runtime;
  }
  async http(runtime: Runtime, path: string, token?: string, body?: unknown): Promise<any> {
    const response = await fetch(runtime.origin + path, { method: body === undefined ? "GET" : "POST", headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`手机共享接口失败（HTTP ${response.status}）。`);
    return response.json();
  }
  async descriptor(runtime: Runtime) {
    const value = await this.http(runtime, "/.well-known/t3/environment");
    if (!object(value) || typeof value.environmentId !== "string" || !value.environmentId || value.orchestrationProtocolVersion !== 2) throw new Error("手机共享服务描述与 T3 协议不匹配。");
    return value;
  }
  async rpc(runtime: Runtime, token: string, tag: string, payload: unknown): Promise<any> {
    let connection = this.connections.get(token);
    if (!connection) {
      const socket = new WebSocket(runtime.origin.replace(/^http:/, "ws:") + "/ws?orchestrationProtocol=2", { headers: { authorization: "Bearer " + token }, maxPayload: 8 * 1024 * 1024 });
      const pending: RpcConnection["pending"] = new Map();
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { socket.terminate(); reject(new Error("手机共享管理连接超时。")); }, 10000);
        socket.once("open", () => { clearTimeout(timer); resolve(); });
        socket.once("error", () => { clearTimeout(timer); reject(new Error("无法连接手机共享管理服务。")); });
        socket.once("close", () => { clearTimeout(timer); reject(new Error("手机共享管理连接提前结束。")); });
      });
      connection = { socket, ready, pending, next: 0 }; this.connections.set(token, connection);
      socket.on("message", (raw: Buffer) => {
        try {
          const data = JSON.parse(String(raw));
          if (data._tag === "Ping") { socket.send(JSON.stringify({ _tag: "Pong" })); return; }
          const request = pending.get(data.requestId); if (!request) return;
          if (data._tag === "Chunk") {
            socket.send(JSON.stringify({ _tag: "Ack", requestId: data.requestId }));
            const snapshot = data.values?.find((value: any) => value?.type === "snapshot");
            if (snapshot) { socket.send(JSON.stringify({ _tag: "Interrupt", requestId: data.requestId })); request.finish(undefined, snapshot.config); }
          }
          if (data._tag === "Exit") data.exit?._tag === "Success" ? request.finish(undefined, data.exit.value) : request.finish(new Error("T3 拒绝手机共享管理请求。"));
        } catch { for (const request of pending.values()) request.finish(new Error("手机共享管理响应格式无效。")); }
      });
      const fail = () => { for (const request of pending.values()) request.finish(new Error("手机共享管理连接提前结束。")); };
      socket.on("error", fail); socket.on("close", fail);
    }
    const channel = connection; await channel.ready;
    if (channel.socket.readyState !== WebSocket.OPEN) throw new Error("手机共享管理连接已关闭。");
    return new Promise((resolve, reject) => {
      const id = String(++channel.next);
      const timer = setTimeout(() => { channel.socket.send(JSON.stringify({ _tag: "Interrupt", requestId: id })); finish(new Error("手机共享管理请求超时。")); }, 15000);
      const finish = (error?: Error, value?: any) => { clearTimeout(timer); channel.pending.delete(id); if (error) reject(error); else resolve(value); };
      channel.pending.set(id, { finish });
      channel.socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }), (error?: Error) => { if (error) finish(new Error("手机共享管理请求发送失败。")); });
    });
  }
  async authenticated<T>(runtime: Runtime, work: (token: string) => Promise<T>): Promise<T> {
    let session: any;
    try { session = JSON.parse(await this.io.execute(this.node, [this.server, "auth", "session", "issue", "--base-dir", this.data, "--ttl", "2m", "--json"])); }
    catch { throw new Error("无法取得手机共享的临时本机管理会话。"); }
    if (typeof session.token !== "string" || !session.token || typeof session.sessionId !== "string" || !session.sessionId) throw new Error("T3 临时管理会话响应无效。");
    try { return await work(session.token); }
    finally {
      const connection = this.connections.get(session.token); this.connections.delete(session.token); connection?.socket.close();
      await this.io.execute(this.node, [this.server, "auth", "session", "revoke", "--base-dir", this.data, session.sessionId]);
    }
  }
  async snapshot(runtime: Runtime, token: string) {
    const [settings, config, descriptor] = await Promise.all([this.rpc(runtime, token, "server.getSettings", {}), this.rpc(runtime, token, "subscribeServerConfig", { omitKeybindings: true }), this.descriptor(runtime)]);
    if (!object(settings?.aunNetwork) || !Array.isArray(settings.aunNetwork.allowedPeers)) throw new Error("手机共享设置响应无效。");
    return { installed: this.available(), available: this.available(), logPath: join(this.data, "server-stderr.log"), running: true, enabled: settings.aunNetwork.enabled === true, hostAid: settings.aunNetwork.aid, allowedPeers: settings.aunNetwork.allowedPeers, state: config?.aunNetworkStatus?.state ?? "error", deviceId: config?.aunNetworkStatus?.deviceId, error: config?.aunNetworkStatus?.error, environmentId: descriptor.environmentId, label: descriptor.label };
  }
  async assertUnoccupied() {
    const existing = await this.runtime();
    if (existing && this.io.alive(existing.pid)) throw new Error("同一手机共享环境仍由其它安装或旧版进程占用，请先退出旧版的手机共享；未覆盖进程凭证或启动第二个服务。");
  }
  async offline() {
    const occupied = await this.assertUnoccupied().then(() => undefined, error => error.message as string);
    const intent = await readJson<IdentityIntent | undefined>(this.identityFile, undefined);
    const settings = await readJson<any>(join(this.data, "userdata", "settings.json"), {});
    let error = occupied ?? (this.available() ? undefined : "手机共享运行组件尚未安装，请修复或升级桌面安装包。");
    if (!error && intent && this.api) {
      const listed = await this.api.command<any>(["list"]);
      if (!Array.isArray(listed.data?.aids)) throw new Error("后台 AUN 身份清单无效。");
      if (!listed.data.aids.includes(intent.hostAid)) error = intent.creation === "ready"
        ? "原共享身份已移除；重新开启共享将保留手机授权并申请新的六位后缀身份。"
        : "共享身份创建尚未确认，请核对原 AID 后重试。";
    }
    const allowedPeers = Array.isArray(settings?.aunNetwork?.allowedPeers) ? settings.aunNetwork.allowedPeers.filter((aid: unknown) => typeof aid === "string" && aidPattern.test(aid)) as string[] : [];
    return { installed: this.available(), available: this.available(), logPath: join(this.data, "server-stderr.log"), running: false, enabled: false, hostAid: intent?.hostAid, allowedPeers, state: error ? "error" : "disabled", ...(error ? { error } : {}) };
  }
  async identity(hostAid?: string) {
    if (!this.api) throw new Error("后台未运行，无法核验共享身份。");
    const [identities, listed] = await Promise.all([this.api.request<any>("/api/plugins/aun/identities"), this.api.command<any>(["list"])]);
    if (!object(identities.bindings) || !Array.isArray(listed.data?.aids) || listed.data.aids.some((aid: any) => typeof aid !== "string" || !aidPattern.test(aid))) throw new Error("后台 AUN 身份清单无效。");
    const bindings: Record<string, string> = identities.bindings;
    if (Object.keys(bindings).some(aid => !aidPattern.test(aid) || typeof bindings[aid] !== "string")) throw new Error("后台身份绑定清单无效。");
    if (Object.values(bindings).filter(plugin => plugin === "manager").length !== 1) throw new Error("需先配置唯一的桥接管理员，再开启手机共享。");
    if (Object.values(bindings).filter(plugin => plugin !== "manager").length > 32) throw new Error("手机环境最多支持 32 个已绑定 Agent。");
    const config = await this.api.request<any>("/api/plugins/aun/config");
    if (!object(config)) throw new Error("AUN 插件配置无效。");
    const saved = await readJson<IdentityIntent | undefined>(this.identityFile, undefined);
    if (saved && (!aidPattern.test(saved.hostAid) || !["pending", "unknown", "ready"].includes(saved.creation))) throw new Error("共享身份意图文件无效，已保留原文件。");
    if (hostAid && bindings[hostAid]) throw new Error("共享宿主必须使用独立 AID，不能接管管理员或已绑定 Agent。");
    if (hostAid && saved && hostAid !== saved.hostAid) throw new Error("本环境已经选择独立共享 AID，请继续使用原身份。");
    let intent = saved;
    if (intent?.creation === "ready" && !listed.data.aids.includes(intent.hostAid) && !hostAid) {
      // 已确认创建过且现已移除的身份可以换新；未知创建结果仍只核对原申请。
      await saveJson(join(this.data, "bridge-identity-previous.json"), intent);
      intent = { hostAid: newAgentAid("mobile"), creation: "pending" };
      await saveJson(this.identityFile, intent);
    }
    if (!intent) {
      intent = { hostAid: hostAid ?? newAgentAid("mobile"), creation: hostAid ? "ready" : "pending" };
      if (hostAid && !listed.data.aids.includes(hostAid)) throw new Error("指定共享宿主不在本工程的本地 AID 列表中。");
      await saveJson(this.identityFile, intent);
    }
    if (bindings[intent.hostAid]) throw new Error("共享 AID 已被绑定到 Agent，未启动共享服务。");
    if (!listed.data.aids.includes(intent.hostAid)) {
      if (intent.creation !== "pending") throw new Error("共享身份创建结果未知或身份已移除，请先核对原 AID；未另建身份。");
      let ownerAid = typeof config.owner_aid === "string" ? config.owner_aid.trim() : "";
      if (!ownerAid) {
        const managerAid = Object.keys(bindings).find(aid => bindings[aid] === "manager")!;
        const ownership = await this.api.command<any>(["ownership", managerAid]);
        ownerAid = ownership.data?.declaredOwner;
      }
      if (typeof ownerAid !== "string" || ownerAid.length > 254 || !aidPattern.test(ownerAid) || bindings[ownerAid] && bindings[ownerAid] !== "manager") throw new Error("无法确认用户或 Bridge Owner，请先核验管理员归属或配置默认 Owner；未创建共享身份。");
      intent.creation = "unknown"; await saveJson(this.identityFile, intent);
      try { await this.api.command(["create", intent.hostAid, "--owner", ownerAid]); }
      catch (error) {
        if (error instanceof BridgeApiError && error.data?.created === false && error.data.aid === intent.hostAid) {
          intent.creation = "pending"; await saveJson(this.identityFile, intent);
          throw new Error("共享身份已明确拒绝创建；修正配置后可重试原 AID。");
        }
        throw new Error("共享身份创建结果未知，请刷新核对原 AID；未另建身份。");
      }
      const check = await this.api.command<any>(["list"]);
      if (!Array.isArray(check.data?.aids) || !check.data.aids.includes(intent.hostAid)) throw new Error("共享身份创建尚未确认，请刷新核对原 AID。");
    }
    intent.creation = "ready"; await saveJson(this.identityFile, intent);
    const health = await this.api.request<any>("/api/plugins/aun/health");
    if (typeof health?.details?.identityStorePath !== "string" || !health.details.identityStorePath.trim()) throw new Error("后台未提供实际 AUN 身份库目录，无法启动共享。");
    const aunPath = resolve(health.details.identityStorePath);
    let checkPath = aunPath;
    while (true) {
      if (checkPath.split(/[\\/]+/).some(part => part.toLowerCase() === ".evolcore")) throw new Error("手机共享必须使用本工程的独立 AUN 身份目录。");
      try {
        const actual = await realpath(checkPath);
        if (actual.split(/[\\/]+/).some(part => part.toLowerCase() === ".evolcore")) throw new Error("手机共享不能接管外部工程的身份目录。");
        break;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const parent = dirname(checkPath); if (parent === checkPath) break; checkPath = parent;
    }
    let encryptionSeed = config.encryption_seed;
    if (encryptionSeed === "******") {
      const stored = await readJson<any>(join(this.context.state, "aun", "config.json"));
      encryptionSeed = stored.encryption_seed;
    }
    if (encryptionSeed !== undefined && (typeof encryptionSeed !== "string" || encryptionSeed === "******")) throw new Error("本工程 AUN 存储配置不可读取。");
    const callerFile = join(this.data, "agent-bridge.json");
    const temporary = callerFile + "." + randomBytes(6).toString("hex") + ".new";
    try {
      const output = await open(temporary, "wx", 0o600);
      try { await output.writeFile(JSON.stringify({ aid: intent.hostAid, aunPath, encryptionSeed: encryptionSeed || "evol", desktopFriends: { node: this.context.node, entry: join(this.context.install, "node", "entry.js"), installRoot: this.context.install, state: this.context.state, home: this.context.home, local: this.context.local } })); }
      finally { await output.close(); }
      await rename(temporary, callerFile);
    } finally { await rm(temporary, { force: true }); }
    return { hostAid: intent.hostAid, bindings };
  }
  async startProcess(): Promise<Runtime> {
    const active = await this.ownedRuntime(); if (active) return active;
    await this.assertUnoccupied();
    const settingsFile = join(this.data, "userdata", "settings.json"), settings = await readJson<any>(settingsFile, {});
    if (!object(settings)) throw new Error("手机共享设置文件无效，已保留原文件。");
    await saveJson(settingsFile, { ...settings, ...restrictedProviders(settings) });
    const cwd = join(this.data, "workspace"); await mkdir(cwd, { recursive: true });
    // 使用主命令的项目引导参数；serve 子命令尚不接受该参数。
    const reservation = createServer();
    const port = await new Promise<number>((resolve, reject) => {
      reservation.once("error", reject);
      reservation.listen(0, "127.0.0.1", () => { const port = (reservation.address() as { port: number }).port; reservation.close(error => error ? reject(error) : resolve(port)); });
    });
    // 原版 CLI 不接受端口 0，由系统分配回环端口后交给 T3；竞争占用会使启动检查失败。
    const args = [this.server, "--base-dir", this.data, "--host", "127.0.0.1", "--port", String(port), "--no-browser", "--auto-bootstrap-project-from-cwd"];
    const pid = await this.io.launch(this.node, args, { cwd, detached: true, env: { USERPROFILE: this.context.home, LOCALAPPDATA: this.context.local, AGENT_BRIDGE_STATE_DIR: this.context.state, T3CODE_NO_BROWSER: "true", T3CODE_HOME: this.data } });
    const stamp = await this.io.stamp(pid); if (!stamp) throw new Error("手机共享进程启动后无法核验凭证。");
    const owner: Owner = { pid, stamp }; await saveJson(this.ownerFile, owner);
    for (let count = 0; count < 150; count++) {
      if (await this.io.stamp(pid) !== stamp) throw new Error("手机共享进程在就绪前退出，请检查运行组件。");
      const runtime = await this.runtime();
      if (runtime?.pid === pid) {
        try { await this.descriptor(runtime); owner.startedAt = runtime.startedAt; owner.ownerId = runtime.ownerId; await saveJson(this.ownerFile, owner); return runtime; }
        catch { /* 等待 HTTP 服务完成监听。 */ }
      }
      await sleep(200);
    }
    throw new Error("手机共享启动超时，已保留进程凭证供下次状态检查。");
  }
  async configureProviders(runtime: Runtime, token: string, bindings: Record<string, string>) {
    const settings = await this.rpc(runtime, token, "server.getSettings", {});
    const config = await this.rpc(runtime, token, "subscribeServerConfig", { omitKeybindings: true });
    for (const provider of config.providers ?? []) if (!settings.providerInstances[provider.instanceId]) settings.providerInstances[provider.instanceId] = { driver: provider.driver };
    const agents = Object.entries(bindings).filter(([aid, plugin]) => plugin !== "manager" && aidPattern.test(aid) && typeof plugin === "string").sort(([first], [second]) => first.localeCompare(second));
    const providers = agents.map(([aid, plugin]) => ({ instanceId: "bridge_" + digest(aid).slice(0, 20), displayName: labels[plugin] ?? plugin, args: ["--peer", aid] }));
    if (agents.length >= 2) providers.push({ instanceId: "bridge_all", displayName: "全部桌面 Agent（各自独立会话）", args: ["--peers", agents.map(([aid]) => aid).join(",")] });
    const expected = new Set(providers.map(provider => provider.instanceId)), restricted = restrictedProviders(settings, expected);
    await this.rpc(runtime, token, "server.updateSettings", { patch: { projectSettingsOverrides: restricted.projectSettingsOverrides } });
    for (const [instanceId, instance] of Object.entries(restricted.providerInstances)) {
      if (expected.has(instanceId)) continue;
      if (/^bridge_(?:[a-f0-9]{20}|all)$/.test(instanceId)) await this.rpc(runtime, token, "server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "remove", instanceId } });
      else await this.rpc(runtime, token, "server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId, instance } });
    }
    for (const { instanceId, displayName, args } of providers) {
      const instance = { driver: "acpRegistry", enabled: true, usageAccess: "denied", displayName, config: { source: "local", commandPath: this.context.node, commandArgs: [join(this.context.install, "node", "desktop-acp.js"), ...args] } };
      await this.rpc(runtime, token, "server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId, instance } });
    }
  }
  async stop(runtime: Runtime) {
    const owner = await readJson<Owner>(this.ownerFile);
    if (await this.io.stamp(runtime.pid) !== owner.stamp || (await this.ownedRuntime())?.pid !== runtime.pid) throw new Error("手机共享进程凭证变化，未停止其它进程。");
    await this.io.terminate(runtime.pid);
    for (let count = 0; count < 50; count++) { if (await this.io.stamp(runtime.pid) !== owner.stamp) { await rm(this.ownerFile, { force: true }); return; } await sleep(100); }
    throw new Error("手机共享进程尚未退出，已保留凭证；未强制结束其它进程。");
  }
  async stopForUpdate(): Promise<void> {
    const runtime = await this.ownedRuntime();
    if (runtime) await this.stop(runtime);
    else await this.assertUnoccupied();
  }
  async renewLegacyIdentity(wizard: Wizard): Promise<void> {
    const saved = await readJson<IdentityIntent | undefined>(this.identityFile, undefined);
    if (!saved || isCurrentAgentAid("mobile", saved.hostAid)) return;
    if (!this.api || saved.creation !== "ready" || !aidPattern.test(saved.hostAid)) throw new Error("旧共享身份创建状态未确认，停止换新并保留原身份。");
    await this.stopForUpdate();
    const current = await this.api.command<any>(["list"]);
    if (!Array.isArray(current.data?.aids)) throw new Error("后台 AUN 身份清单无效。");
    if (!current.data.aids.includes(saved.hostAid)) {
      const detail = `旧共享身份 ${saved.hostAid} 已移除，保留授权并恢复六位后缀身份。`;
      wizard.progress({ id: "mobile-aid-renewal", label: "恢复共享 AID", status: "running", detail });
      const restored = await this.identity();
      wizard.progress({ id: "mobile-aid-renewal", label: "恢复共享 AID", status: "done", detail: `${detail} 新身份：${restored.hostAid}` });
      return;
    }
    const file = join(this.data, "bridge-identity-renewal.json");
    let plan = await readJson<{ oldAid: string; hostAid: string; ownerAid: string } | undefined>(file, undefined);
    if (!plan) {
      const data = (await this.api.command<any>(["ownership", saved.hostAid])).data;
      if (data?.type !== "agent" || !aidPattern.test(data.declaredOwner)) throw new Error("旧共享身份 Owner 无效，未换新。");
      const hostAid = newAgentAid("mobile");
      plan = { oldAid: saved.hostAid, hostAid, ownerAid: data.declaredOwner === saved.hostAid ? hostAid : data.declaredOwner };
      await saveJson(file, plan);
    }
    if (plan.oldAid !== saved.hostAid || !isCurrentAgentAid("mobile", plan.hostAid) || !aidPattern.test(plan.ownerAid)) throw new Error("共享身份换新进度无效，未另建身份。");
    const detail = `共享身份：${plan.oldAid} → ${plan.hostAid}；Owner=${plan.ownerAid}`;
    wizard.progress({ id: "mobile-aid-renewal", label: "更新共享 AID", status: "running", detail });
    const listed = await this.api.command<any>(["list"]);
    if (!Array.isArray(listed.data?.aids) || !listed.data.aids.includes(plan.oldAid)) throw new Error("旧共享身份已变化，未换新。");
    if (!listed.data.aids.includes(plan.hostAid)) await this.api.command(["create", plan.hostAid, "--owner", plan.ownerAid]);
    const log = new Journal(this.context);
    await new AutomaticSetup(this.api, this.context, log, wizard, async () => undefined).owner(plan.hostAid, plan.ownerAid, 120_000);
    await saveJson(this.identityFile, { hostAid: plan.hostAid, creation: "ready" });
    log.write("共享新身份与 Owner 已确认，旧身份和手机授权保留：" + detail);
    wizard.progress({ id: "mobile-aid-renewal", label: "更新共享 AID", status: "done", detail });
  }
  async run(operation: string, raw: unknown): Promise<any> {
    const input = validateNetworkInput(operation, raw);
    const perform = async () => {
      if (operation === "network-status") {
        const runtime = await this.ownedRuntime(); if (!runtime) return this.offline();
        return this.authenticated(runtime, token => this.snapshot(runtime, token));
      }
      if (!this.available()) throw new Error("手机共享运行组件尚未安装，请修复或升级桌面安装包。");
      if (operation === "network-start") {
        if (!existsSync(join(this.context.install, "node", "desktop-acp.js"))) throw new Error("手机聊天适配组件尚未安装。");
        if (!await this.ownedRuntime()) await this.assertUnoccupied();
        const identity = await this.identity(input.hostAid), runtime = await this.startProcess();
        return this.authenticated(runtime, async token => {
          await this.configureProviders(runtime, token, identity.bindings);
          const settings = await this.rpc(runtime, token, "server.getSettings", {});
          await this.rpc(runtime, token, "server.updateSettings", { patch: { aunNetwork: { ...settings.aunNetwork, enabled: true, aid: identity.hostAid } } });
          return this.snapshot(runtime, token);
        });
      }
      const runtime = await this.ownedRuntime();
      if (!runtime) { if (operation === "network-stop") { await this.assertUnoccupied(); return this.offline(); } throw new Error("手机共享服务未运行，请先开启共享。"); }
      if (operation === "network-stop") {
        await this.authenticated(runtime, async token => {
          const settings = await this.rpc(runtime, token, "server.getSettings", {});
          await this.rpc(runtime, token, "server.updateSettings", { patch: { aunNetwork: { ...settings.aunNetwork, enabled: false } } });
        });
        await this.stop(runtime); return this.offline();
      }
      return this.authenticated(runtime, async token => {
        const status = await this.snapshot(runtime, token);
        if (operation === "network-revoke") {
          await this.rpc(runtime, token, "server.updateSettings", { patch: { aunNetwork: { enabled: status.enabled, aid: status.hostAid, allowedPeers: status.allowedPeers.filter((aid: string) => aid !== input.peerAid) } } });
          return this.snapshot(runtime, token);
        }
        if (!status.enabled || status.state !== "ready") throw new Error("手机共享尚未就绪，无法生成扫码凭证。");
        const result = await this.http(runtime, "/api/aun/enrollment", token, {});
        if (typeof result.qrUrl !== "string" || !result.qrUrl.startsWith("t3code://aun-pair#") || typeof result.expiresAt !== "number" || result.expiresAt <= Date.now()) throw new Error("T3 手机扫码凭证无效或已过期。");
        return { qrUrl: result.qrUrl, expiresAt: result.expiresAt, qrPngBase64: (await qrcode.toBuffer(result.qrUrl, { type: "png", errorCorrectionLevel: "M", margin: 2, width: 320 })).toString("base64") };
      });
    };
    return operation === "network-status" ? perform() : this.tasks.exclusive(perform);
  }
}
