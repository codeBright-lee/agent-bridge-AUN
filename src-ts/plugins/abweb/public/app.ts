// Source maintained in TypeScript; app.js is the browser-ready output.
(() => {
  type JsonRecord = Record<string, any>;
  type PluginSummary = JsonRecord & { id: string; displayName?: string; version?: string; status?: string; capabilities?: string[] };
  const pluginsNode = document.querySelector<HTMLDivElement>("#plugins")!;
  const healthNode = document.querySelector<HTMLDivElement>("#health")!;
  const logsNode = document.querySelector<HTMLPreElement>("#logs")!;
  const errorNode = document.querySelector<HTMLParagraphElement>("#error")!;
  const refreshNode = document.querySelector<HTMLButtonElement>("#refresh")!;

  const showError = (message: string): void => {
    errorNode.textContent = message;
    errorNode.hidden = !message;
  };

  const request = async (path: string, init: RequestInit = {}): Promise<JsonRecord> => {
    const response = await fetch(path, {
      ...init,
      headers: { accept: "application/json", ...(init.headers || {}) },
    });
    const text = await response.text();
    let data: JsonRecord = {};
    try { data = text ? JSON.parse(text) as JsonRecord : {}; } catch { data = { error: text }; }
    if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
    return data;
  };

  const button = (label: string, action: () => void): HTMLButtonElement => {
    const node = document.createElement("button");
    node.type = "button";
    node.textContent = label;
    node.addEventListener("click", action);
    return node;
  };

  const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

  const loadLogs = async (id: string): Promise<void> => {
    try {
      const data = await request(`/api/plugins/${encodeURIComponent(id)}/logs`);
      logsNode.textContent = JSON.stringify(data.logs || data, null, 2);
    } catch (error: unknown) { showError(messageOf(error)); }
  };

  const action = async (id: string, operation: string): Promise<void> => {
    try {
      await request(`/api/plugins/${encodeURIComponent(id)}/${operation}`, { method: "POST" });
      await load();
    } catch (error: unknown) { showError(messageOf(error)); }
  };

  const render = (plugins: PluginSummary[]): void => {
    pluginsNode.replaceChildren();
    if (!plugins.length) {
      pluginsNode.textContent = "没有已安装插件。";
      return;
    }
    for (const plugin of plugins) {
      const card = document.createElement("article");
      card.className = "plugin-card";
      const heading = document.createElement("div");
      heading.className = "plugin-heading";
      const title = document.createElement("h3");
      title.textContent = plugin.displayName || plugin.id;
      const status = document.createElement("span");
      status.className = `status status-${plugin.status || "unknown"}`;
      status.textContent = plugin.status || "unknown";
      heading.append(title, status);
      const metadata = document.createElement("p");
      metadata.className = "muted";
      metadata.textContent = `${plugin.id} · ${plugin.version || "未知版本"} · ${(plugin.capabilities || []).join(", ")}`;
      const controls = document.createElement("div");
      controls.className = "controls";
      controls.append(
        button("启动", () => { void action(plugin.id, "start"); }),
        button("停止", () => { void action(plugin.id, "stop"); }),
        button("重载", () => { void action(plugin.id, "reload"); }),
        button("查看日志", () => { void loadLogs(plugin.id); }),
      );
      card.append(heading, metadata, controls);
      pluginsNode.append(card);
    }
  };

  const load = async (): Promise<void> => {
    showError("");
    try {
      const [health, plugins] = await Promise.all([request("/api/health"), request("/api/plugins")]);
      healthNode.textContent = `daemon: ${health.status || "unknown"}`;
      healthNode.dataset.status = health.status || "unknown";
      render((plugins.plugins || []) as PluginSummary[]);
    } catch (error: unknown) {
      healthNode.textContent = "daemon 状态不可用";
      showError(messageOf(error));
    }
  };

  refreshNode.addEventListener("click", () => { void load(); });
  void load();
})();



