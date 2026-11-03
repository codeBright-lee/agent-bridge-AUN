import { DshPlugin, dshManifest, type DshPluginOptions } from "../dsh";

export const dshChromeManifest = {
  ...dshManifest,
  id: "dsh-chrome",
  version: "1.0.0",
  displayName: "DSH Chrome",
  entry: "dist/src-ts/plugins/dsh-chrome/index.js",
  capabilities: ["chat", "health"],
};

export class DshChromePlugin extends DshPlugin {
  constructor(options: DshPluginOptions = {}) {
    super({ ...options, pluginId: "dsh-chrome", defaultPort: 9232, pageUrlPrefix: "http://100.103.16.41:64220/", manifest: dshChromeManifest, modelProvider: false, sessionHistory: false, autoStart: false });
  }
}

export default DshChromePlugin;
