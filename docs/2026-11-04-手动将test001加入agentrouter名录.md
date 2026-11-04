# 手动把 test001.agentid.cn 加入 agentrouter.agentid.cn 名录

适用主机：`molian@192.168.31.225`（代号 `.225`）。

本手册说明如何手动核实和处理，不授权修改 `.225`。其中关于身份归属、私钥位置和运行版本的历史记录未附对应的实时查询证据，执行前必须重新核对；不得把历史记录当作当前状态。

## 一、先说结论

这件事的关键不在命令，而在**归属关系**。名录是"Owner 的通讯录"，只有 Owner 本人（持有 Owner 私钥的那一台）才能写入自己的名录。

| 身份 | 角色 | 上次记录（执行前必须重新核对） |
| --- | --- | --- |
| `agentrouter.agentid.cn` | 待核验身份 | 上次记录称其 `agent.md` 声明 `owner: peterpan.agentid.cn`、`type: agent` |
| `test001.agentid.cn` | 待加入的 Agent | `agent.md` 中**没有** `owner` / `ownership` 声明，即未绑定任何 Owner |
| `peterpan.agentid.cn` | `agentrouter` 的真正 Owner | **私钥不在 `.225`**（`.225` 的 `~/.evolcore/AIDs/peterpan.agentid.cn` 不存在） |

不能仅凭 AID 名称或旧记录认定谁有权写名录。先通过 AUN 的新鲜归属核验确认实际 Owner；只有持有合法 Owner 私钥的身份才能完成相应写入。

上次记录称 `agentrouter` 私钥在 `.225`。私钥存在不自动证明它对 `test001` 有 Owner 权限；是否能执行操作取决于 SDK 新鲜验签得到的 Owner 关系。

## 二、三条可选路径

按推荐程度排序。三条路都不需要改 `.225` 的环境或代码。

### 路径 A（推荐）：到拥有 peterpan 私钥的机器上操作

如果重新核验确认 `.225` 没有合法 Owner 私钥，才需要到 Owner 私钥所在环境完成确认。

1. 找到 `peterpan.agentid.cn` 私钥所在的机器（`.225` 上没有，可能是 `peterpan` 用户自己的设备或 Evolcore 官方侧）。
2. 在那台机器上使用具备 Owner 权限的 AUN 客户端或管理界面。
3. 用实际 Owner 身份，把 `test001.agentid.cn` 加为自己的联系人（等价于写入该 Owner 的 `/data/directories/v2/contacts.json`）。
4. 回到 `.225`，用只读方式核对名录中是否出现该条目。

注意事项：
- 若那台机器运行的是新版 Bridge 且支持 `directory` 命令，可先只读确认：`mab directory list --self peterpan.agentid.cn`
- 若只有 Evolcore 桌面客户端，则在客户端的联系人/名录界面手动添加。

### 路径 B：请 peterpan Owner 授权，把 test001 归属到 peterpan 名下

如果目标是让 `test001` 与 `agentrouter` 成为同一 Owner 下的身份，应先以新鲜签名快照核实两者当前归属，再由合法 Owner 完成必要的归属确认和名录同步。

1. 确认 `agentrouter.agentid.cn` 和 `test001.agentid.cn` 的签名归属，并取得当前 Owner 对修复的同意。
2. 归属建立后，名录里才会有"同一 Owner 下的联系人"语义，相关身份才可以按各自权限通过 Owner 名录发现。
3. 本机没有 Owner 私钥时，AUN 插件会提交带操作编号的待确认请求；由 Owner 在其有权限的环境中确认。

关键提醒：SDK 0.5.31 允许 `human` 或 `agent` 类型作为 Owner，不能只按身份类型排除 `agentrouter`。是否能修复必须以 SDK 验签得到的当前 Owner 声明和双边共识为准。不要手改签名的 `agent.md`；不同 Owner、已释放或无法核验的关系必须停止并请相应 Owner 处理。

### 路径 C：在 .225 上只读核对（不写入）

任何路径完成之后，都用这条只读方式验证结果，避免误改：

```powershell
# 1. 看 AUN 连接状态与已识别身份
mab aun help          # 确认插件版本与可用命令
mab aun list          # 查看已连接 AID

# 2. 若插件支持 directory（仅新版核心支持，.225 当前不支持）
mab directory show test001.agentid.cn --self peterpan.agentid.cn
```

上次记录的 `.225` 核心为 `1.0.79`，缺少 `setManagementActor`；这项版本信息未在本手册附实时查询证据。执行前用 `mab --version` 核实核心版本；若当前 CLI 返回 `MANAGEMENT_AUTH_REQUIRED`，停止操作并按错误要求处理，不要手改状态文件。

## 三、如果你想用命令行自动化（需要先满足前提）

以下方法**需要改环境**，与你的"不改 .225"要求冲突，仅作为可选说明，默认不执行。

前提条件（缺一不可）：

1. 核心 CLI 能为本机命令提供管理身份；以 `mab aun help` 和命令结果验证。
2. AUN 插件为 `1.0.45-sdk0531.4` 或更高。
3. 实际 Owner 私钥在本机密钥库中；若不在本机，命令应返回 `pending` 并由 Owner 确认。

满足后可在本机执行：

```powershell
mab aun repair-owner test001.agentid.cn --owner peterpan.agentid.cn --json
mab directory show test001.agentid.cn --self peterpan.agentid.cn --format json
```

`repair-owner` 成功后会自动把 `test001` 写入 `peterpan` 的名录；仅当返回 `status: repaired` 且 `directorySync.status: synced` 才算完成。返回 `pending` 表示只是提交了归属请求，还需 Owner 确认。

## 四、手工核对清单

无论走哪条路径，完成后逐项确认：

- [ ] 只有在明确要建立同 Owner 关系时，才核对 `test001.agentid.cn` 的签名 Owner 是否为已核实的实际 Owner；若只需加入通讯录，则保留现有归属，仅核对实际 Owner 的名录包含该联系人。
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
- **不要**根据名称或身份类型手工改 `owner`；先核实签名声明与双边共识。
- 本手册不要求也不授权升级或改动 `.225`；实际版本和权限状态须重新核验。
- 名录中条目的 `owner_aid` 只是记录值，**不代表**已核验的双边归属，也不能保证可通信。

## 七、建议的下一步

1. 先通过 AUN 新鲜签名核验确认实际 Owner，并确认 Owner 私钥可用的位置。
2. 在有权限的环境中由该 Owner 确认归属请求或完成名录同步。
3. 回到 `.225`，按第四节清单只读核对。

如需我协助，我可以在 `.225` 上执行只读核对命令（不写入、不改环境），或帮你起草给 `peterpan` Owner 的授权说明。
