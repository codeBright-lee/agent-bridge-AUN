# PA246 能力聚合与人工验收

## 当前结构

PA246 的 `agent/ability/list` 返回聚合目录；每项保留实际 Provider AID、能力路径、定义版本、用途、参数与结果契约。`agent/ability/call` 发起调用，`agent/ability/request` 查询原任务。PA 本身不把所有桌面程序当成一个模型，也不把名字当成已验证能力。

本机 AUN 绑定的桌面 Provider 自动进入目录；跨机 Provider 通过 `abilityProviderAids` 登记，例如 `dsh-linux.agentid.cn`。执行和 Owner 授权仍在真实 Provider 侧完成，远端不可达时保留该项错误。

```mermaid
flowchart LR
    Peer[真实 Peer] --> PA[pa246.agentid.cn]
    PA --> Catalog[聚合目录与真实契约]
    Catalog --> WB[workbuddy246.agentid.cn]
    Catalog --> DB[doubao246.agentid.cn]
    Catalog --> DSH[dshfor246.agentid.cn]
    Catalog --> Remote[dsh-linux.agentid.cn：另一台机器]
    WB --> FS[AUN FS 附件与结构化结果]
    DB --> FS
    DSH --> FS
    Remote --> FS
    FS --> PA
    PA --> Peer
```

## 可人工发送的消息

在现有 AUN 客户端打开 `pa246.agentid.cn` 对话，使用真实 Peer（例如 lihui7）。

1. 发现：`请列出已聚合的 Provider AID 和每项实际 Ability 的用途，不要只列插件名称。`
2. 聊天：`请通过 Ability 调用 WorkBuddy，让它只回复“人工验收成功”，把实际结果返回给我。`
3. 图片：`请通过 Ability 调用 doubao246.agentid.cn 生成一张白底蓝色圆形图片，把实际图片作为附件返回当前 AUN 对话。`
4. 文档：`请通过 Ability 调用 workbuddy246.agentid.cn 生成 Word 文件，正文写“PA 人工文档验收”，把实际文件作为附件返回当前对话。`
5. 跨机器：`请先发现 dsh-linux.agentid.cn 的真实契约，再通过其 Ability 执行一次聊天，只回复“跨机器验收成功”。`

若出现 Owner 审批，Owner 按实际范围选择单次、12 小时或永久批准；发现成功不代表已授权执行。返回 pending 时沿用原请求号查询，不重复发起生成任务。图片、Word、视频必须以收到附件并实际打开或下载为准；确认问题的文字回复不等于文件生成成功。

## 验证范围

已有真实证据：结构化聚合调用 WorkBuddy、DSH、豆包、Hermes 及跨机器 DSH；自然语言 WorkBuddy 聊天；豆包图片和 WorkBuddy Word 的原请求查询恢复、加密最终消息及真实下载。详见同目录 `2026-11-12-pa-aggregate-ability-real.md`。

千问原生身份权限错误按用户要求暂缓；ZCode 保留用户草稿和现场，暂缓业务验收。视频附件交付已验证，但桌面原生视频模型额度不足，不能称原生视频推理已验证。任意多轮原生交互自动续聊仍未完整验收。

`.246` 当前使用已提交源码构建的 AUN `1.0.63`、PA `1.0.29`、Claude CLI 插件 `1.0.7`，配套核心 `1.0.85`。这些候选的正式 npm 发布状态以发布记录为准；npm 核心仍为 `1.0.82`，旧核心不能直接使用新版 PA 聚合功能。
