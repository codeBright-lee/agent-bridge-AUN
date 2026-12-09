import { appendFileSync, renameSync, statSync, unlinkSync } from "node:fs";

/** 后台输出仅保留当前文件和一份轮转，不复制旧日志。 */
export function appendBoundedOutput(file: string, data: Buffer, maxBytes = 4 * 1024 * 1024): void {
  const limit = Math.max(1, Math.floor(maxBytes / 2));
  const chunk = data.subarray(Math.max(0, data.length - limit));
  const size = (path: string) => { try { return statSync(path).size; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; } };
  const remove = (path: string) => { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } };
  if (size(`${file}.1`) > limit) remove(`${file}.1`);
  const active = size(file);
  if (active + chunk.length > limit) {
    remove(`${file}.1`);
    if (active > limit) remove(file);
    else if (active) renameSync(file, `${file}.1`);
  }
  appendFileSync(file, chunk);
}
