(() => {
  const find = (selector) => document.querySelector(selector);
  const notice = find("#notice");
  const authState = find("#authorization-state");
  const authLink = find("#authorization-link");
  const credentials = find("#credentials");
  const binding = find("#binding");
  const settings = find("#settings");
  let pollTimer;

  async function request(path, method = "GET", body) {
    const token = localStorage.getItem("mab-login-token") || sessionStorage.getItem("mab-token");
    const response = await fetch(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `请求失败：${response.status}`);
    return result;
  }
  function show(message, failed = false) { notice.textContent = message; notice.className = failed ? "error" : ""; }
  async function load() {
    try {
      const [state, plugins] = await Promise.all([request("/api/plugins/feishu/setup/status"), request("/api/plugins")]);
      const agents = (plugins.plugins || []).filter((plugin) => plugin.type === "agent" && plugin.status === "ready");
      const options = agents.map((agent) => new Option(agent.displayName || agent.id, agent.id));
      binding.elements.pluginId.replaceChildren(new Option("选择 Agent", ""), ...options.map((option) => option.cloneNode(true)));
      settings.elements.agent_plugin.replaceChildren(new Option("默认 Agent", ""), ...options);
      settings.elements.agent_plugin.value = state.agent_plugin || "";
      settings.elements.allow_from.value = state.allow_from || "";
      settings.elements.allow_chats.value = state.allow_chats || "";
      credentials.elements.app_id.value = state.app_id || "";
      credentials.elements.app_secret.value = "";
      find("#connection").textContent = state.message || state.status;
      find("#app-id").textContent = state.app_id || "未配置";
      const bound = state.bindings?.[state.app_id] || "";
      find("#bound-agent").textContent = bound || state.agent_plugin || "未关联";
      binding.elements.pluginId.value = bound;
      show(state.configured ? "机器人已配置" : "请授权或手动配置机器人凭据");
    } catch (error) { show(String(error), true); }
  }
  async function reconnect() {
    await request("/api/plugins/feishu/reload", "POST");
    await load();
  }
  async function poll(deviceCode, interval, deadline) {
    if (Date.now() >= deadline) { authState.textContent = "授权已过期，请重新开始"; return; }
    try {
      const result = await request("/api/plugins/feishu/setup/poll", "POST", { device_code: deviceCode });
      if (result.status === "completed") { authState.textContent = "授权完成，正在连接"; await reconnect(); authState.textContent = "授权完成"; return; }
      if (result.status === "denied") { authState.textContent = "授权已拒绝"; return; }
      if (result.status === "expired") { authState.textContent = "授权已过期，请重新开始"; return; }
      if (result.status === "error") { authState.textContent = `授权失败：${result.error || "未知错误"}`; return; }
      authState.textContent = "等待飞书授权";
      pollTimer = setTimeout(() => void poll(deviceCode, interval, deadline), interval);
    } catch (error) { authState.textContent = `授权检查失败：${String(error)}`; }
  }
  find("#begin").onclick = async () => {
    clearTimeout(pollTimer); authLink.hidden = true; authState.textContent = "正在申请设备授权";
    try {
      const result = await request("/api/plugins/feishu/setup/begin", "POST");
      const url = new URL(result.url);
      if (url.protocol !== "https:") throw new Error("飞书授权地址无效");
      authLink.href = url.href; authLink.hidden = false;
      authState.textContent = "等待飞书授权";
      pollTimer = setTimeout(() => void poll(result.device_code, Math.max(1, Number(result.interval) || 5) * 1000, Date.now() + (Number(result.expires_in) || 600) * 1000), 1000);
    } catch (error) { authState.textContent = `启动授权失败：${String(error)}`; }
  };
  credentials.onsubmit = (event) => { event.preventDefault(); void request("/api/plugins/feishu/bot", "POST", { app_id: credentials.elements.app_id.value.trim(), app_secret: credentials.elements.app_secret.value }).then(reconnect).then(() => show("凭据已保存，正在连接")).catch((error) => show(String(error), true)); };
  binding.onsubmit = (event) => { event.preventDefault(); void request("/api/plugins/feishu/bind", "POST", { pluginId: binding.elements.pluginId.value }).then(load).then(() => show("Agent 已关联")).catch((error) => show(String(error), true)); };
  settings.onsubmit = (event) => { event.preventDefault(); void request("/api/plugins/feishu/settings", "POST", { agent_plugin: settings.elements.agent_plugin.value, allow_from: settings.elements.allow_from.value, allow_chats: settings.elements.allow_chats.value }).then(load).then(() => show("配置已保存")).catch((error) => show(String(error), true)); };
  find("#refresh").onclick = () => void load();
  window.addEventListener("pagehide", () => clearTimeout(pollTimer));
  void load();
})();
