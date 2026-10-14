(() => {
  const find = (selector) => document.querySelector(selector);
  const status = find("#status");
  const list = find("#identities");
  const createForm = find("#create-form");
  const configForm = find("#config-form");
  let agents = [];
  let loading = false;

  async function request(path, method = "GET", body) {
    const token = localStorage.getItem("mab-login-token");
    const response = await fetch(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `请求失败：${response.status}`);
    return result;
  }
  function show(message, failed = false) { status.textContent = message; status.className = failed ? "error" : ""; }
  async function load(refreshForm = true) {
    if (loading) return;
    loading = true;
    try {
      const [identities, plugins, config] = await Promise.all([request("/api/plugins/aun/identities"), request("/api/plugins"), request("/api/plugins/aun/config")]);
      agents = (plugins.plugins || []).filter((plugin) => plugin.type === "agent");
      if (refreshForm) createForm.elements.ownerAid.value = config.owner_aid || "";
      await Promise.all(agents.map(async (agent) => { agent.configAid = (await request(`/api/plugins/${encodeURIComponent(agent.id)}/config`)).aid || ""; }));
      const target = configForm.elements.agent_plugin;
      if (refreshForm) {
        target.replaceChildren(new Option("默认 Agent", ""), ...agents.map((agent) => new Option(agent.displayName || agent.id, agent.id)));
        target.value = config.agent_plugin || "";
        for (const key of ["allow_from", "aun_path"]) configForm.elements[key].value = config[key] || "";
        configForm.elements.encryption_seed.value = "";
      }
      list.replaceChildren();
      const entries = [];
      const seen = new Set();
      for (const [group, label, values] of [[0, "本工程 · 已连接", identities.groups.muAgentBridge || []], [1, "EvolCore · 已连接", identities.groups.evolcore || []]]) {
        for (const aid of values) {
          if (seen.has(aid)) continue;
          seen.add(aid);
          entries.push({ aid, label, group, bound: identities.bindings?.[aid] || agents.find((agent) => agent.id && agent.configAid === aid)?.id || "", time: Date.parse(identities.bindingTimes?.[aid] || "") || 0 });
        }
      }
      entries.sort((a, b) => Number(Boolean(b.bound)) - Number(Boolean(a.bound)) || a.group - b.group || b.time - a.time || a.aid.localeCompare(b.aid));
      for (const { aid, label, bound } of entries) {
          const row = document.createElement("tr");
          for (const value of [aid, label, bound || "未关联"]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
          const cell = document.createElement("td"); const select = document.createElement("select"); select.setAttribute("aria-label", `${aid} 关联 Agent`);
          select.append(new Option("选择 Agent", ""), ...agents.map((agent) => new Option(agent.displayName || agent.id, agent.id)));
          select.value = bound; select.onchange = () => { if (select.value) void bind(aid, select.value); };
          cell.append(select); row.append(cell); list.append(row);
      }
      if (!list.children.length) { const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = 4; cell.textContent = "暂无已连接 AID"; row.append(cell); list.append(row); }
      show(`${entries.length} 个已连接 AID`);
    } catch (error) { show(String(error), true); }
    finally { loading = false; }
  }
  async function bind(aid, pluginId) {
    try {
      await request(`/api/plugins/${encodeURIComponent(pluginId)}/aid`, "PATCH", { aid });
      await load(); show(`${aid} 已关联 ${pluginId}`);
    } catch (error) { show(`关联失败：${String(error)}`, true); }
  }
  createForm.onsubmit = (event) => { event.preventDefault(); const aid = createForm.elements.aid.value.trim(); const owner = createForm.elements.ownerAid.value.trim();
    void request("/api/plugins/aun/aid", "POST", { aid, ownerAid: owner }).then((result) => load().then(() => show(result.status === "等待 Owner 确认" ? `${aid} 等待 Owner 确认` : `${aid} 已创建`))).catch((error) => show(String(error), true));
  };
  configForm.onsubmit = (event) => { event.preventDefault(); const changes = { agent_plugin: configForm.elements.agent_plugin.value, allow_from: configForm.elements.allow_from.value, aun_path: configForm.elements.aun_path.value };
    if (configForm.elements.encryption_seed.value) changes.encryption_seed = configForm.elements.encryption_seed.value;
    void request("/api/plugins/aun/settings", "POST", changes).then(() => request("/api/plugins/aun/reload", "POST")).then(() => load()).then(() => show("配置已保存")).catch((error) => show(String(error), true));
  };
  find("#refresh").onclick = () => void load();
  void load();
  setInterval(() => { if (!document.hidden) void load(false); }, 10_000);
})();
