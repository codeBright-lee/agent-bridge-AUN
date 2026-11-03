import { LocalCliAgent } from "../local-cli/agent";
import type { PluginManifest } from "../../plugin-manifest";
import type { ModelProviderRequest } from "../../plugin";

export const manifest: PluginManifest = {
  id: "codex-cli", version: "1.0.3", displayName: "Codex CLI", type: "agent", executionMode: "cli",
  entry: "dist/src-ts/plugins/codex-cli/index.js", apiVersion: "1", process: "in-process",
  capabilities: ["chat", "health", "model-provider"], configSchema: "config.schema.json",
};
export class CodexCliPlugin extends LocalCliAgent {
  constructor() { super(manifest, "codex"); }
  get modelProvider() {
    if (!this.modelInput) return undefined;
    return { complete: (request: ModelProviderRequest) => this.completeModelProvider(request) };
  }
  private async completeModelProvider(request: ModelProviderRequest): Promise<{ text: string }> {
    let responseSchema: unknown;
    try { responseSchema = JSON.parse(request.prompt)?.responseSchema; }
    catch { throw new Error("Codex CLI 模型请求必须是包含 responseSchema 的 JSON 对象"); }
    if (!responseSchema || typeof responseSchema !== "object" || Array.isArray(responseSchema)) throw new Error("Codex CLI 模型请求缺少有效 responseSchema");
    return this.completeStructuredModel(request, responseSchema as Record<string, unknown>);
  }
}
export default CodexCliPlugin;
