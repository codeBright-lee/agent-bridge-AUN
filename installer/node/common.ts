import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir, release } from "node:os";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { inspect, promisify } from "node:util";

export const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
export const aidPattern = /^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_][a-z0-9_-]*)+$/;
export const officeIds = ["workbuddy", "qwenwork", "doubao", "dsh", "dsh-chrome", "chatgpt", "zcode", "hermes"];
export function isValidOnboardingProgress(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, any>, agents = state.agents;
  return state.schemaVersion === 1 && typeof state.ownerAid === "string" && aidPattern.test(state.ownerAid) && typeof state.bridgeAid === "string" && aidPattern.test(state.bridgeAid)
    && !!agents && typeof agents === "object" && !Array.isArray(agents)
    && Object.entries(agents).every(([id, agent]: [string, any]) => officeIds.includes(id) && !!agent && typeof agent === "object" && !Array.isArray(agent) && typeof agent.aid === "string" && aidPattern.test(agent.aid) && typeof agent.status === "string");
}
export interface Paths { install: string; state: string; user: string; local: string; home: string; temp: string; node: string; cli: string; host: string; }
export function paths(install = resolve(__dirname, ".."), env = process.env): Paths {
  const home = env.USERPROFILE ?? homedir();
  const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const temp = env.TMPDIR ?? join(local, "mu-agent-bridge", "temporary", randomUUID());
  return { install, home, local, temp, user: join(home, ".mab"), state: resolve(env.AGENT_BRIDGE_STATE_DIR ?? join(env.APPDATA ?? join(home, "AppData", "Roaming"), "agent-bridge", "state")), node: join(install, "runtime", "node.exe"), cli: join(install, "app", "node_modules", "agent-bridge-aun", "dist", "src-ts", "cli.js"), host: join(install, "windows-host.exe") };
}
export class Journal {
  readonly file: string;
  readonly offset: number;
  step = "准备";
  constructor(readonly context: Paths) { this.file = join(context.local, "mu-agent-bridge", "maintenance.log"); mkdirSync(dirname(this.file), { recursive: true }); appendFileSync(this.file, "", "utf8"); this.offset = statSync(this.file).size; }
  write(message: string): void { appendFileSync(this.file, `${new Date().toISOString()} [${this.step}] ${message}\r\n`, "utf8"); }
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
export class BridgeApi implements Api {
  constructor(readonly port: number, readonly signal?: AbortSignal) { if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("后台端口无效"); }
  async request<T = any>(path: string, method = "GET", body?: unknown, timeout = 120_000): Promise<T> {
    const url = `http://127.0.0.1:${this.port}${path}`;
    try {
      const response = await fetch(url, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) });
      const text = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}\n${text}`);
      return JSON.parse(text) as T;
    } catch (error) { throw new Error(`后台接口失败：${method} ${url}`, { cause: error }); }
  }
  async command<T = any>(argv: string[]): Promise<T> {
    const result = await this.request<any>("/api/plugins/aun/commands", "POST", { protocolVersion: 1, argv });
    if (result.ok !== true) throw new Error(`AUN 命令失败（${argv[0]}）：${JSON.stringify(result)}`);
    return result;
  }
}
export function daemonEnvironment(context: Paths): NodeJS.ProcessEnv {
  // 后台沿用包内 Node/npm；Windows 自带工具也使用明确目录，客户 PATH 不参与环境准备。
  const windows = process.env.SystemRoot ?? "C:\\Windows";
  return { ...process.env, TMPDIR: context.temp, AGENT_BRIDGE_STATE_DIR: context.state, AGENT_BRIDGE_CORE_UPDATE_CHILD: "1", PATH: [dirname(context.node), join(windows, "System32"), windows, join(windows, "System32", "WindowsPowerShell", "v1.0"), process.env.PATH ?? ""].join(";") };
}
export async function verifyPayload(context: Paths): Promise<{ version: string; installerVersion: string; sourceCommit: string }> {
  const bundle = await readJson<any>(join(context.install, "bundle.json"));
  const metadata = await readJson<any>(resolve(context.cli, "..", "..", "..", "package.json"));
  if (!existsSync(context.node) || !existsSync(context.host) || metadata.name !== "agent-bridge-aun" || metadata.version !== bundle.version) throw new Error("安装包文件缺失或后台版本与清单不一致，请使用 MSI 的修复功能。");
  return bundle;
}
