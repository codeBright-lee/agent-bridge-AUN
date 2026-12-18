# WorkBuddy 会话连续性发布及 .225 升级

已在 .246 完成 22 项真实验收，再发布 npm，并通过正规后台与插件升级接口将 .225 升级成功。实际构建源码提交：`5b451bc15857835ef23be4c6f9f364d7b2215033`。

| npm 包 | 上一正式版本 | 新版本 | registry 完整性 |
| --- | --- | --- | --- |
| `agent-bridge-aun` | 1.0.113 | 1.0.114 | `sha512-b0NkKusq8S/OHs999ZZGScJAUPz1n6SLbzmqGAarN2RuW6tkIYNEtN6Ab/MvNTnBOJ1hxst8DvRjCb1NV/boHw==` |
| `agent-bridge-auncore` | 1.0.99 | 1.0.101 | `sha512-kmocRJ9sjBk7Rx92yhvsviQT61tf4yDQswoNSqlzXjCQrRA3ECTmWWITiW5yUNqp9l+wPbB6qgateU4i10zCbQ==` |
| `agent-bridge-workbuddy` | 1.1.52 | 1.1.54 | `sha512-UNuWUla0UEJKIoqCbCfX7J1uPZoTVMaWcIk8Ss8+9ZtAWp0WSDQq6PX9ZoJt84VxfyBqh7NQPx9fNYdpK8XqiQ==` |

Manager 插件保留 1.0.8；本轮 Manager 派发会话的修正在后台宿主中，因此后台必须同步升级。相同来源双方 AID、话题和目标身份绑定代次沿用同一逻辑及原生会话，第二句保留第一句上下文；身份、话题或绑定代次变化时隔离。AUN 与 WorkBuddy 包同时包含本轮原生会话回执定位、提交与多行正文核验修正。

发布前专项回归 240 项通过；完整测试 3791 项通过、0 失败、42 项按既有条件跳过。三包发布预检、build:packages、dry-run 文件清单、候选包隔离安装加载和 .246 逐文件核验通过。对照各包上一正式标签与 npm 实际 tarball 判断变更。发布后 registry 版本及 SHA512 与已验收 tarball 完全相同，隔离安装 registry 包后再次逐文件核验、加载成功。

.246 验证真实加密 AUN → Manager → WorkBuddy → 回复，以及同话题续聊、切换话题、AUN 重载、真实后台重启、实际回滚至 registry 1.0.113 后的健康和绑定恢复、重新升级后的原话题续聊、同 AID 重新授权与更换目标 AID、绑定代次隔离。原生历史证据见验收记录；先前两次未通过的候选均未发布。

.225 当前运行后台 1.0.114、AUN 1.0.101、WorkBuddy 1.1.54，相关插件 ready，后台健康；包内全部 217 个发布文件与 registry 已验收包逐一匹配，构建提交一致。后台日志于 `2026-12-18T10:01:27.395Z` 记录自动升级 1.0.113 → 1.0.114；当前 PID `14932` 创建于 `2026-12-18T10:02:09.341000+00:00`，运行命令与安装配置中的 Node、CLI 路径一致，证实后台已重启。后台由已有自动更新器先行完成，随后通过插件升级接口完成 AUN、WorkBuddy 升级及健康核验。动态 CDP 端口为 62660，真实 AUN /ablist 返回端口与插件健康中的实际端口一致。

.225 使用现有本地 AID `qw29208.agentid.cn`，通过系统已有同 Owner 规则调用 `bridge-bikhz7.agentid.cn`，未放宽白名单。天气首轮与未重复提供天气及校验串的第二句均成功收到真实 AUN 回复，逻辑会话 ID 均为 `management-a73e867fe4fdd141958c741a79fe42726005ec85f060f51b291e9af4c6fe3185`，原生 Conversation ID 均为 `9632ffe0-e295-4446-ae3b-9e12c684b572`；原生历史第二轮 completed 并引用了第一轮校验串及天气，证明没有把旧历史当成新回复。原来的桌面选中会话已恢复，旧历史保留。

三个附注发布标签已打在实际构建源码提交上，并推送 main 与标签。npm 曾提示后台包异步处理中，等待 registry 可下载、完整性复核成功后才继续发布和 .225 部署。

未重复执行全部 MSI 安装矩阵及外部调用端的原生持久 skill 登记；上述真实 AUN、桌面续聊、重启及回滚已验收。完整包哈希、正式标签、原始回包和 .225 原生请求历史见同名 JSON。
