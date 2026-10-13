import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function findCli(configured?: string): string | undefined {
  if (configured) return existsSync(resolve(configured)) ? resolve(configured) : undefined;
  const roots = [process.env.CODEBUDDY_NPM_DIR, join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "npm", "node_modules", "@tencent-ai", "codebuddy-code"), join(homedir(), ".npm", "node_modules", "@tencent-ai", "codebuddy-code")];
  return roots.filter((root): root is string => Boolean(root)).map((root) => join(root, "bin", "codebuddy")).find(existsSync);
}

export async function callCli(cliPath: string, text: string, sessionId: string, timeoutMs: number, model?: string): Promise<string> {
  const id = (sessionId.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "wb").slice(0, 80);
  const args = [cliPath, "-p", text, "--session-id", id, "--output-format", "text"];
  if (model) args.push("--model", model);
  let stdout: string; let stderr: string;
  try { ({ stdout, stderr } = await execFileAsync(process.execPath, args, { cwd: dirname(dirname(cliPath)), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true })); }
  catch (error) { const failure = error as Error & { killed?: boolean; stderr?: string }; if (failure.killed) throw new Error("CodeBuddy 回复超时"); throw new Error(`CodeBuddy 调用失败：${failure.stderr?.trim().slice(-300) || failure.message}`); }
  if (/Authentication required\. Please use \/login command to sign in to your account/.test(`${stdout}\n${stderr}`)) throw new Error("CodeBuddy CLI 尚未登录，请先执行 /login");
  const reply = stdout.split(/\r?\n/).filter((line) => !(line.startsWith("[") && line.slice(0, 40).includes("]["))).join("\n").trim();
  if (!reply) throw new Error("CodeBuddy 无输出");
  return reply;
}
