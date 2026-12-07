import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export class DaemonAlreadyRunningError extends Error {
  constructor(readonly pid?: number) {
    super(pid ? `agent-bridge-aun 已有 daemon 运行（PID ${pid}）` : "agent-bridge-aun 已有 daemon 运行");
    this.name = "DaemonAlreadyRunningError";
  }
}

async function liveOwners(lockPath: string): Promise<number[]> {
  const owners: number[] = [];
  for (const entry of await readdir(lockPath).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  })) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try { process.kill(pid, 0); owners.push(pid); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") owners.push(pid);
      else await rm(join(lockPath, entry), { force: true });
    }
  }
  return owners;
}

export async function acquireDaemonLock(stateDir: string, pid = process.pid): Promise<() => Promise<void>> {
  const lockPath = join(resolve(stateDir), "daemon.lock");
  await mkdir(resolve(stateDir), { recursive: true });
  try {
    await mkdir(lockPath);
    try { await writeFile(join(lockPath, String(pid)), "", { flag: "wx" }); }
    catch (error) { await rm(lockPath, { recursive: true, force: true }); throw error; }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const owners = await liveOwners(lockPath);
    if (owners.length) throw new DaemonAlreadyRunningError(owners[0]);
    const stalePath = `${lockPath}.stale-${randomUUID()}`;
    try { await rename(lockPath, stalePath); }
    catch (renameError) {
      if (["ENOENT", "EEXIST"].includes((renameError as NodeJS.ErrnoException).code ?? "")) return acquireDaemonLock(stateDir, pid);
      throw renameError;
    }
    await rm(stalePath, { recursive: true, force: true });
    return acquireDaemonLock(stateDir, pid);
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await rm(lockPath, { recursive: true, force: true });
  };
}
