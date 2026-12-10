import { aidPattern, Journal } from "./common";
import type { DesktopInput, DesktopSelection, IdentityInput, IdentitySelection, SetupStep, Wizard } from "./automatic";
import { existsSync } from "node:fs";

// 控制台供任意桌面 Agent 或 SSH 执行，默认允许安装所需的客户端重启。
export class ConsoleWizard implements Wizard {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  constructor(readonly log: Journal, readonly ownerAid?: string, readonly allowDesktopRestart = true, readonly output: (value: string) => void = value => console.log(value)) {
    if (ownerAid !== undefined && !aidPattern.test(ownerAid)) throw new Error("Owner AID 格式无效，尚未安装或创建身份。");
    const cancellation = process.env.MAB_INSTALLER_CANCEL_FILE;
    if (cancellation) {
      const timer = setInterval(() => { if (existsSync(cancellation)) { clearInterval(timer); this.controller.abort(new Error("安装已取消，原身份和进度保留。")); } }, 250);
      timer.unref();
    }
  }
  status(message: string): void { this.log.write(message); this.output(message); }
  progress(step: SetupStep): void { this.output(JSON.stringify({ type: "progress", ...step })); }
  async identity(initial: IdentityInput): Promise<IdentitySelection> {
    return { bridgeAid: initial.bridgeAid, ownerAid: this.ownerAid ?? initial.bridgeAid };
  }
  async desktop(input: DesktopInput): Promise<DesktopSelection> { return { mode: "create", aid: input.aid }; }
  async ask(message: string, initial = "", confirm = false): Promise<string> {
    if (confirm) {
      this.status(this.allowDesktopRestart ? "安装默认允许重启对应办公客户端。" : "本次禁止办公客户端重启，保留当前工作；其它办公 AI 继续安装。");
      return this.allowDesktopRestart ? "yes" : "";
    }
    if (!this.ownerAid) throw new Error(`${message} 请通过 -OwnerAid 指定；已有进度可直接续装。`);
    return this.ownerAid;
  }
}
