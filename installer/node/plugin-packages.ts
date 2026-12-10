import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BridgeApi, readJson, type Api } from "./common";

const defaults = [
  { id: "aun", packageName: "agent-bridge-auncore" },
  { id: "abweb", packageName: "agent-bridge-abweb" },
  { id: "manager", packageName: "agent-bridge-manager" },
];
type PluginApi = Pick<Api, "request">;
type Progress = { status(message: string): void };

export async function ensureDefaultPlugins(api: PluginApi, progress: Progress): Promise<void> {
  for (const { id, packageName } of defaults) {
    let { plugins } = await api.request<any>("/api/plugins");
    let plugin = plugins.find((item: any) => item.id === id);
    if (plugin && plugin.packageName !== packageName) throw new Error(`默认插件 ${id} 的 npm 来源不符，未覆盖。`);
    if (!plugin) {
      progress.status(`从 npm 安装默认插件 ${packageName}。`);
      await api.request("/api/plugins/install", "POST", { packageName }, 600_000);
    } else if (plugin.managed === false) {
      progress.status(`将默认插件 ${id}@${plugin.version} 迁入独立包目录。`);
      await api.request("/api/plugins/install", "POST", { packageName }, 600_000);
    }
    ({ plugins } = await api.request<any>("/api/plugins"));
    plugin = plugins.find((item: any) => item.id === id);
    if (!["ready", "degraded"].includes(plugin?.status)) await api.request(`/api/plugins/${id}/start`, "POST", undefined, 180_000);
    ({ plugins } = await api.request<any>("/api/plugins"));
    plugin = plugins.find((item: any) => item.id === id);
    // 已发布的旧后台尚不返回 managed；它已有的默认插件由原更新流程维护。
    if (plugin?.packageName !== packageName || plugin.managed === false || !["ready", "degraded"].includes(plugin.status)) throw new Error(`默认插件 ${id} 未就绪：${plugin?.error ?? plugin?.status ?? "未安装"}。`);
  }
}

export async function uninstallDefaultPlugins(api: PluginApi, progress: Progress): Promise<void> {
  const { plugins } = await api.request<any>("/api/plugins");
  const installed = defaults.filter(({ id }) => plugins.some((plugin: any) => plugin.id === id));
  for (const { id, packageName } of installed) {
    const plugin = plugins.find((item: any) => item.id === id);
    if (plugin.packageName !== packageName || plugin.managed !== true) throw new Error(`插件 ${id} 尚未由独立包接管，未卸载。`);
    const users = plugins.filter((item: any) => !installed.some(plugin => plugin.id === item.id) && Object.hasOwn(item.manifest?.dependencies ?? {}, id));
    if (users.length) throw new Error(`插件 ${id} 仍被依赖：${users.map((item: any) => item.id).join("、")}。`);
  }
  for (const { id } of [...installed].reverse()) {
    progress.status(`卸载默认插件 ${id}，保留配置、会话和身份。`);
    await api.request(`/api/plugins/${id}`, "DELETE");
  }
}

export async function pluginPackagesMain(argv = process.argv.slice(2)): Promise<void> {
  const help = "用法：node plugins.cjs install|uninstall [--preview]\n连接当前后台，独立安装或卸载 AUN、ABWeb、manager；卸载保留配置、会话和身份。可用 AGENT_BRIDGE_STATE_DIR 指定状态目录。";
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) { console.log(help); return; }
  if (!["install", "uninstall"].includes(argv[0]) || argv.length > 2 || argv[1] !== undefined && argv[1] !== "--preview") throw new Error(help);
  const state = resolve(process.env.AGENT_BRIDGE_STATE_DIR ?? join(process.env.USERPROFILE ?? homedir(), ".agent-bridge", "state"));
  const address = await readJson<any>(join(state, "daemon-address.json"));
  if (address.host !== undefined && !["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"].includes(address.host)) throw new Error("状态文件未指向本机后台，未执行插件维护。");
  const api = new BridgeApi(address.port);
  const health = await api.request<any>("/api/health");
  if (health.status !== "ok") throw new Error("后台健康检查未通过。");
  if (argv.includes("--preview")) {
    const { plugins } = await api.request<any>("/api/plugins");
    console.log(JSON.stringify({ operation: argv[0], state, plugins: defaults.map(item => ({ ...item, installed: plugins.find((plugin: any) => plugin.id === item.id) ?? null })) }, null, 2));
    return;
  }
  const progress = { status: (message: string) => console.log(message) };
  if (argv[0] === "install") await ensureDefaultPlugins(api, progress);
  else await uninstallDefaultPlugins(api, progress);
}
