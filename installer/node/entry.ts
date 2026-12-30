import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createRequire } from "node:module";
import { AutomaticSetup } from "./automatic";
import { checkSetupProgress, installNpmBackend, npmInstallMain, npmInstallOptions } from "./npm-install";
import { Journal, migrateLegacyUserConfig, open, paths, readJson, run, verifyPayload } from "./common";
import { closeExistingUi, InstallerUi } from "./ui";
import { WindowsBridge } from "./windows";
import { ConsoleWizard } from "./console";
import { independentInstall } from "./independent";

async function main(): Promise<void> {
  const [operation = "setup", ...argv] = process.argv.slice(2);
  if (operation === "stop-mobile-for-uninstall") {
    if (argv.length !== 2 || !argv.every(isAbsolute)) throw new Error("手机共享卸载目录无效。");
    const { DesktopNetwork } = await import("./desktop-network");
    const sharing = new DesktopNetwork(undefined, paths(argv[0], { ...process.env, AGENT_BRIDGE_STATE_DIR: argv[1] }));
    await sharing.tasks.exclusive(() => sharing.stopForUpdate());
    return;
  }
  const context = paths(), log = new Journal(context);
  if (operation === "desktop") {
    const entry = join(context.cli, "..", "..", "installer", "node", "desktop.js");
    const { desktopMain } = existsSync(entry) ? createRequire(context.cli)(entry) as typeof import("./desktop") : await import("./desktop");
    await desktopMain(context, log, argv[0]);
    return;
  }
  log.environment(); log.write(`执行操作：${operation}`);
  const windows = new WindowsBridge(context, log);
  try {
    await migrateLegacyUserConfig(context.home);
    await mkdir(context.temp, { recursive: true });
    process.env.TMPDIR = context.temp;
    if (operation === "--launch") {
      await closeExistingUi(context);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(context.node, [join(context.install, "node", "entry.js"), argv[0] === "modify" ? "modify" : "setup"], { detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
        const timer = setTimeout(() => { child.disconnect(); reject(new Error("安装界面未能在 30 秒内启动，请查看 maintenance.log。")); }, 30_000);
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("message", (value: any) => { clearTimeout(timer); child.disconnect(); child.unref(); value.ok ? resolve() : reject(new Error(value.error)); });
        child.once("exit", code => { clearTimeout(timer); reject(new Error(`安装界面提前退出：${code}`)); });
      });
      return;
    }
    if (operation === "msi-initialize") {
      const { DesktopMaintenance } = await import("./desktop");
      const service = new DesktopMaintenance(context, log);
      await service.tasks.exclusive(() => service.work("setup", {}, new ConsoleWizard(log)));
      return;
    }
    if (operation === "retire-exe") { await windows.retireLegacy(); return; }
    if (["stop", "uninstall"].includes(operation)) {
      await closeExistingUi(context);
      // 轻量 Skill 安装工具不交付桌面共享模块，维护时按实际载荷加载。
      if (existsSync(join(__dirname, "desktop-network.js"))) { const { DesktopNetwork } = await import("./desktop-network"); await new DesktopNetwork(undefined, context).stopForUpdate(); }
    }
    if (operation === "stop") { const noAutostart = argv.includes("--no-autostart"); await windows.stop(noAutostart, noAutostart ? true : undefined); return; }
    if (operation === "uninstall") { await windows.uninstall(argv.includes("--remove-data=1"), argv.includes("--remove-bindings=1")); return; }
    if (operation === "daemon") {
      const { DesktopTasks } = await import("./desktop-tasks");
      const { recoverDesktopInSession } = await import("./desktop-recovery");
      await new DesktopTasks(context, log).exclusive(async () => {
        if (await windows.ensureRunning()) await recoverDesktopInSession(context, message => log.write(message));
      });
      return;
    }
    if (operation === "cli") {
      if (["start", "restart"].includes(argv[0])) { if (argv[0] === "restart") await windows.stop(); await windows.start(); return; }
      if (argv[0] === "stop") { await windows.stop(); return; }
      const child = spawn(context.node, [context.cli, ...argv], { windowsHide: true, stdio: "inherit" });
      process.exitCode = await new Promise<number>((resolve, reject) => { child.once("error", reject); child.once("exit", code => resolve(code ?? 1)); });
      return;
    }
    if (operation === "self-test") { const bundle = await verifyPayload(context); log.write(`自检通过：后台 ${bundle.version}，安装器 ${bundle.installerVersion}，源码 ${bundle.sourceCommit}`); return; }
    if (operation === "install") { await npmInstallMain(context.install, argv); return; }
    if (["automatic", "automatic-check"].includes(operation)) {
      const options = npmInstallOptions(argv);
      await checkSetupProgress(context, options);
      if (operation === "automatic-check") { console.log("管理员 AID、Owner 和已有安装进度核对通过。"); return; }
      if (await independentInstall(context, context.install)) return;
      const wizard = new ConsoleWizard(log, options.ownerAid, !options.noDesktopRestart);
      process.once("SIGINT", () => wizard.controller.abort(new Error("安装已中断，已有进度保留。")));
      const worker = new WindowsBridge(context, log, wizard.signal);
      const registerAutostart = !options.noAutostart;
      wizard.status(registerAutostart ? "正在准备后台和登录启动任务。" : "正在准备后台；按要求跳过登录启动任务。");
      const api = await worker.install(registerAutostart);
      const result = await new AutomaticSetup(api, context, log, wizard, (id, configured) => worker.findExecutable(id, configured), options).run();
      console.log(JSON.stringify({ type: "result", ...result, logPath: log.file }));
      process.exitCode = result.completed ? 0 : 2;
      return;
    }
    if (!["setup", "modify"].includes(operation)) throw new Error(`未知维护操作：${operation}`);
    const ui = new InstallerUi(context, log);
    const worker = new WindowsBridge(context, log, ui.signal);
    const configure = async () => {
      if (operation === "modify") {
        const address = await worker.address(); if (!address) throw new Error("后台未运行，请通过 MSI 的修复功能启动。");
        await open(context, `http://127.0.0.1:${address.port}/abweb/`); ui.status("已打开本机 ABWeb 管理页。"); ui.finish(`http://127.0.0.1:${address.port}/abweb/channels/aun#bridge-section`); return;
      }
      const source = await readJson<any>(join(context.install, "install-source.json"), {});
      let api, failures: string[] = [];
      if (source.packaging === "msi-online") {
        const result = await installNpmBackend(context, context.install, npmInstallOptions([]), log, ui);
        api = result.api; failures = result.pluginFailures;
      } else {
        ui.progress({ id: "backend", label: "1. 安装准备", status: "running", detail: "核验运行环境并启动后台。" });
        api = await worker.install();
        ui.progress({ id: "backend", label: "1. 安装准备", status: "done", detail: "后台已就绪，启动任务已回读核验。" });
      }
      const associate = async () => {
        const result = await new AutomaticSetup(api, context, log, ui, (id, configured) => worker.findExecutable(id, configured)).run();
        if (failures.length) ui.status(`安装完成；插件更新未完成：${failures.join("；")}。可稍后在管理页重试。`);
        ui.finish("", !result.completed || failures.length > 0);
      };
      ui.allowRetry(associate);
      await associate();
    };
    ui.allowRetry(configure);
    const url = await ui.start(configure);
    try { await open(context, url); }
    catch (error) { await ui.close(); throw new Error(`无法打开系统默认浏览器；安装未开始。日志：${log.file}`, { cause: error }); }
    process.send?.({ ok: true });
  } catch (error) {
    const message = log.error(error);
    if (["automatic", "automatic-check"].includes(operation)) console.error(message);
    process.send?.({ ok: false, error: message });
    if (["setup", "modify"].includes(operation)) await run(context.host, ["error", message]).catch(() => undefined);
    process.exitCode = 1;
  }
}
if (require.main === module) void main().catch(error => { console.error(error); process.exitCode = 1; });
