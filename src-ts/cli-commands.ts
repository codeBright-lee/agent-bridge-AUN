import { readSecret } from "./secret-input";
import { request } from "node:http";
import { runFsTransfer, needsFsTransfer } from "./fs-transfer";

export interface CommandResult { ok: boolean; message: string; data?: unknown; }
export interface CliOutput { exitCode: number; stdout: string; stderr: string; }
interface CommandDefinition { name: string; summary: string; usage: string; examples?: string[]; secretPrompt?: string; }
interface CommandManifest { protocolVersion: 1; plugin: string; version: string; commands: CommandDefinition[]; }
interface PluginEntry { id: string; version: string; displayName: string; status: string; capabilities: string[]; }
interface ClientOptions { json?: boolean; timeoutMs?: number; token?: string; host?: string; readSecret?: (prompt: string) => Promise<string>; }
const MAX_BODY_BYTES = 1024 * 1024;
const PLUGIN_ID = /^[a-z][a-z0-9-]{1,63}$/;
const RESERVED_COMMANDS = new Set(["install", "uninstall", "start", "stop", "restart", "status", "address", "pair", "update", "migrate", "ability", "fs", "directory", "help"]);
export const CORE_HELP = "用法：aba --help\n      aba install | uninstall [--preview] [--help]\n      aba start | stop | restart | update [--preview] [--json] [--retry <组件> | --skip <组件>] | migrate | status | address [--json] | pair\n      aba ability add <plugin> <path> --name <名称>\n      aba fs <命令> [参数...] [--as <aid>] [--json]\n      aba directory list|show [参数...] [--self <aid>] [--format json]\n      aba --self-test <任务> | --serve\n      aba <插件 ID> help [命令]\n      aba <插件 ID> <命令> [参数...] [--json]\n";

class CliError extends Error {
  constructor(message: string, readonly exitCode = 1) { super(message); }
}

export function resolveLocalControlHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "::1";
  if (host === "127.0.0.1" || host === "::1" || host === "localhost") return host;
  throw new CliError("动态 CLI 仅支持本机 loopback 控制地址；请将 AGENT_BRIDGE_HOST 设置为 127.0.0.1、localhost、::1 或通配地址");
}

export function controlUrl(host: string, port: number): string {
  const localHost = resolveLocalControlHost(host);
  return `http://${localHost.includes(":") ? `[${localHost}]` : localHost}:${port}`;
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }

function extractOptions(args: string[]): { argv: string[]; json: boolean } {
  const argv: string[] = [];
  let json = false;
  let terminated = false;
  for (const argument of args) {
    if (!terminated && argument === "--json") { json = true; continue; }
    if (argument === "--") terminated = true;
    argv.push(argument);
  }
  return { argv, json };
}

function output(result: CommandResult, exitCode: number, json: boolean): CliOutput {
  if (json) return { exitCode, stdout: `${JSON.stringify(result)}\n`, stderr: "" };
  return { exitCode, stdout: exitCode === 0 ? `${result.message}\n` : "", stderr: exitCode === 0 ? "" : `${result.message}\n` };
}

async function requestJson(port: number, path: string, options: ClientOptions, payload?: unknown): Promise<{ status: number; value: unknown }> {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  if (body && Buffer.byteLength(body) > MAX_BODY_BYTES) throw new CliError("命令请求超过 1 MiB 上限");
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { accept: "application/json" };
    const token = options.token ?? process.env.AGENT_BRIDGE_TOKEN;
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) { headers["content-type"] = "application/json"; headers["content-length"] = Buffer.byteLength(body); }
    const req = request({ host: resolveLocalControlHost(options.host ?? "127.0.0.1"), port, path, method: body === undefined ? "GET" : "POST", headers }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) { req.destroy(new CliError("后台响应超过 1 MiB 上限")); return; }
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve({ status: res.statusCode ?? 500, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { reject(new CliError("后台响应不是有效 JSON")); }
      });
    });
    const timeoutMessage = body === undefined ? "连接后台超时；请检查 daemon 状态" : "等待后台命令结果超时；命令可能已执行，请核对原请求结果，不要重复提交";
    const timer = setTimeout(() => req.destroy(new CliError(timeoutMessage)), options.timeoutMs ?? 10_000);
    req.on("close", () => clearTimeout(timer));
    req.on("error", (error) => reject(error instanceof CliError ? error : new CliError(`后台无法访问；请先执行 aba start：${error.message}`)));
    req.end(body);
  });
}

async function discover(port: number, options: ClientOptions): Promise<PluginEntry[]> {
  const { status, value } = await requestJson(port, "/api/plugins", options);
  if (status < 200 || status >= 300) throw new CliError(`插件发现失败（HTTP ${status}）`);
  if (!object(value) || !Array.isArray(value.plugins) || value.plugins.some((entry) => !object(entry)
    || typeof entry.id !== "string" || !PLUGIN_ID.test(entry.id) || typeof entry.version !== "string"
    || typeof entry.displayName !== "string" || typeof entry.status !== "string"
    || !Array.isArray(entry.capabilities) || entry.capabilities.some((capability) => typeof capability !== "string"))) {
    throw new CliError("后台插件清单格式无效");
  }
  return value.plugins as PluginEntry[];
}

function commandManifest(value: unknown, plugin: string): CommandManifest {
  if (!object(value) || value.protocolVersion !== 1 || value.plugin !== plugin || typeof value.version !== "string"
    || !Array.isArray(value.commands) || value.commands.some((command) => !object(command)
      || typeof command.name !== "string" || !/^[a-z][a-z0-9-]*$/.test(command.name)
      || typeof command.summary !== "string" || !command.summary.trim() || typeof command.usage !== "string" || !command.usage.trim()
      || (command.secretPrompt !== undefined && (typeof command.secretPrompt !== "string" || !command.secretPrompt.trim()))
      || (command.examples !== undefined && (!Array.isArray(command.examples) || command.examples.some((example) => typeof example !== "string"))))) {
    throw new CliError("插件命令清单协议无效（需要 protocolVersion: 1）");
  }
  if (new Set((value.commands as CommandDefinition[]).map((command) => command.name)).size !== value.commands.length) throw new CliError("插件命令清单包含重复命令");
  return value as unknown as CommandManifest;
}

export async function runPluginCommand(id: string, args: string[], port: number, options: ClientOptions = {}): Promise<CliOutput> {
  if (id === "aun" && (["directory", "repair-owner", "repair-old-aids"].includes(args[0]) || args[0] === "bridge" && args[1] === "cleanup")) {
    const format = args.indexOf("--format");
    if (format >= 0 && args[format + 1] === "json") args = [...args.slice(0, format), "--json", ...args.slice(format + 2)];
    options = { ...options, timeoutMs: options.timeoutMs ?? (args[0] === "repair-old-aids" ? 300_000 : 60_000) };
  }
  const extracted = extractOptions(args);
  const json = options.json ?? extracted.json;
  try {
    if (!PLUGIN_ID.test(id) || RESERVED_COMMANDS.has(id)) throw new CliError("插件 ID 无效或使用了核心保留命令", 2);
    const plugin = (await discover(port, options)).find((entry) => entry.id === id);
    if (!plugin) throw new CliError(`插件“${id}”未安装；请先到 ABWeb 安装插件`, 2);
    if (!plugin.capabilities.includes("cli")) throw new CliError(`插件“${plugin.displayName}”未提供 CLI 命令；请升级对应插件`, 2);
    if (!["ready", "degraded"].includes(plugin.status)) throw new CliError(`插件“${plugin.displayName}”未就绪（${plugin.status}）`, 2);
    const path = `/api/plugins/${id}/commands`;
    const response = await requestJson(port, path, options);
    if (response.status < 200 || response.status >= 300) throw new CliError(`插件命令清单读取失败（HTTP ${response.status}）`);
    const manifest = commandManifest(response.value, id);
    const argv = extracted.argv;
    if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help") {
      const helpArgs = argv.slice(argv[0] === "help" || argv[0] === "--help" ? 1 : 0);
      if (helpArgs.length > 1) throw new CliError(`用法：aba ${id} help [命令]`, 2);
      const selected = helpArgs.length === 0 ? manifest.commands : manifest.commands.filter((command) => command.name === helpArgs[0]);
      if (helpArgs.length > 0 && selected.length === 0) throw new CliError(`插件“${id}”没有命令：${helpArgs[0]}`, 2);
      const message = [`${plugin.displayName}（${manifest.version}）`, ...selected.flatMap((command) => [
        `${command.name}：${command.summary}`, `  ${command.usage}`, ...(command.examples ?? []).map((example) => `  示例：${example}`),
      ])].join("\n");
      return output({ ok: true, message, data: { ...manifest, commands: selected } }, 0, json);
    }
    if (id === "aun" && argv[0] === "fs" && needsFsTransfer(argv.slice(1))) {
      return runFsTransfer(argv.slice(1), port, { host: options.host, token: options.token, json, timeoutMs: options.timeoutMs });
    }
    const prompt = manifest.commands.find((command) => command.name === argv[0])?.secretPrompt;
    const secret = prompt ? await (options.readSecret ?? readSecret)(prompt) : undefined;
    // 消息命令可等待回包 30 秒，外层还须留出 SDK 投递和账本读写时间。
    const executionOptions = id === "aun" && argv[0] === "message" ? { ...options, timeoutMs: options.timeoutMs ?? 60_000 } : options;
    const executed = await requestJson(port, path, executionOptions, { protocolVersion: 1, argv, ...(secret === undefined ? {} : { secret }) });
    const result = executed.value;
    if (!object(result) || typeof result.ok !== "boolean" || typeof result.message !== "string"
      || (executed.status >= 200 && executed.status < 300 ? !result.ok : result.ok)
      || executed.status < 200 || (executed.status >= 300 && executed.status < 400)) {
      throw new CliError("插件命令响应协议无效");
    }
    const exitCode = executed.status >= 500 ? 1 : executed.status >= 400 ? 2 : 0;
    if (id === "aun" && argv[0] === "fs" && exitCode === 0) {
      const data = (result as Record<string, unknown>).data;
      const message = typeof (result as Record<string, unknown>).message === "string" ? (result as Record<string, unknown>).message as string : "AUN FS 操作完成";
      if (json) return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, message, ...(data === undefined ? {} : { data }) })}\n`, stderr: "" };
      const text = data && typeof data === "object" && !Array.isArray(data) && typeof (data as Record<string, unknown>).text === "string"
        ? (data as Record<string, unknown>).text as string
        : data === undefined ? message : JSON.stringify(data, null, 2);
      return { exitCode: 0, stdout: `${text}\n`, stderr: "" };
    }
    return output(result as unknown as CommandResult, exitCode, json);
  } catch (error) {
    return output({ ok: false, message: error instanceof Error ? error.message : String(error) }, error instanceof CliError ? error.exitCode : 1, json);
  }
}

export function runAunFsCommand(args: string[], port: number, options: ClientOptions = {}): Promise<CliOutput> {
  return runPluginCommand("aun", ["fs", ...args], port, options);
}

export function runAunDirectoryCommand(args: string[], port: number, options: ClientOptions = {}): Promise<CliOutput> {
  return runPluginCommand("aun", ["directory", ...args], port, options);
}

export async function runCoreHelp(port: number, options: ClientOptions = {}): Promise<CliOutput> {
  let help = CORE_HELP;
  try {
    const plugins = (await discover(port, options)).filter((plugin) => plugin.capabilities.includes("cli") && !RESERVED_COMMANDS.has(plugin.id));
    if (plugins.length) help += `\n插件命令（aba <插件 ID> help 查看详情）：\n${plugins.map((plugin) => `  ${plugin.id}：${plugin.displayName}（${plugin.status}）`).join("\n")}\n`;
  } catch { /* 后台不可达时仍显示核心静态帮助 */ }
  return { exitCode: 0, stdout: help, stderr: "" };
}
