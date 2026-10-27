import { LocalCliAgent } from "../local-cli/agent";
import type { PluginManifest } from "../../plugin-manifest";

export const manifest: PluginManifest = {
  id: "codex-cli", version: "1.0.1", displayName: "Codex CLI", type: "agent", executionMode: "cli",
  entry: "dist/src-ts/plugins/codex-cli/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};
export class CodexCliPlugin extends LocalCliAgent {
  constructor() { super(manifest, "codex"); }
}
export default CodexCliPlugin;
