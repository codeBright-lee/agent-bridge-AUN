import { DshPlugin, dshManifest, type DshPluginOptions } from "../dsh";
import { createDshChromeAbilities } from "./ability";

const dshUrl = "http://100.103.16.41:64220/";

export const dshChromeManifest = {
  ...dshManifest,
  id: "dsh-chrome",
  version: "1.0.13",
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
    // 新版 Chrome 不允许调试默认用户目录，不能为自动启动另建浏览器数据副本。
    throw new Error(`请连接现有 Chrome 的 CDP ${this.port} 并打开 DSH 页面；Bridge 不再自动创建浏览器用户目录`, { cause: error });
  }
}

export default DshChromePlugin;
