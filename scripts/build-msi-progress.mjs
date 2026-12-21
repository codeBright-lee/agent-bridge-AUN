// MSI 下载进度只使用 Windows Installer 系统 API，静态链接所需运行库。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(process.argv[2] ?? join(root, "installer/native/msi-progress.dll"));
const toolchain = process.env.MINGW_TOOLCHAIN_ROOT;
const compiler = process.env.MINGW_CXX ?? (toolchain ? join(toolchain, "bin", "x86_64-w64-mingw32-g++-posix") : "x86_64-w64-mingw32-g++");
const source = join(root, "installer/MsiProgress.cpp");
await mkdir(dirname(output), { recursive: true });
const { stderr } = await promisify(execFile)(compiler, [...(toolchain ? ["-B", join(toolchain, "bin") + "/"] : []), "-std=c++17", "-Os", "-s", "-shared", "-static", "-static-libgcc", "-static-libstdc++", "-finput-charset=UTF-8", "-fexec-charset=UTF-8", source, "-o", output, "-lmsi"], { timeout: 120_000 });
if (stderr) process.stderr.write(stderr);
const digest = data => createHash("sha256").update(data).digest("hex");
await writeFile(output + ".json", JSON.stringify({ sourceSha256: digest(await readFile(source)), binarySha256: digest(await readFile(output)), compiler }, null, 2));
console.log(`MSI 实时下载进度宿主已生成：${output}`);
