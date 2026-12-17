// 将同一源码提交构建的完整 Windows 桌面目录封装为独立 npm 发布包。
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyDesktopPayload } from "./build-desktop.mjs";

export async function buildDesktopNpm(project, desktop, output, sourceCommit) {
  const manifest = await verifyDesktopPayload(project, desktop, sourceCommit);
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).length) throw new Error("桌面 npm 输出必须是空目录。");
  await cp(desktop, join(output, "payload"), { recursive: true });
  await verifyDesktopPayload(project, join(output, "payload"), sourceCommit);
  const metadata = {
    name: "agent-bridge-desktop-win32-x64", version: manifest.version,
    description: "Agent Bridge Windows x64 桌面程序、自包含运行时及配套维护命令。",
    os: ["win32"], cpu: ["x64"], license: "ISC", files: ["payload/", "README.md"],
    publishConfig: { access: "public", registry: "https://registry.npmjs.org" },
    repository: { type: "git", url: "https://codeup.aliyun.com/6808da56fb3da14b899afd54/agent_bridge.git" },
    gitHead: sourceCommit,
    agentBridge: { type: "desktop", rid: "win-x64", executable: "payload/agent-bridge-desktop.exe", sourceCommit }
  };
  await writeFile(join(output, "package.json"), JSON.stringify(metadata, null, 2) + "\n");
  await writeFile(join(output, "README.md"), `# Agent Bridge Windows 桌面\n\n版本：${manifest.version}。源码提交：${sourceCommit}。\n\n此包包含完整 EXE、应用 DLL、Avalonia、.NET 运行时和同版本维护命令。由 Agent Bridge 桌面更新器下载、校验和切换，不包含 MSI、后台或 Agent 插件，不运行 npm 安装脚本。维护命令沿用首次安装的 Node、依赖、身份与后台目录；更新目录随桌面版本切换，保留 MSI 配套文件供回退。\n\n首次安装请使用本工程 Windows 安装包；已安装用户在桌面“关于”中检查更新，托盘运行时自动更新。独立运行请传入 --install-root 指定既有维护目录。\n`);
  return metadata;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [desktop, output] = process.argv.slice(2);
  if (!desktop || !output) throw new Error("用法：node scripts/build-desktop-npm.mjs <完整桌面目录> <空输出目录>");
  const manifest = JSON.parse(await readFile(join(desktop, "desktop-build.json"), "utf8"));
  console.log(JSON.stringify(await buildDesktopNpm(process.cwd(), resolve(desktop), resolve(output), manifest.sourceCommit)));
}
