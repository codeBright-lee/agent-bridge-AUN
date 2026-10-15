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
  function notify(title, message, failed = false) {
    show(message, failed);
    if (window.parent !== window) window.parent.postMessage({ type: "mab:operation-result", title, message, failed }, window.location.origin);
    else window.alert(`${title}\n${message}`);
  }
  const errorMessage = (error) => error instanceof Error ? error.message : String(error);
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
      await load(); notify("关联成功", `${aid} 已关联 ${pluginId}`);
    } catch (error) { notify("关联失败", errorMessage(error), true); }
  }
  createForm.onsubmit = (event) => { event.preventDefault(); const aid = createForm.elements.aid.value.trim(); const owner = createForm.elements.ownerAid.value.trim();
    show("正在创建 AID 并连接，请稍候……");
    void request("/api/plugins/aun/aid", "POST", { aid, ownerAid: owner }).then((result) => {
      const failed = result.connection === "degraded";
      const message = failed ? `${aid} 已创建，但连接失败：${result.connectionError || "未提供连接失败原因，请查看运行日志"}\n身份已经保存在本地，请勿重复注册。`
        : result.status === "等待 Owner 确认" ? `${aid} 等待 Owner 确认` : `${aid} 已创建并连接`;
      notify(failed ? "AID 创建完成，连接失败" : "AID 创建结果", message, failed);
      return load();
    }).catch((error) => notify("创建 AID 失败", errorMessage(error), true));
  };
  configForm.onsubmit = (event) => { event.preventDefault(); const changes = { agent_plugin: configForm.elements.agent_plugin.value, allow_from: configForm.elements.allow_from.value, aun_path: configForm.elements.aun_path.value };
    if (configForm.elements.encryption_seed.value) changes.encryption_seed = configForm.elements.encryption_seed.value;
    void request("/api/plugins/aun/settings", "POST", changes).then(() => request("/api/plugins/aun/reload", "POST")).then(() => load()).then(() => notify("保存成功", "配置已保存")).catch((error) => notify("保存配置失败", errorMessage(error), true));
  };
  find("#refresh").onclick = () => void load();
  void load();
  setInterval(() => { if (!document.hidden) void load(false); }, 10_000);
})();
