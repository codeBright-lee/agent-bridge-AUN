# Codex Goal 话题状态显示设计

## 目标

让 AUN 话题列表能明确区分普通 Codex 话题和带原生 Goal 的话题，并显示 Goal 是否进行中、暂停、受阻或已完成；Owner 可以使用 `/goal complete` 手动结束 Goal，同时保留目标正文和话题历史。

## 现状与边界

Codex Tunnel 已支持 `/goal`、`/goal edit`、`/goal pause`、`/goal resume` 和 `/goal clear`，Goal 状态保存在 Codex app-server。当前话题列表只展示标题、任务状态和终端状态，没有 Goal 标记；`/goal clear` 会移除目标，不能表达“完成但保留记录”。AUN 与 Codex Tunnel 是本轮唯一改动范围，ACP-APP 和 EvolCore 只读参考。

## 方案

Codex Tunnel 在读取话题目录时，为每个已加载线程调用只读 `thread/goal/get`。返回空目标时保持原标题，表示普通话题；返回有效 Goal 时在标题最前增加状态标记：

| 原生状态 | 话题标记 |
| --- | --- |
| `active` | `【Goal进行中】` |
| `paused` | `【Goal已暂停】` |
| `blocked` | `【Goal受阻】` |
| `usageLimited` | `【Goal达到用量限制】` |
| `budgetLimited` | `【Goal达到预算限制】` |
| `complete` | `【Goal已完成】` |
| 接口不支持或状态读取失败 | `【Goal状态未确认】` |

标记与现有工作目录前缀、原标题和最近活动排序共存。普通话题不显示 Goal 标记。旧版 Codex 不支持 Goal 查询时不阻断整个目录读取，也不猜测为“无 Goal”或“已完成”。`/status` 的回执同时显示 Goal 状态。

新增 `/goal complete`：先读取并校验当前目标，再提交 `thread/goal/set` 的 `status=complete`，不改写 objective 和累计用量；返回“已完成”状态。没有 Goal、线程映射变化、权限不符或旧版 RPC 不支持时返回具体错误。`/goal clear` 继续表示删除目标，两者语义不合并。

## 数据流与兼容性

`agent/task/recent` 目录 → Codex Tunnel `thread/goal/get` → 目标状态标记 → AUN 原生话题投影 → ACP-APP 现有标题和预览。Goal 查询是只读附加步骤，单个线程失败只影响该线程标记。写入命令继续复用当前 Owner、线程绑定和代次校验；不新增本地 Goal 存储。

## 验证

- 单元回归覆盖普通话题、各 Goal 状态、旧版不支持、Goal 查询失败、`/goal complete` 保留目标与清除语义。
- 完整构建和测试、打包预检、隔离安装加载、`git diff --check`。
- `.246` 使用真实 Owner 和 AUN 话题验证目录标记、`/status`、`/goal complete`；成功后部署 `.239`，确认后台 PID 不变、插件健康。

