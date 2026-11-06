(() => {
  const find = (selector) => document.querySelector(selector);
  const status = find("#status");
  const list = find("#identities");
  const createForm = find("#create-form");
  const configForm = find("#config-form");
  const abilityList = find("#abilities");
  const pendingList = find("#ability-pending");
  const abilityRows = new Map();
  let pendingSnapshot;
  let pendingRows = [];
  let confirming = false;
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
      for (const [group, label, values] of [[0, "本工程 · 已连接", identities.groups.muAgentBridge || []], [1, "EvolCore · 已连接", identities.groups.evolcore || []]]) {
        for (const aid of values) {
          if (seen.has(aid)) continue;
          seen.add(aid);
          entries.push({ aid, label, group, bound: identities.bindings?.[aid] || "", time: Date.parse(identities.bindingTimes?.[aid] || "") || 0 });
        }
      }
      entries.sort((a, b) => Number(Boolean(b.bound)) - Number(Boolean(a.bound)) || a.group - b.group || b.time - a.time || a.aid.localeCompare(b.aid));
      for (const { aid, label, bound } of entries) {
          const row = document.createElement("tr");
          for (const value of [aid, label, bound || "未关联"]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
          const cell = document.createElement("td"); const select = document.createElement("select"); select.setAttribute("aria-label", `${aid} 关联 Agent`);
          select.append(new Option("选择 Agent", ""), ...agents.map((agent) => new Option(agent.displayName || agent.id, agent.id)));
          select.value = bound; select.onchange = () => { if (select.value) void bind(aid, select.value); else if (bound) void unbind(aid); };
          cell.append(select); row.append(cell); list.append(row);
      }
      if (!list.children.length) { const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = 4; cell.textContent = "暂无已连接 AID"; row.append(cell); list.append(row); }
      await loadAbilities(refreshForm);
      await loadPending();
      show(`${entries.length} 个已连接 AID`);
    } catch (error) { show(String(error), true); }
    finally { loading = false; }
  }
  function emptyRow(list, columns, message) {
    const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = columns; cell.textContent = message; row.append(cell); list.replaceChildren(row);
  }
  function ownerVerified(aid) {
    const state = abilityRows.get(aid);
    return Boolean(state?.item.ownerVerified && !state.challengeBusy && state.owner.value.trim() === state.item.ownerAid);
  }
  async function loadAbilities(refresh = true) {
    const { abilities } = await request("/api/plugins/aun/abilities");
    if (refresh) abilityRows.clear();
    for (const [aid, item] of Object.entries(abilities || {})) {
      const existing = abilityRows.get(aid);
      if (existing) { existing.item = item; existing.sync(); continue; }
      const row = document.createElement("tr");
      for (const value of [aid, `${item.agent} / ${item.pluginVersion || "版本未知"}`]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
      const ownerCell = document.createElement("td"); ownerCell.className = "ability-owner";
      const owner = document.createElement("input"); owner.type = "text"; owner.value = item.ownerAid || ""; owner.placeholder = "明确指定 Owner AID"; owner.setAttribute("aria-label", `${aid} 宿主委托 Owner AID`);
      const challenge = document.createElement("button"); challenge.type = "button"; challenge.textContent = "发送 Owner 确认通知";
      const proof = document.createElement("p"); proof.setAttribute("role", "status");
      ownerCell.append(owner, challenge, proof); row.append(ownerCell);
      const choices = document.createElement("td");
      choices.className = "ability-options";
      for (const definition of item.definitions || []) {
        const label = document.createElement("label"); const input = document.createElement("input"); input.type = "checkbox"; input.value = definition.path; input.checked = (item.selected || []).includes(definition.path);
        label.append(input, document.createTextNode(`${definition.name}（${definition.path}）`)); label.title = definition.summary; choices.append(label);
      }
      if (!choices.children.length) choices.textContent = "关联插件未就绪或没有声明能力";
      if (item.reason) { const reason = document.createElement("p"); reason.textContent = item.reason; choices.append(reason); }
      const actions = document.createElement("td");
      const save = document.createElement("button"); save.type = "button"; save.textContent = "保存发布";
      const revoke = document.createElement("button"); revoke.type = "button"; revoke.textContent = "撤销发布";
      const state = { row, owner, item, busy: false, challengeBusy: false, challengeExpiresAt: 0, sync: () => {
        const verified = ownerVerified(aid);
        save.disabled = state.busy || !state.item.publishAvailable || !verified;
        save.title = verified ? state.item.reason || "保存当前选择的能力" : "请先验证当前管理会话的宿主委托 Owner";
        revoke.disabled = state.busy || !state.item.published;
        challenge.disabled = state.challengeBusy || !owner.value.trim();
        proof.textContent = verified ? "当前 Owner 已验证；每次调用仍须单独批准。" : state.challengeExpiresAt > Date.now() && owner.value.trim() === state.item.ownerAid ? `验证通知已通过 AUN 发送给指定 Owner，请直接回复“确认”；截止：${new Date(state.challengeExpiresAt).toLocaleString()}` : "当前 Owner 未验证，请发送确认通知。";
      } };
      abilityRows.set(aid, state);
      owner.oninput = () => { state.sync(); for (const pending of pendingRows) pending.sync(); };
      challenge.onclick = async () => {
        if (state.challengeBusy || !owner.value.trim()) return;
        const ownerAid = owner.value.trim();
        state.challengeBusy = true;
        state.item = { ...state.item, ownerVerified: false, publishAvailable: false };
        state.sync(); for (const pending of pendingRows) pending.sync();
        try {
          const result = await request("/api/plugins/aun/abilities/owner-challenge", "POST", { aid, ownerAid });
          state.item = { ...state.item, ownerAid, ownerVerified: Boolean(result.alreadyVerified), publishAvailable: Boolean(result.alreadyVerified) };
          state.challengeExpiresAt = result.alreadyVerified ? 0 : result.expiresAt;
          notify("Owner 确认通知结果", result.alreadyVerified ? `${ownerAid} 已完成验证，无需重复确认。` : `加密确认通知已通过 AUN 发送给 ${ownerAid}。请直接回复“确认”；仅验证 Owner 身份，不会执行能力。`);
        } catch (error) { notify("Owner 验证发送失败", errorMessage(error), true); }
        finally { state.challengeBusy = false; state.sync(); for (const pending of pendingRows) pending.sync(); }
      };
      const publish = async (paths) => {
        if (state.busy) return;
        if (paths.length && (!ownerVerified(aid) || !state.item.publishAvailable)) { notify("能力发布失败", "请先验证当前管理会话的宿主委托 Owner", true); return; }
        state.busy = true; state.sync();
        try { await request("/api/plugins/aun/abilities/publish", "POST", { aid, paths }); await loadAbilities(); notify("能力发布结果", paths.length ? `${aid} 已更新能力索引` : `${aid} 已撤销本通道发布的能力`); }
        catch (error) { notify("能力发布失败", errorMessage(error), true); }
        finally { state.busy = false; state.sync(); }
      };
      save.onclick = () => void publish([...choices.querySelectorAll("input:checked")].map(input => input.value));
      revoke.onclick = () => void publish([]);
      actions.append(save, revoke); row.append(choices, actions); state.sync();
    }
    for (const aid of abilityRows.keys()) if (!Object.hasOwn(abilities || {}, aid)) abilityRows.delete(aid);
    const rows = [...abilityRows.values()].map(state => state.row);
    if (refresh || rows.length !== abilityList.children.length || rows.some((row, index) => row !== abilityList.children[index])) abilityList.replaceChildren(...rows);
    if (!abilityList.children.length) emptyRow(abilityList, 5, "暂无关联 Agent 的 AID");
    for (const pending of pendingRows) pending.sync();
  }
  async function loadPending(force = false) {
    const interacting = () => confirming || (!force && document.activeElement && pendingList.contains(document.activeElement));
    if (interacting()) return;
    const { operations = [] } = await request("/api/plugins/aun/abilities/pending");
    if (interacting()) return;
    const snapshot = JSON.stringify(operations);
    if (snapshot === pendingSnapshot) { for (const pending of pendingRows) pending.sync(); return; }
    pendingSnapshot = snapshot; pendingRows = []; pendingList.replaceChildren();
    for (const entry of operations) {
      const row = document.createElement("tr");
      const cell = (text, pre = false) => { const td = document.createElement("td"); const content = pre ? document.createElement("pre") : td; content.textContent = text; if (pre) td.append(content); row.append(td); return td; };
      cell(entry.providerAid); cell(entry.authenticatedCaller);
      cell(`operation_id: ${entry.operationId}\nkey: ${entry.key}\nconfirmationFingerprint: ${entry.confirmationFingerprint}`, true);
      cell(`path: ${entry.path}\ndefinition_id: ${entry.definitionId}`, true);
      cell(JSON.stringify(entry.params, null, 2), true);
      const details = cell(""); const contract = document.createElement("pre"); contract.textContent = `effects: ${JSON.stringify(entry.effects)}\n执行目标: ${JSON.stringify(entry.executionTarget, null, 2)}\nOwner 审批截止时间: ${new Date(entry.confirmationExpiresAt).toLocaleString()} (${entry.confirmationExpiresAt})\n调用最晚启动时间: ${new Date(entry.expiresAt).toLocaleString()} (${entry.expiresAt})\n状态: ${entry.state}`; details.append(contract);
      const expiry = document.createElement("p"); details.append(expiry);
      const actions = cell(""); const proof = document.createElement("p");
      const approve = document.createElement("button"); approve.type = "button"; approve.textContent = "批准一次";
      const reject = document.createElement("button"); reject.type = "button"; reject.textContent = "拒绝";
      const pending = { sync: () => {
        const verified = ownerVerified(entry.providerAid);
        const confirmationExpired = !Number.isFinite(entry.confirmationExpiresAt) || entry.confirmationExpiresAt <= Date.now();
        const messageExpired = !Number.isFinite(entry.expiresAt) || entry.expiresAt <= Date.now();
        const unavailable = confirming || !verified || entry.state !== "pending_confirmation";
        approve.disabled = unavailable || confirmationExpired || messageExpired; reject.disabled = unavailable || confirmationExpired;
        expiry.textContent = confirmationExpired ? "Owner 审批申请已过期" : messageExpired ? "调用已超过最晚启动时间；不能再执行，但仍可拒绝" : "可在调用截止前批准一次；审批记录最长保留 12 小时";
        proof.textContent = verified ? "当前会话的 Owner 已验证" : "此 Provider 的 Owner 未验证，请先验证 Owner";
      } };
      const confirm = async (approved) => {
        pending.sync();
        if (confirming || (approved ? approve.disabled : reject.disabled)) return;
        confirming = true; for (const item of pendingRows) item.sync();
        try {
          const result = await request("/api/plugins/aun/abilities/confirm", "POST", { key: entry.key, confirmationFingerprint: entry.confirmationFingerprint, approved });
          notify("能力确认结果", `状态：${result.state}\n${result.result ? JSON.stringify(result.result, null, 2) : ""}\n${result.delivered ? "结果已回投调用方" : "结果尚未送达调用方；不会自动重复执行"}`, result.state === "failed" || result.state === "unknown" || result.delivered === false);
        } catch (error) { notify("能力确认失败", errorMessage(error), true); }
        finally { confirming = false; for (const item of pendingRows) item.sync(); }
        try { await loadPending(true); } catch (error) { show(`待确认列表刷新失败：${errorMessage(error)}`, true); }
      };
      approve.onclick = () => void confirm(true); reject.onclick = () => void confirm(false);
      actions.append(proof, approve, reject); pendingRows.push(pending); pending.sync(); pendingList.append(row);
    }
    if (!pendingList.children.length) emptyRow(pendingList, 7, "暂无待确认的能力调用");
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
      const directoryFailed = result.directorySync?.status === "not_synced";
      const message = [
        failed ? `${aid} 已创建，但连接失败：${result.connectionError || "未提供连接失败原因，请查看运行日志"}\n身份已经保存在本地，请勿重复注册。`
          : result.status === "等待 Owner 确认" ? `${aid} 等待 Owner 确认` : `${aid} 已创建并连接`,
        directoryFailed ? `Owner 名录未同步：${result.directorySync.error || "原因未知"}`
          : result.directorySync?.status === "synced" ? "已加入 Owner 名录，个人助理可按默认权限使用该联系人。" : "Owner 名录同步状态未知，请查看运行日志。",
      ].join("\n");
      notify(failed || directoryFailed ? "AID 创建完成，部分步骤失败" : "AID 创建结果", message, failed || directoryFailed);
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
