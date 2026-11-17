(() => {
  const find = (selector) => document.querySelector(selector);
  const form = find("#bridge-form");
  const bridgeSelect = find("#bridge-aid");
  const callerInput = find("#caller-aid");
  const bindingState = find("#binding-state");
  const bindFields = find("#bind-fields");
  const bindButton = find("#bind");
  const boundActions = find("#bound-actions");
  const unbindButton = find("#unbind");
  const invitationPanel = find("#bridge-invitation");
  const instructions = find("#bridge-instructions");
  const copyButton = find("#copy-instructions");
  const login = find("#bridge-login");
  if (!localStorage.getItem("mab-login-token")) login.hidden = false;

  const aidPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;
  const timeValue = value => typeof value === "number" ? value : Date.parse(value);
  let connectedManagers = [];
  let records = [];
  let currentBinding;
  let managerReady = false;
  let managerAllowedPeers = [];
  let bridgeLoading = false;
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

  function boundRecord(aid) {
    const active = records.filter(record => record.bridgeAid === aid && record.bindingState === "bound");
    active.sort((a, b) => recordTime(b) - recordTime(a));
    const record = active[0];
    if (!record) return undefined;
    const hasBindingAddedPeer = records.some(item => item.callerAid === record.callerAid && item.addedPeer === true);
    return { ...record, independentPeer: record.independentPeer || managerAllowedPeers.includes(record.callerAid) && !hasBindingAddedPeer };
  }

  function renderBinding() {
    const aid = bridgeSelect.value;
    const available = connectedManagers.includes(aid);
    currentBinding = available ? boundRecord(aid) : undefined;
    if (invitationBridgeAid && (!available || currentBinding || invitationBridgeAid !== aid)) clearInvitation();
    bindingState.textContent = available ? currentBinding ? "已绑定" : "未绑定" : "无可用 Bridge AID";
    find("#bound-caller").textContent = currentBinding?.callerAid || "";
    boundActions.hidden = !currentBinding;
    bindFields.hidden = !available || Boolean(currentBinding);
    bindButton.disabled = !managerReady || bridgeBusy || Boolean(invitation && invitationBridgeAid === aid);
    unbindButton.disabled = bridgeBusy;
  }

  async function load() {
    if (bridgeLoading) return false;
    bridgeLoading = true;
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
      else feedback("");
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
    } finally { bridgeLoading = false; }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (bridgeBusy) return;
    const self = bridgeSelect.value;
    const caller = callerInput.value.trim();
    if (!connectedManagers.includes(self)) { feedback("请先选择有效的 Bridge AID。", true); return; }
    if (!managerReady) { feedback("manager 未就绪，无法绑定。", true); return; }
    if (invitation && invitationBridgeAid === self && timeValue(invitation.expiresAt) > Date.now()) { feedback("当前 Bridge 的绑定说明已生成，请先交给管家执行。", true); return; }
    if (!caller) { feedback("上级管家 AID 必填。", true); return; }
    if (!aidPattern.test(caller)) { feedback("上级管家 AID 格式无效。", true); return; }
    bridgeBusy = true;
    renderBinding();
    try {
      const result = await command(["pair", "create", "--self", self, "--caller", caller]);
      if (!result?.invitation || typeof result.temporarySkill !== "string") throw new Error("后台未返回完整的绑定说明。");
      invitation = result.invitation;
      invitationBridgeAid = self;
      instructions.value = result.temporarySkill;
      find("#bridge-expiry").textContent = `绑定说明有效至：${new Date(timeValue(invitation.expiresAt)).toLocaleString("zh-CN")}`;
      invitationPanel.hidden = false;
      feedback(`已为 ${caller} 生成绑定说明，复制后交给该管家 Agent 执行。`, false, "绑定说明已生成");
    } catch (error) { feedback(error instanceof Error ? error.message : String(error), true, "生成绑定说明失败"); }
    finally { bridgeBusy = false; renderBinding(); }
  };

  unbindButton.onclick = async () => {
    if (bridgeBusy || !currentBinding) return;
    const independent = currentBinding.independentPeer;
    const warning = independent ? "该管家还有独立的来源授权，解绑不会移除该授权。" : "解绑后将拒绝新的 Bridge 调用。";
    if (!window.confirm(`确认解绑 ${currentBinding.callerAid} 与 ${currentBinding.bridgeAid}？${warning}在途任务不会自动取消。`)) return;
    bridgeBusy = true;
    renderBinding();
    try {
      const result = await command(["pair", "unbind", currentBinding.bindingId || currentBinding.invitationId]);
      bridgeBusy = false;
      await load();
      feedback(result?.managerStopped === true ? "已解绑；manager 已停止，请查看日志并恢复服务。" : "已解绑。", false, "解绑完成");
    } catch (error) { feedback(error instanceof Error ? error.message : String(error), true, "解绑失败"); }
    finally { bridgeBusy = false; renderBinding(); }
  };

  bridgeSelect.onchange = () => {
    clearInvitation();
    callerInput.value = "";
    feedback("");
    renderBinding();
  };

  copyButton.onclick = async () => {
    if (!invitation || invitationBridgeAid !== bridgeSelect.value || timeValue(invitation.expiresAt) <= Date.now()) {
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

  find("#refresh").onclick = () => void load();
  window.onpagehide = clearInvitation;
  void load();
  setInterval(() => { if (!document.hidden) void load(); }, 10_000);
})();
