import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runPluginCommand } from "../src-ts/cli-commands";
import { ControlServer } from "../src-ts/control-server";
import { PluginManager } from "../src-ts/plugin-manager";

function 测试插件入口(id: string, commandNames: string[]): string {
  const commands = commandNames.map((name) => ({ name, summary: `${name} 命令`, usage: `aba ${id} ${name}` }));
  return `
module.exports = class {
  async activate(context) {
    const commands = ${JSON.stringify(commands)};
    const controlUrl = context.runtime && context.runtime.controlUrl;
    const respond = (response, status, value) => {
      response.statusCode = status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(value));
    };
    context.http.register({
      method: "GET",
      path: "/api/plugins/${id}/commands",
      handler: (_request, response) => respond(response, 200, { protocolVersion: 1, plugin: ${JSON.stringify(id)}, version: "1.0.0", commands })
    });
    context.http.register({
      method: "POST",
      path: "/api/plugins/${id}/commands",
      handler: async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        const payload = JSON.parse(body);
        if (payload.protocolVersion !== 1 || !Array.isArray(payload.argv)) return respond(response, 400, { ok: false, message: "请求格式无效" });
        if (!commands.some((command) => command.name === payload.argv[0])) return respond(response, 404, { ok: false, message: "未知命令" });
        if (payload.argv[0] === "status") return respond(response, 200, { ok: true, message: "插件已就绪" });
        const apiResponse = await fetch(controlUrl + "/api/plugins");
        const pluginList = await apiResponse.json();
        return respond(response, 200, {
          ok: true,
          message: "已读取后台插件清单",
          data: { controlUrl, pluginIds: pluginList.plugins.map((plugin) => plugin.id).sort() }
        });
      }
    });
  }
  async deactivate() {}
  async health() { return { status: "ready" }; }
  async handle() { return { text: "ok" }; }
};
`;
}

test("同一后台中的 CLI 命令随插件重载更新并在停止后失效", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-plugin-cli-integration-"));
  const pluginDir = join(root, "plugins", "demo");
  const route = "/api/plugins/demo/commands";
  const manager = new PluginManager({ pluginsDir: join(root, "plugins"), stateDir: join(root, "state") });
  const server = new ControlServer({ manager, host: "127.0.0.1", port: 0 });
  try {
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({
      id: "demo", version: "1.0.0", displayName: "测试插件", entry: "index.js", apiVersion: "1", capabilities: ["cli"],
    }));
    await writeFile(join(pluginDir, "index.js"), 测试插件入口("demo", ["status"]));
    await manager.discover();
    const address = await server.start();
    const base = `http://${address.host}:${address.port}`;
    manager.setControlUrl(base);
    await manager.start("demo");

    const initialHelp = await runPluginCommand("demo", ["help", "--json"], address.port);
    assert.equal(initialHelp.exitCode, 0);
    assert.deepEqual(JSON.parse(initialHelp.stdout).data.commands.map((command: { name: string }) => command.name), ["status"]);
    assert.equal((await runPluginCommand("demo", ["plugins", "--json"], address.port)).exitCode, 2);

    await writeFile(join(pluginDir, "index.js"), 测试插件入口("demo", ["status", "plugins"]));
    await manager.reload("demo");

    const dispatchResponse = {
      body: "",
      statusCode: 0,
      setHeader() {},
      end(body: string) { this.body = body; },
    };
    assert.equal(await manager.dispatchHttp({ method: "GET", url: route } as any, dispatchResponse as any), true);
    assert.deepEqual(JSON.parse(dispatchResponse.body).commands.map((command: { name: string }) => command.name), ["status", "plugins"]);

    const updatedHelp = await runPluginCommand("demo", ["help", "--json"], address.port);
    assert.equal(updatedHelp.exitCode, 0);
    assert.deepEqual(JSON.parse(updatedHelp.stdout).data.commands.map((command: { name: string }) => command.name), ["status", "plugins"]);

    const executed = await runPluginCommand("demo", ["plugins", "--json"], address.port);
    assert.equal(executed.exitCode, 0);
    assert.deepEqual(JSON.parse(executed.stdout).data, { controlUrl: base, pluginIds: ["demo"] });

    await manager.stop("demo");
    for (const args of [["help", "--json"], ["plugins", "--json"]]) {
      const stopped = await runPluginCommand("demo", args, address.port);
      assert.equal(stopped.exitCode, 2);
      assert.deepEqual(JSON.parse(stopped.stdout), { ok: false, message: "插件“测试插件”未就绪（disabled）" });
    }
    assert.equal((await fetch(`${base}${route}`)).status, 404);
    assert.equal((await fetch(`${base}${route}`, { method: "POST", body: JSON.stringify({ protocolVersion: 1, argv: ["plugins"] }) })).status, 404);
    assert.equal(await manager.dispatchHttp({ method: "GET", url: route } as any, {} as any), false);
    assert.equal(await manager.dispatchHttp({ method: "POST", url: route } as any, {} as any), false);
  } finally {
    if (manager.get("demo")?.record.status === "ready") await manager.stop("demo");
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});
