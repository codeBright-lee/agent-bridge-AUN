import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

type Binding = { selected: string; aliases: string[]; conflict?: string };
type Selection = { bindings: Record<string, Binding>; owner?: string; desktop?: string };
const validId = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim()) && value.length <= 2048 && !/[\u0000-\u001f]/.test(value);

/** 记录当前操作通道的桌面选择，避免把插件自身切换误认成用户切换。 */
export class DshDesktopSelection {
  private state: Selection = { bindings: Object.create(null) };
  constructor(private readonly dataDir?: string) {}

  async load(): Promise<void> {
    if (!this.dataDir) return;
    try {
      const saved = JSON.parse(await readFile(join(this.dataDir, "desktop-selection.json"), "utf8"));
      if (saved.version !== 1 || !saved.bindings || typeof saved.bindings !== "object" || Array.isArray(saved.bindings)
        || Object.entries(saved.bindings).some(([id, value]) => { const b = value as Binding; return !validId(id) || !b || !validId(b.selected) || !Array.isArray(b.aliases) || !b.aliases.every(validId) || (b.conflict !== undefined && !validId(b.conflict)); })
        || (saved.owner !== undefined && !Object.hasOwn(saved.bindings, saved.owner)) || (saved.desktop !== undefined && !validId(saved.desktop))) throw new Error("DSH 桌面会话选择记录无效");
      this.state = { bindings: saved.bindings, owner: saved.owner, desktop: saved.desktop };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    // 只读已有通道绑定，升级后首次运行也能识别其他 Peer 的会话归属。
    try {
      const saved = JSON.parse(await readFile(join(dirname(this.dataDir), "channel-sessions.json"), "utf8"));
      const entries = saved.version === 1 ? Object.values(saved.sessions) : Object.values(saved);
      for (const entry of entries as Array<{ agentPlugin: string; sessionId: string; newSession?: boolean }>) {
        if (entry?.agentPlugin === "dsh" && validId(entry.sessionId) && (entry.newSession !== true || entry.sessionId.startsWith("session-")) && !this.owner(entry.sessionId)) this.state.bindings[entry.sessionId] = { selected: entry.sessionId, aliases: [entry.sessionId] };
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  async observe(desktop: string): Promise<void> {
    if (!desktop || !this.state.owner || desktop === this.state.desktop) return;
    const binding = this.state.bindings[this.state.owner];
    const other = this.owner(desktop);
    if (other && other !== this.state.owner) binding.conflict = desktop;
    else {
      binding.selected = desktop;
      if (!binding.aliases.includes(desktop)) binding.aliases.push(desktop);
      delete binding.conflict;
    }
    this.state.desktop = desktop;
    await this.save();
  }

  target(sessionId: string): string {
    const owner = this.owner(sessionId);
    const binding = owner ? this.state.bindings[owner] : undefined;
    if (binding?.conflict && this.state.owner === owner) throw new Error("DSH 当前选择的是其他通道的会话，未发送消息；请切回本通道会话或使用 /new");
    return this.selected(sessionId);
  }

  has(sessionId: string): boolean { return this.owner(sessionId) !== undefined; }
  selected(sessionId: string): string { const owner = this.owner(sessionId); return owner ? this.state.bindings[owner].selected : sessionId; }

  /** 远程能力的程序切换不应改写上一个普通聊天通道的绑定。 */
  async release(): Promise<void> {
    delete this.state.owner;
    delete this.state.desktop;
    await this.save();
  }

  async start(sessionId: string, desktop: string): Promise<void> {
    const owner = this.owner(sessionId) ?? sessionId;
    if (!Object.hasOwn(this.state.bindings, owner)) this.state.bindings = { ...this.state.bindings, [owner]: { selected: desktop, aliases: [sessionId, desktop] } };
    const binding = this.state.bindings[owner];
    binding.selected = desktop;
    if (!binding.aliases.includes(desktop)) binding.aliases.push(desktop);
    delete this.state.bindings[owner].conflict;
    this.state.owner = owner;
    this.state.desktop = desktop;
    await this.save();
  }

  private owner(sessionId: string): string | undefined {
    return Object.entries(this.state.bindings).find(([, binding]) => binding.aliases.includes(sessionId))?.[0];
  }

  private async save(): Promise<void> {
    if (!this.dataDir) return;
    const path = join(this.dataDir, "desktop-selection.json");
    await writeFile(`${path}.tmp`, JSON.stringify({ version: 1, ...this.state }), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }
}
