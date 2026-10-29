import { Agent, AgentError, AgentRequest, AgentResponse } from "./agent";

// 仅供独立 HTTP 通信验收使用，不接入桌面插件的生产调用链。
export class HttpAgent implements Agent {
  readonly name = "dsh-http";
  constructor(private readonly endpoint: string, private readonly model = "qwenwork") {}

  async send(request: AgentRequest): Promise<AgentResponse> {
    const response = await fetch(`${this.endpoint.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: this.model, messages: [{ role: "user", content: request.task }], stream: false }),
      signal: AbortSignal.timeout(request.timeoutMs ?? 300_000),
    });
    const body = await response.text();
    if (!response.ok) throw new AgentError(`HTTP Agent 请求失败 (${response.status}): ${body.slice(0, 500)}`);
    try {
      const value = JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> };
      const text = value.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error("响应 choices[0].message.content 为空");
      return { text };
    } catch (error) {
      throw new AgentError("HTTP Agent 返回了无效响应", { cause: error });
    }
  }
}
