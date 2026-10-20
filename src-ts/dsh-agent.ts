import { spawn as systemSpawn, ChildProcessWithoutNullStreams } from "node:child_process";
import { Agent, AgentError, AgentRequest, AgentResponse } from "./agent";
import { resolveDshPaths, DshPaths } from "./dsh-paths";

type Spawn = (file: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] }) => ChildProcessWithoutNullStreams;

export interface DshAgentOptions {
  patchPath: string;
  paths?: DshPaths;
  spawn?: Spawn;
  defaultTimeoutMs?: number;
}

export class DshAgent implements Agent {
  readonly name = "dsh";
  private readonly paths: DshPaths;
  private readonly spawnProcess: Spawn;
  private readonly defaultTimeoutMs: number;

  constructor(options: DshAgentOptions) {
    this.paths = options.paths ?? resolveDshPaths(options.patchPath);
    this.spawnProcess = options.spawn ?? (systemSpawn as unknown as Spawn);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 300_000;
  }

  async send(request: AgentRequest): Promise<AgentResponse> {
    if (!request.task.trim()) throw new AgentError("DSH task must not be empty");
    const args = ["--expose-internals", this.paths.cli, "--profile", "headless", "--patch", this.paths.patch, "--json"];
    if (request.sessionId && !request.newSession) args.push("--session-id", request.sessionId);
    args.push("-");
    const child = this.spawnProcess(this.paths.executable, args, {
      cwd: request.cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(request.task, "utf8");

    let output = "";
    let errors = "";
    let sessionId = request.newSession ? undefined : request.sessionId;
    let finalText = "";
    child.stdout.setEncoding?.("utf8");
    child.stderr.setEncoding?.("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      for (const line of output.split(/\r?\n/).slice(0, -1)) {
        try {
          const event = JSON.parse(line) as { type?: string; sessionId?: string; text?: string };
          if (event.type === "session" && event.sessionId) sessionId = event.sessionId;
          if (event.type === "final" && event.text) finalText = event.text.trim();
        } catch { /* diagnostics and partial lines are ignored */ }
      }
      output = output.split(/\r?\n/).at(-1) ?? "";
    });
    child.stderr.on("data", (chunk: string) => { errors += chunk; });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new AgentError(`DSH task timed out after ${request.timeoutMs ?? this.defaultTimeoutMs}ms`));
      }, request.timeoutMs ?? this.defaultTimeoutMs);
      child.once("error", (error) => { clearTimeout(timer); reject(new AgentError("failed to start DSH", { cause: error })); });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 && !finalText) reject(new AgentError(errors.trim() || `DSH exited with code ${code}`));
        else resolve();
      });
    });
    if (!finalText) throw new AgentError("DSH returned no final text");
    if (request.newSession && !sessionId) throw new AgentError("DSH 未返回真实新会话标识，无法确认后续续聊目标");
    return { text: finalText, sessionId };
  }
}

