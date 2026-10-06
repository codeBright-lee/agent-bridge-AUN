import { AgentRequest, AgentResponse, AgentError } from "./agent";
import { PluginStatus } from "./plugin";

export interface Route { model: string; pluginId: string; status: () => PluginStatus; handle: (request: AgentRequest) => Promise<AgentResponse>; }
export class RouteUnavailableError extends AgentError { readonly statusCode = 503; readonly code = "PLUGIN_NOT_READY"; constructor(message: string) { super(message); this.name = "RouteUnavailableError"; } }
export class RouteRegistry {
  private readonly routes = new Map<string, Route>();
  register(route: Route): void { if (!route.model.trim() || !route.pluginId.trim()) throw new AgentError("route model and pluginId are required"); if (this.routes.has(route.model)) throw new AgentError(`route already registered: ${route.model}`); this.routes.set(route.model, route); }
  unregister(model: string): void { this.routes.delete(model); }
  list(): Array<{ model: string; pluginId: string }> { return [...this.routes.values()].map((r) => ({ model: r.model, pluginId: r.pluginId })); }
  async handle(model: string, request: AgentRequest): Promise<AgentResponse> { const route = this.routes.get(model); if (!route) throw new AgentError(`unknown model: ${model}`); const status = route.status(); if (status !== "ready") throw new RouteUnavailableError(`plugin ${route.pluginId} is ${status}`); return route.handle(request); }
}
