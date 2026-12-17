# Manager 动态 CDP 端口回传验收

最终源码提交：`624ae1329fd317f1e53daa10fd10c6046dc5b62a`；主体修复：`a330661945077c9cec757e1663d5e5c0116a03d9`。

## 故障定位

`.225` 的 WorkBuddy 1.1.52 健康接口已返回 `ready` 和实际端口 `62660`，持久状态区分 `preferredPort: 9229` 与 `port: 62660`。此前发布已验证聊天成功，但未验证管理员对外回复中的运行时地址。

宿主 `currentAgentAvailability()` 读取健康状态后，只返回 `available/reason`，丢弃了实际连接信息；`RequestManagement.listAgents()` 因而无法把端口交给 Manager。Manager 原来的目录与表格也没有端口字段。进一步复核发现，本工程 AUN 的 `catalogResult()` 只透传字段白名单，也会丢弃新增连接信息。当前代码未发现 Manager 主动把 62660 改写成 9229 的分支；能确认的是回复缺失实际端口，尚不能断定外部管家如何生成默认值。

## 修复与回归

宿主使用本次健康检查已确认的实际端口，返回 `agents[].connection = { transport: "cdp", host: "127.0.0.1", port }`；管理员 JSON、帮助和表格均呈现。地址属于桥接所在主机。离线、健康读取失败、无合法端口及千问中继模式均不补默认地址；帮助明确缺失代表未知，不能据默认端口未监听判失败。每次调用重新读取，允许动态端口变化，仅返回连接字段白名单。

AUN 的 `catalog/result` 校验并透传连接白名单，不暴露额外字段，旧目录没有此字段仍兼容。独立复核发现 ZCode 委托健康端口尚未随恢复同步，本轮明确不发布其 connection，防止把旧值声明为实际监听地址；对应健康契约需另行修复。

Manager 和 AUN 两层回归均先在旧实现上复现 connection 缺失，修复后通过。补充后的完整 `npm test` 设置独立 `TMPDIR` 后 3667 项通过、0 失败、42 项跳过，包含构建所有包；独立复核无阻塞问题。首次未设置 `TMPDIR` 导致依赖该环境的既有用例失败，补齐测试环境后复测通过。跳过项主要为 Linux 无法执行的 Windows 平台验收，另有既有飞书驱动跳过项。`git diff --check` 通过。

## 真机结果与范围

从已提交源码归档独立构建候选，压缩包 SHA256：`23dcecf16215a54408ec69f23fa686702565552028179a1637ae230761064ea4`。先在 `.246` 验证成功，再在 `.225` 验证同一候选。脚本：`tests-ts/manager-cdp-real-host.cjs`。

| 主机 | 实际加载的 WorkBuddy | JSON/帮助/表格及 AUN catalog/result 返回 | 返回端口的真实页面 | 结果 |
| --- | --- | --- | --- | --- |
| `.246` / DESKTOP-HANKUMD | 1.1.53-test.20261217.1 | 127.0.0.1:55868 | WorkBuddy / page | 通过 |
| `.225` / DESKTOP-807RE41 | 1.1.52 | 127.0.0.1:62660 | WorkBuddy / page | 通过 |

候选宿主使用独立配置与状态目录，真实 WorkBuddy 插件从实际持久元数据发现端口，禁用启动与积分领取；入口使用进程内测试通道，经候选宿主授权和 Manager 处理后序列化回复。结果随后经真实 AUN catalog/result 实现校验、查询原请求，再直接访问返回端口的 `/json/list` 确认真实 WorkBuddy 页面，最后复核常驻健康接口端口一致。

本轮未发送桌面任务或外部 AUN 消息，未更换常驻插件或后台，未发布 npm；这里证明候选代码及真实 CDP 的回复链路，不代表常驻系统已升级或外部管家已采用新字段。生效需升级后台与 Manager；经本工程 AUN catalog 取目录的调用链还需采用相应 AUN 实现。

原始结果见同目录 `2026-12-17-manager-cdp.json`。远端证据位于两台主机 `%USERPROFILE%\.agent-bridge\verification\manager-cdp-624ae132-result\result.json`。首轮 a3306619 验收记录保留在 Git 历史提交 2454f92f。
