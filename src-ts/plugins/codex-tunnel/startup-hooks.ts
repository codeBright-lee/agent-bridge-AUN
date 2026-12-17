import { isAbsolute } from "node:path";

type StartupHooksRpc = (method: string, params: Record<string, unknown>) => Promise<any>;
const reviewOptions = "1. 检查 Hooks\n2. 信任全部并继续\n3. 不信任继续（Hooks 不运行）";

function reviewRequired(reason: string): Error {
  return Object.assign(new Error(`CODEX_HOOK_REVIEW_REQUIRED：${reason}\nCodex 终端可选项如下；请在终端选择，完成后在本话题回复“继续”：\n${reviewOptions}`), { code: "CODEX_HOOK_REVIEW_REQUIRED" });
}

function checkedHooks(entry: any, cwd: string): Array<{ key: string; currentHash: string; trustStatus: string }> {
  if (!entry || entry.cwd !== cwd || !Array.isArray(entry.hooks) || !Array.isArray(entry.warnings) || !Array.isArray(entry.errors)) {
    throw reviewRequired("Codex 返回的 Hooks 清单不完整或工作目录不匹配，未修改信任配置");
  }
  if (entry.warnings.length || entry.errors.length) throw reviewRequired("Codex 无法完整解析当前目录的 Hooks，未修改信任配置");
  const keys = new Set<string>();
  return entry.hooks.map((hook: any) => {
    if (typeof hook?.key !== "string" || !hook.key.trim() || /[\u0000-\u001f\u007f]/.test(hook.key)
      || typeof hook.currentHash !== "string" || !hook.currentHash.trim() || /[\u0000-\u001f\u007f]/.test(hook.currentHash)
      || !["managed", "trusted", "untrusted", "modified"].includes(hook.trustStatus) || keys.has(hook.key)) {
      throw reviewRequired("Codex 返回了无效或重复的 Hook 标识、状态或内容校验值，未修改信任配置");
    }
    keys.add(hook.key);
    return { key: hook.key, currentHash: hook.currentHash, trustStatus: hook.trustStatus };
  });
}

async function hooksForDirectory(cwd: string, request: StartupHooksRpc): Promise<any> {
  let response: any;
  try { response = await request("hooks/list", { cwds: [cwd] }); }
  catch (error) {
    // 旧版没有 Hook 审核接口，保留原有启动行为；超时和其它错误仍须明确回传。
    if ((error as { code?: string })?.code === "CODEX_RPC_-32601") return undefined;
    throw reviewRequired(`Codex 无法读取 Hooks 清单（${error instanceof Error ? error.message : String(error)}），未修改信任配置`);
  }
  if (!Array.isArray(response?.data) || response.data.length !== 1) throw reviewRequired("Codex 未返回当前目录唯一的 Hooks 清单，未修改信任配置");
  return response.data[0];
}

/** 仅对 Codex 当前工作目录中可完整读取的待审核 Hook 写入当前内容哈希。 */
export async function prepareStartupHooksReview(cwd: string, request: StartupHooksRpc): Promise<number> {
  if (typeof cwd !== "string" || !isAbsolute(cwd) || /[\u0000-\u001f\u007f]/.test(cwd)) throw reviewRequired("Codex 工作目录无效，未修改信任配置");
  const entry = await hooksForDirectory(cwd, request);
  if (entry === undefined) return 0;
  const pending = checkedHooks(entry, cwd).filter(hook => hook.trustStatus === "untrusted" || hook.trustStatus === "modified");
  if (!pending.length) return 0;
  const value = Object.fromEntries(pending.map(({ key, currentHash }) => [key, { trusted_hash: currentHash }]));
  try {
    await request("config/batchWrite", { edits: [{ keyPath: "hooks.state", value, mergeStrategy: "upsert" }], reloadUserConfig: true });
  } catch (error) {
    throw reviewRequired(`Codex 未能保存当前 Hook 信任状态（${error instanceof Error ? error.message : String(error)}），请在终端核验`);
  }
  const verified = checkedHooks(await hooksForDirectory(cwd, request), cwd);
  if (verified.some(hook => hook.trustStatus === "untrusted" || hook.trustStatus === "modified")
    || pending.some(hook => !verified.some(current => current.key === hook.key && current.currentHash === hook.currentHash && current.trustStatus === "trusted"))) {
    throw reviewRequired("Codex 写入后未能确认全部 Hook 以原内容获信任，请在终端核验");
  }
  return pending.length;
}
