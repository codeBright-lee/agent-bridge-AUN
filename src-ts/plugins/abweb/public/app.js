(() => {
    const node = (selector) => document.querySelector(selector);
    const pluginsNode = node("#plugins");
    const messagesNode = node("#messages");
    const messagesEmpty = node("#messages-empty");
    const logsNode = node("#logs");
    const logsEmpty = node("#logs-empty");
    const logsPageNode = node("#logs-page");
    const errorNode = node("#error");
    const pairCodeNode = node("#pair-code");
    const packageSearchNode = node("#package-search");
    const catalogNode = node("#catalog");
    const pluginPathNode = node("#plugin-path");
    const picker = node("#plugin-picker");
    const aidList = node("#aids");
    const versionsNode = node("#versions");
    const policyNode = node("#update-policy");
    const policyStatusNode = node("#update-policy-status");
    const loginExpiry = Number(localStorage.getItem("mab-login-expires-at") ?? 0);
    if (loginExpiry <= Date.now()) {
        localStorage.removeItem("mab-login-token");
        localStorage.removeItem("mab-login-expires-at");
    }
    let authToken = localStorage.getItem("mab-login-token") ?? sessionStorage.getItem("mab-token") ?? "";
    let aids = [];
    let plugins = [];
    let pluginConfigs = {};
    let pluginVersions = {};
    let logPage = 1;
    let logHasNext = false;
    let loading = false;
    let creatingAid = false;
    let canCreateAid = false;
    const installingPackages = new Set();
    function error(message) { errorNode.textContent = message; errorNode.hidden = !message; }
    async function loadCatalog() {
        const result = await request(`/api/plugins/catalog?q=${encodeURIComponent(packageSearchNode.value.trim())}`);
        const items = result.plugins ?? [];
        catalogNode.replaceChildren();
        if (!items.length) {
            catalogNode.textContent = "未找到已声明类型的 npm 插件";
            return;
        }
        const typeNames = { agent: "Agent", channel: "通道", management: "管理" };
        const table = document.createElement("table");
        table.className = "catalog-table";
        const head = document.createElement("thead");
        const headRow = document.createElement("tr");
        for (const label of ["名称", "版本", "类型", "描述", "操作"]) {
            const cell = document.createElement("th");
            cell.scope = "col";
            cell.textContent = label;
            headRow.append(cell);
        }
        head.append(headRow);
        const body = document.createElement("tbody");
        for (const plugin of items) {
            const installed = plugins.find((item) => item.id === plugin.name.replace(/^agent-bridge-/, ""));
            const versionStatus = installed ? pluginVersions[installed.id] : undefined;
            const isUpgrade = Boolean(installed && versionStatus?.packageName === plugin.name && newerVersion(plugin.version, installed.version));
            const row = document.createElement("tr");
            for (const value of [plugin.name, `v${plugin.version}`, typeNames[plugin.type] ?? plugin.type, plugin.description || "无描述"]) {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.append(cell);
            }
            const actionCell = document.createElement("td");
            const action = isUpgrade ? "升级" : installed ? "已安装" : "安装";
            const install = document.createElement("button");
            install.type = "button";
            install.className = "catalog-action";
            install.title = `${action} ${plugin.name}`;
            install.textContent = installingPackages.has(plugin.name) ? "处理中…" : action;
            install.disabled = Boolean(installed && !isUpgrade) || installingPackages.has(plugin.name);
            if (!install.disabled)
                install.onclick = () => {
                    installingPackages.add(plugin.name);
                    install.disabled = true;
                    install.textContent = isUpgrade ? "升级中…" : "安装中…";
                    void (isUpgrade ? request(`/api/plugins/${encodeURIComponent(installed.id)}/update`, "POST", { packageName: plugin.name, version: plugin.version }) : request("/api/plugins/install", "POST", { packageName: plugin.name })).then(() => load()).catch((cause) => error(String(cause))).finally(() => { installingPackages.delete(plugin.name); if (install.isConnected) {
                        install.disabled = false;
                        install.textContent = action;
                    } });
                };
            actionCell.append(install);
            row.append(actionCell);
            body.append(row);
        }
        table.append(head, body);
        catalogNode.append(table);
    }
    async function request(path, method = "GET", body) {
        const response = await fetch(path, { method, headers: {
                accept: "application/json", ...(body ? { "content-type": "application/json" } : {}),
                ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
            }, ...(body ? { body: JSON.stringify(body) } : {}) });
        const data = await response.json();
        if (response.status === 401) {
            localStorage.removeItem("mab-login-token");
            localStorage.removeItem("mab-login-expires-at");
            sessionStorage.removeItem("mab-token");
            authToken = "";
            node("#access-panel").hidden = false;
            throw new Error("登录已过期，请重新配对");
        }
        if (!response.ok)
            throw new Error(data.error ?? `请求失败：${response.status}`);
        return data;
    }
    function button(label, title, run) {
        const item = document.createElement("button");
        item.type = "button";
        item.textContent = label;
        item.title = title;
        item.onclick = () => { void run().catch((cause) => error(String(cause))); };
        return item;
    }
    async function load(refreshCatalog = true) {
        if (loading)
            return;
        loading = true;
        try {
            error("");
            const [health, plugins, identities, messages, versions, policy] = await Promise.all([
                request("/api/health"), request("/api/plugins"), request("/api/aids"), request("/api/messages"), request("/api/versions"), request("/api/update-policy"),
            ]);
            policyNode.value = policy.mode;
            policyStatusNode.textContent = `当前：${policyNode.options[policyNode.selectedIndex]?.text ?? policy.mode}`;
            renderVersions(versions);
            pluginVersions = Object.fromEntries((versions.plugins ?? []).map((plugin) => [plugin.id, plugin.versionStatus]));
            node("#health").textContent = `服务运行中 · ${health.plugins} 个插件`;
            node("#access-panel").hidden = true;
            aids = identities.aids ?? [];
            canCreateAid = Boolean(identities.canCreate);
            node('#create-aid-form button[type="submit"]').disabled = !canCreateAid || creatingAid;
            node("#aid-plugin-status").textContent = identities.message || "";
            const installed = plugins.plugins ?? [];
            pluginConfigs = Object.fromEntries(await Promise.all(installed.map(async (plugin) => [plugin.id, await request(`/api/plugins/${encodeURIComponent(plugin.id)}/config`)])));
            if (refreshCatalog)
                renderPlugins(installed);
            const groups = identities.groups ?? { evolcore: aids, muAgentBridge: [] };
            aidList.replaceChildren(...[["EvolCore · 已连接", groups.evolcore ?? []], ["mu-agent-bridge · 已连接", groups.muAgentBridge ?? []]].flatMap(([label, values]) => {
                const heading = document.createElement("tr");
                const headingCell = document.createElement("th");
                headingCell.colSpan = 4;
                headingCell.scope = "rowgroup";
                headingCell.textContent = `${label}（${values.length}）`;
                heading.append(headingCell);
                const items = values.map((aid) => {
                    const item = document.createElement("tr");
                    item.className = "aid-row";
                    const name = document.createElement("td");
                    name.textContent = aid;
                    const source = document.createElement("td");
                    source.textContent = String(label);
                    const ownIdentity = (pluginConfigs.aun?.identities ?? []).includes(aid);
                    const linked = installed.filter((plugin) => plugin.type === "agent" || plugin.capabilities?.includes("chat")).filter((plugin) => ownIdentity ? pluginConfigs.aun?.bindings?.[aid] === plugin.id : pluginConfigs[plugin.id]?.aid === aid).map((plugin) => plugin.displayName || plugin.id);
                    const current = document.createElement("td");
                    current.className = "muted";
                    current.textContent = linked.length ? linked.join("、") : "未关联插件";
                    const action = document.createElement("td");
                    const select = document.createElement("select");
                    select.setAttribute("aria-label", `${aid} 关联插件`);
                    select.append(new Option("关联插件", ""), ...installed.filter((plugin) => plugin.type === "agent" || plugin.capabilities?.includes("chat")).map((plugin) => new Option(plugin.displayName || plugin.id, plugin.id)));
                    select.disabled = !aids.includes(aid);
                    select.onchange = () => { if (select.value)
                        void request(`/api/plugins/${encodeURIComponent(select.value)}/aid`, "PATCH", { aid }).then(() => load()).catch((cause) => error(String(cause))); };
                    action.append(select);
                    item.append(name, source, current, action);
                    return item;
                });
                if (!items.length) {
                    const row = document.createElement("tr");
                    const cell = document.createElement("td");
                    cell.colSpan = 4;
                    cell.className = "muted";
                    cell.textContent = "暂无已连接 AID";
                    row.append(cell);
                    items.push(row);
                }
                return [heading, ...items];
            }));
            node("#aid-count").textContent = `${aids.length} 个`;
            renderMessages(messages.messages ?? []);
            if (refreshCatalog)
                void loadCatalog().catch((cause) => { catalogNode.textContent = `远程插件目录暂时不可用：${cause instanceof Error ? cause.message : String(cause)}`; });
        }
        catch (cause) {
            node("#access-panel").hidden = false;
            error(cause instanceof Error ? cause.message : String(cause));
        }
        finally {
            loading = false;
        }
    }
    function renderVersions(data) {
        const entries = [data.core, ...(data.plugins ?? []).map((plugin) => plugin.versionStatus)].filter(Boolean);
        versionsNode.replaceChildren(...entries.map((entry) => {
            const row = document.createElement("div");
            row.className = "version-row";
            row.textContent = `${entry.packageName} · 当前 ${entry.currentVersion} · ${entry.latestVersion ? `最新 ${entry.latestVersion}` : "最新版本未知"} · ${entry.state}${entry.error ? ` · ${entry.error}` : ""}`;
            return row;
        }));
        if (!entries.length)
            versionsNode.textContent = "尚未检查版本";
    }
    function renderPlugins(items) {
        plugins = items;
        const selected = picker.value || items[0]?.id;
        const groups = [["Agent", items.filter((plugin) => plugin.type === "agent" || (!plugin.type && plugin.capabilities?.includes("chat")))], ["Channel", items.filter((plugin) => plugin.type === "channel" || plugin.capabilities?.includes("channel"))], ["管理", items.filter((plugin) => plugin.type === "management" || (!plugin.type && plugin.capabilities?.includes("management")))]];
        picker.replaceChildren(...groups.flatMap(([label, group]) => {
            const options = document.createElement("optgroup");
            options.label = label;
            options.append(...group.map((plugin) => new Option(`${plugin.displayName || plugin.id} · v${plugin.version} · ${plugin.status}`, plugin.id)));
            return group.length ? [options] : [];
        }));
        picker.value = items.some((plugin) => plugin.id === selected) ? selected : items[0]?.id ?? "";
        pluginsNode.replaceChildren();
        for (const plugin of items.filter((item) => item.id === picker.value)) {
            const item = document.createElement("article");
            item.className = "plugin-row";
            const main = document.createElement("div");
            main.className = "plugin-main";
            const name = document.createElement("strong");
            name.textContent = plugin.displayName || plugin.id;
            const meta = document.createElement("span");
            meta.className = "muted";
            meta.textContent = `${plugin.id} · 当前版本 v${plugin.version}`;
            const status = document.createElement("span");
            status.className = `status status-${plugin.status}`;
            status.textContent = plugin.status;
            main.append(name, meta, status);
            const dependencies = Object.entries(plugin.manifest?.dependencies ?? {});
            if (dependencies.length) {
                const detail = document.createElement("small");
                detail.className = "muted";
                detail.textContent = `依赖：${dependencies.map(([id, range]) => `${id} ${range}`).join("；")}`;
                main.append(detail);
            }
            if (plugin.error) {
                const detail = document.createElement("small");
                detail.className = "error-text";
                detail.textContent = plugin.error;
                main.append(detail);
            }
            if (plugin.dependencyStatus?.length) {
                const detail = document.createElement("small");
                detail.className = "error-text";
                detail.textContent = `依赖：${plugin.dependencyStatus.join("；")}`;
                main.append(detail);
            }
            const controls = document.createElement("div");
            controls.className = "controls";
            if (pluginVersions[plugin.id]?.state === "update-available" && plugin.path.includes("node_modules")) {
                controlsUpgrade(plugin.id);
                controls.append(button("下载", `下载 ${plugin.id}`, async () => { await request(`/api/plugins/${encodeURIComponent(plugin.id)}/download`, "POST", { packageName: plugin.packageName, version: pluginVersions[plugin.id]?.latestVersion }); await load(); }));
            }
            const select = document.createElement("select");
            select.setAttribute("aria-label", `${plugin.id} 的 AID`);
            select.append(new Option("不绑定 AID", ""), ...aids.map((aid) => new Option(aid, aid)));
            select.value = pluginConfigs[plugin.id]?.aid ?? "";
            if (plugin.type === "agent" || plugin.capabilities?.includes("chat"))
                controls.append(select, button("关联 AID", "保存此插件使用的 AID", async () => {
                    await request(`/api/plugins/${encodeURIComponent(plugin.id)}/aid`, "PATCH", { aid: select.value });
                    await load();
                }));
            for (const [label, action] of [["启动", "start"], ["停止", "stop"], ["重载", "reload"]]) {
                controls.append(button(label, `${label} ${plugin.id}`, async () => { await request(`/api/plugins/${encodeURIComponent(plugin.id)}/${action}`, "POST"); await load(); }));
            }
            if (plugin.path.includes(".agent-bridge") && plugin.path.includes("node_modules"))
                controls.append(button("卸载", `卸载 ${plugin.id}`, async () => {
                    if (confirm(`卸载 ${plugin.displayName}？`)) {
                        await request(`/api/plugins/${encodeURIComponent(plugin.id)}`, "DELETE");
                        await load();
                    }
                }));
            item.append(main, controls);
            pluginsNode.append(item);
            function controlsUpgrade(id) { controls.append(button("升级", `升级 ${id}`, async () => { await request(`/api/plugins/${encodeURIComponent(id)}/update`, "POST", {}); await load(); })); }
        }
        if (!items.length)
            pluginsNode.textContent = "暂无插件";
    }
    function renderMessages(messages) {
        messagesNode.replaceChildren();
        messagesEmpty.hidden = messages.length > 0;
        for (const message of messages) {
            const row = document.createElement("tr");
            if (message.direction === "error")
                row.className = "message-error";
            for (const value of [new Date(message.time).toLocaleString(), message.pluginId, message.agentAid || "未提供", message.peer || "未提供", { request: "请求", reply: "回复", error: "错误" }[message.direction], message.direction === "error" ? "—" : message.text, message.direction === "error" ? message.text : "—"]) {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.append(cell);
            }
            messagesNode.append(row);
        }
    }
    function renderLogs(data) {
        logsNode.replaceChildren();
        logsEmpty.hidden = data.logs.length > 0;
        logPage = data.page;
        logHasNext = data.hasNext;
        logsPageNode.textContent = `第 ${data.page} 页`;
        for (const log of data.logs) {
            const row = document.createElement("tr");
            for (const value of [new Date(log.time).toLocaleString(), log.level, log.source, log.message, log.fields ? JSON.stringify(log.fields) : ""]) {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.append(cell);
            }
            logsNode.append(row);
        }
    }
    async function loadLogs(page = logPage) { renderLogs(await request(`/api/logs?page=${page}&pageSize=100`)); }
    for (const [tabId, panelId] of [["settings-tab", "settings-panel"], ["messages-tab", "messages-panel"], ["logs-tab", "logs-panel"]]) {
        node(`#${tabId}`).onclick = () => {
            for (const [otherTab, otherPanel] of [["settings-tab", "settings-panel"], ["messages-tab", "messages-panel"], ["logs-tab", "logs-panel"]]) {
                const selected = otherTab === tabId;
                node(`#${otherTab}`).setAttribute("aria-selected", String(selected));
                node(`#${otherPanel}`).hidden = !selected;
            }
            if (tabId === "logs-tab")
                void loadLogs().catch((cause) => error(String(cause)));
        };
    }
    node("#logs-refresh").onclick = () => void loadLogs().catch((cause) => error(String(cause)));
    node("#logs-prev").onclick = () => { if (logPage > 1)
        void loadLogs(logPage - 1).catch((cause) => error(String(cause))); };
    node("#logs-next").onclick = () => { if (logHasNext)
        void loadLogs(logPage + 1).catch((cause) => error(String(cause))); };
    node("#refresh").onclick = () => void load();
    node("#check-versions").onclick = () => void request("/api/versions/check", "POST", {}).then(() => load()).catch((cause) => error(String(cause)));
    node("#save-update-policy").onclick = () => void request("/api/update-policy", "PATCH", { mode: policyNode.value }).then(() => load()).catch((cause) => error(String(cause)));
    node("#update-core").onclick = () => { if (confirm("确认升级后台并自动重启？"))
        void request("/api/update", "POST", {}).then(() => { error("后台正在升级，页面将在几秒后恢复"); }).catch((cause) => error(String(cause))); };
    picker.onchange = () => renderPlugins(plugins);
    node("#pair-button").onclick = () => {
        const code = pairCodeNode.value.trim();
        if (!/^\d{6}$/.test(code))
            return error("请输入 6 位配置码");
        void request("/api/pair", "POST", { code }).then((result) => {
            authToken = result.token;
            sessionStorage.removeItem("mab-token");
            localStorage.setItem("mab-login-token", result.token);
            localStorage.setItem("mab-login-expires-at", String(result.expiresAt));
            pairCodeNode.value = "";
            return load();
        }).catch((cause) => error(String(cause)));
    };
    node("#search-packages").onclick = () => void loadCatalog().catch((cause) => error(String(cause)));
    packageSearchNode.onkeydown = (event) => { if (event.key === "Enter")
        void loadCatalog().catch((cause) => error(String(cause))); };
    node("#install-local-form").onsubmit = (event) => {
        event.preventDefault();
        void request("/api/plugins/install", "POST", { source: pluginPathNode.value.trim() })
            .then(() => { pluginPathNode.value = ""; return load(); }).catch((cause) => error(String(cause)));
    };
    node("#create-aid-form").onsubmit = (event) => {
        event.preventDefault();
        const aid = node("#new-aid").value.trim();
        const ownerAid = node("#owner-aid").value.trim();
        const result = node("#aid-result");
        if (!canCreateAid || creatingAid)
            return;
        creatingAid = true;
        node('#create-aid-form button[type="submit"]').disabled = true;
        result.textContent = "正在创建 AID…";
        void request("/api/aids", "POST", { aid, ownerAid }).then((created) => {
            result.textContent = created.status === "等待 Owner 确认" ? `${aid} 等待 Owner 确认` : created.connection === "ready" ? `${aid} 已创建并连接` : `${aid} 已创建，但尚未连接；请查看 AUN 插件日志`;
            return load(false);
        }).catch((cause) => { result.textContent = ""; error(String(cause)); }).finally(() => {
            creatingAid = false;
            node('#create-aid-form button[type="submit"]').disabled = !canCreateAid;
        });
    };
    void load();
    setInterval(() => { if (!document.hidden && !creatingAid)
        void load(false); }, 10_000);
    function newerVersion(remote, current) {
        const parse = (value) => { const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value); return match ? match.slice(1).map(Number) : undefined; };
        const a = parse(remote), b = parse(current);
        if (!a || !b)
            return false;
        return a.some((part, index) => part !== b[index] && part > b[index] && a.slice(0, index).every((item, i) => item === b[i]));
    }
})();
