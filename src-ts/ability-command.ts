import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { CliOutput } from "./cli-commands";
import type { PluginAbilityDefinition } from "./plugin";

interface RegistryEntry { path: string; slug: string; }
interface RegistryManifest { schema: string; entries: RegistryEntry[]; }

const usage = "用法：aba ability add <plugin> <path> --name <名称>";
const pathPattern = /^[a-z][a-z0-9_-]*(\/[a-z][a-z0-9_-]*)+$/;
const reservedNamespaces = new Set(["protocol", "definitions", "releases"]);

function failure(message: string, exitCode = 2): CliOutput {
  return { exitCode, stdout: "", stderr: `${message}\n${usage}\n` };
}

function parseAdd(args: string[]): { plugin: string; path: string; name: string } | CliOutput {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return { exitCode: 0, stdout: `${usage}\n`, stderr: "" };
  if (args[0] !== "add") return failure(`${usage}\n当前仅支持 add 命令`);
  const positional: string[] = [];
  let name: string | undefined;
  for (let index = 1; index < args.length; index++) {
    if (args[index] === "--name" && name === undefined && args[index + 1]) name = args[++index];
    else if (args[index].startsWith("--")) return failure(`不支持的参数：${args[index]}`);
    else positional.push(args[index]);
  }
  if (positional.length !== 2 || !name?.trim()) return failure(usage);
  const [plugin, path] = positional;
  if (!/^[a-z][a-z0-9-]*$/.test(plugin)) return failure("插件 ID 必须是小写字母、数字和连字符，且以字母开头");
  if (!pathPattern.test(path)) return failure("能力 path 不符合协议格式：必须是至少两段的小写 ASCII 路径");
  if (reservedNamespaces.has(path.split("/")[0])) return failure("能力 path 使用了协议保留命名空间");
  if (/[\r\n\0]/.test(name)) return failure("能力名称不能包含换行或空字符");
  return { plugin, path, name: name.trim() };
}

function isCliOutput(value: unknown): value is CliOutput {
  return Boolean(value && typeof value === "object" && "exitCode" in value && "stdout" in value && "stderr" in value);
}

async function requireFile(path: string): Promise<void> {
  if (!(await stat(path).catch(() => undefined))?.isFile()) throw new Error("当前目录不是 agent-bridge-aun 源码仓库，或所选插件缺少 ability 源码注册目录；请在源码仓库根目录运行");
}

async function assertSourceRoot(root: string, plugin: string): Promise<void> {
  const packagePath = join(root, "package.json");
  await requireFile(packagePath);
  const packageJson = JSON.parse(await readFile(packagePath, "utf8")) as { name?: string };
  if (!["agent-bridge-aun", "mu-agent-daemon", "mu-agent-bridge"].includes(packageJson.name ?? "")) throw new Error("当前目录不是 agent-bridge-aun 源码仓库");
  await requireFile(join(root, "src-ts", "plugins", plugin, "ability", "index.ts"));
  await requireFile(join(root, "src-ts", "plugins", plugin, "ability", "generated", "manifest.json"));
  await requireFile(join(root, "src-ts", "plugins", plugin, "ability", "generated", "index.ts"));
}

function renderRegistry(entries: RegistryEntry[]): string {
  const imports = entries.map((entry) => `import { ability as ${entry.slug.replaceAll("-", "_")}, enabled as ${entry.slug.replaceAll("-", "_")}Enabled } from "./${entry.slug}";`).join("\n");
  const rows = entries.map((entry) => `  { enabled: ${entry.slug.replaceAll("-", "_")}Enabled, ability: ${entry.slug.replaceAll("-", "_")} },`).join("\n");
  return [
    'import type { PluginAbility } from "../../../../plugin";',
    imports,
    "interface GeneratedAbility { enabled: boolean; ability: PluginAbility; }",
    `const generated: GeneratedAbility[] = [${rows ? `\n${rows}\n` : ""}];`,
    "",
    "export function createGeneratedAbilities(): PluginAbility[] {",
    "  return generated.filter(item => item.enabled).map(item => item.ability);",
    "}",
    "",
  ].join("\n");
}

function renderModule(path: string, name: string): string {
  const definition: PluginAbilityDefinition = {
    path,
    name,
    summary: `${name}（待实现）`,
    contract_revision: "1",
    params_schema: { type: "object", properties: {}, additionalProperties: false },
    result_schema: { type: "object", properties: {}, additionalProperties: false },
    effects: ["state.read"],
    auth_required: true,
    require_confirm: true,
    idempotency: "keyed",
    allowed_modes: ["explicit"],
    aggregation: "none",
    dedupe_retention_seconds: 3600,
  };
  return [
    'import type { PluginAbility } from "../../../../../plugin";',
    "",
    "// 实现并验证 handler 后再启用此定义，并按实际副作用修订 schema 与 effects。",
    "export const enabled = false;",
    `export const ability: PluginAbility = { definition: ${JSON.stringify(definition, null, 2)}, handler: async () => {`,
    `  throw new Error(${JSON.stringify(`能力 ${path} 尚未实现`)});`,
    "} };",
    "",
  ].join("\n");
}

async function addAbilityUnlocked(root: string, plugin: string, path: string, name: string): Promise<string> {
  await assertSourceRoot(root, plugin);
  const abilityRoot = join(root, "src-ts", "plugins", plugin, "ability");
  const manifestPath = join(abilityRoot, "generated", "manifest.json");
  const registryPath = join(abilityRoot, "generated", "index.ts");
  const manifestText = await readFile(manifestPath, "utf8");
  const registryText = await readFile(registryPath, "utf8");
  const manifest = JSON.parse(manifestText) as RegistryManifest;
  if (manifest.schema !== `mab.${plugin}-abilities.v1` || !Array.isArray(manifest.entries)) throw new Error(`${plugin} 本地能力注册清单格式无效`);
  if (manifest.entries.some(entry => !entry || typeof entry.path !== "string" || !pathPattern.test(entry.path)
    || reservedNamespaces.has(entry.path.split("/")[0]) || entry.path === "agent/status/readiness"
    || typeof entry.slug !== "string" || !/^ability-[a-f0-9]{16}$/.test(entry.slug))
    || new Set(manifest.entries.map(entry => entry.path)).size !== manifest.entries.length
    || new Set(manifest.entries.map(entry => entry.slug)).size !== manifest.entries.length) throw new Error(`${plugin} 本地能力注册清单包含无效或重复条目`);
  if (registryText !== renderRegistry(manifest.entries)) throw new Error(`${plugin} 能力注册表与本地清单不一致；拒绝覆盖手动修改`);
  if (path === "agent/status/readiness" || manifest.entries.some((entry) => entry.path === path)) throw new Error(`能力 path 已存在：${path}`);

  const slug = `ability-${createHash("sha256").update(path).digest("hex").slice(0, 16)}`;
  if (manifest.entries.some(entry => entry.slug === slug)) throw new Error(`本地能力目录标识冲突：${slug}`);
  const target = join(abilityRoot, "generated", slug);
  if (await stat(target).catch(() => undefined)) throw new Error(`本地能力目录已存在：${slug}`);
  const nextManifest: RegistryManifest = { ...manifest, entries: [...manifest.entries, { path, slug }] };
  const nextRegistry = renderRegistry(nextManifest.entries);
  const temporaryManifest = `${manifestPath}.${randomUUID()}.tmp`;
  const temporaryRegistry = `${registryPath}.${randomUUID()}.tmp`;
  let manifestUpdated = false;
  await mkdir(target);
  try {
    await writeFile(join(target, "index.ts"), renderModule(path, name), { flag: "wx" });
    await writeFile(temporaryManifest, `${JSON.stringify(nextManifest, null, 2)}\n`, { flag: "wx" });
    await writeFile(temporaryRegistry, nextRegistry, { flag: "wx" });
    await rename(temporaryManifest, manifestPath);
    manifestUpdated = true;
    await rename(temporaryRegistry, registryPath);
  } catch (error) {
    let rollbackError: unknown;
    if (manifestUpdated) {
      try { await writeFile(manifestPath, manifestText); } catch (failure) { rollbackError = failure; }
    }
    await Promise.all([rm(temporaryManifest, { force: true }), rm(temporaryRegistry, { force: true })]);
    if (rollbackError) throw new Error(`${error instanceof Error ? error.message : String(error)}；恢复能力清单失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}；已保留草稿目录以便恢复`);
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  return `已生成本地草稿：src-ts/plugins/${plugin}/ability/generated/${slug}\n尚未启用或发布；实现并验证 handler 后再启用，之后由 AUN Owner 选择发布到 FS。`;
}

async function addAbility(root: string, plugin: string, path: string, name: string): Promise<string> {
  await assertSourceRoot(root, plugin);
  const lockPath = join(root, "src-ts", "plugins", plugin, "ability", "generated", ".mab-ability.lock");
  for (let attempt = 0; attempt < 500; attempt++) {
    try {
      await mkdir(lockPath);
      try { return await addAbilityUnlocked(root, plugin, path, name); }
      finally { await rm(lockPath, { recursive: true, force: true }); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  throw new Error("能力生成目录被其他 aba ability 命令占用，请稍后重试");
}

export async function runAbilityCommand(args: string[], cwd = process.cwd()): Promise<CliOutput> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    return { exitCode: 0, stdout: `${usage}\n`, stderr: "" };
  }
  const parsed = parseAdd(args);
  if (isCliOutput(parsed)) return parsed;
  try {
    const root = resolve(cwd);
    const message = await addAbility(root, parsed.plugin, parsed.path, parsed.name);
    return { exitCode: 0, stdout: `${message}\n`, stderr: "" };
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error));
  }
}
