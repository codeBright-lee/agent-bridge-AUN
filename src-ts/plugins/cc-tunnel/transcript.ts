import { createHash } from "node:crypto";
import type { SessionHistoryTurn } from "../../session-history";

type RecordValue = Record<string, unknown>;

export interface ClaudeTranscript {
  turns: SessionHistoryTurn[];
  changes: ClaudeTranscriptChange[];
  revision: string;
  complete: boolean;
  missingReasons: string[];
}

export interface ClaudeTranscriptChange {
  sourceId: string;
  blockIndex: number;
  role: "user" | "assistant";
  text: string;
  time?: string;
}

function isRecord(value: unknown): value is RecordValue {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 将 SDK 按 parentUuid 重建的主会话链投影为可见文字。 */
export function projectClaudeTranscript(value: unknown): ClaudeTranscript {
  if (!Array.isArray(value)) throw new Error("Claude SDK 会话正文不是数组");
  const turns: SessionHistoryTurn[] = [];
  const changes: ClaudeTranscriptChange[] = [];
  const missingReasons: string[] = [];
  const seen = new Set<string>();
  const revisionRows: unknown[] = [];

  for (const item of value) {
    revisionRows.push(item);
    if (!isRecord(item) || !["user", "assistant", "system"].includes(String(item.type))) {
      missingReasons.push("会话链中包含无法识别的记录");
      continue;
    }
    if (item.type === "system" || item.parent_tool_use_id != null || item.parent_agent_id != null) continue;
    if (typeof item.uuid !== "string" || !item.uuid.trim() || seen.has(item.uuid)) {
      missingReasons.push("会话链包含缺失或重复的消息标识");
      continue;
    }
    seen.add(item.uuid);
    if (!isRecord(item.message) || (typeof item.message.content !== "string" && !Array.isArray(item.message.content))) {
      missingReasons.push("会话链包含无法验证的消息正文");
      continue;
    }

    const blocks: string[] = typeof item.message.content === "string" ? [item.message.content] : [];
    const messageChanges: ClaudeTranscriptChange[] = [];
    if (typeof item.message.content === "string" && item.message.content) {
      messageChanges.push({ sourceId: item.uuid, blockIndex: 0, role: item.type as "user" | "assistant", text: item.message.content,
        ...(typeof item.timestamp === "string" ? { time: item.timestamp } : {}) });
    }
    for (const [blockIndex, block] of (Array.isArray(item.message.content) ? item.message.content : []).entries()) {
      if (!isRecord(block)) {
        missingReasons.push("消息包含无法识别的内容块");
        continue;
      }
      if (block.type === "text" && typeof block.text === "string") {
        if (block.text) {
          blocks.push(block.text);
          messageChanges.push({ sourceId: item.uuid, blockIndex, role: item.type as "user" | "assistant", text: block.text,
            ...(typeof item.timestamp === "string" ? { time: item.timestamp } : {}) });
        }
      } else if (block.type !== "tool_use" && block.type !== "tool_result" && block.type !== "thinking"
        && block.type !== "redacted_thinking" && block.type !== "image" && block.type !== "document") {
        missingReasons.push("消息包含未知内容类型");
      }
    }
    const text = blocks.join("\n");
    if (!text) continue;
    if (text.length > 60_000) {
      missingReasons.push("单条消息超过 60,000 字符上限，已完整跳过");
      continue;
    }
    turns.push({ id: item.uuid, role: item.type as "user" | "assistant", text,
      ...(typeof item.timestamp === "string" ? { time: item.timestamp } : {}) });
    changes.push(...messageChanges);
    revisionRows.push([item.uuid, text]);
  }

  const revision = createHash("sha256").update(JSON.stringify(revisionRows)).digest("hex");
  return { turns, changes, revision, complete: missingReasons.length === 0, missingReasons: [...new Set(missingReasons)] };
}
