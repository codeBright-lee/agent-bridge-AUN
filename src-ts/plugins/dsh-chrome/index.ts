import { DshPlugin, dshManifest, type DshPluginOptions } from "../dsh";
import { homedir } from "node:os";
import { join } from "node:path";
import { findChromeExecutable, launchManagedAndWait } from "../desktop-launch";
import { createDshChromeAbilities } from "./ability";

const dshUrl = "http://100.103.16.41:64220/";

export const dshChromeManifest = {
  ...dshManifest,
  id: "dsh-chrome",
  version: "1.0.11-test.20261120.1",
  displayName: "DSH Chrome",
  entry: "dist/src-ts/plugins/dsh-chrome/index.js",
  capabilities: ["chat", "health"],
};

export class DshChromePlugin extends DshPlugin {
  override readonly abilities = [...createDshChromeAbilities(() => this.health()), ...this.taskAbilities.abilities.filter(ability => ability.definition.path !== "agent/document/generate")];

  constructor(options: DshPluginOptions = {}) {
    super({ ...options, pluginId: "dsh-chrome", defaultPort: 9232, pageUrlPrefix: dshUrl, manifest: dshChromeManifest, modelProvider: false, sessionHistory: false, autoStart: options.autoStart ?? true });
  }

  protected override async startDesktop(error: unknown): Promise<void> {
    if (process.platform !== "linux") throw error;
    const executable = findChromeExecutable();
    if (!executable) throw new Error("未找到 Google Chrome，无法启动 DSH Chrome");
    const timeoutMs = typeof this.context?.config.startupTimeoutMs === "number" ? this.context.config.startupTimeoutMs : 10_000;
    const pageUrl = typeof this.context?.config.pageUrlPrefix === "string" ? this.context.config.pageUrlPrefix : dshUrl;
    const profile = join(homedir(), ".local", "share", "agent-bridge", "dsh-chrome-profile");
    this.context?.logger?.info?.("DSH Chrome CDP 端口不可用，正在启动带调试参数的 Chrome", { executable, port: this.port });
    await launchManagedAndWait(executable, ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${this.port}`, "--no-first-run", "--no-default-browser-check", pageUrl], profile, () => this.client!.connect(), timeoutMs, child => { this.ownedProcess = child; if (child) this.context?.registerDesktopProcess?.(child); }, undefined, this.context?.signal);
  }
}

export default DshChromePlugin;
