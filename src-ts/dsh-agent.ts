import { spawn as systemSpawn, ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Agent, AgentError, AgentRequest, AgentResponse } from "./agent";
import { attachmentFilename, detectImageContentType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENT_BYTES, validateAttachments } from "./attachments";
import type { AgentAttachment } from "./agent";
import { resolveDshPaths, DshPaths } from "./dsh-paths";

type Spawn = (file: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] }) => ChildProcessWithoutNullStreams;

export interface DshAgentOptions {
  patchPath: string;
  paths?: DshPaths;
  spawn?: Spawn;
  defaultTimeoutMs?: number;
}

const outputMimeTypes: Record<string, string> = {
  ".csv": "text/csv", ".html": "text/html", ".json": "application/json", ".md": "text/markdown",
  ".pdf": "application/pdf", ".txt": "text/plain", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
};

function digest(data: Uint8Array): string { return createHash("sha256").update(data).digest("hex"); }

function outputContentType(filename: string, data: Uint8Array): string {
  return detectImageContentType(data) ?? outputMimeTypes[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

export async function readPresentedFiles(directory: string, paths: readonly string[], cwd: string, inputs: readonly AgentAttachment[] = [], returnPaths: readonly string[] = []): Promise<AgentAttachment[]> {
  if (paths.length > MAX_ATTACHMENTS) throw new Error("单条消息最多包含 8 个附件");
  const result: AgentAttachment[] = [];
  const root = resolve(directory);
  if (await realpath(directory) !== root || !(await lstat(directory)).isDirectory()) throw new Error("DSH 输出目录已被替换");
  let total = 0;
  for (const value of paths) {
    const target = resolve(cwd, value);
    if (dirname(target) !== root || dirname(await realpath(target)) !== root) throw new Error("DSH 回传附件路径超出输出目录");
    if (!(await lstat(target)).isFile()) throw new Error("DSH 回传附件不是普通文件");
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let data: Uint8Array;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size < 1 || info.size > MAX_ATTACHMENT_BYTES) throw new Error("DSH 回传附件大小无效，单个附件不能超过 32 MiB");
      total += info.size;
      if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("单条消息附件总大小不能超过 64 MiB");
      const buffer = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== info.size) throw new Error("DSH 回传附件大小发生变化");
      data = new Uint8Array(buffer.subarray(0, bytesRead));
    } finally { await handle.close(); }
    const source = inputs[returnPaths.indexOf(target)];
    const original = source && digest(source.data) === digest(data) ? source : inputs.find((input) => input.filename === basename(target) && digest(input.data) === digest(data));
    const filename = attachmentFilename(original?.filename ?? basename(target));
    const contentType = original?.contentType ?? outputContentType(filename, data);
    result.push({ kind: contentType.startsWith("image/") ? "image" : "file", data, filename, contentType });
  }
  validateAttachments(result);
  return result;
}

export class DshAgent implements Agent {
  readonly name = "dsh";
  private readonly paths?: DshPaths;
  private readonly spawnProcess: Spawn;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly options: DshAgentOptions) {
    this.paths = options.paths;
    this.spawnProcess = options.spawn ?? (systemSpawn as unknown as Spawn);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 300_000;
  }

  async send(request: AgentRequest, modelRequest = false): Promise<AgentResponse> {
    if (!request.task.trim()) throw new AgentError("DSH task must not be empty");
    request.signal?.throwIfAborted();
    validateAttachments(request.attachments);
    const paths = this.paths ?? await resolveDshPaths(this.options.patchPath);
    const workDirectory = await mkdtemp(join(tmpdir(), "agent-bridge-dsh-"));
    let failed = false;
    try {
      const outputDirectory = join(workDirectory, "output");
      await mkdir(outputDirectory, { recursive: true });
      for (const [index, item] of (request.attachments ?? []).entries()) await writeFile(join(workDirectory, `${index}-${attachmentFilename(item.filename)}`), item.data, { mode: 0o600 });
      const inputPaths = (request.attachments ?? []).map((item, index) => ({ path: join(workDirectory, `${index}-${attachmentFilename(item.filename)}`), returnPath: join(outputDirectory, `${index}-${attachmentFilename(item.filename)}`), filename: item.filename, contentType: item.contentType }));
      for (const [index, item] of (request.attachments ?? []).entries()) await writeFile(inputPaths[index].returnPath, item.data, { mode: 0o600 });
      const task = modelRequest ? request.task : inputPaths.length
        ? `${request.task}\n\n请读取输入附件；如需回传文件，将文件写入 outputDirectory 的直接子文件并调用 present。原附件可直接使用 returnPath。\n附件传输：\n${JSON.stringify({ inputs: inputPaths, outputDirectory })}`
        : request.attachmentOutput
          ? `${request.task}\n\n如需回传文件，将文件写入 outputDirectory 的直接子文件并调用 present。\n附件传输：\n${JSON.stringify({ outputDirectory })}`
          : request.task;
      const args = ["--expose-internals", paths.cli, "--profile", "headless", "--patch", paths.patch, "--json"];
      if (request.sessionId && !request.newSession) args.push("--session-id", request.sessionId);
      args.push("-");
      const child = this.spawnProcess(paths.executable, args, {
        cwd: request.cwd,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let output = "";
      let errors = "";
      let sessionId = request.newSession ? undefined : request.sessionId;
      let sessionCwd = request.cwd ?? process.cwd();
      let finalText = "";
      const presented = new Set<string>();
      const presentCalls = new Map<string, string[]>();
      child.stdout.setEncoding?.("utf8");
      child.stderr.setEncoding?.("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        for (const line of output.split(/\r?\n/).slice(0, -1)) {
          try {
            const event = JSON.parse(line) as { type?: string; sessionId?: string; cwd?: string; text?: string; callId?: string; tool?: string; input?: { files?: Array<{ path?: string }> }; status?: string };
            if (event.type === "session" && event.sessionId) sessionId = event.sessionId;
            if (event.type === "session" && event.cwd) sessionCwd = event.cwd;
            if (event.type === "final" && event.text) finalText = event.text.trim();
            if (event.type === "tool_call" && event.tool === "present" && event.callId) presentCalls.set(event.callId, (event.input?.files ?? []).map((file) => file.path).filter((path): path is string => typeof path === "string"));
            if (event.type === "tool_result" && event.status === "completed" && event.callId) for (const path of presentCalls.get(event.callId) ?? []) presented.add(path);
          } catch { /* 忽略诊断输出和未完成的 JSON 行。 */ }
        }
        output = output.split(/\r?\n/).at(-1) ?? "";
      });
      child.stderr.on("data", (chunk: string) => { errors += chunk; });

      await new Promise<void>((resolve, reject) => {
        let timedOut = false;
        const finish = (action: () => void) => {
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", abort);
          action();
        };
        const abort = () => { child.kill(); };
        const timer = setTimeout(() => { timedOut = true; child.kill(); }, request.timeoutMs ?? this.defaultTimeoutMs);
        child.once("error", (error) => finish(() => reject(new AgentError("failed to start DSH", { cause: error }))));
        child.once("close", (code) => {
          finish(() => {
            if (request.signal?.aborted) reject(request.signal.reason instanceof Error ? request.signal.reason : new AgentError("DSH task canceled"));
            else if (timedOut) reject(new AgentError(`DSH task timed out after ${request.timeoutMs ?? this.defaultTimeoutMs}ms`));
            else if (code !== 0 && !finalText) reject(new AgentError(errors.trim() || `DSH exited with code ${code}`));
            else resolve();
          });
        });
        request.signal?.addEventListener("abort", abort, { once: true });
        if (request.signal?.aborted) abort();
        child.stdin.end(task, "utf8");
      });
      if (request.newSession && !sessionId) throw new AgentError("DSH 未返回真实新会话标识，无法确认后续续聊目标");
      const attachments = await readPresentedFiles(outputDirectory, [...presented], sessionCwd, request.attachments ?? [], inputPaths.map((item) => item.returnPath));
      if (!finalText && !attachments.length) throw new AgentError("DSH 未返回正文或附件");
      return { text: finalText, sessionId, ...(attachments?.length ? { attachments } : {}) };
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try { await rm(workDirectory, { recursive: true, force: true }); } catch (error) { if (!failed) throw error; }
    }
  }
}

