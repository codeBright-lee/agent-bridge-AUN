// 交叉编译只调用 Windows 系统 API 的辅助程序，静态链接避免客户机缺少运行库。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (!process.env.TMPDIR) throw new Error("请设置本次构建 TMPDIR。");
const output = resolve(process.argv[2] ?? join(process.env.TMPDIR, "windows-host.exe"));
const toolchain = process.env.MINGW_TOOLCHAIN_ROOT;
const compiler = process.env.MINGW_CXX ?? (toolchain ? join(toolchain, "bin", "x86_64-w64-mingw32-g++-posix") : "x86_64-w64-mingw32-g++");
const source = join(root, "installer", "WindowsHost.cpp");
await mkdir(dirname(output), { recursive: true });
const args = [...(toolchain ? ["-B", join(toolchain, "bin") + "/"] : []), "-std=c++17", "-Os", "-s", "-ffunction-sections", "-fdata-sections", "-Wl,--gc-sections", "-static", "-static-libgcc", "-static-libstdc++", "-municode", "-mwindows", "-finput-charset=UTF-8", "-fexec-charset=UTF-8", source, "-o", output, "-lshell32", "-ladvapi32"];
const result = await promisify(execFile)(compiler, args, { timeout: 120_000 });
if (result.stderr) process.stderr.write(result.stderr);
await writeFile(output + ".json", JSON.stringify({ sourceSha256: createHash("sha256").update(await readFile(source)).digest("hex"), binarySha256: createHash("sha256").update(await readFile(output)).digest("hex"), compiler }, null, 2));
console.log(`Windows 系统辅助程序已生成：${output}`);
