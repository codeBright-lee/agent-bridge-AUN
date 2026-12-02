(() => {
  type Plugin = { id: string; displayName: string; version: string; status: string; type?: string; capabilities?: string[]; error?: string; path: string; packageName?: string; publisher?: string; trusted?: boolean; autoUpdate?: boolean; dependencyStatus?: string[]; manifest?: { executionMode?: "cli" | "cdp"; dependencies?: Record<string, string>; managementPage?: string; clientDownloadUrl?: string } };
  const node = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
  const pluginsNode = node<HTMLTableSectionElement>("#plugins");
  const messagesNode = node<HTMLTableSectionElement>("#messages");
  const messagesEmpty = node<HTMLParagraphElement>("#messages-empty");
  const sessionsNode = node<HTMLTableSectionElement>("#sessions");
  const sessionsEmpty = node<HTMLParagraphElement>("#sessions-empty");
  const sessionsPageNode = node<HTMLSpanElement>("#sessions-page");
  const sessionsMoreNode = node<HTMLButtonElement>("#sessions-more");
  const sessionsScrollNode = node<HTMLDivElement>("#sessions-scroll");
  const logsNode = node<HTMLTableSectionElement>("#logs");
  const logsEmpty = node<HTMLParagraphElement>("#logs-empty");
  const logsPageNode = node<HTMLSpanElement>("#logs-page");
  const logsMoreNode = node<HTMLButtonElement>("#logs-more");
  const logsSourcesNode = node<HTMLDataListElement>("#logs-sources");
  const logsLevelNode = node<HTMLSelectElement>("#logs-level");
  const logsSourceNode = node<HTMLInputElement>("#logs-source");
  const logsSinceNode = node<HTMLInputElement>("#logs-since");
  const logsUntilNode = node<HTMLInputElement>("#logs-until");
  const logsQueryNode = node<HTMLInputElement>("#logs-query");
  const errorNode = node<HTMLParagraphElement>("#error");
  const pairCodeNode = node<HTMLInputElement>("#pair-code");
  const packageSearchNode = node<HTMLInputElement>("#package-search");
  const catalogNode = node<HTMLDivElement>("#catalog");
  const pluginPathNode = node<HTMLInputElement>("#plugin-path");
  const channelTabs = node<HTMLElement>("#channel-tabs");
  const channelPanel = node<HTMLElement>("#channel-panel");
  const versionsNode = node<HTMLTableSectionElement>("#versions");
  const policyNode = node<HTMLSelectElement>("#update-policy");
  const policyStatusNode = node<HTMLSpanElement>("#update-policy-status");
  const trustProvidersNode = node<HTMLTableSectionElement>("#trust-providers");
  const trustPluginsNode = node<HTMLTableSectionElement>("#trust-plugins");
  const trustStatusNode = node<HTMLSpanElement>("#plugin-trust-status");
  const loginExpiry = Number(localStorage.getItem("mab-login-expires-at") ?? 0);
  if (loginExpiry <= Date.now()) { localStorage.removeItem("mab-login-token"); localStorage.removeItem("mab-login-expires-at"); }
  let authToken = localStorage.getItem("mab-login-token") ?? "";
  let loginRequested = window.location?.hash === "#access-panel";
  node<HTMLElement>("#access-panel").hidden = Boolean(authToken) && !loginRequested;
  window.addEventListener("hashchange", () => {
    loginRequested = window.location.hash === "#access-panel";
    node<HTMLElement>("#access-panel").hidden = Boolean(authToken) && !loginRequested;
  });
  let plugins: Plugin[] = [];
  let selectedChannelId = "";
  let pluginVersions: Record<string, any> = {};
  let pluginTrustConfig: { providers: Record<string, "allow" | "deny">; plugins: Record<string, "allow" | "deny"> } = { providers: {}, plugins: {} };
  let pluginTrustDirty = false;
  let logPage = 1;
  let logHasNext = false;
  let logLoaded = false;
  let logLoading = false;
  let logResetRequested = false;
  let sessionPage = 1;
  let sessionHasNext = false;
  let sessionLoaded = false;
  let sessionLoading = false;
  let sessionResetRequested = false;
  let sessionRetry: { page: number; append: boolean } | undefined;
  let logFilters = { level: "all", source: "", since: "", until: "", query: "" };
  let loading = false;
  const installingPackages = new Set<string>();
  let assistantOriginal: Record<string, unknown> = {};
  let layoutState: any;
  let layoutDirty = false;
  const layoutForm = node<HTMLFormElement>("#desktop-layout-form");
  const layoutNames: Record<string, string> = { "waiting-idle": "等待桌面空闲", "awaiting-verification": "等待真实会话验收", verified: "已验收，等待上传", uploading: "正在上传", "retry-wait": "等待重试", published: "已公开发布", failed: "失败", pending: "待发送", accepted: "已提交投递", delivered: "已送达", unknown: "结果未知，查询原请求", cancelled: "已取消" };
  function renderLayouts(state: any): void {
    if (!state?.config || typeof state.config !== "object" || Array.isArray(state.config)) return;
    layoutState = state;
    if (!layoutDirty) {
      node<HTMLInputElement>("#layout-publisher").value = state.config.layoutPublisherAid ?? "";
      node<HTMLInputElement>("#layout-owner").value = state.config.layoutOwnerAid ?? "";
      node<HTMLInputElement>("#layout-publisher-enabled").checked = state.config.publisherEnabled === true;
    }
    node<HTMLElement>("#layout-status").textContent = state.config.publisherEnabled ? "发布模式：保存 AID 不代表获得写入授权；以实际上传结果为准。" : "读取模式：不采集桌面、不上传布局。";
    const panel = node<HTMLElement>("#layout-records"); panel.replaceChildren();
    const line = (text: string): HTMLParagraphElement => { const p = document.createElement("p"); p.textContent = text; panel.append(p); return p; };
    for (const item of state.versions ?? []) line(`${item.pluginId} 桌面程序：安装 ${item.versions.installed?.desktopVersion ?? "未知"}，运行 ${item.versions.running?.desktopVersion ?? "未连接"}`);
    for (const item of state.statuses ?? []) line(`${item.pluginId}：${item.diagnostic.kind}；${item.diagnostic.errorCode}；最近检查 ${new Date(item.updatedAt).toLocaleString()}`);
    for (const item of state.maintenance ?? []) line(`适配待办 ${item.identity.pluginId} ${item.identity.desktopVersion}：${item.errorCode}`);
    for (const item of state.resolutions ?? []) {
      line(`${item.identity.pluginId} ${item.identity.desktopVersion}：最近同步 ${new Date(item.updatedAt).toLocaleString()}${item.errorCode ? `；${item.errorCode}` : ""}`);
      for (const profile of item.profiles ?? []) line(`布局来源 ${profile.source === "builtin" ? "插件内置" : profile.source === "cache" ? "本地缓存" : "远端文件"}，版本 ${profile.version}，修订 ${profile.revision}，SHA-256 ${profile.sha256}`);
      if (item.retry) line(`下次同步 ${new Date(item.retry.nextAttemptAt).toLocaleString()}，截止 ${new Date(item.retry.deadlineAt).toLocaleString()}`);
    }
    for (const item of state.publications ?? []) {
      line(`${item.pluginId} ${item.identity.desktopVersion}：${layoutNames[item.stage] ?? item.stage}${item.errorCode ? `（${item.errorCode}）` : ""}${item.retry ? `；下次重试 ${new Date(item.retry.nextAttemptAt).toLocaleString()}，截止 ${new Date(item.retry.deadlineAt).toLocaleString()}` : ""}`);
      if (item.stage === "awaiting-verification") {
        panel.append(button("准备真实会话验收", "准备候选验收", async () => {
          const peerAid = prompt("指定用于本次验收的 Peer AID；随后请从该 Peer 发起真实桌面会话。");
          if (!peerAid) return;
          await request(`/api/desktop-layouts/candidates/${encodeURIComponent(item.id)}/prepare`, "POST", { peerAid: peerAid.trim() });
          showResult("已准备候选验收", "仅指定 Peer 的真实请求使用该候选。完成会话并收到回复后，再登记验收结果。", false);
        }));
        panel.append(button("登记验收结果", "登记候选验收", async () => {
          const candidate = await request(`/api/desktop-layouts/candidates/${encodeURIComponent(item.id)}`);
          const evidence = candidate.evidence?.at(-1);
          if (!evidence) throw new Error("尚无该候选的真实执行及回复证据，请先完成验收会话。");
          const result = await request(`/api/desktop-layouts/candidates/${encodeURIComponent(item.id)}/verification`, "POST", evidence);
          showResult("验收已登记", `验收记录：${result.verificationRecordId}。后台将在检查授权、ACL 和公开回读后更新索引。`, false);
        }));
      }
    }
    for (const item of state.notifications ?? []) line(`维护通知 ${item.diagnostic.identity.pluginId} ${item.diagnostic.identity.desktopVersion}：${layoutNames[item.status] ?? item.status}${item.errorCode ? `（${item.errorCode}）` : ""}`);
  }
  layoutForm.oninput = () => { layoutDirty = true; };
  layoutForm.onsubmit = event => {
    event.preventDefault();
    void request("/api/desktop-layouts/config", "PATCH", { _expectedRevision: layoutState?.revision, _changes: {
      layoutPublisherAid: node<HTMLInputElement>("#layout-publisher").value.trim() || null,
      layoutOwnerAid: node<HTMLInputElement>("#layout-owner").value.trim() || null,
      publisherEnabled: node<HTMLInputElement>("#layout-publisher-enabled").checked,
    } }).then(() => { layoutDirty = false; showResult("布局设置已保存", "设置已生效。", false); return load(false); }).catch(cause => showResult("布局设置未保存", String(cause), true));
  };
  node<HTMLButtonElement>("#layout-reset").onclick = () => { layoutDirty = false; if (layoutState) renderLayouts(layoutState); };

  function error(message: string): void { errorNode.textContent = message; errorNode.hidden = !message; }
  function showResult(title: string, message: string, failed: boolean): void {
    node<HTMLElement>("#operation-result-title").textContent = title;
    const detail = node<HTMLElement>("#operation-result-message");
    detail.textContent = message; detail.className = failed ? "error" : "";
    const dialog = node<HTMLDialogElement>("#operation-result");
    if (!dialog.open) dialog.showModal();
  }
  node<HTMLButtonElement>("#operation-result-close").onclick = () => node<HTMLDialogElement>("#operation-result").close();
  window.addEventListener("message", (event: MessageEvent) => {
    const frame = channelPanel.querySelector<HTMLIFrameElement>("iframe.channel-frame");
    if (event.origin !== window.location.origin || !frame || event.source !== frame.contentWindow) return;
    const result = event.data;
    if (!result || result.type !== "mab:operation-result" || typeof result.title !== "string" || typeof result.message !== "string" || typeof result.failed !== "boolean") return;
    showResult(result.title, result.message, result.failed);
  });
  async function loadCatalog(): Promise<void> {
    const result = await request(`/api/plugins/catalog?q=${encodeURIComponent(packageSearchNode.value.trim())}`);
    const items: Array<{ id?: string; name: string; version: string; description: string; type: string }> = result.plugins ?? [];
    catalogNode.replaceChildren();
    if (!items.length) { catalogNode.textContent = "未找到已声明类型的 npm 插件"; return; }
    const typeNames: Record<string, string> = { agent: "Agent", channel: "通道", management: "管理" };
    const table = document.createElement("table"); table.className = "catalog-table";
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of ["名称", "版本", "类型", "描述", "操作"]) { const cell = document.createElement("th"); cell.scope = "col"; cell.textContent = label; headRow.append(cell); }
    head.append(headRow);
    const body = document.createElement("tbody");
    for (const plugin of items) {
      const installed = plugins.find((item) => item.id === (plugin.id ?? plugin.name.replace(/^agent-bridge-/, "")));
      const versionStatus = installed ? pluginVersions[installed.id] : undefined;
      const isUpgrade = Boolean(installed && versionStatus?.packageName === plugin.name && newerVersion(plugin.version, installed.version));
      const row = document.createElement("tr");
      for (const value of [plugin.name, `v${plugin.version}`, typeNames[plugin.type] ?? plugin.type, plugin.description || "无描述"]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
      const actionCell = document.createElement("td");
      const action = isUpgrade ? "升级" : installed ? "已安装" : "安装";
      const install = document.createElement("button"); install.type = "button"; install.className = "catalog-action"; install.title = `${action} ${plugin.name}`; install.textContent = installingPackages.has(plugin.name) ? "处理中…" : action;
      install.disabled = Boolean(installed && !isUpgrade) || installingPackages.has(plugin.name);
      if (!install.disabled) install.onclick = () => { installingPackages.add(plugin.name); install.disabled = true; install.textContent = isUpgrade ? "升级中…" : "安装中…";
        void (isUpgrade ? request(`/api/plugins/${encodeURIComponent(installed!.id)}/update`, "POST", { packageName: plugin.name, version: plugin.version }) : request("/api/plugins/install", "POST", { packageName: plugin.name })).then(() => load()).catch((cause) => error(String(cause))).finally(() => { installingPackages.delete(plugin.name); if (install.isConnected) { install.disabled = false; install.textContent = action; } });
      };
      actionCell.append(install); row.append(actionCell); body.append(row);
    }
    table.append(head, body); catalogNode.append(table);
  }
  async function request(path: string, method = "GET", body?: unknown): Promise<any> {
    const response = await fetch(path, { method, headers: {
      accept: "application/json", ...(body ? { "content-type": "application/json" } : {}),
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const data = await response.json();
    if (response.status === 401) {
      localStorage.removeItem("mab-login-token"); localStorage.removeItem("mab-login-expires-at");
      authToken = "";
      node<HTMLElement>("#access-panel").hidden = false;
      throw new Error("登录已过期，请重新配对");
    }
    if (!response.ok) throw new Error(data.error ?? data.reason ?? `请求失败：${response.status}`);
    return data;
  }
  function button(label: string, title: string, run: () => Promise<void>): HTMLButtonElement {
    const item = document.createElement("button"); item.type = "button"; item.textContent = label; item.title = title;
    item.onclick = () => { item.disabled = true; void run().catch((cause) => { const message = cause instanceof Error ? cause.message : String(cause); error(message); showResult(`${title}失败`, message, true); }).finally(() => { item.disabled = false; void load(false); }); }; return item;
  }
  async function load(refreshCatalog = true): Promise<void> {
    if (loading) return;
    loading = true;
    try {
      error("");
      const [health, plugins, messages, versions, policy, trust, layouts] = await Promise.all([
        request("/api/health"), request("/api/plugins"), request("/api/messages"), request("/api/versions"), request("/api/update-policy"), request("/api/plugin-trust"), request("/api/desktop-layouts").catch(() => undefined),
      ]);
      policyNode.value = policy.mode; policyStatusNode.textContent = `当前：${policyNode.options[policyNode.selectedIndex]?.text ?? policy.mode}`;
      renderVersions(versions);
      if (layouts) renderLayouts(layouts);
      pluginVersions = Object.fromEntries((versions.plugins ?? []).map((plugin: any) => [plugin.id, plugin.versionStatus]));
      node<HTMLElement>("#health").textContent = `服务运行中 · ${health.plugins} 个插件`;
      node<HTMLElement>("#access-panel").hidden = Boolean(authToken) && !loginRequested;
      const installed: Plugin[] = plugins.plugins ?? [];
      renderPluginTrust(trust);
      renderPlugins(installed);
      renderChannels(installed);
      renderMessages(messages.messages ?? []);
      if (refreshCatalog) void loadCatalog().catch((cause) => { catalogNode.textContent = `远程插件目录暂时不可用：${cause instanceof Error ? cause.message : String(cause)}`; });
    } catch (cause) { error(cause instanceof Error ? cause.message : String(cause)); }
    finally { loading = false; }
  }
  function renderChannels(items: Plugin[]): void {
    const channels = items.filter((item) => item.type === "channel").sort((a, b) => Number(b.id === "aun") - Number(a.id === "aun"));
    if (!channels.some((item) => item.id === selectedChannelId)) selectedChannelId = channels[0]?.id ?? "";
    channelTabs.replaceChildren(...channels.map((plugin) => {
      const tab = document.createElement("button"); tab.type = "button"; tab.role = "tab"; tab.textContent = plugin.displayName || plugin.id;
      tab.setAttribute("aria-selected", String(plugin.id === selectedChannelId));
      tab.onclick = () => { selectedChannelId = plugin.id; renderChannels(items); };
      return tab;
    }));
    const selected = channels.find((item) => item.id === selectedChannelId);
    if (!selected) { channelPanel.textContent = "暂无已安装的 Channel 插件"; return; }
    if (selected.status !== "ready") { channelPanel.textContent = selected.error || `插件状态：${selected.status}。请先启动插件。`; return; }
    const page = selected.manifest?.managementPage;
    if (!page) { channelPanel.textContent = "插件未提供设置页面"; return; }
    const current = channelPanel.querySelector<HTMLIFrameElement>("iframe.channel-frame");
    if (current?.getAttribute("src") === page) return;
    const frame = document.createElement("iframe"); frame.className = "channel-frame"; frame.title = `${selected.displayName || selected.id} 设置`; frame.src = page;
    frame.onerror = () => { channelPanel.textContent = "设置页面加载失败，请刷新重试"; };
    channelPanel.replaceChildren(frame);
  }
  function renderVersions(data: any): void {
    const entries = [data.core, ...(data.plugins ?? []).map((plugin: any) => plugin.versionStatus)].filter(Boolean);
    const publishedTime = (entry: any): number => {
      const time = Date.parse(entry.latestPublishedAt);
      return Number.isFinite(time) ? time : -Infinity;
    };
    entries.sort((a, b) => publishedTime(b) - publishedTime(a));
    const states: Record<string, string> = { latest: "已是最新", "update-available": "可更新", unpublished: "未发布", error: "检查失败" };
    versionsNode.replaceChildren(...entries.map((entry: any) => {
      const row = document.createElement("tr");
      const publishedAt = Date.parse(entry.latestPublishedAt);
      for (const value of [entry.packageName, entry.currentVersion, entry.latestVersion ?? "未知", Number.isFinite(publishedAt) ? new Date(publishedAt).toLocaleString() : "未知", states[entry.state] ?? entry.state ?? "未知", entry.error ?? ""]) {
        const cell = document.createElement("td"); cell.textContent = value; row.append(cell);
      }
      return row;
    }));
    if (!entries.length) {
      const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = 6; cell.textContent = "尚未检查版本"; row.append(cell); versionsNode.append(row);
    }
  }
  function renderPluginTrust(data: any): void {
    if (pluginTrustDirty) return;
    pluginTrustConfig = structuredClone(data.config ?? { providers: {}, plugins: {} });
    trustProvidersNode.replaceChildren();
    for (const provider of data.providers ?? []) {
      const row = document.createElement("tr");
      const name = document.createElement("td"); name.textContent = provider.name;
      const current = document.createElement("td"); current.textContent = provider.trusted ? "可信" : "不可信";
      const action = document.createElement("td");
      const select = document.createElement("select"); select.setAttribute("aria-label", `${provider.name} 提供者信任策略`);
      for (const [value, label] of [["inherit", "使用默认"], ["allow", "信任并自动升级"], ["deny", "取消信任"]]) { const option = document.createElement("option"); option.value = value; option.textContent = label; select.append(option); }
      select.value = provider.decision;
      select.onchange = () => { pluginTrustDirty = true; if (select.value === "inherit") delete pluginTrustConfig.providers[provider.name]; else pluginTrustConfig.providers[provider.name] = select.value as "allow" | "deny"; };
      action.append(select); row.append(name, current, action); trustProvidersNode.append(row);
    }
    trustPluginsNode.replaceChildren();
    for (const entry of data.entries ?? []) {
      const row = document.createElement("tr");
      for (const value of [entry.id, entry.packageName ?? "非 npm 插件", entry.publisher ?? "未知提供者", entry.autoUpdate ? "允许" : "禁止"]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
      const action = document.createElement("td");
      const select = document.createElement("select"); select.setAttribute("aria-label", `${entry.id} 插件自动升级策略`);
      for (const [value, label] of [["inherit", "继承提供者"], ["allow", "允许自动升级"], ["deny", "禁止自动升级"]]) { const option = document.createElement("option"); option.value = value; option.textContent = label; select.append(option); }
      select.value = entry.pluginOverride ?? "inherit";
      select.onchange = () => { pluginTrustDirty = true; if (select.value === "inherit") delete pluginTrustConfig.plugins[entry.id]; else pluginTrustConfig.plugins[entry.id] = select.value as "allow" | "deny"; };
      action.append(select); row.append(action); trustPluginsNode.append(row);
    }
    trustStatusNode.textContent = "";
    if (!(data.entries ?? []).length) { const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = 5; cell.textContent = "暂无可管理的 npm 插件"; row.append(cell); trustPluginsNode.append(row); }
  }
  function renderPlugins(items: Plugin[]): void {
    plugins = items;
    pluginsNode.replaceChildren();
    for (const plugin of items) {
      const item = document.createElement("tr");
      const name = document.createElement("td"); name.textContent = plugin.displayName || plugin.id;
      const id = document.createElement("small"); id.className = "muted plugin-id"; id.textContent = plugin.id; name.append(id);
      const type = document.createElement("td"); type.textContent = ({ agent: "Agent", channel: "Channel", management: "管理" } as Record<string, string>)[plugin.type ?? ""] ?? plugin.type ?? "其他";
      const version = document.createElement("td"); version.textContent = `v${plugin.version}`;
      const state = document.createElement("td");
      const status = document.createElement("span"); status.className = `status status-${plugin.status}`; status.textContent = plugin.status;
      if (plugin.type === "agent") type.textContent += plugin.manifest?.executionMode === "cli" ? " · CLI" : " · 桌面";
      const dependencies = Object.entries(plugin.manifest?.dependencies ?? {});
      if (dependencies.length) { const detail = document.createElement("small"); detail.className = "muted plugin-id"; detail.textContent = `依赖：${dependencies.map(([id, range]) => `${id} ${range}`).join("；")}`; name.append(detail); }
      state.append(status);
      if (plugin.error) { const detail = document.createElement("small"); detail.className = "error-text plugin-id"; detail.textContent = plugin.error; state.append(detail); }
      if (plugin.dependencyStatus?.length) { const detail = document.createElement("small"); detail.className = "error-text plugin-id"; detail.textContent = `依赖：${plugin.dependencyStatus.join("；")}`; state.append(detail); }
      // 插件未就绪且声明了客户端下载地址时，给出获取桌面客户端的入口
      if (plugin.manifest?.clientDownloadUrl && plugin.error?.includes("未找到") && plugin.error.includes(".exe")) {
        const link = document.createElement("a"); link.className = "plugin-id"; link.href = plugin.manifest.clientDownloadUrl; link.target = "_blank"; link.rel = "noreferrer noopener";
        link.textContent = "下载客户端"; state.append(link);
      }
      const controls = document.createElement("td"); controls.className = "controls";
      if (plugin.manifest?.executionMode === "cli") controls.append(button("配置", `配置 ${plugin.id}`, () => configureCli(plugin)));
      if (plugin.id === "personal-assistant") controls.append(button("配置模型", "配置AI管家模型来源", () => configureAssistant(plugin)));
      if (pluginVersions[plugin.id]?.state === "update-available" && plugin.path.includes("node_modules")) { controlsUpgrade(plugin.id); controls.append(button("下载", `下载 ${plugin.id}`, async () => { await request(`/api/plugins/${encodeURIComponent(plugin.id)}/download`, "POST", { packageName: plugin.packageName, version: pluginVersions[plugin.id]?.latestVersion }); await load(); })); }
      for (const [label, action] of [["启动", "start"], ["停止", "stop"], ["重载", "reload"]]) {
        controls.append(button(label, `${label} ${plugin.id}`, async () => { await request(`/api/plugins/${encodeURIComponent(plugin.id)}/${action}`, "POST"); await load(); }));
      }
      if (plugin.path.includes(".agent-bridge") && plugin.path.includes("node_modules")) controls.append(button("卸载", `卸载 ${plugin.id}`, async () => {
        if (confirm(`卸载 ${plugin.displayName}？`)) { await request(`/api/plugins/${encodeURIComponent(plugin.id)}`, "DELETE"); await load(); }
      }));
      item.append(name, type, version, state, controls); pluginsNode.append(item);
      function controlsUpgrade(id: string): void { controls.append(button("升级", `升级 ${id}`, async () => { await request(`/api/plugins/${encodeURIComponent(id)}/update`, "POST", {}); await load(); })); }
    }
    if (!items.length) { const row = document.createElement("tr"); const cell = document.createElement("td"); cell.colSpan = 5; cell.textContent = "暂无插件"; row.append(cell); pluginsNode.append(row); }
  }
  let configuringCli = "";
  async function configureCli(plugin: Plugin): Promise<void> {
    const config = await request(`/api/plugins/${encodeURIComponent(plugin.id)}/config`);
    configuringCli = plugin.id;
    node<HTMLElement>("#cli-config-title").textContent = `${plugin.displayName} 配置`;
    node<HTMLInputElement>("#cli-config-cwd").value = config.cwd ?? "";
    node<HTMLInputElement>("#cli-config-executable").value = config.executablePath ?? "";
    node<HTMLInputElement>("#cli-config-model").value = config.model ?? "";
    node<HTMLInputElement>("#cli-config-timeout").value = String(config.timeoutMs ?? 240000);
    node<HTMLElement>("#cli-config-error").hidden = true;
    node<HTMLDialogElement>("#cli-config-dialog").showModal();
  }
  node<HTMLButtonElement>("#cli-config-cancel").onclick = () => node<HTMLDialogElement>("#cli-config-dialog").close();
  node<HTMLFormElement>("#cli-config-form").onsubmit = event => {
    event.preventDefault();
    const save = node<HTMLButtonElement>("#cli-config-save"); save.disabled = true;
    void request(`/api/plugins/${encodeURIComponent(configuringCli)}/config`, "PATCH", {
      cwd: node<HTMLInputElement>("#cli-config-cwd").value.trim(),
      executablePath: node<HTMLInputElement>("#cli-config-executable").value.trim(),
      model: node<HTMLInputElement>("#cli-config-model").value.trim(),
      timeoutMs: Number(node<HTMLInputElement>("#cli-config-timeout").value),
    }).then(() => {
      node<HTMLDialogElement>("#cli-config-dialog").close();
      showResult("CLI 配置已保存", "请启动插件，然后在 Channel 设置中关联 AID。", false);
      return load(false);
    }).catch(cause => {
      const detail = node<HTMLElement>("#cli-config-error"); detail.textContent = String(cause); detail.hidden = false;
    }).finally(() => { save.disabled = false; });
  };
  node<HTMLButtonElement>("#assistant-config-cancel").onclick = () => node<HTMLDialogElement>("#assistant-config-dialog").close();
  function renderAssistantSources(providers: Array<{ id: string; displayName?: string; available: boolean }>, selected: string): void {
    const select = node<HTMLSelectElement>("#assistant-model-provider");
    select.replaceChildren();
    const add = (value: string, label: string, disabled = false) => { const option = document.createElement("option"); option.value = value; option.textContent = label; option.disabled = disabled; select.append(option); };
    add("openai", "OpenAI 兼容接口");
    for (const provider of providers) {
      if (provider.id === "claude-cli" || provider.id === "codex-cli") continue;
      add(`plugin:${provider.id}`, `${provider.displayName || provider.id}${provider.available ? "" : "（未就绪）"}`, !provider.available);
    }
    for (const providerId of ["claude-cli", "codex-cli"]) {
      const provider = providers.find(item => item.id === providerId);
      if (provider) add(providerId, `${provider.displayName || providerId}${provider.available ? "" : "（未就绪）"}`, !provider.available);
    }
    if (selected !== "openai" && !providers.some(provider => (provider.id === "claude-cli" || provider.id === "codex-cli" ? provider.id : `plugin:${provider.id}`) === selected)) {
      const label = selected === "claude-cli" ? "Claude CLI" : selected === "codex-cli" ? "Codex CLI" : selected.replace(/^plugin:/, "");
      add(selected, `${label}（当前配置，未就绪）`, true);
    }
    select.value = selected;
  }
  node<HTMLButtonElement>("#assistant-model-refresh").onclick = () => {
    const refresh = node<HTMLButtonElement>("#assistant-model-refresh"); refresh.disabled = true;
    node<HTMLElement>("#assistant-config-error").hidden = true;
    void request("/api/model-providers").then(result => {
      renderAssistantSources(result.providers ?? [], node<HTMLSelectElement>("#assistant-model-provider").value);
    }).catch(cause => {
      const detail = node<HTMLElement>("#assistant-config-error"); detail.textContent = `刷新模型来源失败：${String(cause)}`; detail.hidden = false;
    }).finally(() => { refresh.disabled = false; });
  };
  async function configureAssistant(plugin: Plugin): Promise<void> {
    const [config, sourceResult] = await Promise.all([
      request(`/api/plugins/${encodeURIComponent(plugin.id)}/config`),
      request("/api/model-providers"),
    ]);
    assistantOriginal = config;
    renderAssistantSources(sourceResult.providers ?? [], config.modelProvider === "plugin" && config.modelPlugin ? `plugin:${config.modelPlugin}` : config.modelProvider ?? "openai");
    node<HTMLInputElement>("#assistant-model").value = config.model ?? "";
    node<HTMLInputElement>("#assistant-endpoint").value = config.endpoint ?? "";
    node<HTMLInputElement>("#assistant-api-key").value = "";
    node<HTMLInputElement>("#assistant-api-key").placeholder = config.apiKey ? "已配置，留空保留" : "可选，本地免认证服务可留空";
    node<HTMLInputElement>("#assistant-timeout").value = String(config.timeoutMs ?? 120000);
    node<HTMLTextAreaElement>("#assistant-allowed-peers").value = config.allowedPeers?.includes("*") ? "" : (config.allowedPeers ?? []).join("\n");
    node<HTMLTextAreaElement>("#assistant-allowed-agents").value = config.allowedAgents?.includes("*") ? "" : (config.allowedAgents ?? []).join("\n");
    node<HTMLInputElement>("#assistant-skills-enabled").checked = config.skills?.enabled ?? true;
    node<HTMLSelectElement>("#assistant-skills-learn-mode").value = config.skills?.learnMode ?? "draft";
    node<HTMLTextAreaElement>("#assistant-skills-read-dirs").value = (config.skills?.readDirs ?? []).join("\n");
    node<HTMLInputElement>("#assistant-skills-share-dir").value = config.skills?.shareDir ?? "";
    node<HTMLSelectElement>("#assistant-memory-mode").value = config.memory?.mode ?? "stated";
    node<HTMLElement>("#assistant-config-error").hidden = true;
    node<HTMLDialogElement>("#assistant-config-dialog").showModal();
  }
  node<HTMLFormElement>("#assistant-config-form").onsubmit = event => {
    event.preventDefault();
    const save = node<HTMLButtonElement>("#assistant-config-save"); save.disabled = true;
    const source = node<HTMLSelectElement>("#assistant-model-provider").value;
    const provider = source.startsWith("plugin:") ? "plugin" : source;
    const modelPlugin = source.startsWith("plugin:") ? source.slice("plugin:".length) : undefined;
    const body: Record<string, unknown> = {};
    if (provider !== (assistantOriginal.modelProvider ?? "openai")) body.modelProvider = provider;
    if (provider === "plugin" && modelPlugin !== assistantOriginal.modelPlugin) body.modelPlugin = modelPlugin;
    const model = node<HTMLInputElement>("#assistant-model").value.trim(); const endpoint = node<HTMLInputElement>("#assistant-endpoint").value.trim(); const apiKey = node<HTMLInputElement>("#assistant-api-key").value;
    if (model && model !== String(assistantOriginal.model ?? "")) body.model = model;
    if (endpoint && endpoint !== String(assistantOriginal.endpoint ?? "")) body.endpoint = endpoint;
    if (apiKey.trim()) body.apiKey = apiKey.trim();
    const timeoutMs = Number(node<HTMLInputElement>("#assistant-timeout").value);
    if (timeoutMs !== Number(assistantOriginal.timeoutMs ?? 120000)) body.timeoutMs = timeoutMs;
    for (const [field, selector] of [["allowedPeers", "#assistant-allowed-peers"], ["allowedAgents", "#assistant-allowed-agents"]]) {
      const entries = [...new Set(node<HTMLTextAreaElement>(selector).value.split(/[\s,，]+/).filter(Boolean))];
      const values = entries.includes("*") ? [] : entries;
      if (JSON.stringify(values) !== JSON.stringify(assistantOriginal[field])) body[field] = values;
    }
    const previousSkills = assistantOriginal.skills as { enabled?: boolean; learnMode?: string; readDirs?: string[]; shareDir?: string } | undefined;
    const shareDir = node<HTMLInputElement>("#assistant-skills-share-dir").value.trim();
    const shareDirChanged = shareDir !== (previousSkills?.shareDir ?? "");
    const skills = {
      ...previousSkills,
      enabled: node<HTMLInputElement>("#assistant-skills-enabled").checked,
      learnMode: node<HTMLSelectElement>("#assistant-skills-learn-mode").value,
      readDirs: node<HTMLTextAreaElement>("#assistant-skills-read-dirs").value.split(/\r?\n/).map(value => value.trim()).filter(Boolean),
      ...(shareDirChanged ? { shareDir } : {}),
    };
    if (skills.enabled !== (previousSkills?.enabled ?? true) || skills.learnMode !== (previousSkills?.learnMode ?? "draft") || JSON.stringify(skills.readDirs) !== JSON.stringify(previousSkills?.readDirs ?? []) || shareDirChanged) body.skills = skills;
    const previousMemory = assistantOriginal.memory as { mode?: string } | undefined;
    const mode = node<HTMLSelectElement>("#assistant-memory-mode").value;
    if (mode !== (previousMemory?.mode ?? "stated")) body.memory = { ...previousMemory, mode };
    if (!Object.keys(body).length) { node<HTMLDialogElement>("#assistant-config-dialog").close(); save.disabled = false; return; }
    void request("/api/plugins/personal-assistant/config", "PATCH", body).then(result => {
      node<HTMLDialogElement>("#assistant-config-dialog").close(); showResult("AI管家配置已保存", result.restartRequired || result.action === "restart" ? "配置已保存，需要重启后台后生效。" : "AI管家配置已更新。", false); return load(false);
    }).catch(cause => { const detail = node<HTMLElement>("#assistant-config-error"); detail.textContent = String(cause); detail.hidden = false; }).finally(() => { save.disabled = false; });
  };
  function renderMessages(messages: Array<{ time: string; pluginId: string; direction: "request" | "reply" | "error"; text: string; peer?: string; agentAid?: string }>): void {
    messagesNode.replaceChildren();
    messagesEmpty.hidden = messages.length > 0;
    for (const message of messages) {
      const row = document.createElement("tr");
      if (message.direction === "error") row.className = "message-error";
      for (const value of [new Date(message.time).toLocaleString(), message.pluginId, message.agentAid || "未提供", message.peer || "未提供", { request: "请求", reply: "回复", error: "错误" }[message.direction], message.direction === "error" ? "—" : message.text, message.direction === "error" ? message.text : "—"]) {
        const cell = document.createElement("td"); cell.textContent = value; row.append(cell);
      }
      messagesNode.append(row);
    }
  }
  function initializeLogColumns(): void {
    const table = node<HTMLTableElement>(".logs-table");
    const headers = Array.from(table.tHead?.rows[0].cells ?? []);
    if (headers.length !== 5) return;
    const storageKey = "mab-log-columns";
    const minimums = [100, 50, 90, 160, 240];
    const handles: HTMLSpanElement[] = [];
    const widths = () => headers.slice(0, 4).map(header => header.getBoundingClientRect().width);
    const apply = (values: number[]) => {
      values.forEach((width, index) => { headers[index].style.width = `${width}px`; handles[index]?.setAttribute("aria-valuenow", String(Math.round(width))); });
      table.style.minWidth = `${Math.max(900, values.reduce((sum, width) => sum + width, minimums[4]))}px`;
    };
    const save = () => { try { localStorage.setItem(storageKey, JSON.stringify(widths())); } catch { /* 浏览器禁用存储时仍允许调整列宽。 */ } };
    const resize = (initial: number[], index: number, delta: number, total: number) => {
      const nextWidth = initial[index + 1] ?? total - initial.reduce((sum, width) => sum + width, 0);
      const change = Math.max(minimums[index] - initial[index], Math.min(delta, nextWidth - minimums[index + 1]));
      const values = [...initial]; values[index] += change;
      if (index < 3) values[index + 1] -= change;
      apply(values);
    };
    headers.slice(0, 4).forEach((header, index) => {
      const handle = document.createElement("span");
      handle.className = "log-column-resize"; handle.tabIndex = 0;
      handle.title = "拖动调整列宽，自动保存；也可使用左右方向键";
      handle.setAttribute("role", "separator"); handle.setAttribute("aria-orientation", "vertical");
      handle.setAttribute("aria-label", `调整${header.textContent}列宽`);
      handle.setAttribute("aria-valuemin", String(minimums[index]));
      handle.setAttribute("aria-valuemax", "10000");
      handle.setAttribute("aria-valuenow", String([125, 60, 130, 320][index]));
      let drag: { pointerId: number; x: number; widths: number[]; total: number } | undefined;
      handle.onpointerdown = event => {
        if (event.button !== 0) return;
        event.preventDefault(); handle.focus();
        drag = { pointerId: event.pointerId, x: event.clientX, widths: widths(), total: table.getBoundingClientRect().width };
        handle.setPointerCapture(event.pointerId);
      };
      handle.onpointermove = event => { if (drag?.pointerId === event.pointerId) resize(drag.widths, index, event.clientX - drag.x, drag.total); };
      handle.onpointerup = event => {
        if (drag?.pointerId !== event.pointerId) return;
        resize(drag.widths, index, event.clientX - drag.x, drag.total); drag = undefined; save();
      };
      const cancel = () => { if (drag) { apply(drag.widths); drag = undefined; } };
      handle.onpointercancel = cancel; handle.onlostpointercapture = cancel;
      handle.onkeydown = event => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault(); resize(widths(), index, event.key === "ArrowLeft" ? -10 : 10, table.getBoundingClientRect().width); save();
      };
      handles.push(handle); header.append(handle);
    });
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      if (Array.isArray(saved) && saved.length === 4 && saved.every((width, index) => typeof width === "number" && Number.isFinite(width) && width >= minimums[index] && width <= 10000)) apply(saved);
    } catch { /* 无效或不可读取的设置使用默认列宽。 */ }
  }
  initializeLogColumns();

  function renderLogs(data: { logs: Array<{ time: string; level: string; source: string; message: string; fields?: Record<string, unknown> }>; page: number; hasNext: boolean }, append: boolean): void {
    if (!append) logsNode.replaceChildren();
    logsEmpty.hidden = logsNode.children.length + data.logs.length > 0;
    logPage = data.page; logHasNext = data.hasNext; logLoaded = true;
    logsPageNode.textContent = `已加载 ${data.page} 页，共 ${logsNode.children.length + data.logs.length} 条`;
    for (const log of data.logs) { if (!Array.from(logsSourcesNode.children).some(option => (option as HTMLOptionElement).value === log.source)) { const option = document.createElement("option"); option.value = log.source; logsSourcesNode.append(option); } const row = document.createElement("tr"); for (const value of [new Date(log.time).toLocaleString(), log.level, log.source, log.message, log.fields ? JSON.stringify(log.fields) : ""]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); } logsNode.append(row); }
    logsMoreNode.disabled = !logHasNext; logsMoreNode.textContent = logHasNext ? "加载更多" : "没有更多日志";
  }
  async function loadLogs(page = 1, append = false): Promise<void> {
    if (logLoading) { if (!append) logResetRequested = true; return; }
    if (append && !logHasNext) return;
    if (!append) {
      const sinceTime = logsSinceNode.value ? new Date(logsSinceNode.value).getTime() : undefined;
      const untilTime = logsUntilNode.value ? new Date(logsUntilNode.value).getTime() : undefined;
      if (sinceTime !== undefined && !Number.isFinite(sinceTime) || untilTime !== undefined && !Number.isFinite(untilTime)) return error("时间格式无效");
      if (sinceTime !== undefined && untilTime !== undefined && sinceTime > untilTime) return error("开始时间不能晚于结束时间");
      logFilters = { level: logsLevelNode.value || "all", source: logsSourceNode.value.trim(), since: sinceTime === undefined ? "" : new Date(sinceTime).toISOString(), until: untilTime === undefined ? "" : new Date(untilTime + 59_999).toISOString(), query: logsQueryNode.value.trim() };
      error("");
    }
    logLoading = true; logsMoreNode.disabled = true; logsMoreNode.textContent = "正在加载…";
    const params = new URLSearchParams({ page: String(page), pageSize: "100", level: logFilters.level });
    if (logFilters.source) params.set("source", logFilters.source);
    if (logFilters.since) params.set("since", logFilters.since);
    if (logFilters.until) params.set("until", logFilters.until);
    if (logFilters.query) params.set("q", logFilters.query);
    try { renderLogs(await request(`/api/logs?${params}`), append); }
    catch (cause) { logsMoreNode.disabled = !logHasNext; logsMoreNode.textContent = logHasNext ? "加载失败，点击重试" : "加载更多"; throw cause; }
    finally { logLoading = false; if (logResetRequested) { logResetRequested = false; void loadLogs(1).catch(cause => error(String(cause))); } }
  }
  async function loadSessions(page = 1, append = false): Promise<void> {
    if (sessionLoading) { if (!append) sessionResetRequested = true; return; }
    if (append && !sessionHasNext) return;
    sessionLoading = true; sessionsMoreNode.disabled = true; sessionsMoreNode.textContent = "正在加载…";
    try {
      const data = await request(`/api/sessions?page=${page}&pageSize=50`);
      if (sessionResetRequested) return;
      if (!Array.isArray(data.sessions) || data.sessions.length > 50 || data.page !== page || data.pageSize !== 50 || typeof data.hasNext !== "boolean") throw new Error("后台暂不支持会话分页，请先升级后台");
      if (!append) { sessionsNode.replaceChildren(); sessionsScrollNode.scrollTop = 0; }
      for (const session of data.sessions) {
        const row = document.createElement("tr");
        for (const value of [session.source, session.agentPlugin, session.sessionId, new Date(session.updatedAt).toLocaleString()]) { const cell = document.createElement("td"); cell.textContent = value; row.append(cell); }
        sessionsNode.append(row);
      }
      sessionPage = data.page; sessionHasNext = data.hasNext; sessionLoaded = true; sessionRetry = undefined;
      sessionsEmpty.hidden = sessionsNode.children.length > 0;
      sessionsPageNode.textContent = `第 ${sessionPage} 页 · 已加载 ${sessionsNode.children.length} 条 · 共 ${data.total} 条`;
      sessionsMoreNode.disabled = !sessionHasNext; sessionsMoreNode.textContent = sessionHasNext ? "加载更多" : "没有更多会话";
    } catch (cause) {
      sessionRetry = { page, append };
      sessionsMoreNode.disabled = false; sessionsMoreNode.textContent = "加载失败，点击重试";
      sessionsPageNode.textContent = cause instanceof Error ? cause.message : String(cause);
    } finally {
      sessionLoading = false;
      if (sessionResetRequested) { sessionResetRequested = false; void loadSessions(); }
    }
  }
  const views = [["channels-tab", "channels-panel"], ["settings-tab", "settings-panel"], ["information-tab", "information-panel"], ["messages-tab", "messages-panel"], ["logs-tab", "logs-panel"]];
  for (const [tabId] of views) {
    node<HTMLButtonElement>(`#${tabId}`).onclick = () => {
      for (const [otherTab, otherPanel] of views) {
        const selected = otherTab === tabId;
        node<HTMLButtonElement>(`#${otherTab}`).setAttribute("aria-selected", String(selected));
        node<HTMLDivElement>(`#${otherPanel}`).hidden = !selected;
      }
      if (tabId === "logs-tab" && !logLoaded) void loadLogs(1).catch((cause) => error(String(cause)));
      if (tabId === "information-tab" && !sessionLoaded && !sessionLoading) void loadSessions();
    };
  }
  node<HTMLButtonElement>("#logs-refresh").onclick = () => void loadLogs(1).catch((cause) => error(String(cause)));
  node<HTMLButtonElement>("#logs-search").onclick = () => void loadLogs(1).catch((cause) => error(String(cause)));
  for (const filter of [logsLevelNode, logsSourceNode, logsSinceNode, logsUntilNode]) filter.onchange = () => void loadLogs(1).catch((cause) => error(String(cause)));
  for (const filter of [logsSourceNode, logsQueryNode]) filter.onkeydown = event => { if (event.key === "Enter") void loadLogs(1).catch((cause) => error(String(cause))); };
  node<HTMLButtonElement>("#sessions-refresh").onclick = () => void loadSessions();
  sessionsMoreNode.onclick = () => void loadSessions(sessionRetry?.page ?? (sessionLoaded ? sessionPage + 1 : 1), sessionRetry?.append ?? sessionLoaded);
  if (typeof IntersectionObserver !== "undefined") new IntersectionObserver(entries => {
    if (!node<HTMLDivElement>("#information-panel").hidden && sessionLoaded && !sessionRetry && entries.some(entry => entry.isIntersecting)) void loadSessions(sessionPage + 1, true);
  }, { root: sessionsScrollNode }).observe(sessionsMoreNode);
  logsMoreNode.onclick = () => void loadLogs(logPage + 1, true).catch((cause) => error(String(cause)));
  if (typeof IntersectionObserver !== "undefined") new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) void loadLogs(logPage + 1, true).catch((cause) => error(String(cause)));
  }, { rootMargin: "200px" }).observe(logsMoreNode);
  node<HTMLButtonElement>("#refresh").onclick = () => void load();
  node<HTMLButtonElement>("#check-versions").onclick = () => void request("/api/versions/check", "POST", {}).then(() => load()).catch((cause) => error(String(cause)));
  node<HTMLButtonElement>("#save-update-policy").onclick = () => void request("/api/update-policy", "PATCH", { mode: policyNode.value }).then(() => load()).catch((cause) => error(String(cause)));
  node<HTMLButtonElement>("#save-plugin-trust").onclick = () => { const button = node<HTMLButtonElement>("#save-plugin-trust"); button.disabled = true; trustStatusNode.textContent = "正在保存…"; void request("/api/plugin-trust", "PATCH", pluginTrustConfig).then(() => { pluginTrustDirty = false; trustStatusNode.textContent = "信任设置已保存"; return load(false); }).catch((cause) => { trustStatusNode.textContent = String(cause); }).finally(() => { button.disabled = false; }); };
  node<HTMLButtonElement>("#update-core").onclick = () => { if (confirm("确认检查后台更新？有更高版本时将升级并自动重启")) void request("/api/update", "POST", {}).then(() => { error("后台正在检查更新，有更高版本时升级并重启；结果请查看运行日志"); }).catch((cause) => error(String(cause))); };
  node<HTMLButtonElement>("#pair-button").onclick = () => {
    const code = pairCodeNode.value.trim();
    if (!/^\d{6}$/.test(code)) return error("请输入 6 位配置码");
    void request("/api/pair", "POST", { code }).then((result) => {
      authToken = result.token; localStorage.setItem("mab-login-token", result.token); localStorage.setItem("mab-login-expires-at", String(result.expiresAt)); pairCodeNode.value = ""; loginRequested = false;
      if (window.location?.hash === "#access-panel") window.history.replaceState(null, "", window.location.pathname + window.location.search);
      return load();
    }).catch((cause) => error(String(cause)));
  };
  node<HTMLButtonElement>("#pair-code-button").onclick = () => {
    const button = node<HTMLButtonElement>("#pair-code-button"); button.disabled = true;
    void request("/api/pair-code").then((result) => {
      pairCodeNode.value = result.code;
      node<HTMLElement>("#pair-status").textContent = "已获取本机配置码，请点击“配对登录”；登录后可管理历史绑定。";
      error("");
    }).catch((cause) => error(`${cause instanceof Error ? cause.message : String(cause)}。请在后台所在电脑运行 mab pair 获取配置码，再在此配对。`)).finally(() => { button.disabled = false; });
  };
  node<HTMLButtonElement>("#search-packages").onclick = () => void loadCatalog().catch((cause) => error(String(cause)));
  packageSearchNode.onkeydown = (event) => { if (event.key === "Enter") void loadCatalog().catch((cause) => error(String(cause))); };
  node<HTMLFormElement>("#install-local-form").onsubmit = (event) => {
    event.preventDefault();
    void request("/api/plugins/install", "POST", { source: pluginPathNode.value.trim() })
      .then(() => { pluginPathNode.value = ""; return load(); }).catch((cause) => error(String(cause)));
  };
  void load();
  setInterval(() => { if (!document.hidden) void load(false); }, 10_000);
  setInterval(() => { if (!document.hidden) void loadCatalog().catch((cause) => error(String(cause))); }, 300000);

  function newerVersion(remote: string, current: string): boolean {
    const parse = (value: string) => { const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value); return match ? match.slice(1).map(Number) : undefined; };
    const a = parse(remote), b = parse(current); if (!a || !b) return false;
    return a.some((part, index) => part !== b[index] && part > b[index] && a.slice(0, index).every((item, i) => item === b[i]));
  }
})();
