# Bridge 路由更新后的 `.246` 复测

日期：2026-11-20（北京时间）。本轮使用隔离候选 `agent-bridge-aun@1.0.76-test.20261119.2`，未发布 npm。

> 历史记录：本文是旧候选对自定义字段方案的验证，下面关于补充 `exttype` 和 `bridge_route` 的结论已废弃，不应继续执行。现行方案只使用标准名片名称、描述及现有 contacts 字段；关联后自动发布的真实验证见 [新记录](2026-11-20-bridge-auto-agentmd-246.md)。

## 测试结果

候选包来源为提交 `bd2033bd91c645c0e46f54559d3b7f4e4021f980`，tarball SHA-256 为 `ad2439ecda0e92a41546619e475c00ed6d642cf662cb25310d9419a7870a4b75`。包在 `.246` 的独立临时目录安装并运行真实 AUN SDK；候选插件健康状态为 `ready`，命令路由已注册。

本轮确认 `.246` 的线上 manager 身份已切换为 `bridge246.agentid.cn`，manager 健康状态为 `ready`，`devproj.agentid.cn` 仍在 `allowedPeers` 中，WorkBuddy 仍在可用范围内。Owner Storage 的联系人名录可读，包含 78 个联系人和 2 个群组；`bridge246.agentid.cn` 条目的 Owner 共识为 `lihui7.agentid.cn`。

但用于唯一发现的两项资料仍未同时存在：Owner contacts 条目的 `exttype` 为空，`bridge_route.host_aliases` 为空；该 AID 的名片签名有效、Owner 共识有效，但名片 `exttype` 为空。候选执行：

```text
mab aun bridge resolve --host 246 --self 209530905.agentid.cn --json
→ BRIDGE_NOT_REGISTERED，退出码 2
```

使用无 Owner Storage 读取权限的隔离测试身份执行相同只读解析，按预期返回 `DIRECTORY_READ_FAILED/EACCES`。两种情况都没有猜测候选或遍历并联系其他 Agent。

测试期间 Owner Storage 写入数为 0，桌面调用数为 0。测试前后 `.246` daemon 健康、AUN 插件版本、入口文件摘要、manifest 摘要、配置修订和绑定均未变化。候选实例已停止，隔离目录已删除，npm 未发布。外部 `devproj` 会话到 WorkBuddy 的真实调用闭环本轮未执行。

## 结论

将 `.246` 的 manager AID 切换为 `bridge246.agentid.cn` 已生效，但这不自动补齐 Bridge 发现资料。需该 AID 发布经签名的 `exttype: desktop-bridge` 名片，并由 Owner 管理入口在 contacts 中登记 `bridge_route.host_aliases: ["246"]`；两项资料均能从 Owner 名录和名片重新读取后，再运行解析及外部调用验收。

机器可读结果见同名 JSON 文件。
