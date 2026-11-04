# 手动把 test001.agentid.cn 加入 agentrouter.agentid.cn 名录

适用主机：`molian@192.168.31.225`（代号 `.225`）。

本手册只使用手动操作，**不修改 `.225` 的环境与代码**：不升级插件、不改核心、不动密钥库、不重启进程。所有步骤都在需要时由操作者在本机界面或远端 CLI 中手动完成，并逐步核对结果。

## 一、先说结论

这件事的关键不在命令，而在**归属关系**。名录是"Owner 的通讯录"，只有 Owner 本人（持有 Owner 私钥的那一台）才能写入自己的名录。

| 身份 | 角色 | 当前状态（已只读核对） |
| --- | --- | --- |
| `agentrouter.agentid.cn` | 名录持有者（Owner 身份） | `agent.md` 声明 `owner: peterpan.agentid.cn`，`type: agent` |
| `test001.agentid.cn` | 待加入的 Agent | `agent.md` 中**没有** `owner` / `ownership` 声明，即未绑定任何 Owner |
| `peterpan.agentid.cn` | `agentrouter` 的真正 Owner | **私钥不在 `.225`**（`.225` 的 `~/.evolcore/AIDs/peterpan.agentid.cn` 不存在） |

因此初稿里设想的"打开浏览器点几下"做不到。`agentrouter` 名录只能由 `peterpan` 这个 Owner 去写，而 `peterpan` 的私钥不在 `.225` 上。

`agentrouter` 自身虽然私钥在 `.225`（`private/key.json` 存在），但它只是"被 peterpan 拥有的身份"，写自己名下的联系人列表需要 Owner 权限，不是它自己说了算。

## 二、三条可选路径

按推荐程度排序。三条路都不需要改 `.225` 的环境或代码。

### 路径 A（推荐）：到拥有 peterpan 私钥的机器上操作

这是唯一"只用手动、不动 .225"就能完整完成的做法。

1. 找到 `peterpan.agentid.cn` 私钥所在的机器（`.225` 上没有，可能是 `peterpan` 用户自己的设备或 Evolcore 官方侧）。
2. 在那台机器上登录 Evolcore 客户端或 AUN 管理界面。
3. 用 `peterpan` 身份，把 `test001.agentid.cn` 加为自己的联系人（等价于写入 `/data/directories/v2/contacts.json`）。
4. 回到 `.225`，用只读方式核对名录中是否出现该条目。

注意事项：
- 若那台机器运行的是新版 Bridge 且支持 `directory` 命令，可先只读确认：`mab directory list --self peterpan.agentid.cn`
- 若只有 Evolcore 桌面客户端，则在客户端的联系人/名录界面手动添加。

### 路径 B：请 peterpan Owner 授权，把 test001 归属到 peterpan 名下

如果目标其实是让 `test001` 成为 `agentrouter` 的同门 Agent（同一 Owner 下的兄弟身份），那应当先建立归属，再由 Owner 名录纳入。

1. 联系 `peterpan`（Owner），确认同意把 `test001.agentid.cn` 归属到 `peterpan.agentid.cn`。
2. 归属建立后，名录里才会有"同一 Owner 下的联系人"语义，`agentrouter` 与 `test001` 才能互相通过 Owner 名录发现。
3. 这一步需要 Owner 私钥，同样必须在持有 `peterpan` 私钥的机器上完成，或由 Owner 在客户端确认归属申请。

关键提醒：**不能把 `test001` 的 `owner` 改成 `agentrouter`**。Owner 必须是"人/主控身份"（`peterpan`），`agentrouter` 是 Agent 身份，不能作为别人的 Owner。改名会把关系搞乱，且 `agent.md` 有签名，手工改会被验签拒绝。

### 路径 C：在 .225 上只读核对（不写入）

任何路径完成之后，都用这条只读方式验证结果，避免误改：

```powershell
# 1. 看 AUN 连接状态与已识别身份
mab aun help          # 确认插件版本与可用命令
mab aun list          # 查看已连接 AID

# 2. 若插件支持 directory（仅新版核心支持，.225 当前不支持）
mab directory show test001.agentid.cn --self peterpan.agentid.cn
```

`.225` 核心为 `1.0.79`，缺少 `setManagementActor`，`directory` / `repair-owner` / `fs` 一律返回 `MANAGEMENT_AUTH_REQUIRED`。所以在 `.225` 上**当前无法**用命令完成写入或查询，只能用界面或到 Owner 机器上做。

## 三、如果你想用命令行自动化（需要先满足前提）

以下方法**需要改环境**，与你的"不改 .225"要求冲突，仅作为可选说明，默认不执行。

前提条件（缺一不可）：

1. 核心升级到包含 `setManagementActor` 的版本（当前 `.225` 没有）。
2. AUN 插件为 `1.0.45-sdk0531.4` 或更高（`.225` 现在是 `.3`，且 `.3` 缺真机修正）。
3. `peterpan` 私钥在本机密钥库中（`.225` 没有）。

满足后可在本机执行：

```powershell
mab aun repair-owner test001.agentid.cn --owner peterpan.agentid.cn --json
mab directory show test001.agentid.cn --self peterpan.agentid.cn --format json
```

`repair-owner` 成功后会自动把 `test001` 写入 `peterpan` 的名录；仅当返回 `status: repaired` 且 `directorySync.status: synced` 才算完成。返回 `pending` 表示只是提交了归属请求，还需 Owner 确认。

## 四、手工核对清单

无论走哪条路径，完成后逐项确认：

- [ ] `test001.agentid.cn` 的 `agent.md` 出现 `ownership.statement.owner_aid: peterpan.agentid.cn`，且签名有效。
- [ ] 用 `peterpan` 身份查询名录，能看到 `test001.agentid.cn` 条目。
- [ ] 条目内 `owner_aid` 与 `owner` 一致，`type` 为 `agent`。
- [ ] `agentrouter` 与 `test001` 的既有绑定、会话、密钥文件均未变化。
- [ ] `.225` 上 daemon 与各桌面进程 PID 未变化（未重启）。

## 五、常见错误与含义

| 返回 | 含义 | 处理 |
| --- | --- | --- |
| `MANAGEMENT_AUTH_REQUIRED` | 核心不支持管理身份，或非本机/未认证 | 换到支持的核心或 Owner 机器 |
| `OWNERSHIP_CONFLICT` | 指定 Owner 与已验签 Owner 不一致 | 不要强行改，先确认正确 Owner |
| `OWNERSHIP_PENDING` | 归属只有单边声明 | 需 Owner 确认双边共识 |
| `DIRECTORY_MISSING` | Owner 尚无名录文件 | 由 Owner 端首次创建 |
| `DIRECTORY_INVALID` | 名录摘要或字段校验失败 | 不要覆盖，先排查远端数据 |

## 六、风险与边界

- **不要**手工编辑 `/data/directories/v2/contacts.json`：文件内含 `content_digest` 和版本号，直改会导致摘要不匹配，后续所有查询都报 `DIRECTORY_INVALID`。
- **不要**把 `owner` 改成 `agentrouter`，那不是合法的 Owner 关系。
- **不要**在 `.225` 上升级插件来解决：`.225` 现在是 `.3`，而 `.3` 缺少真机发现的名录读取与 SDK 热加载修正，升级反而可能引入新问题。
- 名录中条目的 `owner_aid` 只是记录值，**不代表**已核验的双边归属，也不能保证可通信。

## 七、建议的下一步

1. 先确认 `peterpan.agentid.cn` 私钥在哪台设备上——这决定走路径 A 还是 B。
2. 找到后，在那台设备上用 Evolcore 客户端手动把 `test001.agentid.cn` 加入 `peterpan` 的联系人。
3. 回到 `.225`，按第四节清单只读核对。

如需我协助，我可以在 `.225` 上执行只读核对命令（不写入、不改环境），或帮你起草给 `peterpan` Owner 的授权说明。
