import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const roots = [".", "packages/hermes", "packages/qwenwork", "packages/abweb", "packages/dsh", "packages/dsh-chrome", "packages/doubao", "packages/aun", "packages/workbuddy", "packages/zcode", "packages/feishu", "packages/feishu-desktop", "packages/chatgpt", "packages/codex-cli", "packages/codex-tunnel", "packages/claude-cli", "packages/cc-tunnel", "packages/personal-assistant", "packages/manager"];
roots.push("dist/packages/legacy-bridge", "dist/packages/legacy-daemon");
const publish = process.argv.includes("--publish");
const checkBuilt = process.argv.includes("--check-built");
const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice(7);
const packageName = (root) => root === "dist/packages/legacy-bridge" ? "mu-agent-bridge" : root === "dist/packages/legacy-daemon" ? "mu-agent-daemon" : JSON.parse(readFileSync(`${root}/package.json`, "utf8")).name;
const selectedRoots = only ? roots.filter((root) => only === packageName(root)) : roots;
if (!selectedRoots.length) throw new Error(`未知发布包：${only}`);
const envText = await readFile(".env", "utf8").catch(() => "");
const values = Object.fromEntries(envText.split(/\r?\n/).filter((line) => /^[A-Z_]+=/.test(line)).map((line) => {
  const index = line.indexOf("="); return [line.slice(0, index), line.slice(index + 1).trim()];
}));
const account = values.NPM_PUBLISH_ACCOUNT || "brightlee7788";
const token = values.NPM_TOKEN;
const load = createRequire(import.meta.url);

function npm(args, cwd, env = process.env) {
  const command = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "npm";
  const argv = process.platform === "win32" ? ["/d", "/s", "/c", `npm ${args.join(" ")}`] : args;
  return execFileSync(command, argv, { cwd, env, stdio: ["inherit", "pipe", "inherit"], encoding: "utf8" }).trim();
}

function checkPackage(root, env) {
  const core = root === "." || root === "dist/packages/legacy-bridge" || root === "dist/packages/legacy-daemon";
  const meta = JSON.parse(execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(require('./package.json')))"], { cwd: root, encoding: "utf8" }));
  // npm 11 输出数组，npm 12 输出以包名为键的对象，两种格式都要兼容。
  const raw = JSON.parse(npm(["pack", "--dry-run", "--json"], root, env));
  const pack = Array.isArray(raw) ? raw[0] : Object.values(raw)[0];
  const files = new Set(pack.files.map((file) => file.path));
  const required = core
    ? ["dist/src-ts/cli.js", "dist/skills/agent-bridge-install/SKILL.md", "dist/skills/agent-bridge-install/scripts/install.cjs", "dist/skills/agent-bridge-install/scripts/node/npm-install.js", "dist/skills/agent-bridge-install/scripts/node/plugin-packages.js", "dist/skills/agent-bridge-install/scripts/plugins.cjs", "dist/skills/agent-bridge-install/scripts/windows-host.exe", "dist/skills/agent-bridge-install/scripts/install-source.json", "dist/skills/agent-bridge-migrate/SKILL.md", "dist/skills/agent-bridge-migrate/scripts/migrate.cjs"]
    : [meta.main, meta.agentBridge.plugin.replace(/^\.\//, ""), "config.schema.json", ...(root === "packages/dsh" ? ["dist/src-ts/headless-account.patch.yml"] : []), ...(root === "packages/doubao" ? ["node_modules/yaml/package.json"] : [])];
  if (core) required.push(...["node/entry.js", "node/npm-install.js", "node/update.js", "node/desktop-package.js", "node/core-update-lock.js", "windows-host.exe", "install-source.json", "uninstall.ps1"].map(file => `dist/installer/${file}`));
  if (core) required.push("dist/src-ts/build-source.json");
  if (core && [...files].some(file => file.startsWith("plugins/"))) throw new Error(`${meta.name} 不得携带插件副本`);
  for (const file of required) if (!files.has(file)) throw new Error(`${meta.name} 缺少发布文件：${file}`);
  if (core) {
    const source = JSON.parse(readFileSync(join(root, "dist/src-ts/build-source.json"), "utf8"));
    if (!/^[a-f0-9]{40}$/.test(source.commit ?? "") || source.dirty !== false) throw new Error(`${meta.name} 的构建来源无效，请从干净的 Git 提交构建。`);
    for (const directory of ["dist/installer", "dist/skills/agent-bridge-install/scripts", ...(root === "." ? ["dist/agent-bridge-install"] : [])]) {
      const companion = `${directory}/install-source.json`;
      const helper = `${directory}/windows-host.exe`;
      if (!files.has(companion) || !files.has(helper)) throw new Error(`${meta.name} 缺少安装维护载荷：${directory}`);
      const manifest = JSON.parse(readFileSync(join(root, companion), "utf8"));
      const digest = createHash("sha256").update(readFileSync(join(root, helper))).digest("hex");
      if (manifest.sourceCommit !== source.commit || !/^\d+\.\d+\.\d+$/.test(manifest.installerVersion ?? "") || manifest.nativeSha256 !== digest) {
        throw new Error(`${meta.name} 的安装工具来源清单或完整性校验失败：${directory}`);
      }
    }
  }
  for (const directory of core ? [] : [root]) {
    const metadata = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(directory, metadata.agentBridge.plugin), "utf8"));
    const entry = load(resolve(directory, manifest.entry));
    const instance = new (entry.default ?? entry)();
    if (manifest.id !== (metadata.agentBridge.id ?? metadata.name.slice("agent-bridge-".length)) || manifest.version !== metadata.version || instance.manifest.id !== manifest.id || instance.manifest.version !== manifest.version) throw new Error(`${metadata.name} 的包声明、清单和运行时 ID 或版本不一致`);
  }
  console.log(`${meta.name}@${meta.version}：打包预检通过`);
}

if (!publish) {
  if (!checkBuilt) npm(["run", "build:packages"], ".");
  for (const root of selectedRoots) {
    checkPackage(root, process.env);
  }
  if (!checkBuilt) console.log("仅预检；填写 .env 后运行 npm run publish:packages -- --publish");
  process.exit(0);
}

if (!token) throw new Error("请先在 .env 填写 NPM_TOKEN");
const temporary = await mkdtemp(join(tmpdir(), "mab-npm-"));
try {
  const config = join(temporary, "npmrc");
  await writeFile(config, `registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 });
  const env = { ...process.env, NPM_CONFIG_USERCONFIG: config };
  const actual = npm(["whoami", "--registry=https://registry.npmjs.org"], ".", env);
  if (actual !== account) throw new Error(`npm 当前账号为 ${actual}，预期为 ${account}`);
  npm(["run", "build:packages"], ".", env);
  for (const root of selectedRoots) checkPackage(root, env);
  for (const root of selectedRoots) {
    const meta = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    console.log(`发布 ${meta.name}@${meta.version}`);
    npm(["publish", "--access", "public", "--registry=https://registry.npmjs.org"], root, env);
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
