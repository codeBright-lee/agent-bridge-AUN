import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { aidPattern, BridgeApi, officeIds, readJson, requestPluginPackage, type Api } from "./common";

const defaults = [
  { id: "aun", packageName: "agent-bridge-auncore" },
  { id: "abweb", packageName: "agent-bridge-abweb" },
  { id: "manager", packageName: "agent-bridge-manager" },
];
type PluginApi = Pick<Api, "request">;
type Progress = { status(message: string): void };

export async function ensureDefaultPlugins(api: PluginApi, progress: Progress): Promise<void> {
  for (const plugin of defaults) await ensurePlugin(api, progress, plugin, "默认插件");
}

async function ensurePlugin(api: PluginApi, progress: Progress, { id, packageName }: { id: string; packageName: string }, label: string, prepareOnly = false): Promise<void> {
  let { plugins } = await api.request<any>("/api/plugins");
  let plugin = plugins.find((item: any) => item.id === id);
  if (plugin && plugin.packageName !== packageName) throw new Error(`${label} ${id} 的 npm 来源不符，未覆盖。`);
  if (!plugin) {
    progress.status(`从 npm 安装${label} ${packageName}。`);
    await requestPluginPackage(api, progress, "/api/plugins/install", { packageName });
  } else if (plugin.managed === false) {
    progress.status(`将${label} ${id}@${plugin.version} 迁入独立包目录。`);
    await requestPluginPackage(api, progress, "/api/plugins/install", { packageName });
  }
  ({ plugins } = await api.request<any>("/api/plugins"));
  plugin = plugins.find((item: any) => item.id === id);
  if (prepareOnly) {
    if (plugin?.packageName !== packageName || plugin.managed === false) throw new Error(`${label} ${id} 的安装来源不符。`);
    progress.status(`已准备${label} ${id}；用户选择关联后才连接或重启客户端。`);
    return;
  }
  if (!["ready", "degraded"].includes(plugin?.status)) await api.request(`/api/plugins/${id}/start`, "POST", undefined, 180_000);
  ({ plugins } = await api.request<any>("/api/plugins"));
  plugin = plugins.find((item: any) => item.id === id);
  // 已发布的旧后台尚不返回 managed；它已有的默认插件由原更新流程维护。
  if (plugin?.packageName !== packageName || plugin.managed === false || !["ready", "degraded"].includes(plugin.status)) throw new Error(`${label} ${id} 未就绪：${plugin?.error ?? plugin?.status ?? "未安装"}。`);
}

export async function restoreBoundPlugins(api: PluginApi, progress: Progress, noDesktopRestart = false): Promise<void> {
  const { bindings } = await api.request<any>("/api/plugins/aun/identities");
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)
    || Object.entries(bindings).some(([aid, id]) => !aidPattern.test(aid) || typeof id !== "string" || !id)) throw new Error("原 AID 关联列表无效，未恢复插件或重新注册身份。");
  const ids = [...new Set(Object.values(bindings) as string[])];
  if (!ids.length) return;
  const { plugins } = await api.request<any>("/api/plugins");
  const pending: string[] = [];
  for (const id of ids) {
    const known = defaults.find(plugin => plugin.id === id) ?? (officeIds.includes(id) ? { id, packageName: `agent-bridge-${id}` } : undefined);
    if (known) await ensurePlugin(api, progress, known, "原关联插件", noDesktopRestart && officeIds.includes(id));
    else if (!plugins.some((plugin: any) => plugin.id === id && ["ready", "degraded"].includes(plugin.status))) pending.push(id);
  }
  // AUN 会跳过缺失目标并保留绑定，未知来源不能猜包下载，也不能阻断主安装。
  progress.status(pending.length
    ? `原关联插件 ${pending.join("、")} 未找到可核验来源，保留原 AID 关联并继续安装；该插件待恢复。`
    : "原关联插件已恢复，正在重新连接原 AID；身份和历史记录保留。");
  await api.request("/api/plugins/aun/stop", "POST", undefined, 180_000);
  await api.request("/api/plugins/aun/start", "POST", undefined, 180_000);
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
