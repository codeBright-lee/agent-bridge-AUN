import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir, release } from "node:os";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { inspect, promisify } from "node:util";

export const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
export function isNpmExecPackage(packageRoot: string): boolean {
  return /(?:^|[\\/])_npx[\\/][^\\/]+[\\/]node_modules[\\/]/i.test(packageRoot);
}
export const aidPattern = /^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$/;
const operationIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
export const officeIds = ["workbuddy", "qwenwork", "doubao", "dsh", "dsh-chrome", "chatgpt", "zcode", "hermes"];
export function isValidOnboardingProgress(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, any>, agents = state.agents;
  return state.schemaVersion === 1 && typeof state.ownerAid === "string" && aidPattern.test(state.ownerAid) && typeof state.bridgeAid === "string" && aidPattern.test(state.bridgeAid)
    && (state.generatedBridgeAid === undefined || typeof state.generatedBridgeAid === "boolean")
    && (state.ownerRequest === undefined || !!state.ownerRequest && typeof state.ownerRequest === "object" && !Array.isArray(state.ownerRequest)
      && typeof state.ownerRequest.operationId === "string" && operationIdPattern.test(state.ownerRequest.operationId)
      && typeof state.ownerRequest.submittedAt === "string" && Number.isFinite(Date.parse(state.ownerRequest.submittedAt)))
    && !!agents && typeof agents === "object" && !Array.isArray(agents)
    && Object.entries(agents).every(([id, agent]: [string, any]) => officeIds.includes(id) && !!agent && typeof agent === "object" && !Array.isArray(agent) && typeof agent.status === "string"
      && (agent.mode === undefined || ["create", "bind", "skip"].includes(agent.mode))
      && (agent.messageTest === undefined || !!agent.messageTest && typeof agent.messageTest === "object" && !Array.isArray(agent.messageTest)
        && agent.messageTest.selfAid === state.bridgeAid && typeof agent.messageTest.threadId === "string" && /^thread-[0-9]+-[a-f0-9]{4}-[a-f0-9]{4}$/.test(agent.messageTest.threadId)
        && typeof agent.messageTest.token === "string" && /^安装测试通过-[a-f0-9]{12}$/.test(agent.messageTest.token)
        && (agent.messageTest.bindingTime === undefined || typeof agent.messageTest.bindingTime === "string")
        && (agent.messageTest.requestId === undefined || typeof agent.messageTest.requestId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(agent.messageTest.requestId))
        && (agent.messageTest.reply === undefined || agent.messageTest.reply === agent.messageTest.token && typeof agent.messageTest.requestId === "string"))
      && (agent.mode === "skip" ? agent.status === "skipped" && agent.aid === undefined : typeof agent.aid === "string" && aidPattern.test(agent.aid)));
}
export interface Paths { install: string; state: string; user: string; local: string; home: string; temp: string; node: string; cli: string; host: string; }
export function paths(install?: string, env = process.env): Paths {
  install = resolve(install ?? env.AGENT_BRIDGE_INSTALL_ROOT ?? resolve(__dirname, ".."));
  const home = env.USERPROFILE ?? homedir();
  const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const temp = env.TMPDIR ?? join(local, "agent-bridge-aun", "temporary", randomUUID());
  return { install, home, local, temp, user: join(home, ".agent-bridge"), state: resolve(env.AGENT_BRIDGE_STATE_DIR ?? join(home, ".agent-bridge", "state")), node: join(install, "runtime", "node.exe"), cli: join(install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), host: join(install, "windows-host.exe") };
}
export async function cleanupRetiredNpmPayloads(context: Paths): Promise<string[]> {
  const deferred: string[] = [];
  const entries = await readdir(context.install, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\.npm-cleanup-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const directory = join(context.install, entry.name);
    try { await rm(directory, { recursive: true, force: true }); }
    catch (error) {
      if (!["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      deferred.push(directory);
    }
  }
  return deferred;
}
export async function migrateLegacyUserConfig(home: string): Promise<void> {
  const legacy = join(home, ".mab"), target = join(home, ".agent-bridge");
  let entries;
  try {
    const info = await lstat(legacy);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`旧安装配置路径不是普通目录，未迁移：${legacy}`);
    entries = await readdir(legacy, { withFileTypes: true });
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (existsSync(target)) {
    const info = await lstat(target);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`新安装配置路径不是普通目录，未迁移：${target}`);
  }
  await mkdir(target, { recursive: true });
  for (const entry of entries) {
    const source = join(legacy, entry.name), destination = join(target, entry.name);
    if (!existsSync(destination)) { await moveLegacyPath(source, destination); continue; }
    if (entry.isFile() && (await lstat(destination)).isFile() && (await readFile(source)).equals(await readFile(destination))) { await rm(source, { force: true }); continue; }
    const conflicts = join(target, "migration-conflicts", "legacy-mab");
    await mkdir(conflicts, { recursive: true });
    const backup = join(conflicts, entry.name);
    await moveLegacyPath(source, existsSync(backup) ? `${backup}.${randomUUID()}` : backup);
  }
  // 旧目录删除失败时不能报告迁移成功，否则后续安装仍可能读到旧配置。
  await rmdir(legacy);
}
async function moveLegacyPath(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  try { await rename(source, target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const info = await lstat(source);
    if (info.isDirectory() && !info.isSymbolicLink()) await cp(source, target, { recursive: true, errorOnExist: true, force: false });
    else if (info.isSymbolicLink()) throw new Error(`旧安装配置位于不同磁盘且为链接，未自动迁移：${source}`);
    else await cp(source, target, { errorOnExist: true, force: false });
    await rm(source, { recursive: info.isDirectory(), force: false });
  }
}
export async function migrateLegacyStateDirectory(home: string, env = process.env): Promise<void> {
  if (env.AGENT_BRIDGE_STATE_DIR) return;
  const target = join(home, ".agent-bridge", "state");
  const candidates = [...new Set([env.APPDATA && join(env.APPDATA, "agent-bridge", "state"), join(home, ".agent-bridge", "agent-bridge", "state")].filter((path): path is string => !!path && resolve(path) !== resolve(target) && existsSync(path)))];
  if (!candidates.length) return;
  if (candidates.length > 1 || existsSync(target)) throw new Error(`新旧后台状态目录同时存在，已保留全部数据，请先整理后重试：${[...candidates, ...(existsSync(target) ? [target] : [])].join("；")}`);
  const source = candidates[0], info = await lstat(source);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`旧后台状态路径不是普通目录，未迁移：${source}`);
  await mkdir(dirname(target), { recursive: true });
  try { await rename(source, target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(source, target, { recursive: true, errorOnExist: true, force: false });
    await rm(source, { recursive: true });
  }
  for (const parent of [dirname(source), dirname(dirname(source))]) {
    if (parent === resolve(home) || parent === resolve(join(home, ".agent-bridge"))) continue;
    try { await rmdir(parent); } catch { /* 只清理由迁移留下的空父目录。 */ }
  }
}
export class Journal {
  readonly file: string;
  offset: number;
  step = "准备";
  constructor(readonly context: Paths) { this.file = join(context.local, "agent-bridge-aun", "maintenance.log"); mkdirSync(dirname(this.file), { recursive: true }); appendFileSync(this.file, "", "utf8"); this.offset = statSync(this.file).size; }
  write(message: string): void {
    const limit = 2 * 1024 * 1024;
    const line = Buffer.from(`${new Date().toISOString()} [${this.step}] ${message}\r\n`);
    const chunk = line.subarray(Math.max(0, line.length - limit));
    if (statSync(this.file).size + chunk.length > limit) { writeFileSync(this.file, ""); this.offset = 0; }
    appendFileSync(this.file, chunk);
  }
  environment(): void { this.write(`Windows=${release()}；架构=${process.arch}；Node=${process.version}；运行程序=${process.execPath}；安装目录=${this.context.install}；状态目录=${this.context.state}`); }
  error(error: unknown): string { const detail = inspect(error, { depth: 6, colors: false }); this.write(detail); return `步骤：${this.step}\n${detail}\n\n完整日志：${this.file}`; }
}
export async function readJson<T = any>(file: string, fallback?: T): Promise<T> {
  try { return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" && arguments.length > 1) return fallback!; throw new Error(`无法读取配置：${file}`, { cause: error }); }
}
export async function saveJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.new`;
  try { await writeFile(temporary, JSON.stringify(value, null, 2), "utf8"); await rename(temporary, file); }
  finally { await rm(temporary, { force: true }); }
}
const execute = promisify(execFile);
export async function run(file: string, argv: string[], timeout = 120_000): Promise<string> {
  try {
    const { stdout } = await execute(file, argv, { windowsHide: true, encoding: "buffer", timeout, maxBuffer: 16 * 1024 * 1024 });
    return stdout.includes(Buffer.from([0, 0])) || stdout[1] === 0 ? stdout.toString("utf16le").replace(/^\uFEFF/, "") : stdout.toString("utf8");
  }
  catch (error) { throw new Error(`程序执行失败：${file}\n参数：${JSON.stringify(argv)}\n${inspect(error, { depth: 3 })}`, { cause: error }); }
}
export function systemExe(name: string): string { return join(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows", "System32", name); }
export async function open(context: Paths, value: string): Promise<void> { await run(context.host, ["open", value]); }
export interface Api { request<T = any>(path: string, method?: string, body?: unknown, timeout?: number): Promise<T>; command<T = any>(argv: string[]): Promise<T>; }
export async function requestPluginPackage<T = any>(api: Pick<Api, "request">, progress: { status(message: string): void }, path: string, body: { packageName: string; version?: string }): Promise<T> {
  const query = new URLSearchParams({ q: body.packageName, since: new Date().toISOString(), pageSize: "20" });
  const seen = new Set<string>();
  let reading: Promise<void> | undefined;
  const readLogs = (): Promise<void> => reading ??= (async () => {
    try {
      const { logs = [] } = await api.request<any>(`/api/logs?${query}`, "GET", undefined, 3000);
      for (const entry of [...logs].reverse()) {
        const message = typeof entry.fields?.command === "string" ? `执行下载命令：${entry.fields.command}`
          : entry.level === "error" && typeof entry.fields?.error === "string" ? `npm 下载错误：${entry.fields.error}` : undefined;
        if (message && !seen.has(message)) { seen.add(message); progress.status(message); }
      }
    } catch { /* 旧后台或日志暂不可读时，下载结果仍以原请求为准。 */ }
  })().finally(() => { reading = undefined; });
  const timer = setInterval(() => { void readLogs(); }, 1000);
  try { return await api.request<T>(path, "POST", body, 600_000); }
  catch (error) { progress.status(`插件下载失败：${body.packageName}\n${inspect(error, { depth: 4, colors: false })}`); throw error; }
  finally { clearInterval(timer); await reading; await readLogs(); }
}
export class BridgeApiError extends Error {
  readonly retryable: boolean;
  constructor(message: string, readonly data: any, options?: ErrorOptions & { retryable?: boolean }) {
    super(message, options); this.retryable = options?.retryable === true;
  }
}
export class BridgeApi implements Api {
  constructor(readonly port: number, readonly signal?: AbortSignal) { if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("后台端口无效"); }
  async request<T = any>(path: string, method = "GET", body?: unknown, timeout = 120_000): Promise<T> {
    const deadline = AbortSignal.timeout(timeout);
    const signal = this.signal ? AbortSignal.any([this.signal, deadline]) : deadline;
    for (let attempt = 0; ; attempt++) {
      try { return await this.requestOnce<T>(path, method, body, signal); }
      catch (error) {
        // 后台切换时只重试读取，避免重复执行结果未知的写请求。
        if (method !== "GET" || signal.aborted || attempt >= 3 || !(error instanceof BridgeApiError)
          || !error.retryable || error.cause instanceof BridgeApiError) throw error;
        await pause(250 * 2 ** attempt);
        if (signal.aborted) throw error;
      }
    }
  }
  private async requestOnce<T>(path: string, method: string, body: unknown, signal: AbortSignal): Promise<T> {
    const url = `http://127.0.0.1:${this.port}${path}`;
    try {
      const response = await fetch(url, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal });
      const text = await response.text();
      if (!response.ok) {
        let data: unknown;
        try { data = JSON.parse(text)?.data; } catch { /* 非 JSON 错误仍保留原始正文。 */ }
        throw new BridgeApiError(`HTTP ${response.status} ${response.statusText}\n${text}`, data, { retryable: [404, 408, 429, 502, 503, 504].includes(response.status) });
      }
      return JSON.parse(text) as T;
    } catch (error) {
      const cause = error as Error & { cause?: { code?: string } };
      const code = cause?.cause?.code;
      const transient = error instanceof BridgeApiError ? error.retryable : ["AbortError", "TimeoutError"].includes(cause?.name)
        || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "");
      const detail = error instanceof BridgeApiError ? /^HTTP \d+[^\n]*/.exec(error.message)?.[0] : code ?? cause?.name;
      throw new BridgeApiError(`后台接口失败：${method} ${url}${detail ? `（${detail}）` : ""}`, error instanceof BridgeApiError ? error.data : undefined,
        { cause: error, retryable: transient && !this.signal?.aborted });
    }
  }
  async command<T = any>(argv: string[]): Promise<T> {
    const result = await this.request<any>("/api/plugins/aun/commands", "POST", { protocolVersion: 1, argv });
    if (result.ok !== true) throw new BridgeApiError(`AUN 命令失败（${argv[0]}）：${JSON.stringify(result)}`, result.data);
    return result;
  }
}
export function daemonEnvironment(context: Paths): NodeJS.ProcessEnv {
  // 后台沿用包内 Node/npm；Windows 自带工具也使用明确目录，客户 PATH 不参与环境准备。
  const windows = process.env.SystemRoot ?? "C:\\Windows";
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: context.temp, AGENT_BRIDGE_CORE_UPDATE_CHILD: "1", PATH: [dirname(context.node), join(windows, "System32"), windows, join(windows, "System32", "WindowsPowerShell", "v1.0"), process.env.PATH ?? ""].join(";") };
  const tokenFile = join(context.user, "token.txt");
  if (!env.AGENT_BRIDGE_TOKEN && existsSync(tokenFile)) {
    env.AGENT_BRIDGE_TOKEN = readFileSync(tokenFile, "utf8").trim();
    if (env.AGENT_BRIDGE_TOKEN) { env.AGENT_BRIDGE_HOST ??= "0.0.0.0"; env.AGENT_BRIDGE_PORT ??= "26107"; }
  }
  if (process.env.AGENT_BRIDGE_STATE_DIR) env.AGENT_BRIDGE_STATE_DIR = context.state;
  else delete env.AGENT_BRIDGE_STATE_DIR;
  return env;
}
export async function verifyPayload(context: Paths): Promise<{ version: string; installerVersion: string; sourceCommit: string }> {
  const bundle = await readJson<any>(join(context.install, "bundle.json"));
  const metadata = await readJson<any>(resolve(context.cli, "..", "..", "..", "package.json"));
  if (!existsSync(context.node) || !existsSync(context.host) || metadata.name !== "agent-bridge-aun" || metadata.version !== bundle.version) throw new Error("安装包文件缺失或后台版本与清单不一致，请使用 MSI 的修复功能。");
  return bundle;
}

export async function restoreMsiUpgrade(context: Paths): Promise<boolean> {
  const backup = join(context.install, ".msi-upgrade");
  if (!existsSync(backup)) return false;
  const info = await lstat(backup);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("MSI 升级备份不是普通目录，已保留并停止恢复。");
  const bundle = await readJson<any>(join(backup, "bundle.json"));
  const app = join(backup, "app"), pkg = join(app, "node_modules", "agent-bridge-aun");
  const metadata = await readJson<any>(join(pkg, "package.json"));
  if (metadata.name !== "agent-bridge-aun" || metadata.version !== bundle.version || !/^\d+\.\d+\.\d+$/.test(bundle.version ?? "") || !/^[a-f0-9]{40}$/.test(bundle.sourceCommit ?? "")) throw new Error("MSI 升级备份清单不一致，已保留并停止恢复。");
  await readFile(join(pkg, "dist", "src-ts", "cli.js"));
  // 旧 MSI 可能留下未登记文件；合并完整副本，失败时仍可从同一备份重试。
  const current = join(context.install, "app");
  for (const directory of [app, ...(existsSync(current) ? [current] : [])]) {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("后台路径不是普通目录，已保留升级备份并停止恢复。");
  }
  await cp(app, current, { recursive: true });
  await saveJson(join(context.install, "bundle.json"), bundle);
  await rm(backup, { recursive: true, force: true, maxRetries: 3 });
  return true;
}
