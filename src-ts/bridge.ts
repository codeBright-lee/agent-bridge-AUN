import { AgentRequest, AgentResponse } from "./agent";
import { AgentRegistry } from "./registry";

export class BridgeRouter {
  private readonly sessions = new Map<string, string>();
  constructor(private readonly registry: AgentRegistry, private readonly agentName: string) {}
  async handle(sender: string, task: string): Promise<AgentResponse> {
    const response = await this.registry.create(this.agentName).send({ task, sessionId: this.sessions.get(sender) } satisfies AgentRequest);
    if (response.sessionId) this.sessions.set(sender, response.sessionId);
    return response;
  }
}
