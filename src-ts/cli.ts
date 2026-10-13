import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { ControlServer } from "./control-server";
import { DshAgent } from "./dsh-agent";
import { AgentRegistry } from "./registry";
import { BridgeRouter } from "./bridge";
import { PluginManager } from "./plugin-manager";
import type { PluginLogger } from "./plugin";

const logger: PluginLogger = {
  info(message, fields) { console.log(`[agent-bridge] ${message}`, fields ?? ""); },
  warn(message, fields) { console.warn(`[agent-bridge] ${message}`, fields ?? ""); },
  error(message, fields) { console.error(`[agent-bridge] ${message}`, fields ?? ""); },
};

function stateDirectory(): string {
  if (process.env.AGENT_BRIDGE_STATE_DIR) return resolve(process.env.AGENT_BRIDGE_STATE_DIR);
  const appData = process.env.APPDATA ?? resolve(homedir(), ".agent-bridge");
  return resolve(appData, "agent-bridge", "state");
}

async function selfTest(task: string): Promise<number> {
  const registry = new AgentRegistry();
  const compiledPatch = resolve(__dirname, "headless-account.patch.yml");
  const sourcePatch = resolve(process.cwd(), "src-ts", "headless-account.patch.yml");
  const patchPath = existsSync(compiledPatch) ? compiledPatch : sourcePatch;
  registry.register("dsh", () => new DshAgent({ patchPath }));
  const response = await new BridgeRouter(registry, "dsh").handle("self-test", task);
  console.log(response.text);
  if (response.sessionId) console.error(`session=${response.sessionId}`);
  return 0;
}

async function serve(): Promise<number> {
  const sessions = new Map<string, string>();
  const sessionQueues = new Map<string, Promise<void>>();
  let manager: PluginManager;
  const ingress = {
    publish: async (message: import("./channel").ChannelMessage): Promise<void> => {
      const key = `${message.channel}:${message.peerId}`;
      const current = (sessionQueues.get(key) ?? Promise.resolve()).then(async () => {
        const target = process.env.AGENT_BRIDGE_CHANNEL_AGENT ?? "dsh";
        const response = await manager.handle(target, { task: message.text, sessionId: sessions.get(key) });
        if (response.sessionId) sessions.set(key, response.sessionId);
        await message.reply(response.text);
      });
      const tail = current.catch(() => undefined);
      sessionQueues.set(key, tail);
      try { await current; } finally { if (sessionQueues.get(key) === tail) sessionQueues.delete(key); }
    },
  };
  manager = new PluginManager({
    pluginsDir: resolve(process.env.AGENT_BRIDGE_PLUGINS_DIR ?? resolve(__dirname, "..", "..", "plugins")),
    stateDir: stateDirectory(),
    logger,
    ingress,
  });
  await manager.discover();
  const port = Number(process.env.AGENT_BRIDGE_PORT ?? process.env.QWEN_HTTP_PORT ?? "17893");
  const host = process.env.AGENT_BRIDGE_HOST ?? "127.0.0.1";
  const server = new ControlServer({ manager, host, port, token: process.env.AGENT_BRIDGE_TOKEN });
  const address = await server.start();
  logger.info(`daemon listening on http://${address.host}:${address.port}`);

  const order = ["abweb", ...manager.list().map((plugin) => plugin.id).filter((id) => id !== "abweb")];
  for (const id of order) {
    try { await manager.start(id); logger.info(`plugin ready: ${id}`); }
    catch (error) { logger.error(`plugin failed: ${id}`, { error: error instanceof Error ? error.message : String(error) }); }
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    for (const plugin of manager.list().reverse()) {
      try { await manager.stop(plugin.id); } catch (error) { logger.warn(`plugin stop failed: ${plugin.id}`, { error: String(error) }); }
    }
    await server.stop();
  };
  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  await new Promise<void>(() => undefined);
  return 0;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const selfTestIndex = args.indexOf("--self-test");
  if (selfTestIndex >= 0) return selfTest(args[selfTestIndex + 1] ?? "hi");
  if (args.includes("--serve") || args.includes("start")) return serve();
  console.error("usage: npm run start [-- --serve] | npm run self-test -- <task>");
  return 2;
}

main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
