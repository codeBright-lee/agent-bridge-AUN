export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface PluginSummary {
  readonly id: string;
  readonly [key: string]: unknown;
}

export interface PluginListResponse {
  readonly ok?: boolean;
  readonly plugins: PluginSummary[];
  readonly [key: string]: unknown;
}

export class ControlApiError extends Error {
  readonly status: number;
  readonly payload: unknown;

  constructor(message: string, status: number, payload: unknown) {
    super(message);
    this.name = "ControlApiError";
    this.status = status;
    this.payload = payload;
  }
}

/** Small fetch-based client used by abweb's server and browser-facing handlers. */
export class ControlApiClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: FetchLike;

  constructor(baseUrl: string, token?: string, fetchImpl: FetchLike = fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  listPlugins(): Promise<PluginListResponse> {
    return this.request<PluginListResponse>("/api/plugins");
  }

  getHealth(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("/api/health");
  }

  startPlugin(id: string): Promise<Record<string, unknown>> {
    return this.mutate(`/api/plugins/${encodeURIComponent(id)}/start`);
  }

  stopPlugin(id: string): Promise<Record<string, unknown>> {
    return this.mutate(`/api/plugins/${encodeURIComponent(id)}/stop`);
  }

  reloadPlugin(id: string): Promise<Record<string, unknown>> {
    return this.mutate(`/api/plugins/${encodeURIComponent(id)}/reload`);
  }

  uninstallPlugin(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/plugins/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  installPlugin(source: string): Promise<Record<string, unknown>> {
    return this.mutate("/api/plugins/install", { source });
  }

  getConfig(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/plugins/${encodeURIComponent(id)}/config`);
  }

  updateConfig(id: string, config: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/plugins/${encodeURIComponent(id)}/config`, {
      method: "PATCH",
      body: JSON.stringify(config),
    });
  }

  getLogs(id: string, limit = 100): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`/api/plugins/${encodeURIComponent(id)}/logs?limit=${Math.max(1, Math.min(500, limit))}`);
  }

  private mutate(path: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(path, {
      method: "POST",
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  }

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const headers = new Headers(options.headers);
    headers.set("accept", "application/json");
    if (options.body !== undefined) headers.set("content-type", "application/json");
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...options, headers });
    const text = await response.text();
    let payload: unknown = undefined;
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = text; }
    }
    if (!response.ok) {
      const message = typeof payload === "object" && payload !== null && "error" in payload
        ? String((payload as { error?: unknown }).error)
        : `control API request failed (${response.status})`;
      throw new ControlApiError(message, response.status, payload);
    }
    return payload as T;
  }
}
