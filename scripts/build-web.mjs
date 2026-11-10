import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import ts from "typescript";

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
