/**
 * AID 形态校验的唯一口径。
 *
 * 与 EvolCore `src/event-center/validation.ts` 的 `AID_PATTERN` 完全一致：
 * `<label>(.<label>)*.<tld>`，label 只允许小写字母、数字和连字符，且首尾必须是
 * 字母或数字；TLD 至少两个字母。因此 `a..b.cn`（空 label）、`a-.b.cn`（连字符
 * 结尾）、`A1.agentid.cn`（大写）和含下划线的 AID 都不合法。
 *
 * 早期本工程在 `control-server.ts` 里另立了一套更宽松的规则（允许大写，甚至一度
 * 允许下划线），导致同一个 AID 在 bridge 可创建、在 EvolCore 各层却被判非法。
 * 这里统一为 EvolCore 口径，其它模块一律引用本模块，不再自行声明。
 */
export const AID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;

/** 判断字符串是否为合法 AID。 */
export function isValidAid(value: unknown): value is string {
  return typeof value === "string" && AID_PATTERN.test(value);
}
