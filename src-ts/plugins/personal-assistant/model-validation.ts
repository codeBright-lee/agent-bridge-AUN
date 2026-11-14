import type { ErrorObject } from "ajv";
import { AgentOperationError } from "../../agent";

export class ModelDecisionError extends AgentOperationError {
  constructor(code: string, stage: string, detail: string) { super(code, stage, new Error(detail)); }
}

export function describeValidationError(error?: ErrorObject): string {
  if (!error) return "字段不符合决策契约";
  // 只使用 Schema 自带的字段和规则，不回显模型提供的额外字段名或参数值。
  const path = error.schemaPath.replace(/^#\//, "").split("/").filter(part => part !== "properties" && part !== error.keyword).map(part => part === "items" ? "[]" : part).join(".");
  const field = error.keyword === "required" ? `${path ? `${path}.` : ""}${error.params.missingProperty}` : path || "根对象";
  const types: Record<string, string> = { string: "文本", object: "对象", array: "数组", number: "数字", integer: "整数", boolean: "布尔值", null: "空值" };
  const rules: Record<string, string> = {
    required: "缺少必填字段", type: `字段类型错误，应为 ${String(error.params.type).split(",").map(type => types[type] ?? type).join("或")}`,
    additionalProperties: "含有契约不允许的额外字段", enum: "字段值不在允许范围内",
    maxItems: `条目数量不能超过 ${error.params.limit}`, maxLength: `文本长度不能超过 ${error.params.limit}`,
    minLength: `文本长度不能少于 ${error.params.limit}`, minimum: `数值不能小于 ${error.params.limit}`,
    maxProperties: `字段数量不能超过 ${error.params.limit}`,
  };
  return `字段 ${field}：${rules[error.keyword] ?? "不符合契约规则"}（${error.keyword}）`;
}
