import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import ts from "typescript";

const source = "src-ts/plugins/abweb/public/app.ts";
const target = "src-ts/plugins/abweb/public/app.js";
const result = ts.transpileModule(await readFile(source, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
await writeFile(target, result.outputText);
const published = "dist/src-ts/plugins/abweb/public";
await mkdir(published, { recursive: true });
for (const file of ["app.js", "index.html", "style.css"]) await cp(`src-ts/plugins/abweb/public/${file}`, `${published}/${file}`);
await cp("src-ts/headless-account.patch.yml", "dist/src-ts/headless-account.patch.yml");
await chmod("dist/src-ts/cli.js", 0o755);
