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

export function cliModelCompletion(callPlugin: PluginContext["callPlugin"], providerId: "claude-cli" | "codex-cli", timeoutMs: number) {
  return async (messages: ModelMessage[], signal: AbortSignal): Promise<string> => {
    const response = await callPlugin(providerId, {
      task: JSON.stringify({ instructions: "你是个人助理的模型推理器。按照 messages 中的系统要求处理最后一条用户消息；tools 仅描述宿主提供的管理工具。需要查询或执行任务时返回 tool_calls，待工具结果返回后再回答；不要编造结果。每次调用使用不同 id。最终回答时 tool_calls 为空数组。仅返回 Schema 规定的 JSON。", messages, tools: toolDefinitions() }),
      modelResponseSchema: responseSchema, timeoutMs, signal,
    });
    return response.text;
  };
}

export const claudeCliCompletion = (callPlugin: PluginContext["callPlugin"], timeoutMs: number) => cliModelCompletion(callPlugin, "claude-cli", timeoutMs);
