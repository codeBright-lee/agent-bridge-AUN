import assert from "node:assert/strict";
import { access, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PluginAbility } from "../src-ts/plugin";
import { satisfiesVersion } from "../src-ts/version-manager";

const ids = ["hermes", "abweb", "aun", "chatgpt", "claude-cli", "codex-cli", "codex-tunnel", "doubao", "dsh", "dsh-chrome", "feishu", "personal-assistant", "qwenwork", "workbuddy", "zcode"];
const abilityIds = ["workbuddy", "qwenwork", "doubao", "zcode", "dsh", "dsh-chrome", "chatgpt"];
const taskAbilityIds = [...abilityIds, "hermes"];
const sharedTaskAbilityIds = ["workbuddy", "qwenwork", "doubao", "zcode", "chatgpt", "hermes"];

test("后台总包不携带默认插件副本并提供独立维护脚本", async () => {
  const meta = JSON.parse(await readFile("package.json", "utf8"));
  assert.deepEqual(Object.keys(meta.bin).sort(), ["aba", "agent-bridge"]);
  const { stdout } = await promisify(execFile)(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { maxBuffer: 8 * 1024 * 1024, shell: process.platform === "win32" });
  const packed = JSON.parse(stdout);
  const files: string[] = (Array.isArray(packed) ? packed[0] : packed[meta.name]).files.map((file: { path: string }) => file.path);
  assert.ok(files.includes("docs/安装升级迁移卸载.md"), "总包必须包含安装、迁移与卸载说明");
  assert.equal(files.some(file => file.startsWith("plugins/")), false, "后台包不得携带插件副本");
  assert.ok(files.includes("dist/agent-bridge-install/plugins.cjs"), "npm 总包须提供单独交付的维护脚本目录");
  assert.equal(files.some(file => /^dist\/(tests-ts|packages)\//.test(file)), false);
  for (const file of ["node/entry.js", "node/npm-install.js", "windows-host.exe", "install-source.json", "uninstall.ps1"]) assert.ok(files.includes(`dist/installer/${file}`), `主 CLI 必须自带安装维护载荷：${file}`);
  assert.equal(files.some(file => file.startsWith("dist/installer/") && !/^dist\/installer\/(?:node\/[^/]+\.js|windows-host\.exe|install-source\.json|uninstall\.ps1)$/.test(file)), false, "不得把历史 MSI 和构建目录发布到 npm");
  assert.equal(files.includes("dist/src-ts/plugins/workbuddy/index.js"), false);
  assert.ok(files.includes("dist/src-ts/plugins/workbuddy/executable.js"));
  assert.ok(files.includes("dist/src-ts/plugins/aun/identity-paths.js"), "CLI 迁移入口必须携带 AUN 路径模块");
  for (const file of ["agent-bridge-install/SKILL.md", "agent-bridge-install/scripts/install.cjs", "agent-bridge-install/scripts/plugins.cjs", "agent-bridge-install/scripts/windows-host.exe", "agent-bridge-install/scripts/install-source.json", ...["automatic", "common", "console", "entry", "windows", "ui", "npm-install", "plugin-packages"].map(name => `agent-bridge-install/scripts/node/${name}.js`), "agent-bridge-migrate/SKILL.md", "agent-bridge-migrate/scripts/migrate.cjs"]) {
    assert.ok(files.includes(`dist/skills/${file}`), `npm 安装后必须能使用完整技能：${file}`);
  }
  for (const file of ["attachments.js", "collaboration-context.js", "collaboration-mcp.js", "collaboration-service.js", "peer-messaging.js", "remote-ability-cli.js"]) {
    const path = `dist/src-ts/plugins/aun/${file}`;
    assert.ok(files.includes(path), `总包 CLI 的运行时依赖必须包含 ${path}`);
  }
  const aunRuntimeFiles = ["attachments.js", "collaboration-context.js", "collaboration-mcp.js", "collaboration-service.js", "fs.js", "fs-transfer.js", "identity-paths.js", "peer-messaging.js", "remote-ability-cli.js"];
  assert.equal(files.some(file => file.startsWith("dist/src-ts/plugins/aun/") && !aunRuntimeFiles.includes(file.slice("dist/src-ts/plugins/aun/".length))), false);
  assert.equal(meta.dependencies["@anthropic-ai/claude-agent-sdk"], undefined);
  assert.equal(meta.dependencies["@larksuiteoapi/node-sdk"], undefined);
  const packedRoot = await mkdtemp(join(process.cwd(), "dist", "package-runtime-check-"));
  try {
    for (const file of files) {
      const target = join(packedRoot, file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(process.cwd(), file), target);
    }
    const packedRequire = createRequire(join(packedRoot, "package.json"));
    assert.doesNotThrow(() => packedRequire(join(packedRoot, "dist/src-ts/plugin-manager.js")), "总包发布内容必须可以加载后台核心的完整静态依赖");
    await rm(join(packedRoot, "dist/skills/agent-bridge-install"), { recursive: true });
    await rm(join(packedRoot, "dist/agent-bridge-install"), { recursive: true });
    for (const operation of ["install", "uninstall"]) {
      const { stdout: help } = await promisify(execFile)(process.execPath, [join(packedRoot, "dist/src-ts/cli.js"), operation, "--help"]);
      assert.match(help, new RegExp(`aba ${operation}`));
    }
  } finally {
    await rm(packedRoot, { recursive: true, force: true });
  }
});

test("管理员宿主约束兼容旧后台识别的依赖键与 1.0.82 基线", async () => {
  const meta = JSON.parse(await readFile("packages/manager/package.json", "utf8"));
  const range = meta.agentBridge.requires["mu-agent-bridge"];
  assert.equal(typeof range, "string");
  assert.ok(satisfiesVersion("1.0.82", range));
  assert.ok(satisfiesVersion("1.0.95", range));
  assert.ok(!satisfiesVersion("1.0.81", range));
});

for (const [directory, name] of [["legacy-bridge", "mu-agent-bridge"], ["legacy-daemon", "mu-agent-daemon"]]) {
  test(`${name} 过渡产物只包含当前后台且不递归打包自身`, async () => {
    const root = join(process.cwd(), "dist/packages", directory);
    const meta = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const core = JSON.parse(await readFile("package.json", "utf8"));
    assert.equal(meta.name, name);
    assert.equal(meta.version, core.version);
    assert.deepEqual(meta.dependencies, core.dependencies);
    await access(join(root, "dist/src-ts/cli.js"));
    await assert.rejects(access(join(root, "plugins")), { code: "ENOENT" });
    await assert.rejects(access(join(root, "dist/packages")), { code: "ENOENT" });
  });
}

function assertPublicAbilityDefinition(value: unknown, label: string): void {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), `${label} 必须导出能力定义`);
  const serialized = JSON.stringify(value);
  const sensitiveFields = /"(?:port|cdpUrl|executablePath|profilePath|accessToken|refreshToken|password|secret|credential)"\s*:/i;
  const localDetails = /(?:127\.0\.0\.1|localhost|[A-Za-z]:\\|\/(?:home|users)\/)/i;
  assert.doesNotMatch(serialized, sensitiveFields, `${label} 不得公开端口、凭据或本机路径字段`);
  assert.doesNotMatch(serialized, localDetails, `${label} 不得公开本机地址或路径`);
}

test("独立包和默认插件的运行时依赖可加载且代码版本一致", async () => {
  const load = createRequire(__filename);
  for (const id of ids) {
    for (const root of ["packages", "plugins"]) {
      const directory = join(process.cwd(), root, id);
      const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")) as { entry: string; version: string };
      assert.doesNotThrow(() => load(join(directory, manifest.entry)), `${root}/${id} 的运行时依赖必须完整`);
      const instance = new (load(join(directory, manifest.entry)).default)();
      assert.equal(instance.manifest.version, manifest.version, `${root}/${id} 的运行时代码版本必须与包声明一致`);
    }
  }
  const doubao = JSON.parse(await readFile(join(process.cwd(), "packages", "doubao", "package.json"), "utf8"));
  const codex = JSON.parse(await readFile(join(process.cwd(), "packages", "codex-tunnel", "package.json"), "utf8"));
  assert.equal(codex.agentBridge.requires["agent-bridge-aun"], ">=1.0.133-0", "Codex 默认服务恢复必须使用支持端点恢复的共享后台");
  await access(join(process.cwd(), "packages", "codex-tunnel", "dist/src-ts/plugins/codex-tunnel/daemon-start.js"));
  assert.equal(doubao.dependencies?.yaml, "2.9.1", "豆包独立包需声明共享技能的 YAML 解析依赖");
  for (const id of ["doubao", "workbuddy", "qwenwork", "dsh", "dsh-chrome", "zcode", "chatgpt"]) {
    const plugin = JSON.parse(await readFile(join(process.cwd(), "packages", id, "package.json"), "utf8"));
    const minimum = ["doubao", "workbuddy"].includes(id) ? ">=1.0.131" : ">=1.0.132";
    assert.equal(plugin.agentBridge.requires["agent-bridge-aun"], minimum, `${id} 需要提供共享 CDP 的后台`);
  }
  await access(join(process.cwd(), "packages", "doubao", "dist/src-ts/plugins/personal-assistant/skill-files.js"));
  for (const root of ["packages", "plugins"]) {
    const skill = await readFile(join(root, "doubao", "dist/src-ts/plugins/doubao/skills/doubao-desktop-layout-author/SKILL.md"), "utf8");
    assert.match(skill, /name: doubao-desktop-layout-author/);
    assert.match(skill, /豆包桌面布局维护/);
  }
});

test("默认插件由独立包发布并保留源码构建目录", async () => {
  const packageJson = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8")) as { files?: string[] };
  assert.equal(packageJson.files?.some(file => file.startsWith("plugins/")), false);
  for (const id of ids) {
    const directory = join(process.cwd(), "plugins", id);
    const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")) as { id: string; entry: string };
    assert.equal(manifest.id, id);
    const packageManifest = JSON.parse(await readFile(join(process.cwd(), "packages", id, "plugin.json"), "utf8"));
    assert.deepEqual(manifest, packageManifest);
    const schema = JSON.parse(await readFile(join(directory, "config.schema.json"), "utf8"));
    const packageSchema = JSON.parse(await readFile(join(process.cwd(), "packages", id, "config.schema.json"), "utf8"));
    assert.deepEqual(packageSchema, schema, `${id} 独立包与内置插件的配置声明必须一致`);
    if (id === "doubao") assert.equal(schema.properties.skillDirs.maxItems, 8);
    await access(join(directory, manifest.entry));
    const meta = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    assert.equal(meta.name, id === "personal-assistant" ? "agent-bridge-pa" : id === "aun" ? "agent-bridge-auncore" : `agent-bridge-${id}`);
    if (["personal-assistant", "aun"].includes(id)) assert.equal(meta.agentBridge.id, id);
    assert.equal(meta.version, packageManifest.version);
  }
});

test("桌面独立包携带受限布局运行时且不捆绑宿主 schema 服务", async () => {
  for (const id of ["qwenwork", "workbuddy", "doubao", "dsh", "dsh-chrome", "zcode", "chatgpt"]) {
    await access(join("packages", id, "dist/src-ts/desktop-layouts/controls.js"));
    await assert.rejects(access(join("packages", id, "dist/src-ts/desktop-layouts/service.js")), { code: "ENOENT" });
    await assert.rejects(access(join("packages", id, "dist/src-ts/desktop-layouts/profile.js")), { code: "ENOENT" });
  }
  await assert.rejects(access(join("packages", "aun", "dist/src-ts/desktop-layouts/profile.js")), { code: "ENOENT" });
});

test("千问、WorkBuddy 及复用其客户端的独立包携带协作工具定义", async () => {
  const load = createRequire(__filename);
  for (const id of ["qwenwork", "workbuddy", "zcode"]) {
    for (const root of ["packages", "plugins"]) {
      const directory = join(process.cwd(), root, id, "dist/src-ts/plugins/aun");
      const artifact = join(directory, "collaboration-mcp.js");
      await access(artifact);
      assert.equal(load(artifact).COLLABORATION_TOOLS.length, 11);
      await assert.rejects(access(join(directory, "collaboration-service.js")), { code: "ENOENT" });
      await assert.rejects(access(join(directory, "remote-ability-cli.js")), { code: "ENOENT" });
    }
  }
});

test("五个桌面插件的安装清单声明模型来源能力", async () => {
  for (const id of ["chatgpt", "doubao", "dsh", "qwenwork", "workbuddy"]) {
    for (const root of ["packages", "plugins"]) {
      const manifest = JSON.parse(await readFile(join(process.cwd(), root, id, "plugin.json"), "utf8")) as { capabilities?: string[] };
      assert.ok(manifest.capabilities?.includes("model-provider"), `${root}/${id} 必须声明模型来源能力`);
    }
  }
});

test("桌面插件的 npm 包和内置包都带有无本机敏感信息的 Ability 定义和扩展注册入口", async () => {
  const load = createRequire(__filename);
  for (const id of abilityIds) {
    for (const root of ["packages", "plugins"]) {
      const directory = join(process.cwd(), root, id);
      const packageManifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { files?: string[] };
      const artifact = join(directory, "dist", "src-ts", "plugins", id, "ability", "index.js");
      await access(artifact);
      if (root === "packages") assert.ok(packageManifest.files?.includes("dist/"), `${id} npm 包必须发布编译产物`);
      await access(join(directory, "dist", "src-ts", "plugins", id, "ability", "generated", "index.js"));
      const module = load(artifact) as { readinessDefinition?: unknown };
      assertPublicAbilityDefinition(module.readinessDefinition, `${root}/${id}`);
    }
  }
});

test("移植任务管理能力的独立包和内置包均包含可加载的共享模块", async () => {
  const load = createRequire(__filename);
  for (const id of sharedTaskAbilityIds) {
    for (const root of ["packages", "plugins"]) {
      const artifact = join(process.cwd(), root, id, "dist", "src-ts", "plugins", "agent-task-abilities.js");
      await access(artifact);
      assert.doesNotThrow(() => load(artifact), `${root}/${id} 的共享任务能力模块及运行时依赖必须完整`);
    }
  }
});

test("桌面插件的发布产物注册任务管理能力并保留真实会话结果契约", async () => {
  const load = createRequire(__filename);
  for (const id of taskAbilityIds) {
    for (const root of ["packages", "plugins"]) {
      const directory = join(process.cwd(), root, id);
      const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8")) as { entry: string };
      const plugin = new (load(join(directory, manifest.entry)).default)() as { abilities: PluginAbility[] };
      const outputs: Record<string, string[]> = { doubao: ["image", "video", "document"], workbuddy: ["image", "document"], qwenwork: ["image", "document"], chatgpt: ["image", "document"], zcode: ["image", "document"], dsh: ["document"] };
      assert.deepEqual(plugin.abilities.map(ability => ability.definition.path), ["agent/status/readiness", "agent/task/run", "agent/task/recent", "agent/task/read", "agent/task/switch", "agent/task/new", "agent/chat/run", ...(outputs[id] ?? []).map(kind => `agent/${kind}/generate`), ...(id === "qwenwork" ? ["agent/skill/open"] : []), ...(id === "doubao" ? ["agent/task/interrupt"] : []), ...(["workbuddy", "qwenwork", "doubao"].includes(id) ? ["agent/session/interaction/respond"] : [])], `${root}/${id} 必须包含完整任务及实际支持的具体能力`);
      const definition = plugin.abilities.find(ability => ability.definition.path === "agent/task/run")!.definition;
      assert.equal(definition.contract_revision, ["workbuddy", "zcode", "qwenwork", "doubao"].includes(id) ? "5" : "3");
      assert.deepEqual(definition.result_schema.required, ["text", "sessionId"]);
      assertPublicAbilityDefinition(definition, `${root}/${id} 的任务定义`);
    }
  }
});

test("总包与独立 AUN 包不包含退役的外部身份扫描和接管模块", async () => {
  for (const file of ["dist/src-ts/local-aids.js", ...[".", "packages/aun", "plugins/aun"].map(root => join(root, "dist/src-ts/plugins/aun/evolcore.js"))]) {
    await assert.rejects(access(file), { code: "ENOENT" });
  }
});
