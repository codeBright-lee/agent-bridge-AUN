/** 当前已有桌面适配器；新增桌面插件时同步本清单与管理回归。 */
export const DESKTOP_AGENT_IDS = ["workbuddy", "qwenwork", "doubao", "chatgpt", "dsh", "dsh-chrome", "zcode", "hermes", "feishu-desktop"] as const;
export function isDesktopAgent(id: string): boolean { return (DESKTOP_AGENT_IDS as readonly string[]).includes(id); }

/** 只接受无模型的桌面历史查询，不开放总结或任意命令。 */
export function isDesktopSessionCommand(command: string): boolean {
  const id = "(?:" + DESKTOP_AGENT_IDS.join("|") + ")";
  return [
    `^/sessions list(?: ${id})?(?: --page [1-9]\\d* --snapshot [a-f0-9]{12})?$`,
    "^/sessions (?:show|native-show) [a-f0-9]{12}\\.[1-9]\\d*$",
    `^/sessions native-list ${id}(?: --page [1-9]\\d*)?$`,
    `^/sessions today(?: ${id})?$`,
    `^/sessions last (?:[1-9]|1[0-9]|2[0-4])h(?: ${id})?$`,
  ].some(pattern => new RegExp(pattern).test(command));
}
