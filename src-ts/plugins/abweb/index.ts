import { readFileSync } from "node:fs";
import { join } from "node:path";

export type HttpRouteHandler = (request: HttpRouteRequest) => HttpRouteResponse | Promise<HttpRouteResponse>;

export interface HttpRouteRequest {
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Record<string, string | undefined>;
  readonly body?: string;
}

export interface HttpRouteResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface AbwebPluginContext {
  readonly dataDir: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly logger?: {
    info?(message: string, details?: Record<string, unknown>): void;
    warn?(message: string, details?: Record<string, unknown>): void;
    error?(message: string, details?: Record<string, unknown>): void;
  };
  readonly http: {
    registerRoute?(path: string, handler: HttpRouteHandler): void | (() => void);
    register?(path: string, handler: HttpRouteHandler): void | (() => void);
  };
}

export interface AbwebPluginManifest {
  readonly id: "abweb";
  readonly version: string;
  readonly displayName: string;
  readonly entry: string;
  readonly apiVersion: "1";
  readonly process: "in-process";
  readonly capabilities: readonly ["web", "management", "health"];
  readonly configSchema: string;
}

export interface AbwebPluginHealth {
  readonly status: "stopped" | "starting" | "ready" | "degraded" | "failed";
  readonly message?: string;
  readonly details: {
    readonly routeCount: number;
    readonly publicPath: string;
  };
}

const MANIFEST: AbwebPluginManifest = {
  id: "abweb",
  version: "1.0.30-test.20261120.1",
  displayName: "Agent Bridge Web",
  entry: "dist/index.js",
  apiVersion: "1",
  process: "in-process",
  capabilities: ["web", "management", "health"],
  configSchema: "config.schema.json",
};

const DEFAULT_PUBLIC_PATH = "/abweb";
const ASSET_NAMES: Record<string, { file: string; contentType: string }> = {
  "": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/app.ts": { file: "app.ts", contentType: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", contentType: "text/css; charset=utf-8" },
};

export class AbwebPlugin {
  readonly manifest = MANIFEST;
  private context?: AbwebPluginContext;
  private publicPath = DEFAULT_PUBLIC_PATH;
  private unregister: Array<() => void> = [];
  private status: AbwebPluginHealth["status"] = "stopped";

  async activate(context: AbwebPluginContext): Promise<void> {
    if (this.status === "ready") return;
    this.status = "starting";
    this.context = context;
    this.publicPath = normalizePublicPath(context.config.publicPath);
    try {
      const register = context.http.registerRoute ?? context.http.register;
      if (!register) throw new Error("abweb requires a plugin HTTP route registry");
      for (const suffix of Object.keys(ASSET_NAMES)) {
        this.addRoute(register, `${this.publicPath}${suffix}`);
      }
      this.status = "ready";
      context.logger?.info?.("abweb management UI activated", { publicPath: this.publicPath });
    } catch (error) {
      this.unregisterAll();
      this.context = undefined;
      this.status = "failed";
      throw error;
    }
  }

  async deactivate(reason: "stop" | "reload" | "uninstall"): Promise<void> {
    this.unregisterAll();
    this.context?.logger?.info?.("abweb management UI deactivated", { reason });
    this.context = undefined;
    this.status = "stopped";
  }

  async health(): Promise<AbwebPluginHealth> {
    return {
      status: this.status,
      message: this.status === "ready" ? undefined : "abweb management UI is not active",
      details: { routeCount: this.unregister.length, publicPath: this.publicPath },
    };
  }

  /** Abweb is a management plugin and intentionally does not handle model requests. */
  async handle(): Promise<never> {
    throw new Error("abweb does not handle agent requests");
  }

  private addRoute(register: (path: string, handler: HttpRouteHandler) => void | (() => void), path: string): void {
    const cleanup = register.call(this.context?.http, path, (request) => this.serve(request));
    if (typeof cleanup === "function") this.unregister.push(cleanup);
    else this.unregister.push(() => undefined);
  }

  private unregisterAll(): void {
    for (const unregister of this.unregister.splice(0)) {
      try { unregister(); } catch { /* cleanup is best effort */ }
    }
  }

  private serve(request: HttpRouteRequest): HttpRouteResponse {
    if ((request.method ?? "GET").toUpperCase() !== "GET") return response(405, "method not allowed", "text/plain; charset=utf-8");
    const rawPath = request.path ?? this.publicPath;
    const pathWithoutQuery = rawPath.split("?", 1)[0];
    const suffix = pathWithoutQuery === this.publicPath ? "" : pathWithoutQuery.startsWith(`${this.publicPath}/`)
      ? pathWithoutQuery.slice(this.publicPath.length) : "__unknown__";
    const asset = ASSET_NAMES[suffix];
    if (!asset) return response(404, "not found", "text/plain; charset=utf-8");
    try {
      const body = readAsset(asset.file);
      return response(200, body, asset.contentType);
    } catch (error) {
      this.context?.logger?.error?.("abweb static asset unavailable", { asset: asset.file, error: String(error) });
      return response(503, "asset unavailable", "text/plain; charset=utf-8");
    }
  }
}

function normalizePublicPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return DEFAULT_PUBLIC_PATH;
  const normalized = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized.startsWith("/") || normalized.includes("..") || /[^a-zA-Z0-9._/-]/.test(normalized)) return DEFAULT_PUBLIC_PATH;
  return normalized || DEFAULT_PUBLIC_PATH;
}

function readAsset(file: string): string {
  const candidates = [
    join(__dirname, "public", file),
    join(process.cwd(), "src-ts", "plugins", "abweb", "public", file),
    join(process.cwd(), "plugins", "abweb", "public", file),
  ];
  for (const candidate of candidates) {
    try { return readFileSync(candidate, "utf8"); } catch { /* try next location */ }
  }
  throw new Error(`asset not found: ${file}`);
}

function response(status: number, body: string, contentType: string): HttpRouteResponse {
  return { status, body, headers: { "content-type": contentType, "cache-control": "no-store" } };
}

export default AbwebPlugin;
