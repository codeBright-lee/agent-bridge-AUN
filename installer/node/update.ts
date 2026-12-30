import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { CoreUpdaterOptions } from "../../src-ts/core-updater";
import { acquireCoreUpdateLock } from "./core-update-lock";
import { BridgeApi, isNpmExecPackage, Journal, paths, readJson, run, saveJson, systemExe, verifyPayload, type Paths } from "./common";
import { ConsoleWizard } from "./console";
import { DesktopTasks } from "./desktop-tasks";
import { maintainDesktop } from "./desktop-package";
import { independentInstall } from "./independent";
import { updatePlugins } from "./npm-install";
import { WindowsBridge } from "./windows";
import type { SetupStep } from "./automatic";

interface AbaUpdateOptions { preview: boolean; json: boolean; retry?: string; skip?: string }
interface UpdateReport { schemaVersion: 1; updatedAt: string; completed: boolean; components: SetupStep[]; logPath: string }
export const updateHelp = "用法：aba update [--json] [--preview | --retry <组件> | --skip <组件>]";

export function parseAbaUpdateOptions(argv: string[]): AbaUpdateOptions {
  const result: AbaUpdateOptions = { preview: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    if (option === "--preview") result.preview = true;
    else if (option === "--json") result.json = true;
    else if (option === "--retry" || option === "--skip") {
      const component = argv[++i];
      if (result.retry || result.skip) throw new Error("重试和跳过不能同时指定，且单项参数不能重复指定。");
      if (!/^[a-z][a-z0-9-]{1,63}$/.test(component ?? "")) throw new Error("更新组件 ID 无效。");
      if (option === "--retry") result.retry = component;
      else result.skip = component;
    } else throw new Error(`不支持的更新参数：${option}\n${updateHelp}`);
  }
  if (result.preview && (result.retry || result.skip)) throw new Error("预检不能与单项重试或跳过同时指定。");
  return result;
}

function equalPath(a: string, b: string): boolean {
  return process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
}

async function registeredMsi(install: string): Promise<boolean> {
  for (const name of ["agent-bridge-aun", "mu-agent-bridge"]) {
    const entry = await run(systemExe("reg.exe"), ["query", `HKCU\\Software\\${name}`], 5000).catch(() => "");
    const location = /^\s*InstallLocation\s+REG_SZ[ \t]+([^\r\n]+)/mi.exec(entry)?.[1].trim();
    const product = /^\s*ProductCode\s+REG_SZ[ \t]+\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}\s*$/mi.test(entry);
    if (location && product && equalPath(location, install)) return true;
  }
  return false;
}

export async function findUpdateInstall(defaultContext: Paths, isRegisteredMsi = registeredMsi): Promise<Paths | undefined> {
  const saved = await readJson<{ node: string; cli: string } | undefined>(join(defaultContext.user, "paths.json"), undefined);
  if (saved === undefined) return undefined;
  if (!saved || typeof saved.node !== "string" || typeof saved.cli !== "string" || !isAbsolute(saved.node) || !isAbsolute(saved.cli))
    throw new Error("已登记的 ABA 路径无效，请修复安装。");
  const context = paths(resolve(dirname(saved.node), ".."), {
    USERPROFILE: defaultContext.home, LOCALAPPDATA: defaultContext.local, AGENT_BRIDGE_STATE_DIR: defaultContext.state, TMPDIR: defaultContext.temp,
  });
  if (!equalPath(context.node, saved.node) || !equalPath(context.cli, saved.cli) || isNpmExecPackage(context.install))
    throw new Error("已登记的 Node.js 与后台不属于同一正式安装。");
  for (const file of [context.install, context.node, context.cli, context.host, join(context.install, "bundle.json")]) {
    if ((await lstat(file)).isSymbolicLink() || !equalPath(await realpath(file), file)) throw new Error(`安装路径无法核验：${file}`);
  }
  const bundle = await readJson<{ packaging?: string }>(join(context.install, "bundle.json"));
  const source = await readJson<{ packaging?: string } | undefined>(join(context.install, "install-source.json"), undefined);
  const onlineMsi = bundle.packaging === "msi-online" && (source?.packaging === "msi-online"
    || source?.packaging === "desktop-portable" && await isRegisteredMsi(context.install));
  if (bundle.packaging !== "script" && !onlineMsi)
    throw new Error("旧版 MSI 请使用对应的 MSI 升级。");
  if (bundle.packaging === "script" && ["msi-online", "desktop-portable"].includes(source?.packaging ?? "")) throw new Error("安装来源与后台清单不一致。");
  await verifyPayload(context);
  return context;
}

async function connectedApi(context: Paths, worker: WindowsBridge, signal?: AbortSignal) {
  const address = await worker.address();
  if (!address || !(await worker.processes()).some(item => item.pid === address.pid && equalPath(item.cli, context.cli)))
    throw new Error("未发现已登记的后台进程。");
  const api = new BridgeApi(address.port, signal);
  if ((await api.request("/api/health", "GET", undefined, 5000)).status !== "ok") throw new Error("后台健康检查未通过。");
  return api;
}

async function runUpdate(context: Paths, options: AbaUpdateOptions, log: Journal, updateCoreAtStartup: (options: CoreUpdaterOptions) => Promise<boolean>): Promise<number> {
  const reportPath = join(context.state, "update-report.json");
  const worker = new WindowsBridge(context, log);
  const target = options.retry ?? options.skip;
  const previous = target ? await readJson<UpdateReport>(reportPath) : undefined;
  if (target && (previous?.schemaVersion !== 1 || !Array.isArray(previous.components)
    || !previous.components.some(step => step.id === target && step.status === "failed"))) {
    throw new Error(`更新报告中没有失败的 ${target} 项。`);
  }
  const steps = new Map((previous?.components ?? []).map(step => [step.id, step]));
  const wizard = new ConsoleWizard(log, undefined, false, message => (options.json ? console.error : console.log)(message));
  wizard.progress = step => {
    const id = step.id.replace(/^plugin-update:/, "");
    steps.set(id, { ...step, id });
    (options.json ? console.error : console.log)(`${step.label}：${step.detail}`);
  };
  const component = async (id: string, label: string, operation: () => Promise<string>) => {
    try { wizard.progress({ id, label, status: "done", detail: await operation() }); }
    catch (error) { wizard.progress({ id, label, status: "failed", detail: log.error(error) }); }
  };
  if (options.skip) {
    const step = steps.get(options.skip)!;
    wizard.progress({ ...step, status: "skipped", detail: "本次报告中跳过该项。" });
  } else {
    const api = async () => connectedApi(context, worker, wizard.signal);
    if (!target || target === "backend") await component("backend", "Agent Bridge 后台", async () => {
      const before = await verifyPayload(context);
      // 只维护登记的实例，其他目录的后台进程保持原状。
      if ((await worker.processes()).some(item => !equalPath(item.cli, context.cli))) throw new Error("另一个安装目录的后台正在运行。");
      await api();
      let replacing = false;
      const changed = await updateCoreAtStartup({
        packageRoot: resolve(context.cli, "../../.."), stateDir: context.state, lockHeld: true, strict: true,
        stopDaemon: async () => {
          await worker.stop(false, undefined, replacing ? true : "upgrade");
          replacing = true;
        },
        startDaemon: async () => { await worker.start(); },
        waitForHealth: async () => api().then(() => true, () => false),
        log: (level, message, fields) => log.write(`${level} ${message} ${JSON.stringify(fields ?? {})}`),
      });
      const after = await verifyPayload(context);
      return changed ? `${before.version} → ${after.version}，健康检查通过。` : `已保留当前版本 ${after.version}，健康检查通过。`;
    });
    if (!target || !["backend", "desktop"].includes(target)) {
      const id = target ?? "plugins";
      try {
        const failures = await updatePlugins(await api(), wizard, target === "plugins" ? undefined : target, { respectUpdatePolicy: true });
        if (target === "plugins") steps.delete(id);
        if (failures.length && ![...steps.values()].some(step => step.status === "failed")) throw new Error(failures.join("\n"));
      } catch (error) {
        wizard.progress({ id, label: steps.get(id)?.label ?? "插件更新", status: "failed", detail: log.error(error) });
      }
    }
    if (!target || target === "desktop") await component("desktop", "Agent Bridge 桌面", () => maintainDesktop(context, wizard));
  }
  const components = [...steps.values()];
  const report: UpdateReport = { schemaVersion: 1, updatedAt: new Date().toISOString(),
    completed: components.every(step => !["failed", "running", "pending"].includes(step.status)), components, logPath: log.file };
  await saveJson(reportPath, report);
  console.log(options.json ? JSON.stringify(report) : `更新报告：${reportPath}；日志：${log.file}`);
  if (report.completed) return 0;
  return components.every(step => step.status === "failed") ? 1 : 2;
}

export async function abaUpdateMain(source: string, argv: string[], legacyUpdate: () => Promise<boolean>, updateCoreAtStartup: (options: CoreUpdaterOptions) => Promise<boolean>): Promise<number> {
  const options = parseAbaUpdateOptions(argv);
  const invokingPackage = resolve(source, "../..");
  const cached = isNpmExecPackage(invokingPackage);
  const system = paths();
  const supported = process.platform === "win32" && process.arch === "x64";
  const context = supported ? await findUpdateInstall(system) : undefined;
  if (!context) {
    if (cached || argv.length) throw new Error("此命令需要已登记的 Windows x64 安装，请先运行 aba install。");
    const updated = await legacyUpdate();
    console.log(updated ? "后台已升级，健康检查通过。" : "后台未替换，版本检查结果见后台日志。");
    return 0;
  }
  if (options.preview) {
    const bundle = await verifyPayload(context);
    const report = { installRoot: context.install, backendVersion: bundle.version, reportPath: join(context.state, "update-report.json"),
      operations: ["后台健康检查及版本切换", "按策略维护已安装插件", "桌面和运行时检查"] };
    console.log(options.json ? JSON.stringify(report) : JSON.stringify(report, null, 2));
    return 0;
  }
  if (!options.skip && await independentInstall(context, source, { operation: "更新", json: options.json })) return Number(process.exitCode ?? 0);
  const log = new Journal(context);
  return new DesktopTasks(context, log).exclusive(async () => {
    const release = await acquireCoreUpdateLock(join(context.user, "core-update.lock"));
    try { return await runUpdate(context, options, log, updateCoreAtStartup); }
    finally { await release(); }
  });
}
