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
      if (refreshForm) {
        configForm.elements.allow_from.value = config.allow_from?.split(",").some(value => value.trim() === "*") ? "" : config.allow_from || "";
        configForm.elements.aun_path.value = config.aun_path || "";
        configForm.elements.encryption_seed.value = "";
      }
      list.replaceChildren();
      const entries = [];
      const seen = new Set();
      for (const [group, label, values] of [[0, "本工程 · 已连接", identities.groups.muAgentBridge || []], [1, "EvolCore · 仅展示", identities.groups.evolcore || []]]) {
        for (const aid of values) {
          if (seen.has(aid)) continue;
          seen.add(aid);
          entries.push({ aid, label, group, bound: identities.bindings?.[aid] || "", time: Date.parse(identities.bindingTimes?.[aid] || "") || 0 });
        }
      }
      entries.sort((a, b) => Number(Boolean(b.bound)) - Number(Boolean(a.bound)) || a.group - b.group || b.time - a.time || a.aid.localeCompare(b.aid));
      for (const { aid, label, bound, group } of entries) {
          const row = document.createElement("tr");
          for (const value of [aid, label, bound || "未关联"]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
          const cell = document.createElement("td");
          if (group === 1) {
            cell.textContent = "EvolCore 来源身份不能关联";
            row.append(cell); list.append(row); continue;
          }
          const select = document.createElement("select"); select.setAttribute("aria-label", `${aid} 关联 Agent`);
          select.append(new Option("选择 Agent", ""), ...agents.map((agent) => new Option(agent.displayName || agent.id, agent.id)));
          select.value = bound; select.onchange = () => { if (select.value) void bind(aid, select.value); else if (bound) void unbind(aid); };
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
  async function unbind(aid) {
    try {
      await request("/api/plugins/aun/unbind", "POST", { aid });
      await load(); notify("解除关联成功", `${aid} 已解除关联`);
    } catch (error) { notify("解除关联失败", errorMessage(error), true); }
  }
  createForm.onsubmit = (event) => { event.preventDefault(); const aid = createForm.elements.aid.value.trim(); const owner = createForm.elements.ownerAid.value.trim();
    show("正在创建 AID 并连接，请稍候……");
    void request("/api/plugins/aun/aid", "POST", { aid, ownerAid: owner }).then((result) => {
      const failed = result.connection === "degraded";
      const pending = result.status === "等待 Owner 确认";
      const directoryFailed = !pending && result.directorySync?.status === "not_synced";
      const message = [
        failed ? `${aid} 已创建，但连接失败：${result.connectionError || "未提供连接失败原因，请查看运行日志"}\n身份已经保存在本地，请勿重复注册。`
          : `${aid} 已创建并连接`,
        pending ? "关联请求已发送，等待 Owner 确认；确认前暂不加入通信名录，请勿重复创建 AID。"
          : directoryFailed ? `Owner 名录未同步：${result.directorySync.error || "原因未知"}`
          : result.directorySync?.status === "synced" ? "已加入 Owner 名录，个人助理可按默认权限使用该联系人。" : "Owner 名录同步状态未知，请查看运行日志。",
      ].join("\n");
      notify(failed || directoryFailed ? "AID 创建完成，部分步骤失败" : pending ? "等待 Owner 确认" : "AID 创建结果", message, failed || directoryFailed);
      return load();
    }).catch((error) => notify("创建 AID 失败", errorMessage(error), true));
  };
  configForm.onsubmit = (event) => { event.preventDefault(); const changes = { allow_from: configForm.elements.allow_from.value, aun_path: configForm.elements.aun_path.value };
    if (configForm.elements.encryption_seed.value) changes.encryption_seed = configForm.elements.encryption_seed.value;
    void request("/api/plugins/aun/settings", "POST", changes).then(() => request("/api/plugins/aun/reload", "POST")).then(() => load()).then(() => notify("保存成功", "配置已保存")).catch((error) => notify("保存配置失败", errorMessage(error), true));
  };
  find("#refresh").onclick = () => void load();
  void load();
  setInterval(() => { if (!document.hidden) void load(false); }, 10_000);
})();
