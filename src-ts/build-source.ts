import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 构建时记录实际工作树，带未提交改动的产物不能用作正式布局发布凭据。 */
export function buildSourceCommit(): string {
  try {
    const value = JSON.parse(readFileSync(join(__dirname, "build-source.json"), "utf8"));
    return /^[a-f0-9]{40}$/.test(value.commit) && value.dirty === false ? value.commit : "unknown";
  } catch { return "unknown"; }
}
