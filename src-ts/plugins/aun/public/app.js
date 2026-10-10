(() => {
  const find = (selector) => document.querySelector(selector);
  const status = find("#status");
  const list = find("#identities");
  const createForm = find("#create-form");
  const configForm = find("#config-form");
  let agents = [];

  async function request(path, method = "GET", body) {
    const token = localStorage.getItem("mab-login-token") || sessionStorage.getItem("mab-token");
    const response = await fetch(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `请求失败：${response.status}`);
    return result;
  }
  function show(message, failed = false) { status.textContent = message; status.className = failed ? "error" : ""; }
  async function load() {
    try {
      const [identities, plugins, config] = await Promise.all([request("/api/plugins/aun/identities"), request("/api/plugins"), request("/api/plugins/aun/config")]);
      agents = (plugins.plugins || []).filter((plugin) => plugin.type === "agent");
      createForm.elements.ownerAid.value = config.owner_aid || "";
      await Promise.all(agents.map(async (agent) => { agent.configAid = (await request(`/api/plugins/${encodeURIComponent(agent.id)}/config`)).aid || ""; }));
      const target = configForm.elements.agent_plugin;
      target.replaceChildren(new Option("默认 Agent", ""), ...agents.map((agent) => new Option(agent.displayName || agent.id, agent.id)));
      target.value = config.agent_plugin || "";
      for (const key of ["allow_from", "aun_path"]) configForm.elements[key].value = config[key] || "";
      configForm.elements.encryption_seed.value = "";
      list.replaceChildren();
      for (const [label, values] of [["EvolCore · 已连接", identities.groups.evolcore || []], ["本工程 · 已连接", identities.groups.muAgentBridge || []]]) {
        for (const aid of values) {
          const row = document.createElement("tr");
          const bound = identities.bindings?.[aid] || agents.find((agent) => agent.id && agent.configAid === aid)?.id || "";
          for (const value of [aid, label, bound || "未关联"]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
          const cell = document.createElement("td"); const select = document.createElement("select"); select.setAttribute("aria-label", `${aid} 关联 Agent`);
          select.append(new Option("选择 Agent", ""), ...agents.map((agent) => new Option(agent.displayName || agent.id, agent.id)));
          select.value = bound; select.onchange = () => { if (select.value) void bind(aid, select.value); };
          cell.append(select); row.append(cell); list.append(row);
        }
      }
      if (!list.children.length) { const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = 4; cell.textContent = "暂无已连接 AID"; row.append(cell); list.append(row); }
      show(`${(identities.groups.evolcore || []).length + (identities.groups.muAgentBridge || []).length} 个已连接 AID`);
    } catch (error) { show(String(error), true); }
  }
  async function bind(aid, pluginId) {
    try {
      const previous = await request(`/api/plugins/${encodeURIComponent(pluginId)}/config`);
      await request(`/api/plugins/${encodeURIComponent(pluginId)}/config`, "PATCH", { aid });
      try { await request("/api/plugins/aun/bind", "POST", { aid, pluginId, port: Number(location.port) }); }
      catch (error) { await request(`/api/plugins/${encodeURIComponent(pluginId)}/config`, "PATCH", { aid: previous.aid || "" }); throw error; }
      await load(); show(`${aid} 已关联 ${pluginId}`);
    } catch (error) { show(`关联失败：${String(error)}`, true); }
  }
  createForm.onsubmit = (event) => { event.preventDefault(); const aid = createForm.elements.aid.value.trim(); const owner = createForm.elements.ownerAid.value.trim();
    void request("/api/plugins/aun/aid", "POST", { aid, ownerAid: owner }).then((result) => load().then(() => show(result.status === "等待 Owner 确认" ? `${aid} 等待 Owner 确认` : `${aid} 已创建`))).catch((error) => show(String(error), true));
  };
  configForm.onsubmit = (event) => { event.preventDefault(); const changes = { agent_plugin: configForm.elements.agent_plugin.value, allow_from: configForm.elements.allow_from.value, aun_path: configForm.elements.aun_path.value };
    if (configForm.elements.encryption_seed.value) changes.encryption_seed = configForm.elements.encryption_seed.value;
    void request("/api/plugins/aun/config", "PATCH", changes).then(() => show("配置已保存")).catch((error) => show(String(error), true));
  };
  find("#refresh").onclick = () => void load();
  void load();
})();
