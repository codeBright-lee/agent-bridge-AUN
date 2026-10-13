(() => {
  const pluginsNode = document.querySelector("#plugins");
  const healthNode = document.querySelector("#health");
  const logsNode = document.querySelector("#logs");
  const errorNode = document.querySelector("#error");
  const refreshNode = document.querySelector("#refresh");
  const showError = (message) => { errorNode.textContent = message; errorNode.hidden = !message; };
  const request = async (path, init = {}) => {
    const response = await fetch(path, { ...init, headers: { accept: "application/json", ...(init.headers || {}) } });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
    if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
    return data;
  };
  const messageOf = (error) => error instanceof Error ? error.message : String(error);
  const button = (label, action) => { const node = document.createElement("button"); node.type = "button"; node.textContent = label; node.addEventListener("click", action); return node; };
  const loadLogs = async (id) => { try { const data = await request(`/api/plugins/${encodeURIComponent(id)}/logs`); logsNode.textContent = JSON.stringify(data.logs || data, null, 2); } catch (error) { showError(messageOf(error)); } };
  const action = async (id, operation) => { try { await request(`/api/plugins/${encodeURIComponent(id)}/${operation}`, { method: "POST" }); await load(); } catch (error) { showError(messageOf(error)); } };
  const render = (plugins) => {
    pluginsNode.replaceChildren();
    if (!plugins.length) { pluginsNode.textContent = "没有已安装插件。"; return; }
    for (const plugin of plugins) {
      const card = document.createElement("article"); card.className = "plugin-card";
      const heading = document.createElement("div"); heading.className = "plugin-heading";
      const title = document.createElement("h3"); title.textContent = plugin.displayName || plugin.id;
      const status = document.createElement("span"); status.className = `status status-${plugin.status || "unknown"}`; status.textContent = plugin.status || "unknown";
      heading.append(title, status);
      const metadata = document.createElement("p"); metadata.className = "muted"; metadata.textContent = `${plugin.id} · ${plugin.version || "未知版本"} · ${(plugin.capabilities || []).join(", ")}`;
      const controls = document.createElement("div"); controls.className = "controls";
      controls.append(button("启动", () => void action(plugin.id, "start")), button("停止", () => void action(plugin.id, "stop")), button("重载", () => void action(plugin.id, "reload")), button("查看日志", () => void loadLogs(plugin.id)));
      card.append(heading, metadata, controls); pluginsNode.append(card);
    }
  };
  const load = async () => { showError(""); try { const [health, plugins] = await Promise.all([request("/api/health"), request("/api/plugins")]); healthNode.textContent = `daemon: ${health.status || "unknown"}`; healthNode.dataset.status = health.status || "unknown"; render(plugins.plugins || []); } catch (error) { healthNode.textContent = "daemon 状态不可用"; showError(messageOf(error)); } };
  refreshNode.addEventListener("click", () => void load());
  document.querySelector("#create-aid-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('button[type="submit"]');
    const result = document.querySelector("#aid-result");
    const aid = document.querySelector("#new-aid").value.trim();
    const ownerAid = document.querySelector("#owner-aid").value.trim();
    submit.disabled = true;
    result.textContent = "正在注册并初始化，最多约一分钟…";
    void request("/api/aids", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ aid, ownerAid }) })
      .then(async (data) => {
        for (let attempt = 0; data.status === "pending" && attempt < 60; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          data = await request(`/api/aids/${encodeURIComponent(aid)}`);
        }
        result.textContent = data.status === "ready" ? `${aid} 已初始化，可以使用。`
          : data.status === "pending" ? `${aid} 仍在初始化，请稍后刷新状态。` : `${aid} 初始化失败：${data.initialization?.error ?? data.error ?? "请检查 EvolCore 状态"}`;
      })
      .catch((cause) => { result.textContent = ""; showError(messageOf(cause)); })
      .finally(() => { submit.disabled = false; });
  });
  void load();
})();
