import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AunSdk } from "./index";

const namespacesKey = Symbol.for("mu-agent-bridge.aun-sdk-namespaces");
const globals = globalThis as typeof globalThis & { [namespacesKey]?: Set<string> };
const namespaces = globals[namespacesKey] ??= new Set<string>();
const dynamicImport = new Function("url", "return import(url)") as (url: string) => Promise<AunSdk>;

export async function loadAunSdkPackage(packageRoot: string): Promise<AunSdk> {
  const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  if (metadata.name !== "@agentunion/fastaun" || typeof metadata.version !== "string") throw new Error("AUN SDK 包信息无效");
  const rootUrl = pathToFileURL(join(packageRoot, "/")).href;
  const namespace = `${rootUrl}@${metadata.version}`;
  if (!namespaces.has(namespace)) {
    // ESM 的子模块也必须带版本，否则热升级仍会复用旧客户端。
    registerHooks({ resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (context.parentURL && new URL(context.parentURL).searchParams.get("mab-aun-sdk") === namespace
        && result.url.startsWith(rootUrl) && new URL(result.url).pathname.endsWith(".js")) {
        const url = new URL(result.url);
        url.searchParams.set("mab-aun-sdk", namespace);
        return { ...result, url: url.href };
      }
      return result;
    } });
    namespaces.add(namespace);
  }
  const exported = metadata.exports?.["."];
  const entry = typeof exported === "object" ? exported?.import : exported;
  const url = pathToFileURL(join(packageRoot, entry ?? metadata.main ?? "index.js"));
  url.searchParams.set("mab-aun-sdk", namespace);
  return dynamicImport(url.href);
}
