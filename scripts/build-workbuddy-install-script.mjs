import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const options = Object.fromEntries(process.argv.slice(2).map((arg, index, args) => arg.startsWith("--") ? [arg.slice(2), args[index + 1]] : []).filter(pair => pair.length));
if (!options.msi) throw new Error("请提供 --msi <现有 MSI 文件>。");

const msi = resolve(options.msi);
const match = basename(msi).match(/^(\d+\.\d+\.\d+)-Bridge安装维护\.msi$/u);
if (!match || !existsSync(msi)) throw new Error("MSI 文件名须为 <版本>-Bridge安装维护.msi，且文件必须存在。");
const version = match[1];
const sha256 = createHash("sha256").update(await readFile(msi)).digest("hex");
const template = await readFile(join(root, "installer", "workbuddy-install.template.ps1"), "utf8");
const output = resolve(options.output ?? join(root, "dist", "installer", `${version}-WorkBuddy安装脚本.ps1`));
if (existsSync(output)) throw new Error(`目标脚本已存在，不覆盖：${output}`);
const script = template.replaceAll("__MSI_VERSION__", version).replaceAll("__MSI_SHA256__", sha256);
if (script.includes("__MSI_")) throw new Error("安装脚本模板仍有未替换字段。");
await mkdir(dirname(output), { recursive: true });
await writeFile(output, script, "utf8");
process.stdout.write(`${JSON.stringify({ file: output, msi: basename(msi), msiSha256: sha256, version }, null, 2)}\n`);
