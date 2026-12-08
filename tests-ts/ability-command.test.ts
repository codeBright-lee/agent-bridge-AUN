import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import test from "node:test";
import ts from "typescript";
import { runAbilityCommand } from "../src-ts/ability-command";

const execFileAsync = promisify(execFile);

async function createSourceFixture(plugin = "workbuddy"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mab-ability-"));
  const abilityDir = join(root, "src-ts", "plugins", plugin, "ability");
  await mkdir(abilityDir, { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "mu-agent-bridge" }));
  await cp(join(process.cwd(), "src-ts/plugins", plugin, "ability"), abilityDir, { recursive: true });
  if (plugin === "dsh-chrome") await cp(join(process.cwd(), "src-ts/plugins/dsh/ability"), join(root, "src-ts/plugins/dsh/ability"), { recursive: true });
  return root;
}

async function assertGeneratedTypechecks(root: string, slug: string, outDir?: string, plugin = "workbuddy"): Promise<void> {
  const pluginPath = join(root, "src-ts", "plugin.ts");
  await writeFile(pluginPath, [
    'export interface PluginAbilityDefinition { contract_revision?: string; path: string; name: string; summary: string; params_schema: Record<string, unknown>; result_schema: Record<string, unknown>; effects: string[]; auth_required: true; require_confirm: true; idempotency: "keyed"; allowed_modes: ["explicit"]; aggregation: "none"; dedupe_retention_seconds: number; }',
    'export interface PluginAbility { definition: PluginAbilityDefinition; handler(params: unknown, context: { providerAid: string; path: string; signal: AbortSignal }): Promise<unknown>; }',
  ].join("\n"));
  const files = [
    pluginPath,
    join(root, "src-ts/plugins", plugin, "ability/index.ts"),
    join(root, "src-ts/plugins", plugin, "ability/generated/index.ts"),
    join(root, "src-ts/plugins", plugin, "ability/generated", slug, "index.ts"),
  ];
  const program = ts.createProgram(files, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true, noEmit: !outDir, rootDir: join(root, "src-ts"), outDir, skipLibCheck: true });
  const errors = ts.getPreEmitDiagnostics(program).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  assert.deepEqual(errors, []);
  if (outDir) assert.equal(program.emit().emitSkipped, false);
}

test("aba ability add 在 WorkBuddy 源码中生成未启用模板并注册模块", async () => {
  const root = await createSourceFixture();
  try {
    const result = await runAbilityCommand(["add", "workbuddy", "agent/example/read", "--name", "示例读取"], root);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /已生成本地草稿[\s\S]*尚未启用或发布/);
    const slug = result.stdout.match(/generated\/([a-z0-9-]+)/)?.[1];
    assert.ok(slug);

    const generated = await readFile(join(root, "src-ts/plugins/workbuddy/ability/generated", slug, "index.ts"), "utf8");
    assert.match(generated, /"path": "agent\/example\/read"/);
    assert.match(generated, /export const enabled = false/);
    assert.match(generated, /"auth_required": true/);
    assert.match(generated, /"require_confirm": true/);

    const registry = await readFile(join(root, "src-ts/plugins/workbuddy/ability/generated/index.ts"), "utf8");
    const symbol = slug.replaceAll("-", "_");
    assert.match(registry, new RegExp(`from "\\./${slug}"`));
    assert.match(registry, new RegExp(`enabled: ${symbol}Enabled`));
    await assertGeneratedTypechecks(root, slug);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const [plugin, factory] of [
  ["doubao", "createDoubaoAbilities"],
  ["qwenwork", "createQwenworkAbilities"],
  ["dsh", "createDshAbilities"],
  ["dsh-chrome", "createDshChromeAbilities"],
  ["zcode", "createZcodeAbilities"],
  ["chatgpt", "createChatgptAbilities"],
]) {
  test(`${plugin} 能力草稿默认禁用，实现并启用后可编译加载和执行`, async () => {
    const root = await createSourceFixture(plugin);
    try {
      const generated = await runAbilityCommand(["add", plugin, "agent/example/read", "--name", "示例读取"], root);
      assert.equal(generated.exitCode, 0, generated.stderr);
      assert.ok(generated.stdout.includes(`src-ts/plugins/${plugin}/ability/generated/`));
      const slug = generated.stdout.match(/generated\/([a-z0-9-]+)/)?.[1];
      assert.ok(slug);
      const load = createRequire(__filename);
      const disabledDir = join(root, "disabled");
      await assertGeneratedTypechecks(root, slug, disabledDir, plugin);
      const disabled = load(join(disabledDir, "plugins", plugin, "ability/index.js"));
      assert.deepEqual(disabled[factory](async () => ({ status: "ready" })).map((ability: { definition: { path: string } }) => ability.definition.path), ["agent/status/readiness"]);

      const draftPath = join(root, "src-ts/plugins", plugin, "ability/generated", slug, "index.ts");
      const draft = await readFile(draftPath, "utf8");
      await writeFile(draftPath, draft.replace("export const enabled = false;", "export const enabled = true;")
        .replace('throw new Error("能力 agent/example/read 尚未实现");', "return {};"));
      const enabledDir = join(root, "enabled");
      await assertGeneratedTypechecks(root, slug, enabledDir, plugin);
      const enabled = load(join(enabledDir, "plugins", plugin, "ability/index.js"));
      const abilities = enabled[factory](async () => ({ status: "ready" }));
      assert.deepEqual(abilities.map((ability: { definition: { path: string } }) => ability.definition.path), ["agent/status/readiness", "agent/example/read"]);
      assert.deepEqual(await abilities[1].handler({}, { providerAid: "test.agentid.cn", path: "agent/example/read", signal: new AbortController().signal }), {});
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test("不同插件可生成相同能力 path，且拒绝混用其他插件清单", async () => {
  const root = await createSourceFixture();
  const secondRoot = await createSourceFixture("doubao");
  try {
    const doubaoDir = join(root, "src-ts/plugins/doubao/ability");
    await cp(join(secondRoot, "src-ts/plugins/doubao/ability"), doubaoDir, { recursive: true });
    const results = await Promise.all(["workbuddy", "doubao"].map(plugin => runAbilityCommand(["add", plugin, "agent/example/read", "--name", "示例读取"], root)));
    assert.deepEqual(results.map(result => result.exitCode), [0, 0]);
    const manifestPath = join(doubaoDir, "generated/manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(manifest.schema, "mab.doubao-abilities.v1");
    assert.equal(manifest.entries.length, 1);
    const registry = await readFile(join(doubaoDir, "generated/index.ts"), "utf8");
    await writeFile(manifestPath, JSON.stringify({ ...manifest, schema: "mab.workbuddy-abilities.v1" }));
    const mismatch = await runAbilityCommand(["add", "doubao", "agent/example/next", "--name", "另一个读取"], root);
    assert.equal(mismatch.exitCode, 2);
    assert.match(mismatch.stderr, /清单格式无效/);
    assert.equal(await readFile(join(doubaoDir, "generated/index.ts"), "utf8"), registry);
    assert.deepEqual((await readdir(join(doubaoDir, "generated"))).filter(name => name.includes("lock")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(secondRoot, { recursive: true, force: true });
  }
});

test("aba ability 帮助不需要 daemon 在线", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "mab-ability-help-"));
  try {
    const { stdout } = await execFileAsync(process.execPath, [join(process.cwd(), "dist/src-ts/cli.js"), "ability", "--help"], { cwd });
    assert.match(stdout, /aba ability add <plugin>/);
    const { stdout: coreHelp } = await execFileAsync(process.execPath, [join(process.cwd(), "dist/src-ts/cli.js"), "--help"], { cwd });
    assert.match(coreHelp, /aba ability add <plugin>/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("aba ability add 拒绝非法路径、保留命名空间和重复目录", async () => {
  const root = await createSourceFixture();
  try {
    const invalid = await runAbilityCommand(["add", "workbuddy", "../unsafe/path", "--name", "无效"], root);
    assert.equal(invalid.exitCode, 2);
    assert.match(invalid.stderr, /path/);

    const reserved = await runAbilityCommand(["add", "workbuddy", "protocol/discover", "--name", "冲突"], root);
    assert.equal(reserved.exitCode, 2);
    assert.match(reserved.stderr, /保留/);

    const first = await runAbilityCommand(["add", "workbuddy", "agent/example/read", "--name", "示例读取"], root);
    assert.equal(first.exitCode, 0);
    const duplicate = await runAbilityCommand(["add", "workbuddy", "agent/example/read", "--name", "另一个名称"], root);
    assert.equal(duplicate.exitCode, 2);
    assert.match(duplicate.stderr, /已存在/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("aba ability add 并发生成不同能力时不丢失注册项", async () => {
  const root = await createSourceFixture();
  try {
    const results = await Promise.all([
      runAbilityCommand(["add", "workbuddy", "agent/example/read_one", "--name", "读取一"], root),
      runAbilityCommand(["add", "workbuddy", "agent/example/read_two", "--name", "读取二"], root),
    ]);
    assert.deepEqual(results.map(result => result.exitCode), [0, 0]);
    const generatedDir = join(root, "src-ts/plugins/workbuddy/ability/generated");
    const manifest = JSON.parse(await readFile(join(generatedDir, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.entries.map((entry: { path: string }) => entry.path).sort(), ["agent/example/read_one", "agent/example/read_two"]);
    const registry = await readFile(join(generatedDir, "index.ts"), "utf8");
    assert.match(registry, /ability-[a-f0-9]{16}/);
    assert.equal((registry.match(/^  \{ enabled:/gm) ?? []).length, 2);
    for (const entry of manifest.entries) await assertGeneratedTypechecks(root, entry.slug);
    assert.deepEqual((await readdir(generatedDir)).filter(name => name.includes("lock")), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("aba ability add 只在 mu-agent-bridge 源码根目录执行", async () => {
  const root = await mkdtemp(join(tmpdir(), "mab-ability-outside-"));
  try {
    const result = await runAbilityCommand(["add", "workbuddy", "agent/example/read", "--name", "示例读取"], root);
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /源码仓库/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("aba ability add 不覆盖不一致的注册表或接受无效清单条目", async () => {
  const root = await createSourceFixture();
  const generatedDir = join(root, "src-ts/plugins/workbuddy/ability/generated");
  const registryPath = join(generatedDir, "index.ts");
  const manifestPath = join(generatedDir, "manifest.json");
  try {
    const registry = await readFile(registryPath, "utf8");
    await writeFile(registryPath, `${registry}// 手动编辑\n`);
    const mismatch = await runAbilityCommand(["add", "workbuddy", "agent/example/read", "--name", "示例读取"], root);
    assert.equal(mismatch.exitCode, 2);
    assert.match(mismatch.stderr, /注册表与本地清单不一致/);
    assert.deepEqual((await readdir(generatedDir)).sort(), ["index.ts", "manifest.json"]);

    await writeFile(registryPath, registry);
    await writeFile(manifestPath, JSON.stringify({ schema: "mab.workbuddy-abilities.v1", entries: [{ path: "agent/example/read", slug: "short" }] }));
    const invalid = await runAbilityCommand(["add", "workbuddy", "agent/example/next", "--name", "下一个能力"], root);
    assert.equal(invalid.exitCode, 2);
    assert.match(invalid.stderr, /无效或重复/);
    assert.equal(await readFile(registryPath, "utf8"), registry);
    assert.deepEqual((await readdir(generatedDir)).sort(), ["index.ts", "manifest.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("生成草稿编译后默认不加载，显式启用后进入 WorkBuddy 能力列表", async () => {
  const root = await createSourceFixture();
  try {
    const generated = await runAbilityCommand(["add", "workbuddy", "agent/example/read", "--name", "示例读取"], root);
    assert.equal(generated.exitCode, 0, generated.stderr);
    const slug = generated.stdout.match(/generated\/([a-z0-9-]+)/)?.[1];
    assert.ok(slug);
    const load = createRequire(__filename);
    const disabledDir = join(root, "disabled");
    await assertGeneratedTypechecks(root, slug, disabledDir);
    const disabled = load(join(disabledDir, "plugins/workbuddy/ability/index.js"));
    assert.deepEqual(disabled.createWorkbuddyAbilities(async () => ({ status: "ready" })).map((ability: { definition: { path: string } }) => ability.definition.path), ["agent/status/readiness"]);

    const draftPath = join(root, "src-ts/plugins/workbuddy/ability/generated", slug, "index.ts");
    const draft = await readFile(draftPath, "utf8");
    await writeFile(draftPath, draft.replace("export const enabled = false;", "export const enabled = true;"));
    const enabledDir = join(root, "enabled");
    await assertGeneratedTypechecks(root, slug, enabledDir);
    const enabled = load(join(enabledDir, "plugins/workbuddy/ability/index.js"));
    const abilities = enabled.createWorkbuddyAbilities(async () => ({ status: "ready" }));
    assert.deepEqual(abilities.map((ability: { definition: { path: string } }) => ability.definition.path), ["agent/status/readiness", "agent/example/read"]);
    await assert.rejects(abilities[1].handler(), /尚未实现/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("注册表写入失败且清单无法恢复时，保留草稿并明确报告恢复失败", async (t) => {
  const root = await createSourceFixture();
  const files = require("node:fs/promises") as typeof import("node:fs/promises");
  const generatedDir = join(root, "src-ts/plugins/workbuddy/ability/generated");
  const manifestPath = join(generatedDir, "manifest.json");
  const registryPath = join(generatedDir, "index.ts");
  const originalRename = files.rename;
  const originalWrite = files.writeFile;
  let manifestReplaced = false;
  try {
    t.mock.method(files, "rename", async (from: string, to: string) => {
      if (to === registryPath) throw new Error("注册表替换失败");
      await originalRename(from, to);
      if (to === manifestPath) manifestReplaced = true;
    });
    t.mock.method(files, "writeFile", async (...args: Parameters<typeof files.writeFile>) => {
      if (args[0] === manifestPath && manifestReplaced) throw new Error("清单恢复失败");
      return originalWrite(...args);
    });
    const result = await runAbilityCommand(["add", "workbuddy", "agent/example/read", "--name", "示例读取"], root);
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /注册表替换失败[\s\S]*清单恢复失败[\s\S]*已保留草稿/);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(manifest.entries.length, 1);
    assert.match(await readFile(join(generatedDir, manifest.entries[0].slug, "index.ts"), "utf8"), /尚未实现/);
  } finally { t.mock.restoreAll(); await rm(root, { recursive: true, force: true }); }
});
