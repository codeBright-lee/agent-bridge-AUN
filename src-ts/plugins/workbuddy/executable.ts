import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function findExecutable(configured?: string): string | undefined {
  if (configured) return existsSync(resolve(configured)) ? resolve(configured) : undefined;
  const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  return [
    join(local, "Programs", "WorkBuddy", "WorkBuddy.exe"),
    join(local, "Programs", "WorkBuddyAI", "WorkBuddyAI.exe"),
    "D:\\Programs\\WorkBuddy\\WorkBuddy.exe",
    "D:\\Programs\\WorkBuddyAI\\WorkBuddyAI.exe",
  ].find(existsSync);
}
