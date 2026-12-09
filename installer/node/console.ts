import { aidPattern, Journal } from "./common";
import type { DesktopInput, DesktopSelection, IdentityInput, IdentitySelection, SetupStep, Wizard } from "./automatic";

// 控制台模式供 WorkBuddy 等调用方执行；需要重启桌面时必须显式传入确认参数。
export class ConsoleWizard implements Wizard {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  constructor(readonly log: Journal, readonly ownerAid?: string, readonly allowWorkbuddyRestart = false, readonly output: (value: string) => void = value => console.log(value)) {
    if (ownerAid !== undefined && !aidPattern.test(ownerAid)) throw new Error("Owner AID 格式无效，尚未安装或创建身份。");
  }
  status(message: string): void { this.log.write(message); this.output(message); }
  progress(step: SetupStep): void { this.output(JSON.stringify({ type: "progress", ...step })); }
  async identity(initial: IdentityInput): Promise<IdentitySelection> {
    return { bridgeAid: initial.bridgeAid, ownerAid: this.ownerAid ?? initial.bridgeAid };
  }
  async desktop(input: DesktopInput): Promise<DesktopSelection> { return { mode: "create", aid: input.aid }; }
  async ask(message: string, initial = "", confirm = false): Promise<string> {
    if (confirm) {
      this.status(this.allowWorkbuddyRestart ? "已显式允许 WorkBuddy 重启。" : "本次未允许 WorkBuddy 重启，保留当前工作；其它办公 AI 继续安装。");
      return this.allowWorkbuddyRestart ? "yes" : "";
    }
    if (!this.ownerAid) throw new Error(`${message} 请通过 -OwnerAid 指定；已有进度可直接续装。`);
    return this.ownerAid;
  }
}
