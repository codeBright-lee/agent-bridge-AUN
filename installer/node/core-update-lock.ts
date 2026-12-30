import { mkdir, mkdtemp, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export class CoreUpdateBusyError extends Error {
  constructor() { super("已有核心升级检查正在运行，请等待完成后重试"); this.name = "CoreUpdateBusyError"; }
}

export async function acquireCoreUpdateLock(path: string): Promise<() => Promise<void>> {
  const lockPath = resolve(path), parent = dirname(lockPath);
  await mkdir(parent, { recursive: true });
  for (;;) {
    let candidate: string | undefined;
    try {
      candidate = await mkdtemp(join(parent, `${basename(lockPath)}-`));
      await writeFile(join(candidate, String(process.pid)), "");
      await rename(candidate, lockPath);
      candidate = undefined;
      return async () => { await rm(lockPath, { recursive: true, force: true }); };
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const owners = await readdir(lockPath).catch(readError => {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw readError;
      });
      if (!owners) continue;
      for (const owner of owners.filter(value => /^\d+$/.test(value) && Number(value) > 0)) {
        try { process.kill(Number(owner), 0); } catch (ownerError) {
          if ((ownerError as NodeJS.ErrnoException).code === "ESRCH") await rm(join(lockPath, owner), { force: true });
        }
      }
      const remaining = await readdir(lockPath).catch(readError => {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw readError;
      });
      if (remaining && !remaining.length) {
        await rmdir(lockPath).catch(() => undefined);
        continue;
      }
      throw new CoreUpdateBusyError();
    } finally {
      if (candidate) await rm(candidate, { recursive: true, force: true });
    }
  }
}
