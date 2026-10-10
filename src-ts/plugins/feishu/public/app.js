(() => {
  const find = (selector) => document.querySelector(selector);
  const notice = find("#notice");
  const authState = find("#authorization-state");
  const authLink = find("#authorization-link");
  const authDetails = find("#authorization-details");
  const authQr = find("#authorization-qr");
  const authUrl = find("#authorization-url");
  const credentials = find("#credentials");
  const binding = find("#binding");
  const settings = find("#settings");
  let pollTimer;
  let setup = 0;
  let savedAppId = "";
  let secretMasked = false;
  const authorizationKey = "mab-feishu-authorization";

  async function request(path, method = "GET", body) {
    const token = localStorage.getItem("mab-login-token");
    const response = await fetch(path, { method, signal: AbortSignal.timeout(30_000), headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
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
      savedAppId = state.configured ? state.app_id : "";
      secretMasked = state.configured;
      credentials.elements.app_secret.value = secretMasked ? "********" : "";
      credentials.elements.app_secret.required = !state.configured;
      credentials.elements.app_secret.placeholder = state.configured ? "已保存，留空使用已有凭据" : "App Secret 必填";
      find("#connection").textContent = state.message || state.status;
      find("#app-id").textContent = state.app_id || "未配置";
      const bound = state.bindings?.[state.app_id] || "";
      find("#bound-agent").textContent = bound || state.agent_plugin || "未关联";
      binding.elements.pluginId.value = bound;
      show(state.configured ? state.status === "ready" ? "机器人已连接" : `凭据已保存，但连接失败：${state.message || state.status}` : "请授权或手动配置机器人凭据", state.configured && state.status !== "ready");
      return state;
    } catch (error) { show(String(error), true); throw error; }
  }
  async function reconnect() {
    await request("/api/plugins/feishu/reload", "POST");
    const state = await load();
    if (state.status !== "ready") throw new Error(state.message || "飞书尚未连接");
  }
  async function poll(deviceCode, interval, deadline, currentSetup) {
    if (currentSetup !== setup) return;
    if (Date.now() >= deadline) { sessionStorage.removeItem(authorizationKey); authState.textContent = "授权已过期，请重新开始"; find("#begin").disabled = false; return; }
    try {
      const result = await request("/api/plugins/feishu/setup/poll", "POST", { device_code: deviceCode });
      if (currentSetup !== setup) return;
      if (result.status === "completed") {
        sessionStorage.removeItem(authorizationKey);
        credentials.elements.app_id.value = result.app_id;
        find("#app-id").textContent = result.app_id;
        authState.textContent = "授权完成，凭据已自动保存，正在连接";
        try { await reconnect(); authState.textContent = "授权完成，机器人已连接"; }
        catch (error) { authState.textContent = "授权完成，凭据已自动保存，但连接失败"; show(String(error), true); }
        find("#begin").disabled = false;
        return;
      }
      if (["denied", "expired", "error"].includes(result.status)) sessionStorage.removeItem(authorizationKey);
      if (result.status === "denied") { authState.textContent = "授权已拒绝"; find("#begin").disabled = false; return; }
      if (result.status === "expired") { authState.textContent = "授权已过期，请重新开始"; find("#begin").disabled = false; return; }
      if (result.status === "error") { authState.textContent = `授权失败：${result.error || "未知错误"}`; find("#begin").disabled = false; return; }
      authState.textContent = "等待飞书授权";
      const nextInterval = interval + (result.slow_down ? 5000 : 0);
      pollTimer = setTimeout(() => void poll(deviceCode, nextInterval, deadline, currentSetup), nextInterval);
    } catch (error) { if (currentSetup === setup) { authState.textContent = `授权检查暂时失败，将重试：${String(error)}`; pollTimer = setTimeout(() => void poll(deviceCode, interval, deadline, currentSetup), interval); } }
  }
  find("#begin").onclick = async () => {
    const currentSetup = ++setup;
    find("#begin").disabled = true;
    clearTimeout(pollTimer); authLink.hidden = true; authDetails.hidden = true; authState.textContent = "正在申请设备授权";
    try {
      const result = await request("/api/plugins/feishu/setup/begin", "POST");
      if (currentSetup !== setup) return;
      const url = new URL(result.url);
      if (url.protocol !== "https:") throw new Error("飞书授权地址无效");
      authLink.href = url.href; authLink.hidden = false;
      authQr.src = result.qr_image;
      authUrl.textContent = url.href;
      authDetails.hidden = false;
      authState.textContent = "等待飞书授权";
      const interval = Math.max(1, Number(result.interval) || 5) * 1000;
      const deadline = Date.now() + (Number(result.expires_in) || 600) * 1000;
      sessionStorage.setItem(authorizationKey, JSON.stringify({ deviceCode: result.device_code, interval, deadline }));
      pollTimer = setTimeout(() => void poll(result.device_code, interval, deadline, currentSetup), interval);
    } catch (error) { if (currentSetup === setup) { authState.textContent = `启动授权失败：${String(error)}`; find("#begin").disabled = false; } }
  };
  credentials.elements.app_id.oninput = () => {
    const changed = credentials.elements.app_id.value.trim() !== savedAppId;
    if (changed && secretMasked) { credentials.elements.app_secret.value = ""; secretMasked = false; }
    credentials.elements.app_secret.required = changed;
  };
  credentials.elements.app_secret.oninput = () => { secretMasked = false; };
  credentials.elements.app_secret.addEventListener("invalid", () => show("首次配置或更换机器人时，App ID 和 App Secret 都需要填写", true));
  credentials.onsubmit = async (event) => {
    event.preventDefault(); const button = credentials.querySelector("button"); button.disabled = true; show("正在保存凭据并连接飞书");
    try { await request("/api/plugins/feishu/bot", "POST", { app_id: credentials.elements.app_id.value.trim(), app_secret: secretMasked ? "" : credentials.elements.app_secret.value }); savedAppId = credentials.elements.app_id.value.trim(); secretMasked = true; credentials.elements.app_secret.value = "********"; await reconnect(); show("凭据已保存，机器人已连接"); }
    catch (error) { show(String(error), true); }
    finally { button.disabled = false; }
  };
  binding.onsubmit = (event) => { event.preventDefault(); void request("/api/plugins/feishu/bind", "POST", { pluginId: binding.elements.pluginId.value }).then(load).then(() => show("Agent 已关联")).catch((error) => show(String(error), true)); };
  settings.onsubmit = (event) => { event.preventDefault(); void request("/api/plugins/feishu/settings", "POST", { agent_plugin: settings.elements.agent_plugin.value, allow_from: settings.elements.allow_from.value, allow_chats: settings.elements.allow_chats.value }).then(load).then(() => show("配置已保存")).catch((error) => show(String(error), true)); };
  find("#refresh").onclick = () => void load().catch(() => {});
  window.addEventListener("pagehide", () => { setup++; clearTimeout(pollTimer); });
  void load().catch(() => {});
  try {
    const pending = JSON.parse(sessionStorage.getItem(authorizationKey) || "null");
    if (pending && typeof pending.deviceCode === "string" && Number.isFinite(pending.deadline) && Number.isFinite(pending.interval) && pending.interval >= 1000) {
      find("#begin").disabled = true;
      void poll(pending.deviceCode, pending.interval, pending.deadline, setup);
    }
  } catch { sessionStorage.removeItem(authorizationKey); }
})();
