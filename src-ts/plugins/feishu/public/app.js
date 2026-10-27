(() => {
  const find = (selector) => document.querySelector(selector);
  const notice = find("#notice");
  const authState = find("#authorization-state");
  const authLink = find("#authorization-link");
  const authDetails = find("#authorization-details");
  const authQr = find("#authorization-qr");
  const authUrl = find("#authorization-url");
  const credentials = find("#credentials");
  const botTable = find("#bots");
  let bots = [];
  let loading = false;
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
  async function load(refreshForm = true) {
    if (loading) return;
    loading = true;
    try {
      const [state, availability] = await Promise.all([request("/api/plugins/feishu/setup/status"), request("/api/agents/availability")]);
      const agents = availability.agents || [];
      const agentOptions = () => agents.map((agent) => { const option = new Option(`${agent.displayName || agent.id}（${agent.available ? "可用" : agent.reason}）`, agent.id); option.disabled = !agent.available; return option; });
      bots = state.bots || [];
      botTable.replaceChildren();
      for (const bot of [...bots].sort((a, b) => Number(Boolean(b.pluginId)) - Number(Boolean(a.pluginId)) || Number(b.status === "ready") - Number(a.status === "ready") || (Date.parse(b.binding_time) || 0) - (Date.parse(a.binding_time) || 0))) {
        const row = document.createElement("tr");
        for (const text of [bot.app_id, bot.status === "ready" ? "已连接" : bot.message || "未连接", bot.pluginId || "未关联", bot.binding_time ? new Date(bot.binding_time).toLocaleString() : "—"]) { const cell = document.createElement("td"); cell.textContent = text; row.append(cell); }
        const controls = document.createElement("td");
        const select = document.createElement("select"); select.setAttribute("aria-label", `${bot.app_id} 关联 Agent`);
        select.append(new Option("选择 Agent", ""), ...agentOptions()); select.value = bot.pluginId || "";
        function button(text, action) { const button = document.createElement("button"); button.type = "button"; button.textContent = text; button.onclick = async () => { button.disabled = true; try { await action(); } catch (error) { show(String(error), true); } finally { button.disabled = false; } }; return button; }
        async function bind(pluginId) { if (pluginId && !agents.find((agent) => agent.id === pluginId)?.available) throw new Error("目标办公 Agent 不可用"); await request("/api/plugins/feishu/bind", "POST", { app_id: bot.app_id, pluginId }); await load(false); show(`${bot.app_id} ${pluginId ? "已关联 " + pluginId : "已解除关联"}`); }
        controls.append(select, button("关联", () => bind(select.value)), button("解除", () => bind("")), button("编辑凭据", async () => { credentials.elements.app_id.value = bot.app_id; credentials.elements.agent_plugin.value = bot.pluginId || ""; savedAppId = bot.app_id; secretMasked = true; credentials.elements.app_secret.value = "********"; credentials.elements.app_secret.required = false;  }));
        row.append(controls); botTable.append(row);
      }
      if (refreshForm) {
      credentials.elements.agent_plugin.replaceChildren(new Option("保留原有关联", ""), ...agentOptions());
      settings.elements.agent_plugin.replaceChildren(new Option("默认 Agent", ""), ...agentOptions());
      settings.elements.agent_plugin.value = state.agent_plugin || "";
      settings.elements.allow_from.value = state.allow_from || "";
      settings.elements.allow_chats.value = state.allow_chats || "";
      credentials.elements.app_id.value = state.app_id || "";
      credentials.elements.agent_plugin.value = state.bindings?.[credentials.elements.app_id.value] || "";
      savedAppId = state.configured ? state.app_id : "";
      secretMasked = state.configured;
      credentials.elements.app_secret.value = secretMasked ? "********" : "";
      credentials.elements.app_secret.required = !state.configured;
      credentials.elements.app_secret.placeholder = state.configured ? "已保存，留空使用已有凭据" : "App Secret 必填";
      }
      find("#connection").textContent = state.message || state.status;
      find("#app-id").textContent = state.app_id || "未配置";
      const bound = state.bindings?.[state.app_id] || "";
      find("#bound-agent").textContent = bound || state.agent_plugin || "未关联";

      show(state.configured ? state.status === "ready" ? "机器人已连接" : `凭据已保存，但连接失败：${state.message || state.status}` : "请授权或手动配置机器人凭据", state.configured && state.status !== "ready");
      return state;
    } catch (error) { show(String(error), true); throw error; } finally { loading = false; }
  }
  async function reconnect() {
    await request("/api/plugins/feishu/reload", "POST");
    const state = await load(false);
    const bot = state.bots?.find((bot) => bot.app_id === credentials.elements.app_id.value.trim());
    if ((bot?.status || state.status) !== "ready") throw new Error(bot?.message || state.message || "飞书尚未连接");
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
    if (changed) credentials.elements.agent_plugin.value = "";
    if (changed && secretMasked) { credentials.elements.app_secret.value = ""; secretMasked = false; }
    credentials.elements.app_secret.required = changed;
  };
  credentials.elements.app_secret.oninput = () => { secretMasked = false;  };
  credentials.elements.app_secret.addEventListener("invalid", () => show("首次配置或更换机器人时，App ID 和 App Secret 都需要填写", true));
  function selectedAgentUnavailable() { return credentials.elements.agent_plugin.selectedOptions?.[0]?.disabled || false; }
  credentials.onsubmit = async (event) => {
    event.preventDefault(); const button = credentials.querySelector("button"); button.disabled = true; show("正在保存凭据并连接飞书");
    try {
      const agentPlugin = credentials.elements.agent_plugin.value;
      if (agentPlugin && selectedAgentUnavailable()) throw new Error("目标办公 Agent 不可用");
      await request("/api/plugins/feishu/bot", "POST", { app_id: credentials.elements.app_id.value.trim(), app_secret: secretMasked ? "" : credentials.elements.app_secret.value });
      savedAppId = credentials.elements.app_id.value.trim();
      secretMasked = true; credentials.elements.app_secret.value = "********";
      if (agentPlugin) await request("/api/plugins/feishu/bind", "POST", { app_id: savedAppId, pluginId: agentPlugin });
      await reconnect(); show("凭据已保存，机器人已连接");
    }
    catch (error) { show(String(error), true); }
    finally { button.disabled = false; }
  };

  settings.onsubmit = (event) => { event.preventDefault(); void request("/api/plugins/feishu/settings", "POST", { agent_plugin: settings.elements.agent_plugin.value, allow_from: settings.elements.allow_from.value, allow_chats: settings.elements.allow_chats.value }).then(load).then(() => show("配置已保存")).catch((error) => show(String(error), true)); };
  find("#refresh").onclick = () => void load().catch(() => {});
  window.addEventListener("pagehide", () => { setup++; clearTimeout(pollTimer); clearInterval(refreshTimer); });
  void load().catch(() => {});
  const refreshTimer = setInterval(() => { if (!document.hidden) void load(false).catch(() => {}); }, 10_000);
  try {
    const pending = JSON.parse(sessionStorage.getItem(authorizationKey) || "null");
    if (pending && typeof pending.deviceCode === "string" && Number.isFinite(pending.deadline) && Number.isFinite(pending.interval) && pending.interval >= 1000) {
      find("#begin").disabled = true;
      void poll(pending.deviceCode, pending.interval, pending.deadline, setup);
    }
  } catch { sessionStorage.removeItem(authorizationKey); }
})();
