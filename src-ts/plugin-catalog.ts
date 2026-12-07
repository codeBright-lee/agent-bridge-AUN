import type { PluginType } from "./plugin-manifest";

export interface CatalogItem { name: string; id: string; version: string; description: string; type: PluginType; }
type RegistryGet = (url: string) => Promise<any>;
const registry = "https://registry.npmjs.org";
const pluginName = /^agent-bridge-[a-z0-9-]+$/;
const pluginId = /^[a-z][a-z0-9-]{1,63}$/;

export function resolvePluginId(packageName: string, declaredId?: unknown): string | undefined {
  if (!pluginName.test(packageName)) return;
  const id = declaredId === undefined ? packageName.slice("agent-bridge-".length) : declaredId;
  return typeof id === "string" && pluginId.test(id) ? id : undefined;
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`npm 查询失败：HTTP ${response.status}`);
  return response.json();
}

export async function searchPluginCatalog(query = "", get: RegistryGet = getJson): Promise<CatalogItem[]> {
  if (query.length > 80) throw new Error("搜索词过长");
  const params = new URLSearchParams({ text: `keywords:mu-agent-bridge-plugin ${query.trim()}`.trim(), size: "30" });
  const result = await get(`${registry}/-/v1/search?${params}`);
  const candidates = Array.isArray(result?.objects) ? result.objects.slice(0, 30) : [];
  const items = await catalogItems(candidates, get);
  const needle = query.trim().toLowerCase();
  return items.filter((item) => !needle || `${item.name} ${item.description}`.toLowerCase().includes(needle));
}

export async function searchProviderPluginCatalog(provider: string, get: RegistryGet = getJson): Promise<CatalogItem[]> {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(provider)) throw new Error("npm 提供者名称无效");
  const items = new Map<string, CatalogItem>();
  let from = 0;
  while (true) {
    const params = new URLSearchParams({ text: `maintainer:${provider}`, size: "250", from: String(from) });
    const result = await get(`${registry}/-/v1/search?${params}`);
    const candidates = Array.isArray(result?.objects) ? result.objects : [];
    for (const item of await catalogItems(candidates, get, provider)) items.set(item.name, item);
    from += candidates.length;
    if (!candidates.length || from >= (result?.total ?? from)) break;
  }
  return [...items.values()];
}

async function catalogItems(candidates: any[], get: RegistryGet, provider?: string): Promise<CatalogItem[]> {
  const items = await Promise.all(candidates.map(async (entry: any): Promise<CatalogItem | undefined> => {
    const name = entry?.package?.name;
    if (typeof name !== "string" || name === "agent-bridge-aun" || !pluginName.test(name)) return;
    try {
      const metadata = await get(`${registry}/${encodeURIComponent(name)}`);
      const version = metadata?.["dist-tags"]?.latest;
      const pkg = metadata?.versions?.[version];
      if (provider && pkg?._npmUser?.name?.toLowerCase() !== provider.toLowerCase()) return;
      const type = pkg?.agentBridge?.type;
      const id = resolvePluginId(name, pkg?.agentBridge?.id);
      if (!id || !pkg?.agentBridge?.plugin || !["agent", "channel", "management"].includes(type)) return;
      return { name, id, version, description: typeof entry.package.description === "string" ? entry.package.description : "", type };
    } catch { return; }
  }));
  return items.filter((item): item is CatalogItem => Boolean(item));
}
