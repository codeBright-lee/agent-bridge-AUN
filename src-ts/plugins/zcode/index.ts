import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { AgentOperationError } from "../../agent";
import { resolveRuntimePort, type PluginAbility, type PluginContext, type PluginDeactivateOptions, type PluginHealth } from "../../plugin";
import type { WorkbuddyClient } from "../workbuddy/cdp-client";
import { ZcodeCdpClient } from "./cdp-client";
import { WorkbuddyPlugin } from "../workbuddy";
import { errorHasCode, findWindowsExecutable, launchWindowsDesktopInteractive, readWindowsExecutableVersion, terminateOwnedProcess, type ManagedDesktopProcess } from "../desktop-launch";
import { readDesktopPort, recoverDesktopForPlugin, retainDesktop, writeDesktopPort } from "../desktop-runtime";
import { createZcodeAbilities } from "./ability";
import type { DesktopLayoutAdapter } from "../../desktop-layouts/service";
import type { LayoutIdentity } from "../../desktop-layouts/profile";

export const zcodeManifest = {
  id: "zcode", version: "1.0.28", displayName: "ZCode", type: "agent" as const,
  entry: "dist/src-ts/plugins/zcode/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health", "desktop-layouts"], configSchema: "config.schema.json",
};

export interface ZcodePluginOptions { client?: WorkbuddyClient; cdpPort?: number }

export class ZcodePlugin {
  readonly manifest = zcodeManifest;
  private layoutExecutable?: string;
  private identity?: LayoutIdentity;
  readonly desktopLayoutAdapter: DesktopLayoutAdapter = {
    operations: ["chat", "attachment"],
    versions: async signal => {
      signal?.throwIfAborted();
      const executable = process.platform === "win32" ? await findWindowsExecutable("ZCode.exe", this.layoutExecutable) : undefined;
      const version = executable ? await readWindowsExecutableVersion(executable) : undefined;
      return { running: this.identity, ...(version ? { installed: { pluginId: "zcode", desktopVersion: version, platform: "win32" as const, channel: "stable", language: "zh-CN" } } : {}) };
    },
    inspect: async signal => {
      if (!this.active) return { state: "disconnected" };
      const result = await this.delegate.desktopLayoutAdapter.inspect(signal);
      if (result.state === "idle") this.identity = result.identity;
      return result;
    },
    probe: (profile, operation, signal) => this.delegate.desktopLayoutAdapter.probe(profile, operation, signal),
  };
  get abilities(): PluginAbility[] {
    const taskAbilities = this.delegate.abilities.filter(ability => ability.definition.path.startsWith("agent/task/") || ["agent/chat/run", "agent/image/generate", "agent/document/generate"].includes(ability.definition.path));
    return [...createZcodeAbilities(() => this.health()), ...taskAbilities.map(ability => ({
      ...ability,
      handler: async (params: unknown, context: import("../../plugin").PluginAbilityInvocation) => {
        if (!this.active) throw new Error("ZCode 插件尚未激活");
        const current = this.delegate.abilities.find(item => item.definition.path === ability.definition.path)!;
        try { return await current.handler(params, context); }
        catch (error) { throw this.translateTaskError(error); }
      },
    }))];
  }
  private delegate = new WorkbuddyPlugin({ expertSelection: false, replyTimeoutLimitMs: Infinity, nativeInput: false });
  private active = false;
  private process?: ManagedDesktopProcess;
  private activePort?: number;

  constructor(private readonly options: ZcodePluginOptions = {}) {}

  get sessionOperations(): readonly string[] { return this.delegate?.sessionOperations ?? []; }
  get attachmentInput(): boolean { return this.delegate?.attachmentInput ?? false; }

  async activate(context: PluginContext): Promise<void> {
    this.layoutExecutable = typeof context.config.executablePath === "string" ? context.config.executablePath : undefined;
    this.identity = undefined;
    const preferredPort = resolveRuntimePort(context.config, context.runtime, "zcode", "ZCODE_CDP_PORT", this.options.cdpPort ?? 9231);
    let activePort = this.options.client ? preferredPort : await readDesktopPort(context.dataDir, preferredPort);
    this.activePort = activePort;
    const args = context.config.startupArgs ?? [];
    if (!Array.isArray(args) || args.some(arg => typeof arg !== "string" || /^--remote-debugging-(?:port|address)(?:=|$)/i.test(arg))) throw new Error("startupArgs 必须为字符串数组，CDP 地址和端口由插件配置管理");
    const client = this.options.client ?? new ZcodeCdpClient({ port: activePort, attachmentDirectory: context.dataDir ? join(context.dataDir, "attachments") : undefined,
      createCdp: context.desktop?.createCdp,
      windowsExecutable: () => findWindowsExecutable("ZCode.exe", typeof context.config.executablePath === "string" ? context.config.executablePath : undefined),
    });
    let activating = true;
    if (!this.options.client) {
      const connect = client.connect.bind(client);
      client.connect = async (requestSignal, sameTarget) => {
        const signal = requestSignal && context.signal ? AbortSignal.any([requestSignal, context.signal]) : requestSignal ?? context.signal;
        if (sameTarget) return connect(signal, sameTarget);
        let executable: string | undefined;
        try { await connect(signal); }
        catch (error) {
          signal?.throwIfAborted();
          if (client.pendingInteractionSessionId?.()) throw error;
          if (activating && context.desktopStartup === "connect-only") throw error;
          const failure = error as { code?: string; cause?: { code?: string }; message?: string };
          const occupied = /ZCode CDP \/json HTTP [45]\d{2}/.test(`${failure.message ?? ""} ${failure.cause instanceof Error ? failure.cause.message : ""}`);
          if (context.config.autoStart === false || process.platform !== "win32" || !errorHasCode(error, "ECONNREFUSED") && !occupied) throw error;
          executable = await findWindowsExecutable("ZCode.exe", typeof context.config.executablePath === "string" ? context.config.executablePath : undefined);
          if (!executable) throw new AgentOperationError("DESKTOP_EXECUTABLE_NOT_FOUND", "启动桌面程序", new Error("未找到 ZCode.exe，请检查开始菜单安装记录或配置 executablePath"));
          context.logger.info("正在启动 ZCode 并等待 CDP", { executable, port: activePort });
          const env = { ...process.env };
          delete env.ELECTRON_RUN_AS_NODE;
          try {
            await recoverDesktopForPlugin(context.desktop, {
              executable, preferredPort: activePort,
              ...(context.desktop?.createCdp ? { preserveOtherInstances: true } : {}),
              args: port => [...args, "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`],
              beforeLaunch: async port => { this.activePort = activePort = port; client.setPort?.(port); await writeDesktopPort(context.dataDir, preferredPort, port); }, connect: () => connect(signal),
              timeoutMs: typeof context.config.startupTimeoutMs === "number" ? context.config.startupTimeoutMs : 60_000,
              onProcess: child => { this.process = child; if (child) context.registerDesktopProcess?.(child); },
              launch: (file, argv, signal) => process.platform === "win32"
                ? launchWindowsDesktopInteractive(file, argv, {}, ["ELECTRON_RUN_AS_NODE"], signal)
                : spawn(file, argv, { env, detached: true, stdio: "ignore", windowsHide: false }), signal,
            });
          } catch (cause) {
            if (cause instanceof Error && cause.message.startsWith("桌面恢复前")) throw cause;
            const code = (cause as NodeJS.ErrnoException).code ?? ((cause as { cause?: NodeJS.ErrnoException }).cause?.code);
            if (code === "ENOENT" || code === "EACCES") throw new Error(`无法启动 ZCode：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
            throw new Error(`ZCode 已启动，但 CDP ${activePort} 未就绪；若桌面已打开，请先退出 ZCode，再重载插件使调试参数生效`, { cause });
          }
        }
        if (!context.desktop?.createCdp && (!activating || context.desktopStartup !== "connect-only") && context.config.autoStart !== false && process.platform === "win32") {
          executable ??= await findWindowsExecutable("ZCode.exe", typeof context.config.executablePath === "string" ? context.config.executablePath : undefined);
          if (executable) await (context.desktop ?? { retain: retainDesktop }).retain(executable, activePort);
        }
      };
    }
    // 内部复用 WorkBuddy 适配器时，不能继承宿主注入的 WorkBuddy 端口。
    this.delegate = new WorkbuddyPlugin({ client, expertSelection: false, replyTimeoutLimitMs: Infinity, nativeInput: false, desktopRecoveryWatch: !this.options.client });
    await this.delegate.activate({ ...context, runtime: { ...context.runtime, ports: { ...context.runtime?.ports, workbuddy: activePort } }, config: { ...context.config, transport: "cdp", cdpPort: activePort, autoStart: false, dailyPoints: false } });
    activating = false;
    this.active = true;
  }

  async deactivate(reason: "stop" | "reload" | "uninstall", options?: PluginDeactivateOptions): Promise<void> {
    if (reason !== "reload" && !options?.preserveDesktop) {
      await terminateOwnedProcess(this.process);
      this.process = undefined;
    }
    try { await this.delegate?.deactivate(reason); }
    finally {
      const child = this.process;
      this.process = undefined;
      this.active = false;
      this.layoutExecutable = undefined;
      this.identity = undefined;
      this.delegate = new WorkbuddyPlugin({ expertSelection: false, replyTimeoutLimitMs: Infinity, nativeInput: false });
      if (!options?.preserveDesktop) await terminateOwnedProcess(child);
    }
  }

  async health(): Promise<PluginHealth> {
    if (!this.active) return { status: "failed", message: "ZCode 插件尚未激活" };
    const health = await this.delegate.health();
    return { ...health, details: { ...health.details, port: this.activePort } };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!this.active) throw new Error("ZCode 插件尚未激活");
    try { return await this.delegate.handle(request); }
    catch (error) { throw this.translateTaskError(error); }
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (!this.active) throw new Error("ZCode 插件尚未激活");
    return this.delegate.controlSession(request);
  }

  private translateTaskError(error: unknown): unknown {
    if (!(error instanceof AgentOperationError)) return error instanceof Error && error.message.includes("WorkBuddy")
      ? Object.assign(new Error(error.message.replaceAll("WorkBuddy", "ZCode"), { cause: error.cause }), { code: (error as NodeJS.ErrnoException).code }) : error;
    if (error.code !== "WORKBUDDY_TASK_FAILED") return error;
    const cause = error.cause;
    const detail = cause instanceof Error && cause.message.includes("WorkBuddy")
      ? Object.assign(new Error(cause.message.replaceAll("WorkBuddy", "ZCode"), { cause: cause.cause }), { code: (cause as NodeJS.ErrnoException).code }) : cause;
    return new AgentOperationError("ZCODE_TASK_FAILED", error.stage.replaceAll("WorkBuddy", "ZCode"), detail);
  }
}

export default ZcodePlugin;
