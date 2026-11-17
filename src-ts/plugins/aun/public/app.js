(() => {
  const find = (selector) => document.querySelector(selector);
  const status = find("#status");
  const list = find("#identities");
  const createForm = find("#create-form");
  const configForm = find("#config-form");
  const bridgeLogin = find("#bridge-login");
  if (bridgeLogin && !localStorage.getItem("mab-login-token")) bridgeLogin.hidden = false;
  let agents = [];
  let loading = false;

  async function request(path, method = "GET", body) {
    const token = localStorage.getItem("mab-login-token");
    const response = await fetch(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const result = await response.json();
    if (response.status === 401 || response.status === 403) {
      if (bridgeLogin) bridgeLogin.hidden = false;
      throw new Error(`${result.error || result.message || "管理会话不可用"}。请前往管理登录完成配对后重试。`);
    }
    if (!response.ok) throw new Error(result.error || result.message || `请求失败：${response.status}`);
    return result;
  }
  function show(message, failed = false) { status.textContent = message; status.className = failed ? "error" : ""; }
  function notify(title, message, failed = false) {
    show(message, failed);
    if (window.parent !== window) window.parent.postMessage({ type: "mab:operation-result", title, message, failed }, window.location.origin);
    else window.alert(`${title}\n${message}`);
  }
  const errorMessage = (error) => error instanceof Error ? error.message : String(error);
  const aidPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;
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
      managerCells.clear();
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
          if (bound === "manager") managerCells.set(aid, cell);
      }
      if (!list.children.length) { const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = 4; cell.textContent = "暂无已连接 AID"; row.append(cell); list.append(row); }
      show(`${entries.length} 个已连接 AID`);
      if (bridgeEnabled) await loadBridge(identities);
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
  const bridgeForm = find("#bridge-form");
  const bridgeEnabled = typeof window !== "undefined" && Boolean(bridgeForm?.elements?.self);
  const bridgeStatus = find("#bridge-status");
  let connectedManagers = [];
  let managerReady = false;
  const managerCells = new Map();
  let invitation;
  let invitationUrls = [];
  let skillUrls = [];
  let bridgeLoading = false;
  let bridgeBusy = false;
  const bridgeShow = (message, failed = false) => { bridgeStatus.textContent = message; bridgeStatus.className = failed ? "error" : ""; };
  const releaseUrls = (urls) => { for (const url of urls) URL.revokeObjectURL(url); urls.length = 0; };
  const timeValue = (value) => typeof value === "number" ? value : Date.parse(value);
  const timeText = (value) => Number.isFinite(timeValue(value)) ? new Date(timeValue(value)).toLocaleString("zh-CN") : "未提供";
  async function command(argv) {
    const result = await request("/api/plugins/aun/commands", "POST", { protocolVersion: 1, argv });
    if (result.ok === false) throw new Error(result.message || "命令执行失败");
    return result.data;
  }
  function fileLink(name, content, urls) {
    const link = document.createElement("a");
    link.textContent = name;
    link.download = name.split("/").pop();
    link.href = URL.createObjectURL(new Blob([content], { type: name.endsWith(".json") ? "application/json" : "text/markdown;charset=utf-8" }));
    urls.push(link.href);
    return link;
  }
  const desktopScope = (allowedAgents) => allowedAgents?.length ? allowedAgents.join("、") : "所有受支持的本机桌面（包括后续新增）";
  function permissions(record) {
    return `预期管家：${record.expectedCallerAid || "未指定"}\n认证管家：${record.callerAid || "尚未认证"}\nBridge：${record.bridgeAid}\nOwner：${record.ownerAid || "未提供"}\n桌面范围：${desktopScope(record.allowedAgents)}\n允许调用所示桌面、读取授权桌面的完整会话历史；${record.independentPeer ? "本绑定不新增身份创建与改绑权限，原手工管理权限继续保留。\n该管家已有手工管理授权，解绑后仍可访问；请通过原管理入口移除手工授权。" : "禁止新建身份、改绑身份。"}`;
  }
  async function decision(verb, record) {
    if (bridgeBusy) return;
    if (verb === "approve" && !window.confirm(`确认允许绑定？\n${permissions(record)}\n本操作不改变 Owner；管家仍需完成本地持久技能登记。`)) return;
    if (verb === "unbind" && !window.confirm(`确认解绑 ${record.callerAid} 对 ${record.bridgeAid} 的本次绑定？\n${record.independentPeer ? "该管家已有手工管理授权，解绑后仍可访问。" : "解绑后拒绝新任务。"}不取消已经在途的任务。`)) return;
    bridgeBusy = true;
    try {
      const result = await command(["pair", verb, verb === "unbind" ? record.bindingId || record.invitationId : record.invitationId]);
      if (!await loadBridge()) return;
      bridgeShow(verb === "approve" ? "Bridge 已授权，等待管家本地登记；尚未报告就绪。" : verb === "reject" ? "已取消邀请。" : `${result?.managerStopped === true ? "已解绑，manager 已停止；请先通过原管理入口配置真实管理来源并恢复服务，再重新生成邀请。" : "已解绑；同一 AID 可以重新生成邀请后重新绑定。"}在途任务不会自动取消。${record.independentPeer ? "该管家已有手工管理授权，解绑后仍可访问；请通过原管理入口移除手工授权。" : ""}`);
    } catch (error) { bridgeShow(errorMessage(error), true); }
    finally { bridgeBusy = false; }
  }
  function renderRecords(records) {
    const container = find("#bridge-records");
    releaseUrls(skillUrls);
    container.replaceChildren();
    for (const record of records) {
      const card = document.createElement("article"); card.className = "bridge-record";
      const state = record.bindingState;
      const deadline = state === "pending" ? record.confirmationExpiresAt : record.expiresAt;
      const expired = ["created", "pending"].includes(state) && timeValue(deadline) <= Date.now();
      const states = { created: record.preauthorized === true ? "已预授权，等待管家执行" : "等待管家申请", pending: record.preauthorized === true ? "已预授权，等待自动完成绑定" : "等待本机确认（旧邀请）", applying: "正在保存授权", bound: "Bridge 已授权", rejected: "邀请已取消", expired: "已过期", revoked: "已解绑", invalidated: "已失效", failed: "授权未完成" };
      const title = document.createElement("h3"); title.textContent = `${record.bridgeAlias || record.bridgeAid} · ${expired ? "已过期" : states[state] || "状态未知"}`;
      const details = document.createElement("pre"); details.textContent = `${permissions(record)}\n邀请 ID：${record.invitationId || record.id}\n申请 ID：${record.bindingRequestId || "尚未申请"}\n绑定 ID：${record.bindingId || "尚未授权"}`;
      card.append(title, details);
      if (record.reason) { const reason = document.createElement("p"); reason.textContent = record.reason; card.append(reason); }
      if (["created", "pending"].includes(state)) {
        const hint = document.createElement("p"); hint.textContent = record.preauthorized === true ? "已为预期管家作出授权决定；认证后自动完成绑定，无需回本机再次确认。" : "旧邀请：管家申请后仍需本机允许绑定，不会自动授权。";
        const expiry = document.createElement("p"); expiry.textContent = `${state === "pending" && record.preauthorized !== true ? "确认" : "邀请"}有效期至：${timeText(deadline)}${expired ? "（已过期，请重新生成邀请）" : ""}`;
        card.append(hint, expiry);
      }
      if (state === "revoked") { const hint = document.createElement("p"); hint.textContent = "同一 AID 可以重新生成邀请后重新绑定，旧邀请不会恢复。若上次解绑提示白名单清理未完成，请重试解绑清理。"; card.append(hint); }
      if (state === "bound") {
        const setup = document.createElement("p");
        setup.textContent = record.callerSetupStatus === "reported_ready" ? "管家已自报就绪；仍需通过真实调用验证，Bridge 未独立核验远端安装。" : "未报告就绪：Bridge 已授权，等待管家本地登记。";
        card.append(setup);
      }
      const actions = document.createElement("div"); actions.className = "bridge-actions";
      const button = (label, action) => { const element = document.createElement("button"); element.type = "button"; element.textContent = label; element.onclick = action; actions.append(element); };
      if (state === "pending" && record.preauthorized !== true && !expired) button("允许绑定", () => decision("approve", record));
      if (["created", "pending"].includes(state) && !expired) button("取消邀请", () => decision("reject", record));
      if (["bound", "applying", "failed", "invalidated"].includes(state)) button("解绑", () => decision("unbind", record));
      if (state === "revoked" && (record.addedPeer || record.addedContact)) button("重试解绑清理", () => decision("unbind", record));
      if (state === "bound") {
        const downloads = document.createElement("div"); downloads.className = "bridge-downloads";
        button("获取持久技能", async () => {
          try {
            const skill = await command(["pair", "skill", record.bindingId || record.id]);
            const names = ["SKILL.md", "references/connection.json", "references/catalog.json"];
            if (!skill?.files || names.some(name => typeof skill.files[name] !== "string")) throw new Error("后台未返回完整的三文件技能包");
            const oldUrls = downloads.querySelectorAll("a");
            for (const link of oldUrls) { URL.revokeObjectURL(link.href); skillUrls.splice(skillUrls.indexOf(link.href), 1); }
            downloads.replaceChildren();
            const hint = document.createElement("p"); hint.textContent = `技能：${skill.name}；模板版本：${skill.templateVersion}。按所示路径保存三个文件，再通过当前管家的原生持久技能接口导入、仅为当前 Agent 启用并刷新索引；本页面不会安装。catalog.json 是空模板，安装时须填入实际 /ablist --json 结果。`;
            downloads.append(hint, ...names.map(name => fileLink(name, skill.files[name], skillUrls)));
          } catch (error) { bridgeShow(errorMessage(error), true); }
        });
        card.append(downloads);
      }
      card.append(actions); container.append(card);
    }
    if (!records.length) container.textContent = "暂无绑定邀请或授权记录。";
  }
  function refreshInvitation() {
    if (!invitation) return;
    const expired = timeValue(invitation.expiresAt) <= Date.now();
    find("#bridge-target").textContent = `预期管家：${invitation.expectedCallerAid || "未指定"}；已为该目标预授权，认证后自动绑定，无需回本机再次确认。`;
    find("#bridge-expiry").textContent = expired ? "邀请已过期，请重新生成。" : `邀请有效期至：${timeText(invitation.expiresAt)}`;
    find("#bridge-copy").disabled = expired;
    find("#bridge-copy-command").disabled = expired;
    if (expired) {
      releaseUrls(invitationUrls);
      find("#bridge-temporary").removeAttribute("href");
      find("#bridge-qr").removeAttribute("src");
      find("#bridge-qr").hidden = true;
    }
  }
  function clearInvitation() {
    invitation = undefined;
    releaseUrls(invitationUrls);
    find("#bridge-invitation").hidden = true;
    find("#bridge-json").value = "";
    find("#bridge-command").value = "";
    find("#bridge-instructions").value = "";
    find("#bridge-qr").removeAttribute("src");
    find("#bridge-qr").hidden = true;
    find("#bridge-temporary").removeAttribute("href");
  }
  async function loadBridge(identities) {
    if (bridgeLoading) return false;
    bridgeLoading = true;
    try {
      const [identityData, health, result, manager, plugins] = await Promise.all([identities || request("/api/plugins/aun/identities"), command(["status"]), command(["pair", "list"]), request("/api/plugins/manager/config"), request("/api/plugins")]);
      const connected = health?.details?.aids;
      if (!Array.isArray(connected)) throw new Error("无法验证真实 AUN 连接，请刷新状态后重试。");
      managerReady = plugins.plugins?.some(plugin => plugin.id === "manager" && plugin.status === "ready") === true;
      connectedManagers = (identityData.groups?.muAgentBridge || []).filter(aid => identityData.bindings?.[aid] === "manager" && connected.includes(aid));
      renderManagerEntries();
      const previous = bridgeForm.elements.self.value;
      bridgeForm.elements.self.replaceChildren(new Option("选择 Bridge AID", ""), ...connectedManagers.map(aid => new Option(aid, aid)));
      bridgeForm.elements.self.value = connectedManagers.includes(previous) ? previous : connectedManagers[0] || "";
      find("#bridge-create").disabled = !connectedManagers.length || !managerReady;
      find("#bridge-scope").textContent = `当前授权桌面范围：${desktopScope(manager.allowedAgents)}。生成邀请即授权该管家调用所示桌面、读取授权桌面的完整会话历史；本绑定不新增新建身份、改绑身份权限，已有独立手工管理授权继续保留。`;
      const records = result?.records || [];
      renderRecords(records.map(record => ({ ...record, independentPeer: record.independentPeer || record.bindingState === "pending" && manager.allowedPeers?.includes(record.callerAid) && !records.some(existing => existing.callerAid === record.callerAid && existing.addedPeer) })));
      refreshInvitation();
      bridgeShow(!managerReady ? "manager 未就绪；请先通过原管理入口配置真实管理来源并恢复服务，再重新生成邀请。" : connectedManagers.length ? "授权并生成邀请后，复制绑定说明文本交给指定管家以自身已认证 AID 执行，自动完成绑定并继续登记长期技能。" : "请先连接本工程身份并关联 manager；只允许选择已连接的 manager 身份。");
      return true;
    } catch (error) { connectedManagers = []; renderManagerEntries(); find("#bridge-create").disabled = true; bridgeShow(errorMessage(error), true); return false; }
    finally { bridgeLoading = false; }
  }
  function renderManagerEntries() {
    for (const [aid, cell] of managerCells) {
      const select = cell.children[0];
      cell.replaceChildren(select);
      if (!connectedManagers.includes(aid)) continue;
      const link = document.createElement("a"); link.href = "#bridge-section"; link.textContent = "绑定管家";
      link.onclick = () => { bridgeForm.elements.self.value = aid; window.location.hash = "#bridge-section"; };
      cell.append(link);
    }
  }
  if (bridgeEnabled) {
    bridgeForm.onsubmit = async (event) => {
      event.preventDefault();
      if (bridgeBusy) return;
      if (!managerReady) { bridgeShow("manager 未就绪；请先通过原管理入口配置真实管理来源并恢复服务，再重新生成邀请。", true); return; }
      const self = bridgeForm.elements.self.value;
      const caller = bridgeForm.elements.caller.value.trim();
      if (!connectedManagers.includes(self)) { bridgeShow("请先选择已连接且关联 manager 的本工程身份。", true); return; }
      if (!caller) { bridgeShow("上级管家 AID 必填。", true); return; }
      if (!aidPattern.test(caller)) { bridgeShow("上级管家 AID 格式无效。", true); return; }
      bridgeBusy = true;
      clearInvitation();
      try {
        const result = await command(["pair", "create", "--self", self, "--caller", caller]);
        invitation = result.invitation;
        find("#bridge-json").value = JSON.stringify(invitation, null, 2);
        find("#bridge-command").value = result.command;
        find("#bridge-instructions").value = result.temporarySkill;
        const qr = find("#bridge-qr");
        qr.src = URL.createObjectURL(new Blob([result.qrSvg], { type: "image/svg+xml" })); invitationUrls.push(qr.src); qr.hidden = false;
        const temporary = fileLink("SKILL.md", result.temporarySkill, invitationUrls);
        find("#bridge-temporary").href = temporary.href; find("#bridge-temporary").download = temporary.download;
        find("#bridge-invitation").hidden = false;
        refreshInvitation();
        bridgeShow(`已预授权 ${caller}，邀请已生成，请交给 ${caller} 的管家 Agent 执行；认证后自动完成绑定，无需回本机再次确认。持久技能仍需管家本地登记。`);
      } catch (error) { bridgeShow(errorMessage(error), true); }
      finally { bridgeBusy = false; }
    };
    for (const [button, field] of [["#bridge-copy", "#bridge-json"], ["#bridge-copy-command", "#bridge-command"], ["#bridge-copy-instructions", "#bridge-instructions"]]) find(button).onclick = async () => {
      try {
        if (!invitation || timeValue(invitation.expiresAt) <= Date.now()) throw new Error("邀请已过期或尚未生成，请重新生成。");
        const text = find(field);
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text.value);
        else { text.focus(); text.select(); if (!document.execCommand?.("copy")) throw new Error("已选中文本，请按 Ctrl+C 或使用系统复制菜单。"); }
        bridgeShow("已复制，请仅交给预期管家。");
      } catch (error) { bridgeShow(errorMessage(error), true); }
    };
    find("#bridge-refresh").onclick = () => void loadBridge();
    window.onpagehide = () => { releaseUrls(invitationUrls); releaseUrls(skillUrls); };
    if (window.location.hash?.startsWith("#invitation=")) {
      const fragment = find("#bridge-fragment"); fragment.hidden = false;
      try {
        const value = JSON.parse(decodeURIComponent(window.location.hash.slice("#invitation=".length)));
        if (value.type !== "agent-bridge.bind" || value.schemaVersion !== 1 || typeof value.invitationId !== "string" || !value.invitationId || value.invitationId.length > 128 || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token) || typeof value.bridgeAid !== "string" || !aidPattern.test(value.bridgeAid) || typeof value.bridgeAlias !== "string" || value.bridgeAlias.length > 128 || value.expectedCallerAid !== undefined && (typeof value.expectedCallerAid !== "string" || !aidPattern.test(value.expectedCallerAid)) || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0) throw new Error("邀请格式无效");
        fragment.textContent = `收到邀请：${value.bridgeAlias || value.bridgeAid}\nBridge：${value.bridgeAid}\n预期管家：${value.expectedCallerAid || "未指定"}\n有效期至：${timeText(value.expiresAt)}${timeValue(value.expiresAt) <= Date.now() ? "（已过期）" : ""}\n此处仅展示邀请，不会自动提交申请或批准授权。请通过管家自己的已认证 AUN 接口操作。`;
      } catch { fragment.textContent = "邀请无效或版本不受支持；未提交任何申请或批准。"; }
    }
  }
  find("#refresh").onclick = () => void load();
  void load();
  setInterval(() => { if (!document.hidden) void load(false); }, 10_000);
})();
