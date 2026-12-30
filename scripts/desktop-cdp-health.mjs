import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const logs = process.argv.slice(2);
if (!logs.length) throw new Error("请传入后台的 mab.log 和仍保留的 mab.log.1 文件");
const dayFormat = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
const groups = new Map();

for (const file of new Set(logs)) {
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.message !== "桌面 CDP 探活" || typeof entry.source !== "string" || entry.source === "aba") continue;
    const { lastCheckedAt, status, consecutiveFailures } = entry.fields ?? {};
    if (!Number.isSafeInteger(lastCheckedAt) || !Number.isFinite(new Date(lastCheckedAt).getTime())
      || !Number.isSafeInteger(consecutiveFailures) || consecutiveFailures < 0 || !["ready", "degraded"].includes(status)) continue;
    const date = dayFormat.format(lastCheckedAt);
    const key = JSON.stringify([date, entry.source]);
    const row = groups.get(key) ?? { date, pluginId: entry.source, checks: 0, failures: 0, maxConsecutiveFailures: 0, lastCheckedAt: 0 };
    row.checks++;
    if (status === "degraded") row.failures++;
    row.maxConsecutiveFailures = Math.max(row.maxConsecutiveFailures, consecutiveFailures);
    if (lastCheckedAt >= row.lastCheckedAt) {
      row.lastCheckedAt = lastCheckedAt;
      row.lastStatus = status;
    }
    groups.set(key, row);
  }
}

const rows = [...groups.values()].sort((a, b) => a.date.localeCompare(b.date) || a.pluginId.localeCompare(b.pluginId));
process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
