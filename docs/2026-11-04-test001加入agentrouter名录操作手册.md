# 在 .225 手动将 test001 加入 agentrouter 可见的名录

日期：2026-11-04。对象为 `.225` 上已经由 EvolCore 创建的两个真实身份：

- 查询名录的 Agent：`agentrouter.agentid.cn`。
- 要加入的联系人：`test001.agentid.cn`。

本手册只提供人工操作步骤。本次没有连接或修改 `.225`，没有修改业务代码，也没有确认这两个身份目前的实际 Owner、授权状态或客户端界面。

## 一、推荐路径

**确认实际 Owner → Owner 在 AUN/Evol App 导入 test001 → agentrouter 刷新名录 → 查询确认 → 实际发消息。**

两个 AID 已存在，无需重新创建、复制密钥或升级 Bridge 才能开始处理。优先使用现有 EvolCore 与 Owner 客户端完成名录维护。

这里的“agentrouter 的名录”通常是 **agentrouter 获授权读取的 Owner 名录**。例如，若它的已确认 Owner 为 `lihui7.agentid.cn`，应修改的是 lihui7 的名录，而不是另建一份以 agentrouter 为 Owner 的名录。实际 Owner 必须先查，不能套用此例。

| 概念 | 用途 | 本次如何处理 |
| --- | --- | --- |
| AID 由 EvolCore 创建 | 说明身份来源 | 不需要迁移或重建 |
| Ownership 双边归属 | 确认某个 Agent 归谁管理 | 查询现状，仅在既有关系缺失时单独修复 |
| Owner 名录 | 保存该 Owner 的联系人、所属 Agent 及相关权限 | 将 test001 加入这里 |
| PA 使用权限 | 控制联系人描述能否进入个人助理上下文 | 需要助理使用时，由 Owner 对 test001 单独允许 |
| 消息准入 | 决定某条消息是否被接收 | 名录成功后再分别验证两个方向 |

**不能仅为加入名录，就把 test001 的 Owner 改成 agentrouter。** 两个同 Owner 的 Agent 可以通过共同 Owner 的名录互相发现。

## 二、在 .225 查询当前状态

在 `.225` 的普通 PowerShell 窗口执行，使用日常运行 EvolCore 的同一 Windows 用户。不要在 Agent 托管任务的终端中执行管理操作。

### 1. 检查本机命令是否具备所需功能

```powershell
ec directory --help
ec aid bind --help
```

以下语法已按本地 EvolCore 参考源码核对，`.225` 安装版是否支持应以该机帮助为准。命令不认识时先停在此处，不删除目录、不重建 AID。

### 2. 分别查询两个身份的真实 Owner

```powershell
ec aid bind status --subject agentrouter.agentid.cn --refresh --format json
ec aid bind status --subject test001.agentid.cn --refresh --format json
```

这是状态查询；`--refresh` 请求刷新共识，不发起新的绑定。查询可能更新运行时缓存，不应把它当作创建或转移归属的命令。

重点查看响应中的 `state`：

- `consensusStatus`：已有关系应为 `consensus`。
- `ownerAid`：该身份已确认的 Owner。
- `authorizationStatus`：当前授权是否为 `verified`。
- `synchronization.status`：运行态是否已与协议归属同步。

不要只看配置文件中的 `owner`，也不要只看某个 SDK 任务的 `completed`；它们不能替代当前双边共识。

| 查询结果 | 下一步 |
| --- | --- |
| 两者均 consensus，且 Owner 相同 | 直接执行第三节：由共同 Owner 导入 test001 |
| 两者 Owner 不同 | 保留现有归属，由 agentrouter 的 Owner 添加 test001 为外部联系人；按需显式允许 PA 使用 |
| single_sided、unbound 或 released | 先处理真实归属/授权，不能把它当成同 Owner 已认证身份 |
| unavailable、invalid 或查询失败 | 先根据具体错误恢复共识查询，不用修改联系人或配置 owner 来绕过 |

`unbound` 只表示未确认现代关系，不能据此认定旧 Agent 无人管理。保留现有身份和密钥。

### 3. 查询是否其实已经在名录中

```powershell
ec directory show test001.agentid.cn --self agentrouter.agentid.cn --format json
```

`show` 是 `info` 的兼容别名。若该版本只列出新名称，也可执行：

```powershell
ec directory info test001.agentid.cn --self agentrouter.agentid.cn --format json
```

已查询到准确 AID 时，不必重复导入；继续检查 PA 权限和实际通信即可。

## 三、由实际 Owner 手动加入名录

### 情况 A：两个 Agent 属于同一个 Owner（优先路径）

1. 打开已经登录的 AUN 网页或 Evol App，切换到上一步查出的 **agentrouter 的实际 Owner 身份**。
2. 在该 Owner 的 Agent 管理列表查找 `test001.agentid.cn`，核对完整 AID，以及其归属是否已认证。
3. 若有“导入到通讯录”或同义的导入操作，选择 test001 并导入。已有联系人不重复添加。
4. 在联系人/名录页确认 test001 已出现。若需要个人助理发现并使用其能力，检查对应的“允许个人助理使用”或 Directory 描述开关，允许该联系人使用。
5. 等待 Owner 端保存和同步完成，再执行第四节。

2026-11-04 提供的会议文档将“Agent 列表菜单 → 导入到通讯录”列为显式入口；本次未操作 `.225` 的浏览器，不能保证当前网页版本已上线或按钮名称完全一致。

**若找不到入口：** 在 Owner 端查找已有的联系人添加/导入功能。若当前客户端没有这些能力，此步骤尚不能仅凭本轮新增的 `mab directory` 命令完成；应先确认客户端支持情况，不要自行编辑 Storage JSON。不要通过反复发普通聊天消息碰运气触发自动入库。

### 情况 B：两个 Agent 属于不同 Owner

使用 **agentrouter 的 Owner** 的联系人添加功能，按完整 AID 添加 `test001.agentid.cn`。需要对方确认时，完成客户端给出的正常确认流程。

若还要求个人助理调用 test001，显式允许该联系人进入 PA/Directory。外部联系人的默认值可能关闭；不要通过改变 test001 的归属来把它伪装成内部 Agent。

加入一方名录不保证另一方也允许来信；双向通信分别验收。

## 四、在 .225 刷新并确认

Owner 端已保存后执行：

```powershell
ec directory refresh --self agentrouter.agentid.cn --format json
ec directory show test001.agentid.cn --self agentrouter.agentid.cn --format json
```

按三个层次判断：

1. **刷新：** 返回 `ok: true` 且 `pulled: true`，表示实际拉取了远端内容。`pulled: false` 即使伴随本地重算成功，也不能证明拿到了本次新增联系人。
2. **查询：** 返回 `ok: true`，`entries` 中包含准确的 `test001.agentid.cn`。同 Owner 场景再核对 `ownerAid`、`ownershipVerified` 和 `internal`；它们不应仅靠手填 owner 字段变为内部。
3. **通信：** 从 agentrouter 发一条实际请求到 test001，例如要求只回复 `TEST001_DIRECTORY_OK`；收到正确正文才算消息闭环。需要双向通信时再反向测试一次。

第三项请使用现有 AUN 聊天或已配置的 Agent 调用入口。若要验证“由 agentrouter 发出”，应核对实际发送身份为完整的 `agentrouter.agentid.cn`；仅用 Owner 的账号直接与 test001 聊天不能代替这项验收。

若目标是 PA 主动发现并派活，再让个人助理明确查找 test001 并发起一项简单任务。名录可查、聊天可通和 PA 能主动调用是三个独立结果。

## 五、什么时候才使用本轮新增的 mab 命令

本轮 Bridge 实现了名录 **只读查询** 和 **显式旧关系修复**，没有实现通用的 `mab directory add`。不能把查询命令当作添加命令，也不能用归属修复代替添加普通联系人。

仅当 AID 已经由 Bridge 的 AUN 插件保持连接、插件具备本轮功能时，才可辅助查询：

```powershell
mab aun list --json
mab aun directory show test001.agentid.cn --self agentrouter.agentid.cn --json
```

新核心也提供以下快捷写法；旧核心使用上面的动态插件命令：

```powershell
mab directory show test001.agentid.cn --self agentrouter.agentid.cn --format json
```

`--self` 必须是 Bridge 当前已连接身份；“EvolCore 创建过该身份”不代表它已连接到 Bridge。为了查名录，不需要在 ABWeb 重新关联或接管原本由 EvolCore 处理的身份。

### 仅在旧关系确需修复时

若确认 test001 原本就属于 agentrouter 的同一个 Owner，但现代双边材料不完整，可以在满足上述 Bridge 前提后，由用户显式执行：

```powershell
# 将值替换为已经核实的真实 Owner；不要直接写 agentrouter。
$ActualOwnerAid = '请替换为实际Owner的完整AID'
mab aun repair-owner test001.agentid.cn --owner $ActualOwnerAid --json
```

这是有写入效果的归属修复，不属于名录查询。本地具备合法 Owner 私钥时走 SDK 双边流程；否则需要合法 Owner 确认。

- `data.status: repaired`：fresh 共识核验成功。
- `data.directorySync.status: synced`：另外确认名录同步成功。
- `pending`：仍等待 Owner，不能宣称加入成功。
- `not_synced`：归属可能已修复，但联系人尚未同步；回到 Owner 端完成添加。
- `OWNERSHIP_CONFLICT`：指定 Owner 与当前已验签声明不同；停止，不做强制转移。

相同 Owner 的共识已存在时，该命令不重复绑定，只尝试补齐名录。已有条目的 `allow_pa_use:false` 会保留，不会被修复命令打开。

本轮候选 `1.0.45-sdk0531.4` 只在 `.246` 验收，尚未发布 npm；本手册不假设 `.225` 已有该功能，也不要求为本次操作先升级它。

## 六、常见结果如何处理

| 结果 | 说明与处理 |
| --- | --- |
| `NOT_AUTHORIZED` | EvolCore 尚未取得 Owner 名录授权；先在真实 Owner 端确认授权，refresh 不能凭空获得权限 |
| `NO_SNAPSHOT` | 没有可用名录快照；确认 Owner 已同步、Agent 在线及授权有效，再 refresh |
| 查询不到 test001 | 核对修改的是 agentrouter 的 Owner 名录、完整 AID、Owner 端同步，以及是否被屏蔽 |
| `pulled: false` | 可能仅重算本地内容，不代表远端变更已同步；按连接/授权日志定位 |
| 名录可查但 PA 不调用 | 检查该联系人 PA/Directory 开关、Agent 能力和运行状态；不要反复重绑 Owner |
| 仍提示拒绝外部联系 | 检查拒绝方的真实消息准入配置；Bridge 白名单留空不能覆盖 EvolCore 独立策略 |
| `DIRECTORY_READ_FAILED` / `forbidden` | Bridge 所选 self 没有远端读取权限；不应偷偷换用另一个 Owner 身份绕过 |

不要手改 `.evolcore` 中的只读名录缓存或 `directory.md` 来添加联系人；也不要手工上传未重新计算摘要、未做版本检查的 `contacts.json`。它们不会形成可靠的 Owner 端名录变更，可能被下一次同步覆盖。

## 七、最短执行清单

1. `.225` 查询两个 AID 的 fresh Ownership，记下 agentrouter 的真实 Owner。
2. 在该 Owner 的 AUN/Evol 客户端显式添加/导入 test001，按需允许 PA 使用并完成同步。
3. `.225` 执行 `ec directory refresh --self agentrouter.agentid.cn --format json`。
4. 执行 `ec directory show test001.agentid.cn --self agentrouter.agentid.cn --format json`，核对准确 AID。
5. 用实际 agentrouter 身份发消息到 test001，取得正确正文；需要 PA 派活时另外测试。

## 参考依据与验证范围

- Bridge 设计：[AUN 名录查询与旧身份归属修复](superpowers/specs/2026-11-04-aun-directory-ownership-design.md)。
- `.246` 验收：[名录、归属及真实消息结果](verification/2026-11-04-aun-directory-ownership.md)。它不证明 `.225` 的同名功能已经可用。
- EvolCore 只读参考：`src/cli/directory.ts`、`src/cli/aid-bind-command.ts`、`src/directory/owner-directory-query-operation.ts`。
- 用户提供的《2026-11-04 名录治理与 owner 刷新策略》：Owner 端显式导入、双边绑定条件及 Directory 权限边界；客户端是否已实现需按实际界面核对。

本次仅核对命令语法、代码语义和文档差异，没有在 `.225` 执行查询或写入。本文不声称两个指定 AID 已加入名录或已经通信成功。
