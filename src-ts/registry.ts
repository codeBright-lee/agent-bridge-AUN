import { Agent, AgentError } from "./agent";

export type AgentFactory = () => Agent;

export class AgentRegistry {
  private readonly factories = new Map<string, AgentFactory>();

  register(name: string, factory: AgentFactory): void {
    if (!name.trim()) throw new AgentError("agent name must not be empty");
    if (this.factories.has(name)) throw new AgentError(`agent already registered: ${name}`);
    this.factories.set(name, factory);
  }

  create(name: string): Agent {
    const factory = this.factories.get(name);
    if (!factory) throw new AgentError(`unknown agent: ${name}`);
    return factory();
  }

  has(name: string): boolean {
    return this.factories.has(name);
  }

  unregister(name: string): void {
    this.factories.delete(name);
  }

  names(): string[] {
    return [...this.factories.keys()];
  }
}
