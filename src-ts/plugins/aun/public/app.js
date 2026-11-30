(() => {
  const find = (selector) => document.querySelector(selector);
  const aidDomains = ["agentid.cn", "evolagent.cn", "agentid.pub"];
  const aidPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;
  function readAid(input, domainSelect) {
    const value = input.value.trim();
    const domain = aidDomains.find(domain => value.endsWith(`.${domain}`));
    if (domain) { input.value = value.slice(0, -domain.length - 1); domainSelect.value = domain; }
    return !value || value.includes(".") ? value : `${value}.${domainSelect.value}`;
  }
  const bindingPage = window.location.hash === "#bridge-section";
  find("#settings-section").hidden = bindingPage;
  find("#bridge-section").hidden = !bindingPage;
  find("#aun-page").className = bindingPage ? "binding-page" : "";
  find("#page-title").textContent = bindingPage ? "管家绑定" : "AUN 身份";
  document.title = bindingPage ? "管家绑定" : "AUN 设置";
  window.onhashchange = () => window.location.reload();
  if (!bindingPage) {
    const status = find("#status");
    const list = find("#identities");
    const managerList = find("#manager-identities");
    const identityTabs = [["manager-tab", "manager-panel"], ["desktop-tab", "desktop-panel"]];
    function selectIdentityTab(selected, focus = false) {
      for (const [tabId, panelId] of identityTabs) {
        const active = tabId === selected;
        const tab = find(`#${tabId}`);
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        find(`#${panelId}`).hidden = !active;
        if (active && focus) tab.focus();
      }
    }
    identityTabs.forEach(([tabId], index) => {
      const tab = find(`#${tabId}`);
      tab.onclick = () => selectIdentityTab(tabId);
      tab.onkeydown = event => {
        const next = event.key === "Home" ? 0 : event.key === "End" ? identityTabs.length - 1
          : event.key === "ArrowRight" ? (index + 1) % identityTabs.length : event.key === "ArrowLeft" ? (index + identityTabs.length - 1) % identityTabs.length : -1;
        if (next < 0) return;
        event.preventDefault(); selectIdentityTab(identityTabs[next][0], true);
      };
    });
    const createForm = find("#create-form");
    const createDomain = find("#create-domain");
    const createAgent = find("#create-agent");
    createDomain.replaceChildren(...aidDomains.map(domain => new Option(`.${domain}`, domain)));
    createDomain.value = aidDomains[0];
    createForm.elements.aid.oninput = () => readAid(createForm.elements.aid, createDomain);
    let agents = [];
    let loading = false;

    async function request(path, method = "GET", body) {
      const token = localStorage.getItem("mab-login-token");
      const response = await fetch(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const result = await response.json();
      if (response.status === 401 || response.status === 403) {
        throw new Error(`${result.error || result.message || "管理会话不可用"}。请前往管理登录完成配对后重试。`);
      }
      if (!response.ok) throw Object.assign(new Error(result.error || result.message || `请求失败：${response.status}`), { code: result.code });
      return result;
    }
    function show(message, failed = false) { status.textContent = message; status.className = failed ? "error" : ""; }
    function notify(title, message, failed = false) {
      show(message, failed);
      if (window.parent !== window) window.parent.postMessage({ type: "mab:operation-result", title, message, failed }, window.location.origin);
      else window.alert(`${title}\n${message}`);
    }
    const errorMessage = (error) => error instanceof Error ? error.message : String(error);
    function agentOption(agent) {
      const status = agent.status === "ready" ? "已就绪" : agent.status === "disabled" ? "已停止" : agent.status === "failed" ? "启动失败" : agent.status || "未知状态";
      const option = new Option((agent.displayName || agent.id) + " · " + status, agent.id);
      option.disabled = agent.status !== "ready";
      return option;
    }
    function renderIdentities(target, entries, emptyMessage) {
      target.replaceChildren();
      for (const { aid, bound } of entries) {
        const row = document.createElement("tr");
        const agentName = agents.find(agent => agent.id === bound)?.displayName || bound || "未关联";
        for (const value of [aid, "本工程 · 已连接", agentName]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
        const cell = document.createElement("td");
        const select = document.createElement("select"); select.setAttribute("aria-label", `${aid} 关联 Agent`);
        select.append(new Option("选择 Agent", ""), ...agents.map(agentOption));
        select.value = bound; select.onchange = () => { if (select.value) void bind(aid, select.value); else if (bound) void unbind(aid); };
        cell.append(select); row.append(cell); target.append(row);
      }
      if (!entries.length) { const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = 4; cell.textContent = emptyMessage; row.append(cell); target.append(row); }
    }
    async function load(refreshForm = true) {
      if (loading) return;
      loading = true;
      try {
        const [identities, plugins, config] = await Promise.all([request("/api/plugins/aun/identities"), request("/api/plugins"), request("/api/plugins/aun/config")]);
        agents = (plugins.plugins || []).filter((plugin) => plugin.type === "agent").sort((a, b) => Number(b.id === "manager") - Number(a.id === "manager") || (a.displayName || a.id).localeCompare(b.displayName || b.id));
        const selectedAgent = createAgent.value;
        createAgent.replaceChildren(new Option("暂不关联", ""), ...agents.map(agentOption));
        if (agents.some(agent => agent.id === selectedAgent)) createAgent.value = selectedAgent;
        if (refreshForm) createForm.elements.ownerAid.value = config.owner_aid || "";
        const entries = [];
        const seen = new Set();
        for (const aid of identities.groups.muAgentBridge || []) {
          if (seen.has(aid)) continue;
          seen.add(aid);
          entries.push({ aid, bound: identities.bindings?.[aid] || "", time: Date.parse(identities.bindingTimes?.[aid] || "") || 0 });
        }
        entries.sort((a, b) => Number(Boolean(b.bound)) - Number(Boolean(a.bound)) || b.time - a.time || a.aid.localeCompare(b.aid));
        renderIdentities(managerList, entries.filter(entry => entry.bound === "manager"), "暂无已关联 Agent 管理员的 AID");
        renderIdentities(list, entries.filter(entry => entry.bound !== "manager"), "暂无桌面 Agent 或未关联的 AID");
        show(`${entries.length} 个已连接 AID`);
      } catch (error) { show(String(error), true); }
      finally { loading = false; }
    }
    async function bind(aid, pluginId) {
      try {
        if (agents.find(agent => agent.id === pluginId)?.status !== "ready") throw new Error("目标 Agent 尚未就绪，请先启动插件");
        await request(`/api/plugins/${encodeURIComponent(pluginId)}/aid`, "PATCH", { aid });
        await load(); notify("关联成功", `${aid} 已关联 ${pluginId}`);
      } catch (error) { notify("关联失败", errorMessage(error), true); }
    }
    async function unbind(aid) {
      try {
        try { await request("/api/plugins/aun/unbind", "POST", { aid }); }
        catch (error) {
          if (error.code !== "AUN_AID_BUSY") throw error;
          if (!window.confirm(`${aid} 正在处理消息。解除关联后将停止后续转发和回传，桌面原任务继续运行。是否仍要解除关联？`)) { await load(); return; }
          await request("/api/plugins/aun/unbind", "POST", { aid, force: true });
        }
        await load(); notify("解除关联成功", `${aid} 已解除关联`);
      } catch (error) { notify("解除关联失败", errorMessage(error), true); }
    }
    createForm.onsubmit = (event) => { event.preventDefault(); const aid = readAid(createForm.elements.aid, createDomain); const owner = createForm.elements.ownerAid.value.trim();
      if (!aidPattern.test(aid) || !aidDomains.some(domain => aid.endsWith(`.${domain}`))) { show("新 AID 格式无效，请填写名称并从列表中选择域名。", true); return; }
      show("正在创建 AID 并连接，请稍候……");
      const agentId = createAgent.value;
      if (agentId && agents.find(agent => agent.id === agentId)?.status !== "ready") { show("目标 Agent 尚未就绪，请先启动插件。", true); return; }
      void request("/api/plugins/aun/aid", "POST", { aid, ownerAid: owner }).then(async (result) => {
        const failed = result.connection === "degraded";
        const pending = result.status === "等待 Owner 确认";
        const directoryFailed = !pending && result.directorySync?.status === "not_synced";
        let bindingMessage = "";
        if (agentId && !failed && !pending) {
          try {
            await request("/api/plugins/" + encodeURIComponent(agentId) + "/aid", "PATCH", { aid });
            const current = await request("/api/plugins/aun/identities");
            if (current.bindings?.[aid] !== agentId) throw new Error("身份列表回读结果与所选 Agent 不一致");
            bindingMessage = "已关联 " + agentId;
          } catch (error) {
            await load();
            notify("AID 已创建但关联失败", aid + " 已创建；未确认关联到 " + agentId + "。" + errorMessage(error) + "。可在身份列表中重试关联。", true);
            return;
          }
        }
        const message = [
          failed ? `${aid} 已创建，但连接失败：${result.connectionError || "未提供连接失败原因，请查看运行日志"}\n身份已经保存在本地，请勿重复注册。`
            : `${aid} 已创建并连接`,
          pending ? "关联请求已发送，等待 Owner 确认；确认前暂不加入通信名录，请勿重复创建 AID。"
            : directoryFailed ? `Owner 名录未同步：${result.directorySync.error || "原因未知"}`
            : result.directorySync?.status === "synced" ? "已加入 Owner 名录，个人助理可按默认权限使用该联系人。" : "Owner 名录同步状态未知，请查看运行日志。",
          bindingMessage,
        ].filter(Boolean).join("\n");
        notify(failed || directoryFailed ? "AID 创建完成，部分步骤失败" : pending ? "等待 Owner 确认" : "AID 创建结果", message, failed || directoryFailed);
        return load();
      }).catch((error) => notify("创建 AID 失败", errorMessage(error), true));
    };
    find("#refresh").onclick = () => void load();
    void load();
    setInterval(() => { if (!document.hidden) void load(false); }, 10_000);
    return;
  }

  const form = find("#bridge-form");
  const bridgeSelect = find("#bridge-aid");
  const callerInput = find("#caller-aid");
  const callerDomain = find("#caller-domain");
  callerDomain.replaceChildren(...aidDomains.map(domain => new Option(`.${domain}`, domain)));
  callerDomain.value = aidDomains[0];
  const bindingState = find("#binding-state");
  const bindFields = find("#bind-fields");
  const bindButton = find("#bind");
  const boundActions = find("#bound-actions");
  const invitationPanel = find("#bridge-invitation");
  const instructions = find("#bridge-instructions");
  const copyButton = find("#copy-instructions");
  const unbindInstructionPanel = find("#bridge-unbind-instructions");
  const unbindInstructions = find("#bridge-unbind-text");
  const copyUnbindButton = find("#copy-unbind-instructions");
  const login = find("#bridge-login");
  const loginExpiry = localStorage.getItem("mab-login-expires-at");
  if (!localStorage.getItem("mab-login-token") || loginExpiry && Number(loginExpiry) <= Date.now()) login.hidden = false;

  const timeValue = value => typeof value === "number" ? value : Date.parse(value);
  let connectedManagers = [];
  let records = [];
  let currentBindings = [];
  let managerReady = false;
  let managerAllowedPeers = [];
  let bridgeLoading;
  let bridgeBusy = false;
  let invitation;
  let invitationBridgeAid = "";

  function feedback(message, failed = false, title) {
    const node = find("#bridge-feedback");
    node.textContent = message;
    node.className = failed ? "error" : "";
    if (title && window.parent !== window) window.parent.postMessage({ type: "mab:operation-result", title, message, failed }, window.location.origin);
  }

  async function request(path, method = "GET", body) {
    const token = localStorage.getItem("mab-login-token");
    const response = await fetch(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const result = await response.json();
    if (response.status === 401 || response.status === 403) {
      login.hidden = false;
      throw new Error(`${result.error || result.message || "管理会话不可用"}。请完成管理登录后重试。`);
    }
    if (!response.ok) throw new Error(result.error || result.message || `请求失败：${response.status}`);
    return result;
  }

  async function command(argv) {
    const result = await request("/api/plugins/aun/commands", "POST", { protocolVersion: 1, argv });
    if (result.ok === false) throw new Error(result.message || "命令执行失败");
    return result.data;
  }

  async function managementCommand(argv) {
    if (!login.hidden) {
      const { code } = await request("/api/pair-code");
      const session = await request("/api/pair", "POST", { code });
      if (!session.token) throw new Error("管理登录未返回有效会话，请前往管理登录后重试。");
      localStorage.setItem("mab-login-token", session.token);
      localStorage.setItem("mab-login-expires-at", String(session.expiresAt));
      login.hidden = true;
    }
    return command(argv);
  }

  function callerAid() {
    return readAid(callerInput, callerDomain);
  }

  function clearInvitation() {
    invitation = undefined;
    invitationBridgeAid = "";
    invitationPanel.hidden = true;
    instructions.value = "";
    find("#bridge-expiry").textContent = "";
  }

  function recordTime(record) {
    const value = Date.parse(record.boundAt || record.createdAt || "");
    return Number.isFinite(value) ? value : 0;
  }

  function boundRecords(aid) {
    const active = records.filter(record => record.bridgeAid === aid && record.bindingState === "bound");
    active.sort((a, b) => recordTime(b) - recordTime(a));
    return active.map(record => {
      const hasBindingAddedPeer = records.some(item => item.callerAid === record.callerAid && item.addedPeer === true);
      return { ...record, independentPeer: record.independentPeer || managerAllowedPeers.includes(record.callerAid) && !hasBindingAddedPeer };
    });
  }

  function renderBinding() {
    const aid = bridgeSelect.value;
    const available = connectedManagers.includes(aid);
    currentBindings = available ? boundRecords(aid) : [];
    if (invitationBridgeAid && (!available || invitationBridgeAid !== aid || currentBindings.some(record => record.callerAid === invitation?.expectedCallerAid))) clearInvitation();
    bindingState.textContent = available ? currentBindings.length ? `已绑定（${currentBindings.length} 位管家）` : "未绑定" : "无可用 Bridge AID";
    boundActions.replaceChildren();
    for (const binding of currentBindings) {
      const row = document.createElement("tr");
      const label = document.createElement("td"); label.textContent = binding.callerAid || "未知";
      const status = document.createElement("td"); status.textContent = "已绑定";
      const action = document.createElement("td");
      const button = document.createElement("button"); button.type = "button"; button.textContent = "解绑"; button.disabled = bridgeBusy;
      button.onclick = () => unbindBinding(binding);
      action.append(button); row.append(label, status, action); boundActions.append(row);
    }
    boundActions.hidden = currentBindings.length === 0;
    find("#binding-table").hidden = boundActions.hidden;
    bindFields.hidden = !available;
    bindButton.textContent = currentBindings.length ? "绑定新的管家" : "绑定";
    bindButton.disabled = !managerReady || bridgeBusy || Boolean(invitation && invitationBridgeAid === aid);
    callerInput.disabled = bridgeBusy;
    callerDomain.disabled = bridgeBusy;
    bridgeSelect.disabled = bridgeBusy || connectedManagers.length < 2;
    find("#refresh").disabled = bridgeBusy;
  }

  function load() {
    if (!bridgeLoading) bridgeLoading = refreshBinding().finally(() => { bridgeLoading = undefined; });
    return bridgeLoading;
  }

  async function refreshBinding() {
    try {
      const [identities, health, result, manager, plugins] = await Promise.all([
        request("/api/plugins/aun/identities"),
        command(["status"]),
        command(["pair", "list"]),
        request("/api/plugins/manager/config"),
        request("/api/plugins"),
      ]);
      const connected = health?.details?.aids;
      if (!Array.isArray(connected)) throw new Error("无法验证 AUN 连接状态，请刷新后重试。");
      managerReady = plugins.plugins?.some(plugin => plugin.id === "manager" && plugin.status === "ready") === true;
      connectedManagers = (identities.groups?.muAgentBridge || []).filter(aid => identities.bindings?.[aid] === "manager" && connected.includes(aid));
      records = result?.records || [];
      managerAllowedPeers = manager.allowedPeers || [];
      const selected = bridgeSelect.value;
      bridgeSelect.replaceChildren(...(connectedManagers.length ? connectedManagers.map(aid => new Option(aid, aid)) : [new Option("未发现已连接且关联 manager 的 Bridge AID", "")]));
      bridgeSelect.value = connectedManagers.includes(selected) ? selected : connectedManagers[0] || "";
      bridgeSelect.disabled = connectedManagers.length < 2;
      renderBinding();
      if (!connectedManagers.length) feedback("没有可管理的 Bridge AID。");
      else if (!managerReady) feedback("manager 未就绪，当前不能执行绑定；请查看运行日志。", true);
      else if (invitation && timeValue(invitation.expiresAt) <= Date.now()) { clearInvitation(); renderBinding(); }
      return true;
    } catch (error) {
      connectedManagers = [];
      records = [];
      managerAllowedPeers = [];
      managerReady = false;
      clearInvitation();
      bridgeSelect.replaceChildren(new Option("Bridge 状态不可用", ""));
      bridgeSelect.value = "";
      bridgeSelect.disabled = true;
      renderBinding();
      feedback(error instanceof Error ? error.message : String(error), true);
      return false;
    }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (bridgeBusy) return;
    const self = bridgeSelect.value;
    const caller = callerAid();
    if (!connectedManagers.includes(self)) { feedback("请先选择有效的 Bridge AID。", true); return; }
    if (!managerReady) { feedback("manager 未就绪，无法绑定。", true); return; }
    if (invitation && invitationBridgeAid === self && invitation.expectedCallerAid === caller && timeValue(invitation.expiresAt) > Date.now()) { feedback("当前 Bridge 的绑定说明已生成，请先交给管家执行。", true); return; }
    if (!caller) { feedback("上级管家 AID 必填。", true); return; }
    if (!aidPattern.test(caller) || !aidDomains.some(domain => caller.endsWith(`.${domain}`))) { feedback("上级管家 AID 格式无效，请填写名称并从列表中选择域名。", true); return; }
    if (!login.hidden && !window.confirm(`确认使用本机配置码完成管理登录，并为 ${caller} 生成绑定说明？远程访问请先通过管理登录入口配对。`)) return;
    bridgeBusy = true;
    feedback("");
    renderBinding();
    try {
      await bridgeLoading;
      const latest = await command(["pair", "list", "--self", self]);
      if (latest?.records?.some(record => record.bridgeAid === self && record.bindingState === "bound" && record.callerAid === caller)) {
        await load();
        throw new Error("此管家已绑定，请先解绑后再生成重复邀请。");
      }
      for (const record of latest?.records || []) {
        if (record.bridgeAid === self && record.bindingState === "created") await managementCommand(["pair", "reject", record.invitationId]);
      }
      clearInvitation();
      const result = await managementCommand(["pair", "create", "--self", self, "--caller", caller]);
      if (!result?.invitation || typeof result.temporarySkill !== "string") throw new Error("后台未返回完整的绑定说明。");
      if (result.invitation.expectedCallerAid !== caller || result.invitation.bridgeAid !== self) throw new Error("后台返回的绑定对象与当前输入不一致，请刷新核实。");
      invitation = result.invitation;
      invitationBridgeAid = self;
      instructions.value = result.temporarySkill;
      find("#bridge-expiry").textContent = `绑定说明有效至：${new Date(timeValue(invitation.expiresAt)).toLocaleString("zh-CN")}`;
      invitationPanel.hidden = false;
      feedback(`已为 ${caller} 生成绑定说明，复制后交给该管家 Agent 执行。`, false, "绑定说明已生成");
    } catch (error) { feedback(error instanceof Error ? error.message : String(error), true, "生成绑定说明失败"); }
    finally { bridgeBusy = false; renderBinding(); }
  };

  async function unbindBinding(binding) {
    if (bridgeBusy) return;
    const independent = binding.independentPeer;
    const warning = independent ? "该管家还有独立的来源授权，解绑不会移除该授权。" : "解绑后将拒绝新的 Bridge 调用。";
    if (!window.confirm(`确认解绑 ${binding.callerAid} 与 ${binding.bridgeAid}？${warning}在途任务不会自动取消。${login.hidden ? "" : "将使用本机配置码完成管理登录后继续；远程访问请先通过管理登录入口配对。"}`)) return;
    bridgeBusy = true;
    unbindInstructionPanel.hidden = true;
    unbindInstructions.value = "";
    feedback("");
    renderBinding();
    try {
      await bridgeLoading;
      const result = await managementCommand(["pair", "unbind", binding.bindingId || binding.invitationId]);
      if (!await load()) throw new Error("解绑请求已执行，但最新状态读取失败，请刷新核实。");
      if (records.some(record => record.invitationId === binding.invitationId && record.bindingState === "bound")) throw new Error("后台仍返回已绑定，解绑结果未确认，请刷新核实。");
      if (typeof result?.cleanupInstruction !== "string" || !result.cleanupInstruction) throw new Error("解绑已执行，但后台未返回上级管家的技能清理说明，请检查绑定状态并联系管理员。");
      unbindInstructions.value = result.cleanupInstruction;
      unbindInstructionPanel.hidden = false;
      feedback(result?.managerStopped === true ? "已解绑；manager 已停止，请查看日志并恢复服务。" : "已解绑。", false, "解绑完成");
    } catch (error) {
      await load();
      feedback(error instanceof Error ? error.message : String(error), true, "解绑失败");
    }
    finally { bridgeBusy = false; renderBinding(); }
  }

  bridgeSelect.onchange = () => {
    clearInvitation();
    unbindInstructionPanel.hidden = true;
    unbindInstructions.value = "";
    callerInput.value = "";
    feedback("");
    renderBinding();
  };

  callerInput.oninput = callerDomain.onchange = () => {
    const caller = callerAid();
    if (invitation && invitation.expectedCallerAid !== caller) clearInvitation();
    unbindInstructionPanel.hidden = true;
    unbindInstructions.value = "";
    feedback("");
    renderBinding();
  };

  copyButton.onclick = async () => {
    if (!invitation || invitationBridgeAid !== bridgeSelect.value || invitation.expectedCallerAid !== callerAid() || timeValue(invitation.expiresAt) <= Date.now()) {
      clearInvitation();
      feedback("绑定说明已过期，请重新生成。", true);
      return;
    }
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(instructions.value);
      else { instructions.focus(); instructions.select(); if (!document.execCommand?.("copy")) throw new Error("已选中文本，请手动复制。"); }
      feedback("绑定说明已复制。", false, "复制完成");
    } catch (error) { feedback(error instanceof Error ? error.message : String(error), true, "复制失败"); }
  };

  copyUnbindButton.onclick = async () => {
    if (!unbindInstructions.value) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(unbindInstructions.value);
      else { unbindInstructions.focus(); unbindInstructions.select(); if (!document.execCommand?.("copy")) throw new Error("已选中文本，请手动复制。"); }
      feedback("技能清理说明已复制，可交给对应的上级管家执行。", false, "复制完成");
    } catch (error) { feedback(error instanceof Error ? error.message : String(error), true, "复制失败"); }
  };

  find("#refresh").onclick = () => { if (!bridgeBusy) { feedback(""); void load(); } };
  window.onpagehide = clearInvitation;
  void load();
  setInterval(() => { if (!document.hidden && !bridgeBusy) void load(); }, 10_000);
})();
