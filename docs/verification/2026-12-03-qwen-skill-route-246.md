# 千问办公 .246 技能窗口链路验收

2026-12-03（北京时间），仅在 `molian@192.168.31.246` 的千问办公 `2.4.3-26120204` 执行。**股票、短剧两条 CDP 导航链各连续重放两次通过；重放只加载技能，未向模型提交任务。** 股票真实取数被连接器缺失阻断；短剧另有真实技能调用及文件内容证据。原 [14 项矩阵](2026-12-03-qwen-semantic-test-matrix.md) 尚未全部通过。

## 语义与窗口的对应关系

用户本轮明确要求：首次发现功能后，保存实际控件与页面路径；第二次直接通过 CDP 重放到对应功能，不能把“找技能”交给普通聊天。语义在这里对应一个已发现的技能入口，股票代码、剧本要求属于加载该技能之后的业务输入。

现场只有一个千问主窗口，CDP target 为 `26AD1E322B320C7D4CD897D866E617CA`，标题为“千问办公”。其页面 URL 始终为 `file:///C:/Users/molian/AppData/Local/Programs/QwenWorkCN/2.4.3-26120204/resources/app.asar/out/renderer/index.html#windowId=main&windowStorageId=main`。不是每个步骤都打开独立系统窗口；市场是主窗口内页面，详情是同一页面的弹窗，使用技能后回到新对话。不能仅凭 URL 相同认定没有导航。

| 顺序 | 到达的页面或弹窗 | CDP 实际定位与动作 | 核对条件 |
| --- | --- | --- | --- |
| 1 | 技能与扩展页 | 可见 `button`，正文精确为 `技能 · 扩展`，点击 | 当前任务已空闲，草稿和待发附件均不会被覆盖 |
| 2 | 技能页 | 可见 `[role="tab"]`，正文精确为 `技能`，点击 | 标签唯一 |
| 3 | 技能市场 | 可见 `[role="tab"]`，正文精确为 `技能市场`，点击 | 标签唯一 |
| 4 | 市场搜索框 | 没有搜索框时点击 `button[aria-label="搜索"]` | 可见 `input[placeholder="搜索"]` 唯一 |
| 5 | 搜索结果 | 聚焦搜索框，通过 `Input.insertText` 输入已记录的关键词 | 等待目标技能的详情按钮出现 |
| 6 | 目标技能详情弹窗 | `button[aria-label="查看详情 <技能全名>"]`，点击 | `[role="dialog"]` 内名称、发布者、版本均匹配 |
| 7 | 带技能的新对话 | 弹窗内正文精确为 `使用` 的按钮，点击 | 等待真实 `data-mention-id`、中文名称和模板正文全部就绪；任务及子任务 ID 为空、消息数为 0、未生成 |

具体的语义映射保存在 [链路清单](2026-12-03-qwen-skill-routes.json)：

| 语义示例 | 搜索词 | 实际技能 | 发布者及版本 | 新对话的真实标记 |
| --- | --- | --- | --- | --- |
| 查某只 A 股行情、查询贵州茅台信息 | 股票 | A 股行情与基本面速查—鲸腾 | 鲸腾网络，`1.0.0` | `skill:aghq-jbmsc` |
| 写一集短剧、继续短剧创作 | 短剧 | 短剧剧本创作 | `JS-mark`，`1.0.0` | `skill:js-mark-drama-writer` |

这两项已经在发现阶段通过详情页安装。重放脚本要求已有“使用”入口，不自动安装、不选择其他同名近似技能。也没有把链路清单当成任意自然语言自动匹配器：调用者先选定 `stock` 或 `drama`，脚本按固定链路到达实际技能。

目前页面没有显示独立的股票代码输入框、行情列表或数值窗口。因此本次能确定重放的是“股票技能加载链”；不能声称已通过 CDP 在行情窗口选中证券、读到某个价格。所选技能的真实取数仍需其 MCP 数据工具。

## 连续重放与保护检查

复用现有 `QwenCdpClient`，新增 [验收重放脚本](2026-12-03-qwen-skill-route-replay.cjs)。实际使用的干净编译候选源码提交为 `3022acccc3d70ce2827cfa9cb4de7a684a3ec0f6`，其中千问 CDP 客户端源码 SHA-256 与本轮主线文件一致，均为 `67652312ffce1072d93a5434907a35e6ddfbec47b17778a52d994794ff0f3cd5`。没有修改或部署生产插件。

| 检查 | 实际结果 | 证据 |
| --- | --- | --- |
| 股票连续两次重放 | 两次均加载 `skill:aghq-jbmsc`，新对话无消息、无生成 | [第一次](2026-12-03-qwen-skill-route-evidence/stock-final-1.json)、[第二次](2026-12-03-qwen-skill-route-evidence/stock-final-2.json) |
| 短剧连续两次重放 | 两次均加载 `skill:js-mark-drama-writer`，新对话无消息、无生成 | [第一次](2026-12-03-qwen-skill-route-evidence/drama-final-1.json)、[第二次](2026-12-03-qwen-skill-route-evidence/drama-final-2.json) |
| 已有草稿 | 添加本轮测试后缀后执行脚本，退出码 1，导航 0 步，草稿保持原样；随后只撤销本轮后缀 | [保护记录](2026-12-03-qwen-skill-route-evidence/guard-checks.json) |
| 已有待发附件 | 上传一份本轮测试 TXT 后执行脚本，退出码 1，导航 0 步；随后只清理本轮上传的附件 ID | 同上 |
| 原生消息归属 | 股票、短剧两个原生任务各一条用户消息、一条助手消息；无重放导致的新增提交 | [原生历史复核](2026-12-03-qwen-skill-route-evidence/history-final-check.json) |

所有四份最终重放证据都记录同一脚本哈希 `2ce9b0d911d30ea9e5e7dc4696cc0e021634a2719736c202a3c678ca30af6822`。它们是在修正详情页“使用”按钮尚未就绪、技能中文名称异步加载这两处等待条件之后执行的。初次未通过的尝试保留在仓库外原始证据目录，没有计入通过次数。

重放只允许清除这两项技能完全匹配的空白验收模板，以便再次走链路；用户添加的任何其他正文都导致停止。入口缺失、不唯一、禁用、技能身份不匹配或超时均停止，不回退到普通聊天。结束时 `.246` 保留了带“短剧剧本创作”技能的新对话模板，没有发送任务。

复现时先显式通过 SSH 转发已确认的 `.246` CDP 端口，例如：

```sh
ssh -N -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
  -i ~/.ssh/id_ed25519_19216831_246_restore_20261023 \
  -L 19248:127.0.0.1:9228 molian@192.168.31.246
```

另一个终端在本工程运行，编译目录须含现有 `dist/src-ts/plugins/qwenwork/cdp-client.js`，输出文件须不存在：

```sh
node docs/verification/2026-12-03-qwen-skill-route-replay.cjs \
  /tmp/aun-sdk-source-20261203 19248 stock /tmp/qwen-stock-replay-new.json
node docs/verification/2026-12-03-qwen-skill-route-replay.cjs \
  /tmp/aun-sdk-source-20261203 19248 drama /tmp/qwen-drama-replay-new.json
```

## 技能加载后的业务证据

股票原生任务 `mx7cfwwk63o4cmkp` 的真实 `Skill` 调用为 `call_febbeff0a13c481f9fb09a98`，技能运行标识为 `qwenwork-extension-9c5d9-aghq-jbmsc-9c5d94b66848c-7993c70a16`。实际加载技能并读取工具说明后，工具目录按“证券”“行情”“股票”搜索均为空；`mcp__qw-builtin__qwenwork_mcp_tool_get` 查询“获取股票实时行情”返回 `MCP_CONNECTOR_OPERATION_UNAVAILABLE`。没有得到贵州茅台最新价格，行情业务记为**阻断**。

短剧原生任务 `mx7clk0g86673osx` 的真实 `Skill` 调用为 `call_37a32b53599b4465926fe75a`，运行标识为 `qwenwork-extension-4d850-js-mark-drama-writer-4d8-67cbb3b1b5`。后续真实调用 `Read`、`Write` 和 `mcp__qw-builtin__qwenwork_file_present_files`，生成 [剧本原文](2026-12-03-qwen-skill-route-evidence/drama-artifact.md)。通过 SSH 读取原生输出副本并确认与 `Write` 输入逐字节一致；文件为 2722 字节，SHA-256 为 `e033475f9933aa75b9dc432d615d3dc06adf175dc57b583028ca115d938e2603`。三场景、林叔与小周两位角色、台词“下一站，是你的新开始。”均通过断言。该断言只验证这些具体条件，未人工评定整篇剧本质量、时长或每句字数。

短剧原生文件展示成功，但现有 `readArtifacts` 返回附件 0 份。本次通过 SSH 核对文件，**不能代替插件附件返回或 devproj 下载验收**。最后只读复核 `.246` 的 CDP `9228` 返回 HTTP 200；后台健康端口 `26107` 连接失败，因此没有补发 AUN 请求，没有恢复或发布后台。

机器可读汇总见 [验收结果](2026-12-03-qwen-skill-route-246.json)。原生原始历史、首次发现页面和失败尝试保存在仓库外 `/home/lihui/dev-lih/agent_bridge-evidence/2026-12-03-qwen-semantic-246/`；仓库内只保存重放、保护、消息归属和文件核对所需证据。

本轮运行脚本语法检查、四次真实链路重放、两项现场保护检查、原生历史计数及技能调用断言、文件字节与哈希断言和 `git diff --check`。没有修改生产代码，未运行完整 `npm test`、发布预检或 `build:packages`，未发布 npm。未测试 `.141`、两端接力、原矩阵其余文件办公用例；本次脚本也尚未接入生产插件的语义能力入口。
