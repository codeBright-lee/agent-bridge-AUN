import { createTaskAbility } from "../agent-task-ability";
import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { AgentOperationError } from "../../agent";
import { resolveRuntimePort, type PluginContext, type PluginDeactivateOptions, type PluginHealth } from "../../plugin";
import type { WorkbuddyClient } from "../workbuddy/cdp-client";
import { ZcodeCdpClient } from "./cdp-client";
import { WorkbuddyPlugin } from "../workbuddy";
import { findWindowsExecutable, launchManagedAndWait, prepareDesktopPort, terminateOwnedProcess, terminateWindowsDesktop, type ManagedDesktopProcess } from "../desktop-launch";
import { createZcodeAbilities } from "./ability";

export const zcodeManifest = {
  id: "zcode", version: "1.0.16-verify.20261106.3", displayName: "ZCode", type: "agent" as const,
  entry: "dist/src-ts/plugins/zcode/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

export interface ZcodePluginOptions { client?: WorkbuddyClient; cdpPort?: number }

export class ZcodePlugin {
  readonly manifest = zcodeManifest;
  readonly abilities = [...createZcodeAbilities(() => this.health()), createTaskAbility(request => this.handle(request))];
  private delegate?: WorkbuddyPlugin;
  private process?: ManagedDesktopProcess;

  constructor(private readonly options: ZcodePluginOptions = {}) {}

  get sessionOperations(): readonly string[] { return this.delegate?.sessionOperations ?? []; }
  get attachmentInput(): boolean { return this.delegate?.attachmentInput ?? false; }

  async activate(context: PluginContext): Promise<void> {
    let activePort = resolveRuntimePort(context.config, context.runtime, "zcode", "ZCODE_CDP_PORT", this.options.cdpPort ?? 9231);
    const args = context.config.startupArgs ?? [];
    if (!Array.isArray(args) || args.some(arg => typeof arg !== "string" || /^--remote-debugging-(?:port|address)(?:=|$)/i.test(arg))) throw new Error("startupArgs 必须为字符串数组，CDP 地址和端口由插件配置管理");
    const client = this.options.client ?? new ZcodeCdpClient({ port: activePort, attachmentDirectory: context.dataDir ? join(context.dataDir, "attachments") : undefined });
    if (!this.options.client) {
      const connect = client.connect.bind(client);
      client.connect = async () => {
        let executable: string | undefined;
        try { await connect(); }
        catch (error) {
          const failure = error as { code?: string; cause?: { code?: string }; message?: string };
          const occupied = /ZCode CDP \/json HTTP [45]\d{2}/.test(`${failure.message ?? ""} ${failure.cause instanceof Error ? failure.cause.message : ""}`);
          if (context.config.autoStart === false || process.platform !== "win32" || failure.code !== "ECONNREFUSED" && failure.cause?.code !== "ECONNREFUSED" && !occupied) throw error;
          executable = await findWindowsExecutable("ZCode.exe", typeof context.config.executablePath === "string" ? context.config.executablePath : undefined);
          if (!executable) throw new AgentOperationError("DESKTOP_EXECUTABLE_NOT_FOUND", "启动桌面程序", new Error("未找到 ZCode.exe，请检查开始菜单安装记录或配置 executablePath"));
          context.logger.info("正在启动 ZCode 并等待 CDP", { executable, port: activePort });
          const env = { ...process.env };
          delete env.ELECTRON_RUN_AS_NODE;
          activePort = await prepareDesktopPort(executable, activePort);
          client.setPort?.(activePort);
          try {
            await launchManagedAndWait(executable, [...args, "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${activePort}`], undefined, connect, typeof context.config.startupTimeoutMs === "number" ? context.config.startupTimeoutMs : 30_000, child => { this.process = child; },
              (file, argv) => spawn(file, argv, { env, detached: true, stdio: "ignore", windowsHide: false }));
          } catch (cause) {
            const code = (cause as NodeJS.ErrnoException).code ?? ((cause as { cause?: NodeJS.ErrnoException }).cause?.code);
            if (code === "ENOENT" || code === "EACCES") throw new Error(`无法启动 ZCode：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
            throw new Error(`ZCode 已启动，但 CDP ${activePort} 未就绪；若桌面已打开，请先退出 ZCode，再重载插件使调试参数生效`, { cause });
          }
        }
        if (context.config.autoStart !== false && process.platform === "win32") {
          executable ??= await findWindowsExecutable("ZCode.exe", typeof context.config.executablePath === "string" ? context.config.executablePath : undefined);
          if (executable) await terminateWindowsDesktop(executable, activePort);
        }
      };
    }
    this.delegate = new WorkbuddyPlugin({ client, expertSelection: false, replyTimeoutLimitMs: Infinity });
    await this.delegate.activate({ ...context, config: { ...context.config, transport: "cdp", cdpPort: activePort, autoStart: false, dailyPoints: false } });
  }

  async deactivate(reason: "stop" | "reload" | "uninstall", options?: PluginDeactivateOptions): Promise<void> {
    try { await this.delegate?.deactivate(reason); }
    finally {
      const child = this.process;
      this.process = undefined;
      this.delegate = undefined;
      if (!options?.preserveDesktop) await terminateOwnedProcess(child);
    }
  }

  async health(): Promise<PluginHealth> {
    return this.delegate ? this.delegate.health() : { status: "failed", message: "ZCode 插件尚未激活" };
  }

  async handle(request: AgentRequest): Promise<AgentResponse> {
    if (!this.delegate) throw new Error("ZCode 插件尚未激活");
    try { return await this.delegate.handle(request); }
    catch (error) {
      if (!(error instanceof AgentOperationError) || error.code !== "WORKBUDDY_TASK_FAILED") throw error;
      const cause = error.cause;
      const detail = cause instanceof Error && cause.message.includes("WorkBuddy")
        ? Object.assign(new Error(cause.message.replaceAll("WorkBuddy", "ZCode"), { cause: cause.cause }), { code: (cause as NodeJS.ErrnoException).code }) : cause;
      throw new AgentOperationError("ZCODE_TASK_FAILED", error.stage.replaceAll("WorkBuddy", "ZCode"), detail);
    }
  }

  async controlSession(request: SessionControlRequest): Promise<AgentResponse> {
    if (!this.delegate) throw new Error("ZCode 插件尚未激活");
    return this.delegate.controlSession(request);
  }
}

export default ZcodePlugin;
