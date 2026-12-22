import { chmod, cp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import ts from "typescript";
import { execFileSync } from "node:child_process";

let buildSource = { commit: "unknown", dirty: true };
try {
  buildSource = { commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), dirty: Boolean(execFileSync("git", ["status", "--porcelain", "--untracked-files=normal"], { encoding: "utf8" }).trim()) };
} catch { /* 源码快照缺少 Git 元数据时保留未验证状态。 */ }
await writeFile("dist/src-ts/build-source.json", JSON.stringify(buildSource));

// TypeScript 增量编译不会删除已退役模块，避免把旧身份扫描与接管入口带入发布包。
await rm("dist/src-ts/plugins/aun/evolcore.js", { force: true });
await rm("dist/src-ts/local-aids.js", { force: true });

const source = "src-ts/plugins/abweb/public/app.ts";
const target = "src-ts/plugins/abweb/public/app.js";
const result = ts.transpileModule(await readFile(source, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
await writeFile(target, result.outputText);
const published = "dist/src-ts/plugins/abweb/public";
await mkdir(published, { recursive: true });
for (const file of ["app.js", "index.html", "style.css"]) await cp(`src-ts/plugins/abweb/public/${file}`, `${published}/${file}`);
for (const id of ["aun", "feishu"]) {
  const source = `src-ts/plugins/${id}/public`;
  if (existsSync(source)) await cp(source, `dist/src-ts/plugins/${id}/public`, { recursive: true });
  if (id === "aun") await cp("src-ts/plugins/aun/certs", "dist/src-ts/plugins/aun/certs", { recursive: true });
}
await cp("src-ts/headless-account.patch.yml", "dist/src-ts/headless-account.patch.yml");
await chmod("dist/src-ts/cli.js", 0o755);

await cp("src-ts/plugins/hermes/gateway-client.py", "dist/src-ts/plugins/hermes/gateway-client.py");
await cp("src-ts/plugins/doubao/skills", "dist/src-ts/plugins/doubao/skills", { recursive: true });
