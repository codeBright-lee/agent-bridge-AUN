# Bridge 关联后自动发布名片的 `.246` 验证

日期：2026-11-20（北京时间）。源码提交：`b973904857e275643be71bcf33931eff4623c101`。测试包：`agent-bridge-aun@1.0.76-test.20261120.2`，未发布 npm。

## 结果与限制

自动发布已经在 `.246` 的真实 AUN 网络验证通过：调用候选插件的 `identity.bind(manager)` 后，Bridge 使用自己的身份签名发布标准名称、描述。测试主机没有 Owner `lihui7.agentid.cn` 的私钥，也没有直接写 Owner contacts。真实名片变化如下：

| 字段 | 发布前 | 发布后 |
| --- | --- | --- |
| name | bridge246 | bridge246 桌面桥接 |
| description | 本机桌面能力总览与CLI中继：先 /abhelp 或 /ablist --json，上级自动选桥和桌面，/abcall 执行，实际附件回原Peer话题。 | 本机桌面桥接：先 /abhelp 或 /ablist --json 查询可用桌面，再 /abcall 派发任务；遵循现有调用授权。 |
| 签名状态 | verified | verified |

发布后健康详情 `bridgeAgentMd[bridge246.agentid.cn].status=ready`。原正文及其余 frontmatter 保持一致，未新增 `exttype`。真实上传共 1 次；用保存的关联配置停用、恢复插件后不重复上传。

Owner contacts 同步未通过验收。12:43:54 和 12:46:52 从 Owner Storage 重新读取时，联系人仍是旧名称、旧描述，`remark` 为空。后一次只读复核确认，公开名片已是新资料且签名有效，但 contacts 仍未同步。候选 CLI 执行：

```text
mab aun bridge resolve --host 246 --self 209530905.agentid.cn --json
→ BRIDGE_PURPOSE_MISMATCH，退出码 2
→ Owner 联系人名称与 Bridge 最新签名名称不一致，请先刷新名录
```

这表示发布者与 Owner 名录同步是两个独立阶段，不能把名片发布成功视为 contacts 或 devproj 名录已经更新。外部 EvolCore 的现有名录生成器读取 contacts；ACP-APP 的现有 Owner 资料事件处理器负责导入已验签资料，二者仅做只读核对，没有修改。没有证据定位本次 Owner 端事件未完成的具体原因。

本轮未操作 devproj 的身份、文件或会话，未执行 devproj 到 WorkBuddy 的桌面任务。完成 Owner 端既有资料同步后，还需分别验收 contacts 及 devproj 内部联系人行；预期标准行是 `- bridge246 桌面桥接 | bridge246.agentid.cn`。Owner 自定义称呼应继续保留，不通过强写备注绕过同步。

## 构建与测试

- `npm test`：2297 项，2273 通过、0 失败、24 跳过。其中 23 项依赖 Windows，另 1 项跨文件系统测试受当前托管会话只能使用 TMPDIR 的限制。
- 停用顺序修复后的插件与名片专项：78 项全部通过。
- `npm run build:packages`、AUN 包发布预检、`npm pack --dry-run` 及实际打包通过。
- 在隔离目录实际安装 tarball 并加载插件，通过包清单、插件清单和运行时版本一致性检查。
- `git diff --check` 通过。

候选包 SHA-256：`97f7ccc292285ecec468ab3c6476b1b12ba883d2d1995160d168f004f7bbd74c`。

候选包完整性：`sha512-3GiREbgyaPNRwfzCv/b2JNsnVn8CAuVqsJdoGkqbUxo+b4owjBvt3tVGsfSs8x6bmfrhP3s7PJ8otqEqswSDPQ==`。

## 测试范围与部署状态

候选仅安装到 `.246` 当前会话的独立临时目录，使用独立 SDK slot；隔离插件抑制聊天和 Owner 资料事件回调，桌面调用入口会主动报错。真实变更只有已授权的 Bridge 自身名片发布，contacts 直接写入、聊天发送、桌面调用均为 0；contacts 的备注、权限及屏蔽项回读保持一致。

测试前后线上 daemon 健康均为 `ok`，AUN 仍为 `1.0.76-test.20261119.2`，AUN/manager 配置摘要、AUN 入口与清单摘要一致。隔离候选已停止，最终检查隔离 Node 进程数为 0。因 contacts 与外部调用验收尚未通过，本轮未替换线上插件、未发布 npm、未创建正式发布标签。

详细机器证据见 [同名 JSON](2026-11-20-bridge-auto-agentmd-246.json)。
