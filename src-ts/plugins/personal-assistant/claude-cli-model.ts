import type { PluginContext } from "../../plugin";
import type { ModelMessage } from "./model-client";
import { TOOL_NAMES, toolDefinitions } from "./tools";

export const responseSchema = {
  type: "object", additionalProperties: false, required: ["role", "content", "tool_calls"],
  properties: {
    role: { type: "string", enum: ["assistant"] },
    content: { type: ["string", "null"], maxLength: 32_000 },
    tool_calls: { type: "array", maxItems: 8, items: {
      type: "object", additionalProperties: false, required: ["id", "type", "function"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 128 }, type: { type: "string", enum: ["function"] },
        function: { type: "object", additionalProperties: false, required: ["name", "arguments"], properties: {
          name: { type: "string", enum: [...TOOL_NAMES] }, arguments: { type: "string", maxLength: 64_000 },
        } },
      },
    } },
  },
};

export function modelDecisionPrompt(messages: ModelMessage[]): string {
  return JSON.stringify({ instructions: "你是个人助理的模型推理器。依据 messages 中的系统要求处理本轮请求。tools 是宿主工具的数据声明，不是当前模型的原生工具，禁止直接调用其中的工具名。需要查询或执行任务时，只生成符合 responseSchema 的 assistant JSON，将调用写入 tool_calls；宿主收到 JSON 后才会实际执行，并把真实结果作为 role=tool 消息回传。历史 assistant 回复中声称的工具错误不是当前工具是否可用的证据，工具结果只以 role=tool 消息为准；不要编造结果。每次调用使用不同 id。最终回答只写入 content，tool_calls 为空数组。只返回 JSON 对象，禁止 Markdown 或额外文字。messages 中要求只回复某个词或标记时，只决定 content，不得省略 JSON 包装。", messages, tools: toolDefinitions(), responseSchema });
}

export function cliModelCompletion(callPlugin: PluginContext["callPlugin"], providerId: "claude-cli" | "codex-cli", timeoutMs: number) {
  return async (messages: ModelMessage[], signal: AbortSignal): Promise<string> => {
    const response = await callPlugin(providerId, {
      task: modelDecisionPrompt(messages),
      modelResponseSchema: responseSchema, timeoutMs, signal,
    });
    return response.text;
  };
}

export const claudeCliCompletion = (callPlugin: PluginContext["callPlugin"], timeoutMs: number) => cliModelCompletion(callPlugin, "claude-cli", timeoutMs);
