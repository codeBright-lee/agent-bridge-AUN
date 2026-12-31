import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

const root = process.cwd();
const compiled = join(root, "dist", "src-ts");
const ids = ["hermes", "qwenwork", "abweb", "dsh", "dsh-chrome", "doubao", "aun", "workbuddy", "zcode", "feishu", "feishu-desktop", "chatgpt", "codex-cli", "codex-tunnel", "claude-cli", "cc-tunnel", "personal-assistant", "manager"];

for (const id of ids) {
  const target = join(root, "packages", id, "dist", "src-ts");
  await rm(join(root, "packages", id, "dist"), { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  await cp(join(compiled, "agent.js"), join(target, "agent.js"));
  await cp(join(compiled, "agent-interaction.js"), join(target, "agent-interaction.js"));
  await cp(join(compiled, "plugin.js"), join(target, "plugin.js"));
  if (["qwenwork", "workbuddy", "doubao", "dsh", "dsh-chrome", "zcode", "chatgpt"].includes(id)) {
    await mkdir(join(target, "desktop-layouts"), { recursive: true });
    await cp(join(compiled, "desktop-layouts", "controls.js"), join(target, "desktop-layouts", "controls.js"));
  }
  if (["hermes", "workbuddy", "qwenwork", "doubao", "dsh", "dsh-chrome", "zcode", "chatgpt", "claude-cli", "codex-cli", "codex-tunnel", "feishu-desktop"].includes(id)) await cp(join(compiled, "plugins", "agent-task-ability.js"), join(target, "plugins", "agent-task-ability.js"));
  if (["hermes", "workbuddy", "qwenwork", "doubao", "zcode", "chatgpt", "codex-tunnel"].includes(id)) await cp(join(compiled, "plugins", "agent-task-abilities.js"), join(target, "plugins", "agent-task-abilities.js"));
  if (id === "zcode") await cp(join(compiled, "plugins", "workbuddy"), join(target, "plugins", "workbuddy"), { recursive: true });
  if (["workbuddy", "zcode"].includes(id)) await cp(join(compiled, "desktop-cdp.js"), join(target, "desktop-cdp.js"));
  if (["qwenwork", "workbuddy", "zcode"].includes(id)) {
    const collaboration = join(target, "plugins", "aun");
    await mkdir(collaboration, { recursive: true });
    await cp(join(compiled, "plugins", "aun", "collaboration-mcp.js"), join(collaboration, "collaboration-mcp.js"));
  }
  if (id === "feishu") await cp(join(compiled, "channel.js"), join(target, "channel.js"));
  if (id === "dsh") {
    await cp(join(compiled, "dsh-agent.js"), join(target, "dsh-agent.js"));
    await cp(join(compiled, "dsh-paths.js"), join(target, "dsh-paths.js"));
    await cp(join(root, "src-ts", "headless-account.patch.yml"), join(target, "headless-account.patch.yml"));
    await mkdir(join(target, "plugins", "qwenwork"), { recursive: true });
    await cp(join(compiled, "plugins", "qwenwork", "openai-adapter.js"), join(target, "plugins", "qwenwork", "openai-adapter.js"));
  }
  if (id === "dsh-chrome") {
    await cp(join(compiled, "plugins", "dsh"), join(target, "plugins", "dsh"), { recursive: true });
    await cp(join(compiled, "plugins", "qwenwork", "openai-adapter.js"), join(target, "plugins", "qwenwork", "openai-adapter.js"));
    await cp(join(compiled, "dsh-agent.js"), join(target, "dsh-agent.js"));
    await cp(join(compiled, "dsh-paths.js"), join(target, "dsh-paths.js"));
  }
  if (["manager", "aun"].includes(id)) await cp(join(compiled, "desktop-agents.js"), join(target, "desktop-agents.js"));
  // 引用 AID 形态校验的独立包必须携带该模块。
  if (["aun", "manager", "personal-assistant"].includes(id)) await cp(join(compiled, "aid-pattern.js"), join(target, "aid-pattern.js"));
  await cp(join(compiled, "plugins", id), join(target, "plugins", id), { recursive: true });
  if (id === "doubao") {
    const sharedSkillModule = join(target, "plugins", "personal-assistant");
    await mkdir(sharedSkillModule, { recursive: true });
    await cp(join(compiled, "plugins", "personal-assistant", "skill-files.js"), join(sharedSkillModule, "skill-files.js"));
    await cp(join(root, "node_modules", "yaml"), join(root, "packages", "doubao", "node_modules", "yaml"), { recursive: true });
  }
  if (["hermes", "aun", "workbuddy", "zcode", "qwenwork", "dsh", "dsh-chrome", "doubao", "chatgpt", "personal-assistant", "claude-cli", "codex-cli", "codex-tunnel", "cc-tunnel", "feishu-desktop"].includes(id)) await cp(join(compiled, "attachments.js"), join(target, "attachments.js"));
  if (["doubao", "qwenwork", "workbuddy", "zcode", "chatgpt", "dsh", "dsh-chrome"].includes(id)) await cp(join(compiled, "plugins", "desktop-launch.js"), join(target, "plugins", "desktop-launch.js"));
  if (["doubao", "qwenwork", "workbuddy", "zcode", "chatgpt", "dsh", "dsh-chrome"].includes(id)) await cp(join(compiled, "plugins", "desktop-runtime.js"), join(target, "plugins", "desktop-runtime.js"));
  if (id === "qwenwork" || id === "chatgpt") await cp(join(compiled, "plugins", "cdp-draft.js"), join(target, "plugins", "cdp-draft.js"));
  if (id === "abweb") await cp(join(root, "src-ts", "plugins", "abweb", "public"), join(target, "plugins", id, "public"), { recursive: true });
  if (id === "feishu-desktop") await cp(join(root, "src-ts", "plugins", "feishu-desktop", "ui-driver.ps1"), join(target, "plugins", id, "ui-driver.ps1"));

  if (["codex-cli", "claude-cli"].includes(id)) await cp(join(compiled, "plugins", "local-cli"), join(target, "plugins", "local-cli"), { recursive: true });

  const bundled = join(root, "plugins", id);
  await rm(join(bundled, "dist"), { recursive: true, force: true });
  await mkdir(bundled, { recursive: true });
  await cp(join(root, "packages", id, "plugin.json"), join(bundled, "plugin.json"));
  await cp(join(root, "packages", id, "package.json"), join(bundled, "package.json"));
  if (["abweb", "aun", "manager"].includes(id)) await cp(join(root, "packages", id, "README.md"), join(bundled, "README.md"));
  const sourceSchema = join(root, "plugins", id, "config.schema.json");
  const targetSchema = join(root, "packages", id, "config.schema.json");
  await cp(sourceSchema, targetSchema);
  await cp(join(root, "packages", id, "dist"), join(bundled, "dist"), { recursive: true });
}

// npm 包携带完整技能，避免安装后还依赖源码目录或另行下载执行工具。
const skills = join(root, "dist", "skills");
await rm(skills, { recursive: true, force: true });
for (const id of ["agent-bridge-install", "agent-bridge-migrate"]) await cp(join(root, "skills", id), join(skills, id), { recursive: true });
const installScripts = join(skills, "agent-bridge-install", "scripts");
const installer = join(root, "dist", "installer");
await cp(join(root, "installer", "uninstall.ps1"), join(installer, "uninstall.ps1"));
const helper = join(root, "installer", "native", "windows-host.exe");
const native = JSON.parse(await readFile(helper + ".json", "utf8"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
if (native.sourceSha256 !== digest(await readFile(join(root, "installer", "WindowsHost.cpp"))) || native.binarySha256 !== digest(await readFile(helper))) throw new Error("npm 安装技能的 Windows 辅助程序与源码或完整性记录不一致。");
await cp(helper, join(installer, "windows-host.exe"));
const source = JSON.parse(await readFile(join(compiled, "build-source.json"), "utf8"));
await writeFile(join(installer, "install-source.json"), JSON.stringify({ installerVersion: "1.0.114", sourceCommit: source.commit, nativeSha256: native.binarySha256 }, null, 2) + "\n");

// 主 CLI 自带维护载荷，不依赖 Skill 目录；兼容入口继续保留原布局。
const installerFiles = ["node", "windows-host.exe", "install-source.json", "uninstall.ps1"];
for (const file of installerFiles) await cp(join(installer, file), join(installScripts, file), { recursive: true });

// 独立桌面插件也必须自带当前交互启动器，不能回退到旧宿主的临时任务实现。
const desktopHelperFiles = ["common.js", "automatic.js", "desktop-tasks.js", "windows.js", "desktop-process.js"];
for (const id of ["qwenwork", "workbuddy", "zcode", "doubao", "dsh", "dsh-chrome", "chatgpt"]) {
  const target = join(root, "packages", id, "dist", "agent-bridge-install");
  await rm(target, { recursive: true, force: true });
  await mkdir(join(target, "node"), { recursive: true });
  for (const file of desktopHelperFiles) await cp(join(root, "dist", "installer", "node", file), join(target, "node", file));
  await cp(helper, join(target, "windows-host.exe"));
  await cp(target, join(root, "plugins", id, "dist", "agent-bridge-install"), { recursive: true });
}

// 独立交付安装与卸载工具，运行时不依赖总包目录。
const tools = join(root, "dist", "agent-bridge-install");
await rm(tools, { recursive: true, force: true });
await cp(installScripts, tools, { recursive: true });
await cp(join(root, "docs", "安装升级迁移卸载.md"), join(tools, "README.md"));

// 旧后台查询 mu-agent-daemon；两个旧包名都提供同源码过渡版。
const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
// 过渡包由统一发布脚本预检，包内没有主仓库的发布脚本。
delete metadata.scripts.prepublishOnly;
for (const [directory, name] of [["legacy-bridge", "mu-agent-bridge"], ["legacy-daemon", "mu-agent-daemon"]]) {
  const legacy = join(root, "dist", "packages", directory);
  await rm(legacy, { recursive: true, force: true });
  await mkdir(join(legacy, "dist"), { recursive: true });
  for (const entry of await readdir(join(root, "dist"))) {
    if (["packages", "installer", "agent-bridge-install"].includes(entry)) continue;
    await cp(join(root, "dist", entry), join(legacy, "dist", entry), { recursive: true });
  }
  await mkdir(join(legacy, "dist", "installer"), { recursive: true });
  for (const file of installerFiles) await cp(join(root, "dist", "installer", file), join(legacy, "dist", "installer", file), { recursive: true });
  await cp(join(root, "README.md"), join(legacy, "README.md"));
  await mkdir(join(legacy, "docs"), { recursive: true });
  await cp(join(root, "docs", "安装升级迁移卸载.md"), join(legacy, "docs", "安装升级迁移卸载.md"));
  await writeFile(join(legacy, "package.json"), JSON.stringify({ ...metadata, name }, null, 2) + "\n");
}
