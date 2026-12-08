import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AutomaticSetup } from "./automatic";
import { isValidOnboardingProgress, Journal, migrateLegacyUserConfig, open, paths, readJson, run, verifyPayload } from "./common";
import { closeExistingUi, InstallerUi } from "./ui";
import { WindowsBridge } from "./windows";
import { ConsoleWizard } from "./console";

async function main(): Promise<void> {
  const context = paths(), log = new Journal(context);
  const [operation = "setup", ...argv] = process.argv.slice(2);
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
    if (operation === "retire-exe") { await windows.retireLegacy(); return; }
    if (operation === "stop") { await closeExistingUi(context); const noAutostart = argv.includes("--no-autostart"); await windows.stop(noAutostart, noAutostart ? true : undefined); return; }
    if (operation === "uninstall") { await closeExistingUi(context); await windows.uninstall(argv.includes("--remove-data=1"), argv.includes("--remove-bindings=1")); return; }
    if (operation === "daemon") { await windows.start(); return; }
    if (operation === "cli") {
      if (["start", "restart"].includes(argv[0])) { if (argv[0] === "restart") await windows.stop(); await windows.start(); return; }
      if (argv[0] === "stop") { await windows.stop(); return; }
      const child = spawn(context.node, [context.cli, ...argv], { windowsHide: true, stdio: "inherit" });
      process.exitCode = await new Promise<number>((resolve, reject) => { child.once("error", reject); child.once("exit", code => resolve(code ?? 1)); });
      return;
    }
    if (operation === "self-test") { const bundle = await verifyPayload(context); log.write(`自检通过：后台 ${bundle.version}，安装器 ${bundle.installerVersion}，源码 ${bundle.sourceCommit}`); return; }
    if (operation === "automatic-check") {
      const ownerIndex = argv.indexOf("--owner");
      const owner = ownerIndex < 0 ? undefined : argv[ownerIndex + 1];
      if (!owner || owner.startsWith("--")) throw new Error("首次自动安装请通过 --owner 提供 Owner AID。");
      const previous = await readJson<any>(join(context.state, "installer-onboarding.json"), undefined);
      if (previous !== undefined && !isValidOnboardingProgress(previous)) throw new Error("自动安装进度文件无效，已保留原文件并停止。");
      if (previous?.ownerAid && owner !== previous.ownerAid) throw new Error("输入的 Owner 与原安装进度不同，未停止后台或转移归属。");
      console.log("Owner AID 与已有安装进度核对通过。");
      return;
    }
    if (operation === "automatic") {
      const ownerIndex = argv.indexOf("--owner");
      const owner = ownerIndex < 0 ? undefined : argv[ownerIndex + 1];
      if (ownerIndex >= 0 && (!owner || owner.startsWith("--"))) throw new Error("--owner 后必须提供 Owner AID。");
      const wizard = new ConsoleWizard(log, owner, argv.includes("--allow-workbuddy-restart"));
      const previous = await readJson<any>(join(context.state, "installer-onboarding.json"), undefined);
      if (previous !== undefined && !isValidOnboardingProgress(previous)) throw new Error("自动安装进度文件无效，已保留原文件并停止。");
      if (owner && previous?.ownerAid && owner !== previous.ownerAid) throw new Error("输入的 Owner 与原安装进度不同，未停止后台或转移归属。");
      if (!owner && !previous) throw new Error("首次自动安装请通过 --owner 提供 Owner AID。");
      process.once("SIGINT", () => wizard.controller.abort(new Error("安装已中断，已有进度保留。")));
      const worker = new WindowsBridge(context, log, wizard.signal);
      const registerAutostart = !argv.includes("--no-autostart");
      wizard.status(registerAutostart ? "正在准备后台和登录启动任务。" : "正在准备后台；按要求跳过登录启动任务。");
      const api = await worker.install(registerAutostart);
      const result = await new AutomaticSetup(api, context, log, wizard, (id, configured) => worker.findExecutable(id, configured)).run();
      console.log(JSON.stringify({ type: "result", completed: result.completed, bridgeAid: result.bridgeAid, agents: result.agents, failures: result.failures, logPath: log.file }));
      process.exitCode = result.completed ? 0 : 2;
      return;
    }
    if (!["setup", "modify"].includes(operation)) throw new Error(`未知维护操作：${operation}`);
    const ui = new InstallerUi(context, log);
    const worker = new WindowsBridge(context, log, ui.signal);
    const url = await ui.start(async () => {
      if (operation === "modify") {
        const address = await worker.address(); if (!address) throw new Error("后台未运行，请通过 MSI 的修复功能启动。");
        await open(context, `http://127.0.0.1:${address.port}/abweb/`); ui.status("已打开本机 ABWeb 管理页。"); ui.finish(`http://127.0.0.1:${address.port}/abweb/channels/aun#bridge-section`); return;
      }
      ui.progress({ id: "backend", label: "后台安装与启动任务", status: "running", detail: "核验包内运行环境，启动后台并登记登录启动任务。" });
      const api = await worker.install();
      ui.progress({ id: "backend", label: "后台安装与启动任务", status: "done", detail: "后台已就绪，启动任务已回读核验。" });
      const associate = async () => {
        const result = await new AutomaticSetup(api, context, log, ui, (id, configured) => worker.findExecutable(id, configured)).run();
        ui.finish(`http://127.0.0.1:${api.port}/abweb/channels/aun#bridge-section`, !result.completed);
      };
      ui.allowRetry(associate);
      await associate();
    });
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
