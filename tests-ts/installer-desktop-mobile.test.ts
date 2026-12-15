import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { execFileSync } from "node:child_process";

const load = () => (new Function("url", "return import(url)") as (url: string) => Promise<any>)(pathToFileURL(resolve("scripts/build-desktop-mobile.mjs")).href);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const fingerprint = (files: Record<string, string>) => hash(JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))));

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "desktop-mobile-test-"));
  const t3 = join(directory, "t3"), runtime = join(directory, "runtime"), native = join(directory, "native"), output = join(directory, "payload");
  const files: Record<string, string> = { "apps/server/package.json": '{"version":"0.1.13"}', "pnpm-lock.yaml": "固定锁", "LICENSE": "T3 许可", "apps/server/dist/bin.mjs": "export {};", "apps/server/dist/claude-history-worker.mjs": "export {};", "apps/server/dist/client/third-party-licenses.json": '{"entries":[]}', "node_modules/demo/package.json": '{"name":"demo","version":"1.0.0"}', "node_modules/demo/index.js": "module.exports={};" };
  for (const [name, value] of Object.entries(files)) { await mkdir(join(t3, name, ".."), { recursive: true }); await writeFile(join(t3, name), value); }
  execFileSync("git", ["init", "-q"], { cwd: t3 });
  execFileSync("git", ["add", "."], { cwd: t3 });
  execFileSync("git", ["-c", "user.name=测试", "-c", "user.email=test@example.invalid", "commit", "-qm", "测试来源"], { cwd: t3 });
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: t3, encoding: "utf8" }).trim();
  await mkdir(runtime); await mkdir(native);
  await writeFile(join(runtime, "node.exe"), "固定 Node"); await writeFile(join(runtime, "LICENSE"), "Node 许可");
  const manifest = { protocolVersion: 1, rid: "win-x64", sourceCommit, serverVersion: "0.1.13", lockSha256: hash("固定锁"), runtime: { version: "24.24.0", files: { "node.exe": hash("固定 Node"), LICENSE: hash("Node 许可") } }, serverFiles: { "bin.mjs": hash("export {};"), "claude-history-worker.mjs": hash("export {};") }, sourceFiles: { LICENSE: hash("T3 许可"), "apps/server/dist/client/third-party-licenses.json": hash('{"entries":[]}') }, roots: { demo: "demo@1.0.0" }, packages: { "demo@1.0.0": { name: "demo", version: "1.0.0", source: "t3", path: "node_modules/demo", sourceSha256: fingerprint({ "package.json": hash(files["node_modules/demo/package.json"]), "index.js": hash(files["node_modules/demo/index.js"]) }), license: "MIT", dependencies: {} } } };
  return { directory, t3, source: t3, runtime, native, dependencies: native, output, manifest, close: () => rm(directory, { recursive: true, force: true }) };
}

test("手机组件保留固定入口、许可和逐文件摘要，来源可重验", async () => {
  const { prepareDesktopMobile, verifyDesktopMobile } = await load(), f = await fixture();
  try {
    const result = await prepareDesktopMobile(f, f.manifest);
    assert.equal(result.sourceCommit, f.manifest.sourceCommit);
    assert.ok(result.files["server/bin.mjs"]); assert.ok(result.files["runtime/LICENSE"]);
    assert.equal(result.files["server/client/third-party-licenses.json"], undefined);
    assert.equal((await verifyDesktopMobile(join(f.output, "mobile"), f.manifest)).sourceCommit, f.manifest.sourceCommit);
    assert.equal(await readFile(join(f.output, "mobile/server/node_modules/demo/index.js"), "utf8"), "module.exports={};");
  } finally { await f.close(); }
});

test("手机组件含中文路径时，英文构建的来源摘要在中文系统仍能重验", async () => {
  const { prepareDesktopMobile } = await load(), f = await fixture();
  try {
    const files = { "package.json": '{"name":"demo","version":"1.0.0"}', "index.js": "module.exports={};", "中文.txt": "中文说明", "阿文.txt": "另一份说明" };
    for (const [name, value] of Object.entries(files)) await writeFile(join(f.t3, "node_modules/demo", name), value);
    f.manifest.packages["demo@1.0.0"].sourceSha256 = hash(JSON.stringify(Object.fromEntries(Object.entries(files)
      .map(([name, value]) => [name, hash(value)]).sort(([a], [b]) => a.localeCompare(b, "en-US")))));
    await prepareDesktopMobile(f, f.manifest);
    const manifestPath = join(f.directory, "lock.json"); await writeFile(manifestPath, JSON.stringify(f.manifest));
    const script = "import {readFile} from 'node:fs/promises';const {verifyDesktopMobile}=await import(process.argv[1]);await verifyDesktopMobile(process.argv[2],JSON.parse(await readFile(process.argv[3],'utf8')));";
    for (const locale of ["en_US.UTF-8", "zh_CN.UTF-8"]) execFileSync(process.execPath,
      ["--input-type=module", "-e", script, pathToFileURL(resolve("scripts/build-desktop-mobile.mjs")).href, join(f.output, "mobile"), manifestPath],
      { env: { ...process.env, LANG: locale, LC_ALL: locale }, stdio: "pipe" });
  } finally { await f.close(); }
});

test("手机组件拒绝缺入口、错误 Node 和错误源码来源", async () => {
  const { prepareDesktopMobile } = await load();
  for (const mutation of ["entry", "node", "source", "dependency"]) {
    const f = await fixture();
    try {
      if (mutation === "entry") await rm(join(f.t3, "apps/server/dist/bin.mjs"));
      if (mutation === "node") await writeFile(join(f.runtime, "node.exe"), "其它 Node");
      if (mutation === "source") f.manifest.sourceCommit = "f".repeat(40);
      if (mutation === "dependency") await writeFile(join(f.t3, "node_modules/demo/index.js"), "旧依赖");
      await assert.rejects(prepareDesktopMobile(f, f.manifest), /入口|来源|校验|缺少/);
    } finally { await f.close(); }
  }
});

test("手机组件核验拒绝篡改、清单外文件与外部符号链接", async () => {
  const { prepareDesktopMobile, verifyDesktopMobile } = await load(), f = await fixture();
  try {
    await prepareDesktopMobile(f, f.manifest);
    await writeFile(join(f.output, "mobile/server/bin.mjs"), "被替换");
    await assert.rejects(verifyDesktopMobile(join(f.output, "mobile"), f.manifest), /校验/);
    await writeFile(join(f.output, "mobile/server/bin.mjs"), "export {};");
    await symlink(f.t3, join(f.output, "mobile/开发依赖"));
    await assert.rejects(verifyDesktopMobile(join(f.output, "mobile"), f.manifest), /链接/);
    await rm(join(f.output, "mobile/开发依赖"));
    await writeFile(join(f.output, "mobile/old.exe"), "旧文件");
    await assert.rejects(verifyDesktopMobile(join(f.output, "mobile"), f.manifest), /清单/);
  } finally { await f.close(); }
});

test("手机组件只带固定的原生运行文件，两个依赖主版本不会互相覆盖", async () => {
  const { prepareDesktopMobile } = await load(), f = await fixture();
  try {
    const demo: any = f.manifest.packages["demo@1.0.0"];
    demo.includedFiles = ["package.json", "index.js"];
    await writeFile(join(f.t3, "node_modules/demo/debug.pdb"), "不交付调试文件");
    for (const version of ["1.0.0", "2.0.0"]) {
      const path = "node_modules/compat-" + version, files = { "package.json": JSON.stringify({ name: "compat", version }), "index.js": "module.exports='" + version + "';" };
      await mkdir(join(f.t3, path), { recursive: true });
      for (const [name, value] of Object.entries(files)) await writeFile(join(f.t3, path, name), value);
      (f.manifest.packages as any)["compat@" + version] = { name: "compat", version, source: "t3", path, sourceSha256: fingerprint(Object.fromEntries(Object.entries(files).map(([name, value]) => [name, hash(value)]))), license: "MIT", dependencies: {} };
    }
    (f.manifest.roots as any).compat = "compat@1.0.0";
    demo.dependencies.compat = "compat@2.0.0";
    const result = await prepareDesktopMobile(f, f.manifest);
    assert.equal(result.files["server/node_modules/demo/debug.pdb"], undefined);
    const root = join(f.output, "mobile/server/node_modules");
    assert.equal(JSON.parse(await readFile(join(root, "compat/package.json"), "utf8")).version, "1.0.0");
    assert.equal(JSON.parse(await readFile(join(root, "demo/node_modules/compat/package.json"), "utf8")).version, "2.0.0");
  } finally { await f.close(); }
});

test("手机组件依赖内容必须匹配固定来源，不能只依赖随包摘要", async () => {
  const { prepareDesktopMobile, verifyDesktopMobile } = await load(), f = await fixture();
  try {
    await prepareDesktopMobile(f, f.manifest);
    const mobile = join(f.output, "mobile"), markerPath = join(mobile, "provenance.json");
    const marker = JSON.parse(await readFile(markerPath, "utf8"));
    await writeFile(join(mobile, "server/node_modules/demo/index.js"), "其它构建");
    marker.files["server/node_modules/demo/index.js"] = hash("其它构建");
    await writeFile(markerPath, JSON.stringify(marker));
    await assert.rejects(verifyDesktopMobile(mobile, f.manifest), /来源|校验/);
  } finally { await f.close(); }
});
