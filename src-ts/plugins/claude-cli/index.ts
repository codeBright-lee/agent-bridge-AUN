import { LocalCliAgent } from "../local-cli/agent";
import type { PluginManifest } from "../../plugin-manifest";

export const manifest: PluginManifest = {
  id: "claude-cli", version: "1.0.1", displayName: "Claude Code CLI", type: "agent", executionMode: "cli",
  entry: "dist/src-ts/plugins/claude-cli/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["chat", "health"], configSchema: "config.schema.json",
};
export class ClaudeCliPlugin extends LocalCliAgent {
  constructor() { super(manifest, "claude"); }
}
export default ClaudeCliPlugin;
