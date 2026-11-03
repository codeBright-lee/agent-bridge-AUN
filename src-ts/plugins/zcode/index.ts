import type { AgentRequest, AgentResponse, SessionControlRequest } from "../../agent";
import { spawn } from "node:child_process";
import { AgentOperationError } from "../../agent";
import { resolveRuntimePort, type PluginContext, type PluginHealth } from "../../plugin";
import type { WorkbuddyClient } from "../workbuddy/cdp-client";
import { ZcodeCdpClient } from "./cdp-client";
import { WorkbuddyPlugin } from "../workbuddy";
import { findWindowsExecutable, launchManagedAndWait, terminateOwnedProcess, type ManagedDesktopProcess } from "../desktop-launch";
import { createReadinessAbility } from "./ability";

export const zcodeManifest = {
  id: "zcode", version: "1.0.8", displayName: "ZCode", type: "agent" as const,
  entry: "dist/src-ts/plugins/zcode/index.js", apiVersion: "1", process: "in-process" as const,
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};

export interface ZcodePluginOptions { client?: WorkbuddyClient; cdpPort?: number }

export class ZcodePlugin {
  readonly manifest = zcodeManifest;
  readonly abilities = [createReadinessAbility(() => this.health())];
  private delegate?: WorkbuddyPlugin;
  private process?: ManagedDesktopProcess;

  constructor(private readonly options: ZcodePluginOptions = {}) {}

  get sessionOperations(): readonly string[] { return this.delegate?.sessionOperations ?? []; }

  async activate(context: PluginContext): Promise<void> {
    const port = resolveRuntimePort(context.config, context.runtime, "zcode", "ZCODE_CDP_PORT", this.options.cdpPort ?? 9231);
    const args = context.config.startupArgs ?? [];
    if (!Array.isArray(args) || args.some(arg => typeof arg !== "string" || /^--remote-debugging-(?:port|address)(?:=|$)/i.test(arg))) throw new Error("startupArgs 必须为字符串数组，CDP 地址和端口由插件配置管理");
    const client = this.options.client ?? new ZcodeCdpClient({ port });
    if (!this.options.client) {
      const connect = client.connect.bind(client);
      client.connect = async () => {
        try { await connect(); }
        catch (error) {
          const failure = error as { code?: string; cause?: { code?: string } };
          if (context.config.autoStart === false || process.platform !== "win32" || failure.code !== "ECONNREFUSED" && failure.cause?.code !== "ECONNREFUSED") throw error;
          const executable = await findWindowsExecutable("ZCode.exe", typeof context.config.executablePath === "string" ? context.config.executablePath : undefined);
          if (!executable) throw new Error("未找到 ZCode.exe，请检查开始菜单安装记录或配置 executablePath");
          context.logger.info("正在启动 ZCode 并等待 CDP", { executable, port });
          const env = { ...process.env };
          delete env.ELECTRON_RUN_AS_NODE;
          try {
            await launchManagedAndWait(executable, [...args, "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`], undefined, connect, typeof context.config.startupTimeoutMs === "number" ? context.config.startupTimeoutMs : 30_000, child => { this.process = child; },
              (file, argv) => spawn(file, argv, { env, detached: true, stdio: "ignore", windowsHide: false }));
          } catch (cause) {
            const code = (cause as NodeJS.ErrnoException).code ?? ((cause as { cause?: NodeJS.ErrnoException }).cause?.code);
            if (code === "ENOENT" || code === "EACCES") throw new Error(`无法启动 ZCode：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
            throw new Error(`ZCode 已启动，但 CDP ${port} 未就绪；若桌面已打开，请先退出 ZCode，再重载插件使调试参数生效`, { cause });
          }
        }
      };
    }
    this.delegate = new WorkbuddyPlugin({ client, expertSelection: false, replyTimeoutLimitMs: Infinity });
    await this.delegate.activate({ ...context, config: { ...context.config, transport: "cdp", cdpPort: port, autoStart: false, dailyPoints: false } });
  }

  async deactivate(reason: "stop" | "reload" | "uninstall"): Promise<void> {
    try { await this.delegate?.deactivate(reason); }
    finally {
      const child = this.process;
      this.process = undefined;
      this.delegate = undefined;
      await terminateOwnedProcess(child);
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
