import { existsSync } from "node:fs";
import { join } from "node:path";

export interface DshPaths {
  executable: string;
  cli: string;
  patch: string;
}

export function resolveDshPaths(patch: string): DshPaths {
  const override = process.env.DSH_INSTALL_DIR;
  const candidates = [override, "D:\\Programs\\DeepSeek Harness", "D:\\DSH"].filter(
    (value): value is string => Boolean(value),
  );
  const root = candidates.find((candidate) => existsSync(join(candidate, "DeepSeek Harness.exe"))) ?? candidates[0];
  return {
    executable: join(root, "DeepSeek Harness.exe"),
    cli: join(root, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"),
    patch,
  };
}
