import { randomUUID } from "node:crypto";
import { PersonalStorage } from "./personal-storage";

export interface PreferenceEntry {
  id: string; fact: string; state: "active" | "candidate";
  evidence: string; sessionId: string; revision: number; createdAt: string; updatedAt: string;
}
export interface MemoryWriteInput { action: "save" | "forget"; id?: string; fact?: string; evidence?: string; revision?: number }
export interface PreferenceEvidence { task: string; sessionId: string; explicit?: boolean }

const FILE = "memory.json";
const FORMAT_ERROR = "个人偏好文件格式无效";

// 保守的中文反义程度词对：同一组内两个方向词同时出现在不同偏好中视为语义相反，须更新原记录而不是并存。
const CONTRARY_PAIRS: ReadonlyArray<readonly [RegExp, RegExp, string]> = [
  [/(简短|简明|简练|简略|精简|短一点|更短|短些)/, /(详细|详尽|细致|具体展开|更长|长一点|长些|完整)/, "回复长度"],
  [/(中文)/, /(英文|英语)/, "回复语言"],
  [/(表格|表格式|列表式|条目式)/, /(自然段落|整段|散文式)/, "回复格式"],
  [/(直接给结论|先看结论|结论先行)/, /(先讲过程|先讲背景|先给步骤|循序渐进)/, "组织顺序"],
  [/(正式|书面|严谨措辞)/, /(口语|随意|轻松语气)/, "语气风格"],
];

function contraryDimension(a: string, b: string): string | undefined {
  for (const [left, right, dimension] of CONTRARY_PAIRS) {
    if ((left.test(a) && right.test(b)) || (left.test(b) && right.test(a))) return dimension;
  }
  return undefined;
}

export class PreferenceMemory {
  constructor(private readonly storage: PersonalStorage) {}

  async list(): Promise<PreferenceEntry[]> { return parse(await this.storage.read(FILE, 1024 * 1024)); }

  async write(input: MemoryWriteInput, evidence: PreferenceEvidence): Promise<PreferenceEntry | { removed: string }> {
    if (!evidence || typeof evidence.task !== "string" || typeof evidence.sessionId !== "string" || !evidence.sessionId) throw new Error("个人偏好会话依据无效");
    if (input.action === "forget") {
      const text = input.evidence?.trim();
      if (!evidence.explicit && (!text || !evidence.task.includes(text) || !/(?:忘记|删除|移除|forget|delete|remove)/i.test(text) || !/(?:^|[，。！？;\n])\s*(?:(?:请|麻烦|帮我|请你|请帮我)\s*)?(?:忘记|删除|移除|forget|delete|remove)/i.test(evidence.task) || /(?:不|别|无需|do not|don't|never)[^，。！？;\n]{0,12}(?:忘记|删除|移除|forget|delete|remove)/i.test(evidence.task))) throw new Error("删除偏好需要当前用户明确删除要求");
      // 模型删除路径必须携带读取时的修订号，防止并发更新后旧请求误删新版本；明确命令入口可直接删除。
      if (input.revision === undefined) {
        if (!evidence.explicit) throw new Error("个人偏好删除必须携带修订号，请重新读取");
        return this.forget(input.id ?? "");
      }
      const id = input.id ?? "";
      return this.change(entries => {
        const index = entries.findIndex(entry => entry.id === id);
        if (index < 0) throw new Error("个人偏好不存在");
        if (entries[index].revision !== input.revision) throw new Error("个人偏好修订号冲突，请重新读取");
        entries.splice(index, 1);
        return { removed: id };
      });
    }
    if (input.action !== "save") throw new Error("个人偏好操作无效");
    const fact = input.fact?.trim();
    if (!fact || [...fact].length > 2000) throw new Error("个人偏好正文须为1至2000个Unicode字符");
    const source = evidence.explicit ? evidence.task : input.evidence?.trim();
    if (!source || !evidence.task.includes(source)) throw new Error("个人偏好缺少当前用户原话依据");
    const context = evidence.task.split(/[，。！？；;\n]/).filter(clause => clause.includes(source)).join("；") || source;
    const state = evidence.explicit || (/(?:以后|今后|从今|始终|一直|总是|默认|长期|每次|记住|偏好|习惯|喜欢|prefer|always|from now on|by default)/i.test(source) && !/(?:这次|本次|今天|暂时|临时|可能|也许|推测|或许|不要记住|别记住|不喜欢|不太喜欢|并非喜欢|this time|today|perhaps|maybe)/i.test(context)) ? "active" : "candidate";
    return this.change(entries => {
      const index = input.id ? entries.findIndex(entry => entry.id === input.id) : -1;
      if (input.id && index < 0) throw new Error("个人偏好不存在");
      const previous = entries[index];
      if (previous && input.revision !== previous.revision) throw new Error("个人偏好修订号冲突，请重新读取");
      if (previous?.state === "active" && state === "candidate") throw new Error("候选偏好不能覆盖已生效偏好");
      const duplicate = entries.find(entry => entry.fact === fact && entry.id !== previous?.id);
      if (duplicate) {
        // 按 id 把事实改成另一条记录的既有内容会让两条同时生效，明确拒绝而不是静默返回旧记录。
        if (previous) throw new Error("已存在相同内容的偏好记录，请改为更新或删除该记录");
        if (duplicate.state === "candidate" && state === "active") {
          for (const entry of entries) {
            if (entry.id === duplicate.id || entry.state !== "active") continue;
            const dimension = contraryDimension(entry.fact, fact);
            if (dimension) throw new Error(`与已生效偏好“${entry.fact}”在${dimension}上相反，请先删除或修改原记录`);
          }
          duplicate.state = "active";
          duplicate.evidence = source;
          duplicate.sessionId = evidence.sessionId;
          duplicate.revision++;
          duplicate.updatedAt = new Date().toISOString();
        }
        return duplicate;
      }
      // 新增或改写为生效偏好时，与既有生效偏好出现反义维度冲突：模型路径拒绝，要求更新原记录；
      // 明确命令路径代表用户当场修正，直接更新同维度原记录，不新增相反条目。
      let target = previous;
      if (state === "active" && evidence.explicit && !previous) {
        const contrary = entries.find(entry => entry.state === "active" && contraryDimension(entry.fact, fact));
        if (contrary) {
          const index2 = entries.indexOf(contrary);
          target = entries[index2];
        }
      }
      if (!target && entries.length >= 32) throw new Error("个人偏好最多32条");
      if (state === "active") {
        for (const entry of entries) {
          if (entry.id === target?.id || entry.state !== "active") continue;
          const dimension = contraryDimension(entry.fact, fact);
          if (dimension) throw new Error(`与已生效偏好“${entry.fact}”在${dimension}上相反，请先删除或修改原记录`);
        }
      }
      const now = new Date().toISOString();
      const entry: PreferenceEntry = { id: target?.id ?? randomUUID(), fact, state, evidence: source, sessionId: evidence.sessionId, revision: (target?.revision ?? 0) + 1, createdAt: target?.createdAt ?? now, updatedAt: now };
      if (target) entries[entries.indexOf(target)] = entry; else entries.push(entry);
      return entry;
    });
  }

  confirm(id: string): Promise<PreferenceEntry> {
    return this.change(entries => {
      const entry = entries.find(value => value.id === id);
      if (!entry) throw new Error("个人偏好不存在");
      if (entry.state === "candidate") { entry.state = "active"; entry.revision++; entry.updatedAt = new Date().toISOString(); }
      return entry;
    });
  }

  forget(id: string): Promise<{ removed: string }> {
    return this.change(entries => {
      const index = entries.findIndex(entry => entry.id === id);
      if (index < 0) throw new Error("个人偏好不存在");
      entries.splice(index, 1);
      return { removed: id };
    });
  }

  private change<T>(build: (entries: PreferenceEntry[]) => T): Promise<T> {
    return this.storage.update(FILE, current => {
      const entries = parse(current);
      const result = build(entries);
      if (entries.reduce((total, entry) => total + [...entry.fact].length, 0) > 2000) throw new Error("个人偏好合计最多2000个Unicode字符");
      return { content: JSON.stringify({ version: 1, entries }) + "\n", result };
    });
  }
}

function parse(content: string | undefined): PreferenceEntry[] {
  if (content === undefined) return [];
  try {
    const document: unknown = JSON.parse(content);
    if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error();
    const { version, entries } = document as { version?: unknown; entries?: unknown };
    if (version !== 1 || !Array.isArray(entries) || entries.length > 32) throw new Error();
    const ids = new Set<string>();
    const result = entries.map((raw: unknown) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
      const { id, fact, state, evidence, sessionId, revision, createdAt, updatedAt } = raw as PreferenceEntry;
      if (typeof id !== "string" || !id || id.length > 128 || ids.has(id) || typeof fact !== "string" || !fact.trim() || [...fact].length > 2000 || (state !== "active" && state !== "candidate") || typeof evidence !== "string" || !evidence || typeof sessionId !== "string" || !sessionId || !Number.isSafeInteger(revision) || revision < 1 || typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) || typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) throw new Error();
      ids.add(id);
      return { id, fact, state, evidence, sessionId, revision, createdAt, updatedAt };
    });
    if (result.reduce((total, entry) => total + [...entry.fact].length, 0) > 2000) throw new Error();
    return result;
  } catch { throw new Error(FORMAT_ERROR); }
}
