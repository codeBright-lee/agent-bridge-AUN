import { resolve } from "node:path";
import { DshAgent } from "./dsh-agent";
import { AgentRegistry } from "./registry";
import { BridgeRouter } from "./bridge";

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const index = args.indexOf("--self-test");
  const task = index >= 0 ? (args[index + 1] ?? "hi") : undefined;
  if (task === undefined) { console.error("usage: npm run self-test -- <task>"); return 2; }
  const registry = new AgentRegistry();
  registry.register("dsh", () => new DshAgent({ patchPath: resolve(__dirname, "..", "..", "src-ts", "headless-account.patch.yml") }));
  const response = await new BridgeRouter(registry, "dsh").handle("self-test", task);
  console.log(response.text);
  if (response.sessionId) console.error(`session=${response.sessionId}`);
  return 0;
}
main().then((code) => { process.exitCode = code; }).catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });

